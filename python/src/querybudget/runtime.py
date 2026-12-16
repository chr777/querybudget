"""Query recording: scopes, call sites, value hashing and capture files.

Mirrors ``packages/core/src/runtime`` and writes the same capture format
(``querybudget/capture`` version 1), so the Node.js CLI and the GitHub Action
analyse Python captures unchanged.

Scopes live in a :class:`contextvars.ContextVar`, so they follow asyncio
tasks. Test scopes opened by the pytest plugin are also "ambient": queries
from threads that did not inherit the context (thread pools, Django's live
server) are attributed to the running test.
"""

from __future__ import annotations

import datetime as _dt
import hashlib
import hmac
import json
import os
import re
import secrets
import sys
import sysconfig
import threading
import time
import uuid
from collections.abc import Iterable, Mapping, Sequence
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path
from types import FrameType
from typing import Any, Literal

from ._version import __version__
from .analysis.trace import ScopeTrace, Statement, TraceQuery, make_ref
from .config import CaptureSettings, Settings, load_settings
from .sql import FINGERPRINT_VERSION, SqlAnalysis, SqlAnalysisCache
from .sql.lexer import ParamStyle

ScopeKind = Literal["test", "request", "budget", "custom"]
Outcome = Literal["passed", "failed", "skipped"]

_T0 = time.perf_counter()


def _now_ms() -> float:
    """Milliseconds on a monotonic clock starting at import (never negative)."""
    return (time.perf_counter() - _T0) * 1000.0


def _round3(n: float) -> float:
    return round(n, 3)


def _iso_now() -> str:
    return _dt.datetime.now(_dt.UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


class _State:
    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.settings = Settings()
        self.capture_enabled = False
        self.value_key = secrets.token_bytes(32)
        self.process_tag = f"{uuid.uuid4().hex[:8]}"
        self.run_id = os.environ.get("QUERYBUDGET_RUN_ID") or str(uuid.uuid4())
        self.seq = 0
        self.scope_counter = 0
        self.ambient: list[Scope] = []
        self.finished: list[Scope] = []
        self.sql_cache = SqlAnalysisCache()
        self.flush_counter = 0
        self.configured = False

    def next_seq(self) -> int:
        with self.lock:
            self.seq += 1
            return self.seq

    def next_scope_id(self) -> str:
        with self.lock:
            self.scope_counter += 1
            return f"{self.process_tag}-{self.scope_counter}"


_state = _State()
_current: ContextVar[Scope | None] = ContextVar("querybudget_scope", default=None)
_suppressed: ContextVar[bool] = ContextVar("querybudget_suppressed", default=False)


def _env_flag(name: str) -> bool | None:
    value = os.environ.get(name)
    if value is None or value == "":
        return None
    return value.lower() in ("1", "true", "yes", "on")


def configure(
    settings: Settings | None = None,
    *,
    capture: bool | None = None,
    directory: str | None = None,
    config_path: str | os.PathLike[str] | None = None,
) -> Settings:
    """(Re)configure the runtime. Loads ``querybudget.config.json`` unless ``settings`` is given.

    ``QUERYBUDGET_CAPTURE`` and ``QUERYBUDGET_DIR`` override the file; the
    keyword arguments override both.
    """
    resolved = settings if settings is not None else load_settings(config_path)
    env_capture = _env_flag("QUERYBUDGET_CAPTURE")
    enabled = resolved.capture.enabled if env_capture is None else env_capture
    if capture is not None:
        enabled = capture
    env_dir = os.environ.get("QUERYBUDGET_DIR")
    if env_dir:
        resolved.capture.directory = env_dir
    if directory is not None:
        resolved.capture.directory = directory
    resolved.capture.enabled = enabled
    _state.settings = resolved
    _state.capture_enabled = enabled
    _state.run_id = os.environ.get("QUERYBUDGET_RUN_ID") or _state.run_id
    _state.configured = True
    return resolved


def _ensure_configured() -> None:
    if not _state.configured:
        configure()


def settings() -> Settings:
    _ensure_configured()
    return _state.settings


def is_capture_enabled() -> bool:
    _ensure_configured()
    return _state.capture_enabled


def reset_runtime() -> None:
    """Forget all scopes and settings (tests)."""
    global _state
    _state = _State()


# ---------------------------------------------------------------- scopes


@dataclass(frozen=True, slots=True)
class CapturedQuery:
    seq: int
    scope_id: str
    analysis: SqlAnalysis
    start_ms: float
    duration_ms: float | None
    rows: int | None
    params: dict[str, Any]
    error: dict[str, Any] | None
    source: dict[str, Any] | None
    connection: dict[str, Any] | None
    integration: str
    raw_sql: str | None = None


class Scope:
    """A unit of work whose queries are recorded: a test, a request, an inline budget."""

    def __init__(
        self,
        name: str,
        kind: ScopeKind = "custom",
        file: str | None = None,
        budget: Mapping[str, Any] | None = None,
        parent: Scope | None = None,
    ) -> None:
        self.id = _state.next_scope_id()
        self.parent = parent
        self.kind: ScopeKind = kind
        self.name = name
        self.file: str | None = file if file is not None else (parent.file if parent is not None else None)
        self.budget = dict(budget) if budget is not None else None
        self.started_at = _iso_now()
        self.start_ms = _now_ms()
        self.queries: list[CapturedQuery] = []
        self.children: list[Scope] = []
        self.query_count = 0
        self.dropped = 0
        self.duration_ms: float | None = None
        self.outcome: Outcome | None = None
        self.concurrent = False
        # Result of the inline check owning this scope (query_budget); see ScopeRecord.check.
        self.check: dict[str, Any] | None = None
        self._repeats: dict[str, int] = {}
        self._lock = threading.Lock()
        self._max = _state.settings.capture.max_queries_per_scope
        if parent is not None:
            parent.children.append(self)

    @property
    def ended(self) -> bool:
        return self.duration_ms is not None

    def bump_repeat(self, fingerprint: str) -> int:
        with self._lock:
            n = self._repeats.get(fingerprint, 0) + 1
            self._repeats[fingerprint] = n
            return n

    def add(self, query: CapturedQuery) -> None:
        with self._lock:
            self.query_count += 1
            if len(self.queries) >= self._max:
                self.dropped += 1
                return
            self.queries.append(query)

    def end(self, outcome: Outcome | None = None) -> None:
        if self.ended:
            return
        self.duration_ms = _now_ms() - self.start_ms
        self.outcome = outcome
        if self.parent is None and _state.capture_enabled:
            with _state.lock:
                _state.finished.append(self)

    def all_queries(self) -> list[CapturedQuery]:
        """Queries of this scope and its descendants, in execution order."""
        if not self.children:
            return list(self.queries)
        out: list[CapturedQuery] = []
        for scope in self.descendants():
            out.extend(scope.queries)
        return sorted(out, key=lambda q: q.seq)

    def descendants(self) -> list[Scope]:
        out: list[Scope] = [self]
        for child in self.children:
            out.extend(child.descendants())
        return out

    @property
    def count(self) -> int:
        """Number of statements recorded in this scope and its descendants."""
        return len(self.all_queries())

    def to_record(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "parent": self.parent.id if self.parent is not None else None,
            "kind": self.kind,
            "name": self.name,
            "file": self.file,
            "startedAt": self.started_at,
            "startMs": _round3(self.start_ms),
            "durationMs": None if self.duration_ms is None else _round3(self.duration_ms),
            "budget": self.budget,
            "queryCount": self.query_count,
            "dropped": self.dropped,
            "outcome": self.outcome,
            "concurrent": self.concurrent,
            "check": self.check,
        }

    def trace(self) -> ScopeTrace:
        return ScopeTrace(
            id=self.id,
            kind=self.kind,
            name=self.name,
            file=self.file,
            concurrent=self.concurrent,
            ref=make_ref(self.kind, self.file, self.name),
            queries=tuple(_trace_query(q) for q in self.all_queries()),
            child_ids=tuple(c.id for c in self.children),
        )

    def __repr__(self) -> str:
        return f"<Scope {self.kind} {self.name!r}: {self.count} queries>"


def statement_of(analysis: SqlAnalysis) -> Statement:
    return Statement(analysis.normalized, analysis.command, analysis.tables, analysis.write_tables, analysis.batch)


def _trace_query(q: CapturedQuery) -> TraceQuery:
    return TraceQuery(
        seq=q.seq,
        scope_id=q.scope_id,
        fingerprint=q.analysis.fingerprint,
        statement=statement_of(q.analysis),
        start_ms=q.start_ms,
        duration_ms=q.duration_ms,
        rows=q.rows,
        values_hash=q.params.get("valuesHash"),
        param_count=q.params["count"],
        source=q.source,
        directives=q.analysis.directives,
    )


def current_scope() -> Scope | None:
    """The scope queries are attributed to: the context's scope, else the running test."""
    scope = _current.get()
    if scope is not None:
        return scope
    ambient = _state.ambient
    return ambient[-1] if ambient else None


def open_scope(
    name: str, kind: ScopeKind = "custom", file: str | None = None, budget: Mapping[str, Any] | None = None
) -> tuple[Scope, Any]:
    """Open a scope nested in the current one and make it current. Returns (scope, token)."""
    scope = Scope(name, kind, file, budget, current_scope())
    return scope, _current.set(scope)


def close_scope(scope: Scope, token: Any, outcome: Outcome | None = None) -> None:
    _current.reset(token)
    scope.end(outcome)


def begin_test_scope(name: str, file: str | None) -> Scope:
    """Open an ambient root scope for a test (pytest plugin)."""
    _ensure_configured()
    scope = Scope(name, "test", file, None, None)
    with _state.lock:
        if _state.ambient:
            scope.concurrent = True
            for other in _state.ambient:
                other.concurrent = True
        _state.ambient.append(scope)
    return scope


def end_test_scope(scope: Scope, outcome: Outcome | None = None) -> None:
    with _state.lock:
        if scope in _state.ambient:
            _state.ambient.remove(scope)
    scope.end(outcome)


# ---------------------------------------------------------------- call sites

_INTERNAL_ROOTS: set[str] = {str(Path(__file__).resolve().parent) + os.sep}
_LIBRARY_ROOTS: tuple[str, ...] = tuple(
    {str(Path(p).resolve()) + os.sep for key in ("stdlib", "platstdlib", "purelib", "platlib") if (p := sysconfig.get_paths().get(key))}
)


_INTERNAL_FILES: set[str] = set()


def register_internal_path(path: str | os.PathLike[str]) -> None:
    """Skip frames from this code when locating call sites (e.g. a database wrapper).

    A file skips that file only; a directory skips everything below it.
    Call ``register_internal_path(__file__)`` inside the wrapper module.
    """
    p = Path(path).resolve()
    if p.is_dir():
        _INTERNAL_ROOTS.add(str(p) + os.sep)
    else:
        _INTERNAL_FILES.add(str(p))


def _relative_file(filename: str, cwd: str) -> str:
    """Always relative to cwd (``../shared/db.py`` outside it): captures are committed, so never absolute."""
    try:
        rel = os.path.relpath(filename, cwd)
    except ValueError:  # another drive on Windows
        rel = os.path.basename(filename)
    return rel.replace(os.sep, "/")


def _is_internal(filename: str) -> bool:
    if filename.startswith("<"):
        return True
    if "site-packages" in filename or "dist-packages" in filename:
        return True
    if filename in _INTERNAL_FILES:
        return True
    return any(filename.startswith(root) for root in _INTERNAL_ROOTS) or any(filename.startswith(root) for root in _LIBRARY_ROOTS)


def capture_call_site() -> dict[str, Any] | None:
    """The first application frame on the current stack. Costs a stack walk: call sparingly."""
    frame: FrameType | None = sys._getframe(1)
    cwd = os.getcwd()
    while frame is not None:
        filename = os.path.abspath(frame.f_code.co_filename)
        if not _is_internal(filename):
            return {
                "file": _relative_file(filename, cwd),
                "line": frame.f_lineno or 0,
                "column": None,
                "function": getattr(frame.f_code, "co_qualname", frame.f_code.co_name),
            }
        frame = frame.f_back
    return None


# ---------------------------------------------------------------- values

_PARAM_TYPES = (
    (type(None), "null"),
    (bool, "boolean"),
    (str, "string"),
    (int, "number"),
    (float, "number"),
    (_dt.datetime, "date"),
    (_dt.date, "date"),
    (_dt.time, "date"),
    ((bytes, bytearray, memoryview), "buffer"),
    ((list, tuple), "array"),
    (dict, "object"),
)


def param_type(value: Any) -> str:
    for types, name in _PARAM_TYPES:
        if isinstance(value, types):  # type: ignore[arg-type]
            return name
    if type(value).__name__ == "Decimal":
        return "number"
    return "other"


_MAX_DEPTH = 6


def _feed(h: Any, value: Any, depth: int) -> None:
    if depth > _MAX_DEPTH:
        h.update("…".encode())
        return
    if value is None:
        h.update(b"n;")
    elif isinstance(value, str):
        h.update(f"s{len(value)}:".encode())
        h.update(value.encode("utf-8", "surrogatepass"))
    elif isinstance(value, bool):
        h.update(b"boolean:true;" if value else b"boolean:false;")
    elif isinstance(value, (int, float)):
        h.update(f"number:{value!r};".encode())
    elif isinstance(value, (bytes, bytearray, memoryview)):
        data = bytes(value)
        h.update(f"b{len(data)}:".encode())
        h.update(data)
    elif isinstance(value, (list, tuple)):
        h.update(b"[")
        for item in value:
            _feed(h, item, depth + 1)
        h.update(b"]")
    elif isinstance(value, Mapping):
        h.update(b"{")
        for key in sorted(value, key=str):
            k = str(key)
            h.update(f"{len(k)}:{k}=".encode())
            _feed(h, value[key], depth + 1)
        h.update(b"}")
    else:
        h.update(f"o{type(value).__qualname__}:{value!r};".encode("utf-8", "surrogatepass"))


def hash_values(key: bytes, params: Sequence[Any], literals: Iterable[str]) -> str:
    """Keyed, non-reversible digest of bound values and inline literals.

    The key is random per process and never persisted, so digests cannot be
    reversed by dictionary attack or correlated across runs.
    """
    h = hmac.new(key, digestmod=hashlib.sha256)
    for p in params:
        _feed(h, p, 0)
    h.update("\u001e".encode())
    for lit in literals:
        h.update(lit.encode("utf-8", "surrogatepass"))
        h.update("\u001f".encode())
    return h.hexdigest()[:16]


def param_list(params: Any) -> list[Any]:
    """Normalise DB-API parameter shapes (sequence or mapping) to a list."""
    if params is None:
        return []
    if isinstance(params, Mapping):
        return [params[k] for k in sorted(params, key=str)]
    if isinstance(params, (list, tuple)):
        return list(params)
    return [params]


_QUOTED = re.compile(r"(\"([^\"\\]|\\.)*\"|'([^'\\]|''|\\.)*')")
_KEY_DETAIL = re.compile(r"\(([^()]*)\)=\(([^()]*)\)")


def sanitize_error_message(message: str) -> str:
    """Remove values from a PostgreSQL error message."""
    return _QUOTED.sub("?", _KEY_DETAIL.sub(r"(\1)=(?)", message))[:300]


def _sqlstate(error: BaseException) -> str | None:
    seen: set[int] = set()
    current: BaseException | None = error
    while current is not None and id(current) not in seen:
        seen.add(id(current))
        for attr in ("sqlstate", "pgcode"):
            code = getattr(current, attr, None)
            if isinstance(code, str) and code:
                return code
        diag = getattr(current, "diag", None)
        code = getattr(diag, "sqlstate", None)
        if isinstance(code, str) and code:
            return code
        current = getattr(current, "orig", None) or current.__cause__
    return None


# ---------------------------------------------------------------- recording


@dataclass(frozen=True, slots=True)
class QueryHandle:
    scope: Scope
    sql: str
    analysis: SqlAnalysis
    start: float
    source: dict[str, Any] | None


def begin_query(sql: str, param_style: ParamStyle = "numeric") -> QueryHandle | None:
    """Call when a statement is issued. Returns None (cheaply) when nothing records it."""
    if _suppressed.get():
        return None
    scope = current_scope()
    if scope is None or scope.ended:
        return None
    analysis = _state.sql_cache.get(sql, param_style)
    executions = scope.bump_repeat(analysis.fingerprint)
    mode = _state.settings.capture.stack_traces
    source = None
    if mode == "always" or (mode == "repeated" and 2 <= executions <= 3):
        source = capture_call_site()
    return QueryHandle(scope, sql, analysis, _now_ms(), source)


def end_query(
    handle: QueryHandle,
    *,
    integration: str,
    params: Any = None,
    rows: int | None = None,
    error: BaseException | None = None,
    connection: Mapping[str, Any] | None = None,
    end_ms: float | None = None,
) -> None:
    """Record a statement started with :func:`begin_query`."""
    end = _now_ms() if end_ms is None else end_ms
    capture: CaptureSettings = _state.settings.capture
    values = param_list(params)
    recorded: dict[str, Any] = {"count": max(len(values), handle.analysis.param_count)}
    if capture.params != "none":
        recorded["types"] = [param_type(v) for v in values]
    if capture.params == "hashed":
        recorded["valuesHash"] = hash_values(_state.value_key, values, handle.analysis.literals)
    error_info = None
    if error is not None:
        error_info = {"code": _sqlstate(error)}
        if capture.error_messages:
            error_info["message"] = sanitize_error_message(str(error))
    handle.scope.add(
        CapturedQuery(
            seq=_state.next_seq(),
            scope_id=handle.scope.id,
            analysis=handle.analysis,
            start_ms=_round3(handle.start),
            duration_ms=_round3(max(0.0, end - handle.start)),
            rows=rows if isinstance(rows, int) and not isinstance(rows, bool) and rows >= 0 else None,
            params=recorded,
            error=error_info,
            source=handle.source,
            connection=dict(connection) if connection is not None else None,
            integration=integration,
            raw_sql=handle.sql if capture.sql == "raw" else None,
        )
    )


def record_query(
    sql: str,
    *,
    integration: str,
    params: Any = None,
    rows: int | None = None,
    error: BaseException | None = None,
    duration_ms: float | None = None,
    param_style: ParamStyle = "numeric",
    connection: Mapping[str, Any] | None = None,
) -> None:
    """One-shot recording for integrations that only observe completed statements."""
    handle = begin_query(sql, param_style)
    if handle is None:
        return
    if duration_ms is not None:
        now = _now_ms()
        handle = QueryHandle(handle.scope, handle.sql, handle.analysis, max(0.0, now - duration_ms), handle.source)
        end_query(handle, integration=integration, params=params, rows=rows, error=error, connection=connection, end_ms=now)
        return
    end_query(handle, integration=integration, params=params, rows=rows, error=error, connection=connection)


class ignore_queries:
    """Context manager: statements inside are not recorded (fixtures, setup code)."""

    def __enter__(self) -> None:
        self._token = _suppressed.set(True)

    def __exit__(self, *exc: object) -> None:
        _suppressed.reset(self._token)

    async def __aenter__(self) -> None:
        self.__enter__()

    async def __aexit__(self, *exc: object) -> None:
        self.__exit__(*exc)


# ---------------------------------------------------------------- capture files

CAPTURE_FORMAT = "querybudget/capture"
CAPTURE_VERSION = 1


def build_capture(roots: Sequence[Scope]) -> dict[str, Any]:
    """A capture document (``querybudget/capture`` v1) from root scopes and their descendants."""
    scopes: list[dict[str, Any]] = []
    queries: list[dict[str, Any]] = []
    statements: dict[str, Any] = {}
    for root in roots:
        for scope in root.descendants():
            scopes.append(scope.to_record())
            for q in scope.queries:
                fp = q.analysis.fingerprint
                if fp not in statements:
                    statements[fp] = statement_of(q.analysis).to_json()
                record: dict[str, Any] = {
                    "seq": q.seq,
                    "scope": q.scope_id,
                    "fingerprint": fp,
                    "startMs": q.start_ms,
                    "durationMs": q.duration_ms,
                    "rows": q.rows,
                    "params": q.params,
                    "error": q.error,
                    "source": q.source,
                    "connection": q.connection,
                    "integration": q.integration,
                }
                if q.analysis.directives:
                    record["directives"] = list(q.analysis.directives)
                if q.raw_sql is not None:
                    record["rawSql"] = q.raw_sql
                queries.append(record)
    queries.sort(key=lambda r: r["seq"])
    capture = _state.settings.capture
    return {
        "format": CAPTURE_FORMAT,
        "version": CAPTURE_VERSION,
        "runId": _state.run_id,
        "createdAt": _iso_now(),
        "tool": {
            "name": "querybudget (python)",
            "version": __version__,
            "language": "python",
            "runtime": f"{sys.implementation.name} {'.'.join(map(str, sys.version_info[:3]))}",
        },
        "settings": {"sql": capture.sql, "params": capture.params, "fingerprintVersion": FINGERPRINT_VERSION},
        "scopes": scopes,
        "statements": statements,
        "queries": queries,
    }


def serialize_capture(capture: Mapping[str, Any]) -> str:
    return json.dumps(capture, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False) + "\n"


def write_file_atomic(path: Path, content: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f"{path.name}.{os.getpid()}.{time.time_ns()}.tmp")
    tmp.write_text(content, encoding="utf-8")
    os.replace(tmp, path)


def flush_capture(file_name: str | None = None, directory: str | None = None) -> Path | None:
    """Write finished root scopes to ``<directory>/captures/<name>.json``. Returns the path or None."""
    with _state.lock:
        roots, _state.finished = _state.finished, []
    if not roots:
        return None
    capture = build_capture(roots)
    base = Path(directory or _state.settings.capture.directory)
    if file_name is None:
        _state.flush_counter += 1
        file_name = f"python-{_state.process_tag}-{_state.flush_counter}"
    path = base / "captures" / (file_name if file_name.endswith(".json") else f"{file_name}.json")
    write_file_atomic(path, serialize_capture(capture))
    return path
