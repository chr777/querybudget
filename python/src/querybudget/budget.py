"""Inline query budgets: ``with query_budget(max_queries=5): ...``."""

from __future__ import annotations

import functools
import inspect
import warnings
from collections.abc import Callable, Mapping
from typing import Any, TypeVar

from .analysis import detect_n_plus_one, evaluate_budget
from .analysis.nplusone import DEFAULT_N_PLUS_ONE
from .analysis.trace import ScopeTrace
from .report import format_finding
from .runtime import Scope, close_scope, current_scope, open_scope, settings

Limit = int | float | Mapping[str, float]
F = TypeVar("F", bound=Callable[..., Any])

_SEVERITY_RANK = {"info": 0, "warning": 1, "error": 2, "critical": 3}


class QueryBudgetError(AssertionError):
    """Raised when an inline budget is exceeded at error level.

    Subclasses ``AssertionError`` so pytest and unittest report it as a test failure.
    """

    def __init__(self, message: str, findings: list[dict[str, Any]], query_count: int) -> None:
        super().__init__(message)
        self.findings = findings
        self.query_count = query_count


class QueryBudgetWarning(UserWarning):
    """A warning-level budget limit was exceeded."""


def _limit(value: Limit | None) -> Any:
    if value is None or isinstance(value, (int, float)):
        return value
    allowed = {k: v for k, v in value.items() if k in ("warn", "error")}
    if not allowed or len(allowed) != len(value):
        raise ValueError("a limit is a number or a mapping with 'warn' and/or 'error'")
    return allowed


def make_budget(
    max_queries: Limit | None = None,
    max_queries_per_fingerprint: Limit | None = None,
    max_writes: Limit | None = None,
    max_query_duration_ms: Limit | None = None,
    max_total_duration_ms: Limit | None = None,
    max_n_plus_one: Limit | None = None,
    count_utility: bool | None = None,
    level: str | None = None,
) -> dict[str, Any]:
    """A budget in the shared JSON form (camelCase keys, as in querybudget.config.json)."""
    if level not in (None, "error", "warning"):
        raise ValueError("level must be 'error' or 'warning'")
    pairs = {
        "maxQueries": _limit(max_queries),
        "maxQueriesPerFingerprint": _limit(max_queries_per_fingerprint),
        "maxWrites": _limit(max_writes),
        "maxQueryDurationMs": _limit(max_query_duration_ms),
        "maxTotalDurationMs": _limit(max_total_duration_ms),
        "maxNPlusOne": _limit(max_n_plus_one),
        "countUtility": count_utility,
        "level": level,
    }
    return {k: v for k, v in pairs.items() if v is not None}


def check_scope(
    scope: Scope, budget: Mapping[str, Any], n_plus_one: Mapping[str, Any] | None = None
) -> tuple[ScopeTrace, list[dict[str, Any]]]:
    """Evaluate a finished scope against a budget (N+1 detection included)."""
    trace = scope.trace()
    config = {**settings().n_plus_one, **(n_plus_one or {})}
    patterns = detect_n_plus_one(trace, config)
    findings = evaluate_budget(trace, budget, patterns, "inline")
    if "maxNPlusOne" in budget:
        findings += [f for f in patterns if _SEVERITY_RANK[f["severity"]] >= _SEVERITY_RANK["error"]]
    # Recorded in the capture so `querybudget analyze` applies the same N+1 settings
    # and can tell a violation the test expected (and caught) from a real one.
    failed = any(_SEVERITY_RANK[f["severity"]] >= _SEVERITY_RANK["error"] for f in findings)
    scope.check = {"status": "failed" if failed else "passed", "nPlusOne": config if n_plus_one else None}
    return trace, findings


def describe_scope(trace: ScopeTrace, findings: list[dict[str, Any]], heading: str) -> str:
    """Multi-line explanation: the findings and a per-statement breakdown."""
    counts: dict[str, dict[str, Any]] = {}
    for q in trace.queries:
        site = "" if q.source is None else f"{q.source['file']}:{q.source['line']}"
        entry = counts.get(q.fingerprint)
        if entry is None:
            counts[q.fingerprint] = {"n": 1, "sql": q.statement.sql, "site": site}
        else:
            entry["n"] += 1
            if not entry["site"]:
                entry["site"] = site
    lines = [heading, ""]
    for f in findings:
        lines += ["\n".join("  " + line for line in format_finding(f).split("\n")), ""]
    lines.append(f"  Statements ({len(trace.queries)} executed):")
    for e in sorted(counts.values(), key=lambda e: -e["n"])[:15]:
        sql = e["sql"] if len(e["sql"]) <= 140 else e["sql"][:137] + "..."
        lines.append(f"    {e['n']:>4}×  {sql}{'' if not e['site'] else '  (' + e['site'] + ')'}")
    if len(counts) > 15:
        lines.append(f"    … {len(counts) - 15} more statements")
    return "\n".join(lines)


def _default_name(label: str) -> str:
    parent = current_scope()
    return label if parent is None else f"{parent.name} > {label}"


class query_budget:
    """Enforce a query budget on a block, an ``async`` block, or a function.

    >>> with query_budget(max_queries=5):
    ...     list_users()

    Raises :class:`QueryBudgetError` for error-level violations (and N+1
    patterns when ``max_n_plus_one`` is set); emits :class:`QueryBudgetWarning`
    for warning-level ones. The scope is available as ``.scope``.
    """

    def __init__(
        self,
        max_queries: Limit | None = None,
        *,
        max_queries_per_fingerprint: Limit | None = None,
        max_writes: Limit | None = None,
        max_query_duration_ms: Limit | None = None,
        max_total_duration_ms: Limit | None = None,
        max_n_plus_one: Limit | None = None,
        count_utility: bool | None = None,
        level: str | None = None,
        name: str | None = None,
        n_plus_one: Mapping[str, Any] | None = None,
        record_budget: bool = True,
    ) -> None:
        self.budget = make_budget(
            max_queries,
            max_queries_per_fingerprint,
            max_writes,
            max_query_duration_ms,
            max_total_duration_ms,
            max_n_plus_one,
            count_utility,
            level,
        )
        self.name = name
        if n_plus_one is not None:
            unknown = sorted(set(n_plus_one) - set(DEFAULT_N_PLUS_ONE))
            if unknown:
                raise ValueError(f"unknown n_plus_one setting(s) {unknown}; expected some of {sorted(DEFAULT_N_PLUS_ONE)}")
        self.n_plus_one = dict(n_plus_one) if n_plus_one is not None else None
        self._record_budget = record_budget
        self.scope: Scope | None = None
        self.findings: list[dict[str, Any]] = []

    def __enter__(self) -> query_budget:
        name = self.name or _default_name("query_budget")
        self.scope, self._token = open_scope(name, "budget", budget=self.budget if self._record_budget else None)
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        assert self.scope is not None
        close_scope(self.scope, self._token, "passed" if exc_type is None else "failed")
        if exc_type is not None:
            return  # never mask the original exception
        trace, findings = check_scope(self.scope, self.budget, self.n_plus_one)
        self.findings = findings
        errors = [f for f in findings if _SEVERITY_RANK[f["severity"]] >= _SEVERITY_RANK["error"]]
        warns = [f for f in findings if f["severity"] == "warning"]
        if errors:
            raise QueryBudgetError(
                describe_scope(trace, errors, f'Query budget exceeded in "{self.scope.name}":'), errors, len(trace.queries)
            )
        if warns:
            warnings.warn(describe_scope(trace, warns, f'Query budget warning in "{self.scope.name}":'), QueryBudgetWarning, stacklevel=2)

    async def __aenter__(self) -> query_budget:
        return self.__enter__()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.__exit__(exc_type, exc, tb)

    def __call__(self, fn: F) -> F:
        """Use as a decorator (sync or async functions)."""
        if inspect.iscoroutinefunction(fn):

            @functools.wraps(fn)
            async def async_wrapper(*args: Any, **kwargs: Any) -> Any:
                async with self._copy(fn.__qualname__):
                    return await fn(*args, **kwargs)

            return async_wrapper  # type: ignore[return-value]

        @functools.wraps(fn)
        def wrapper(*args: Any, **kwargs: Any) -> Any:
            with self._copy(fn.__qualname__):
                return fn(*args, **kwargs)

        return wrapper  # type: ignore[return-value]

    def _copy(self, default_name: str) -> query_budget:
        clone = query_budget(name=self.name or default_name, n_plus_one=self.n_plus_one, record_budget=self._record_budget)
        clone.budget = dict(self.budget)
        return clone


def assert_no_n_plus_one(threshold: int | None = None, *, name: str | None = None) -> query_budget:
    """``with assert_no_n_plus_one(): ...`` fails when the block contains an N+1 pattern."""
    overrides = None if threshold is None else {"threshold": threshold}
    return query_budget(max_n_plus_one=0, name=name or _default_name("assert_no_n_plus_one"), n_plus_one=overrides)


class track_queries:
    """Record the queries of a block without enforcing anything: ``with track_queries() as scope: ...``."""

    def __init__(self, name: str = "track_queries", kind: str = "custom") -> None:
        self.name = name
        self.kind = kind
        self.scope: Scope | None = None

    def __enter__(self) -> Scope:
        self.scope, self._token = open_scope(self.name, self.kind)  # type: ignore[arg-type]
        return self.scope

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        assert self.scope is not None
        close_scope(self.scope, self._token, "passed" if exc_type is None else "failed")

    async def __aenter__(self) -> Scope:
        return self.__enter__()

    async def __aexit__(self, exc_type: Any, exc: Any, tb: Any) -> None:
        self.__exit__(exc_type, exc, tb)
