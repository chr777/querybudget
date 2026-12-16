"""N+1 detection. Port of ``analysis/nplusone.ts``; verified by ``conformance/analysis-cases.json``."""

from __future__ import annotations

import math
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from typing import Any

from ..sql.classify import DATA_COMMANDS, WRITE_COMMANDS
from .ids import finding_id
from .ignore import is_ignored
from .trace import ScopeTrace, TraceQuery

N_PLUS_ONE_KINDS = frozenset({"n-plus-one", "repeated-write"})

DEFAULT_N_PLUS_ONE: dict[str, Any] = {
    "enabled": True,
    "threshold": 5,
    "includeWrites": True,
    "pollingMinIntervalMs": 50,
    "ignore": [],
}

_ORM_HINT = (
    "eager loading (Prisma `include`, Drizzle `with`, TypeORM `relations`, "
    "SQLAlchemy `selectinload`, Django `select_related`/`prefetch_related`)"
)


@dataclass(frozen=True, slots=True)
class _Signals:
    count: int
    distinct: int | None
    parent: TraceQuery | None
    parent_match: bool
    same_site: bool
    concurrent: bool
    polling: bool
    median_gap_ms: float | None
    rereads_after_writes: bool


def js_round(n: float, digits: int = 2) -> float:
    """``Math.round(n * 10**digits) / 10**digits`` (half up, like JavaScript)."""
    factor = 10**digits
    value = math.floor(n * factor + 0.5) / factor
    return int(value) if value == int(value) else value


def _median(values: Sequence[float]) -> float:
    s = sorted(values)
    mid = len(s) // 2
    return s[mid] if len(s) % 2 == 1 else (s[mid - 1] + s[mid]) / 2


def _coefficient_of_variation(values: Sequence[float]) -> float:
    mean = sum(values) / len(values)
    if mean == 0:
        return 0
    variance = sum((v - mean) ** 2 for v in values) / len(values)
    return math.sqrt(variance) / mean


def _end_of(q: TraceQuery) -> float:
    return q.start_ms + (q.duration_ms or 0)


def _index_of(items: Sequence[TraceQuery], target: TraceQuery) -> int:
    for i, q in enumerate(items):
        if q is target:
            return i
    return -1


def _signals(all_queries: Sequence[TraceQuery], group: Sequence[TraceQuery], config: Mapping[str, Any]) -> _Signals:
    first = group[0]
    hashes = [q.values_hash for q in group]
    distinct = len(set(hashes)) if all(h is not None for h in hashes) else None

    # The query that produced the rows being iterated: nearest earlier SELECT with another fingerprint.
    parent: TraceQuery | None = None
    for i in range(_index_of(all_queries, first) - 1, -1, -1):
        q = all_queries[i]
        if q.statement.command == "SELECT" and q.fingerprint != first.fingerprint:
            parent = q
            break
    parent_rows = parent.rows if parent is not None else None
    parent_match = parent_rows is not None and parent_rows > 1 and (parent_rows == len(group) or parent_rows == distinct)

    sites = [q.source for q in group if q.source is not None]
    same_site = len(sites) > 0 and all(s["file"] == sites[0]["file"] and s["line"] == sites[0]["line"] for s in sites)

    gaps: list[float] = []
    overlaps = 0
    for i in range(1, len(group)):
        gap = group[i].start_ms - _end_of(group[i - 1])
        gaps.append(gap)
        if gap < 0:
            overlaps += 1
    concurrent = len(gaps) > 0 and overlaps >= len(gaps) / 2
    median_gap = _median(gaps) if gaps else None
    polling = distinct == 1 and len(gaps) >= 2 and min(gaps) >= config["pollingMinIntervalMs"] and _coefficient_of_variation(gaps) <= 0.5

    # Identical reads that each follow a write to a table they read are legitimate re-reads.
    rereads = False
    if distinct == 1 and first.statement.command not in WRITE_COMMANDS:
        read_tables = set(first.statement.tables)
        separated = 0
        group_index = 1
        saw_write = False
        i = _index_of(all_queries, first) + 1
        while i < len(all_queries) and group_index < len(group):
            q = all_queries[i]
            if q is group[group_index]:
                if saw_write:
                    separated += 1
                saw_write = False
                group_index += 1
            elif any(t in read_tables for t in q.statement.write_tables):
                saw_write = True
            i += 1
        rereads = separated == len(group) - 1

    return _Signals(len(group), distinct, parent, parent_match, same_site, concurrent, polling, median_gap, rereads)


def _downgrade(s: str) -> str:
    return "error" if s == "critical" else "warning" if s == "error" else "info"


def _describe(kind: str, sig: _Signals, group: Sequence[TraceQuery]) -> tuple[str, str, str]:
    st = group[0].statement
    table = st.tables[0] if st.tables else "related"
    site = next((q.source for q in group if q.source is not None), None)
    where = "" if site is None else f" from {site['file']}:{site['line']}"
    values = "" if sig.distinct is None else f" with {sig.distinct} different value set{'' if sig.distinct == 1 else 's'}"
    parent_rows = sig.parent.rows if sig.parent is not None and sig.parent.rows is not None else 0

    if kind == "polling":
        return (
            "Repeated query at a regular interval (polling)",
            f"The same statement ran {sig.count} times with identical values, about every "
            f"{js_round(sig.median_gap_ms or 0)} ms{where}. This looks like intentional polling.",
            "If this is expected, add an ignore rule for this fingerprint; otherwise consider LISTEN/NOTIFY or a longer interval.",
        )
    if kind == "repeated-query":
        return (
            "Identical query repeated",
            f"The same statement ran {sig.count} times with identical values{where}, with no intervening writes to the "
            "tables it reads. Every execution after the first returned data the application already had.",
            "Hoist the query out of the loop, or cache/memoise the result for the duration of the request.",
        )
    if kind == "repeated-write":
        per_row = f", once per row returned by the preceding query ({parent_rows} rows)" if sig.parent_match else ""
        remediation = (
            "Insert all rows in one statement: a multi-row VALUES list, INSERT … SELECT FROM unnest($1::type[], …), or COPY."
            if st.command == "INSERT"
            else f"Apply the change to all rows at once, e.g. {st.command} … WHERE id = ANY($1), or {st.command} … FROM (VALUES …)."
        )
        return (
            f"N+1 writes on {table}",
            f"A {st.command} on {table} ran {sig.count} times{values}{where}{per_row}. Each row costs a separate round trip.",
            remediation,
        )
    pattern = f", once per row returned by the preceding query (it returned {parent_rows} rows)" if sig.parent_match else ""
    fanout = " The executions overlapped (concurrent fan-out), which also multiplies connection usage." if sig.concurrent else ""
    batched = " Each execution is already a batch, so batches themselves are being issued in a loop." if st.batch else ""
    remediation = (
        "Merge the batches into a single query (collect all keys first), or raise the batch size."
        if st.batch
        else f"Load the {table} rows in one query: use {_ORM_HINT}, or batch the lookups with `WHERE … = ANY($1)` / a DataLoader."
    )
    return (
        f"N+1 query on {table}",
        f"`{st.sql}` ran {sig.count} times{values}{pattern}{where}.{fanout}{batched} This is the N+1 pattern: "
        "one round trip per item instead of one query for the whole set.",
        remediation,
    )


def detect_n_plus_one(
    trace: ScopeTrace, config: Mapping[str, Any] | None = None, skip: frozenset[str] | set[str] = frozenset()
) -> list[dict[str, Any]]:
    """Detect N+1 and related repeated-query patterns in one scope. Pure and deterministic."""
    cfg = {**DEFAULT_N_PLUS_ONE, **(config or {})}
    if not cfg["enabled"]:
        return []
    data = [
        q
        for q in trace.queries
        if q.statement.command in DATA_COMMANDS and "ignore" not in q.directives and "ignore:n-plus-one" not in q.directives
    ]
    groups: dict[str, list[TraceQuery]] = {}
    for q in data:
        groups.setdefault(q.fingerprint, []).append(q)

    findings: list[dict[str, Any]] = []
    threshold = cfg["threshold"]
    for fp, group in groups.items():
        if len(group) < threshold or fp in skip:
            continue
        st = group[0].statement
        is_write = st.command in WRITE_COMMANDS
        if is_write and not cfg["includeWrites"]:
            continue
        if any(is_ignored(rule, fp, st.sql, trace.ref) for rule in cfg["ignore"]):
            continue

        sig = _signals(data, group, cfg)
        if sig.rereads_after_writes:
            continue

        identical = sig.distinct == 1
        if sig.polling:
            kind = "polling"
        elif identical:
            kind = "repeated-query"
        else:
            kind = "repeated-write" if is_write else "n-plus-one"

        if kind == "polling":
            severity = "info"
        elif kind == "repeated-query":
            severity = "warning"
        else:
            critical = sig.count >= 4 * threshold or (sig.parent_match and sig.count >= 2 * threshold)
            severity = "critical" if critical else "error"
            if st.batch:
                severity = _downgrade(severity)
        if trace.concurrent and severity != "info":
            severity = "warning"

        confidence = "low" if sig.distinct is None else "high" if sig.parent_match or sig.same_site else "medium"
        title, message, remediation = _describe(kind, sig, group)
        total = sum(q.duration_ms or 0 for q in group)
        note = " Note: this scope overlapped other tests, so its queries may include theirs." if trace.concurrent else ""
        findings.append(
            {
                "id": finding_id(kind, trace.ref.key, fp),
                "kind": kind,
                "severity": severity,
                "title": title,
                "message": message + note,
                "remediation": remediation,
                "scope": trace.ref.to_json(),
                "fingerprint": fp,
                "sql": st.sql,
                "executions": sig.count,
                "impact": {"avoidableQueries": sig.count - 1, "totalDurationMs": js_round(total)},
                "source": next((q.source for q in group if q.source is not None), None),
                "data": {
                    "confidence": confidence,
                    "distinctValues": sig.distinct,
                    "parentFingerprint": sig.parent.fingerprint if sig.parent is not None else None,
                    "parentRows": sig.parent.rows if sig.parent is not None else None,
                    "parentMatch": sig.parent_match,
                    "sameCallSite": sig.same_site,
                    "concurrent": sig.concurrent,
                    "medianGapMs": None if sig.median_gap_ms is None else js_round(sig.median_gap_ms),
                    "threshold": threshold,
                },
            }
        )
    return findings
