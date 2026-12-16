"""Budget evaluation. Port of ``analysis/budget.ts``; verified by ``conformance/analysis-cases.json``."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from typing import Any

from ..sql.classify import WRITE_COMMANDS
from .ids import finding_id
from .nplusone import N_PLUS_ONE_KINDS, js_round
from .trace import ScopeTrace, TraceQuery, is_utility

LABELS: dict[str, str] = {
    "maxQueries": "queries",
    "maxQueriesPerFingerprint": "executions of one statement",
    "maxWrites": "write statements",
    "maxQueryDurationMs": "ms for a single query",
    "maxTotalDurationMs": "ms of total database time",
    "maxNPlusOne": "N+1 patterns",
}
BUDGET_METRICS = tuple(LABELS)


def _thresholds(limit: Any, level: str | None) -> tuple[float | None, float | None]:
    if isinstance(limit, (int, float)) and not isinstance(limit, bool):
        return (limit, None) if level == "warning" else (None, limit)
    return limit.get("warn"), limit.get("error")


def counted_queries(trace: ScopeTrace, budget: Mapping[str, Any] | None = None) -> list[TraceQuery]:
    """Queries a budget counts: utility and ``querybudget:ignore budget`` statements are excluded by default."""
    count_utility = bool((budget or {}).get("countUtility", False))
    return [
        q
        for q in trace.queries
        if (count_utility or not is_utility(q.statement.command)) and "ignore" not in q.directives and "ignore:budget" not in q.directives
    ]


def _measure(metric: str, queries: Sequence[TraceQuery], n_plus_one: Sequence[Mapping[str, Any]]) -> tuple[float, str, TraceQuery | None]:
    if metric == "maxQueries":
        return len(queries), f"{len(queries)} queries executed", None
    if metric == "maxWrites":
        writes = [q for q in queries if q.statement.command in WRITE_COMMANDS]
        return len(writes), f"{len(writes)} write statements executed", None
    if metric == "maxQueriesPerFingerprint":
        counts: dict[str, list[TraceQuery]] = {}
        for q in queries:
            counts.setdefault(q.fingerprint, []).append(q)
        worst: list[TraceQuery] = []
        for lst in counts.values():
            if len(lst) > len(worst):
                worst = lst
        if not worst:
            return 0, "no queries", None
        return len(worst), f"`{worst[0].statement.sql}` executed {len(worst)} times", worst[0]
    if metric == "maxQueryDurationMs":
        slowest: TraceQuery | None = None
        for q in queries:
            if q.duration_ms is not None and (slowest is None or q.duration_ms > (slowest.duration_ms or 0)):
                slowest = q
        if slowest is None:
            return 0, "no timed queries", None
        ms = js_round(slowest.duration_ms or 0)
        return ms, f"slowest query took {ms} ms: `{slowest.statement.sql}`", slowest
    if metric == "maxTotalDurationMs":
        total = js_round(sum(q.duration_ms or 0 for q in queries))
        return total, f"{total} ms total database time", None
    found = [f for f in n_plus_one if f["kind"] in N_PLUS_ONE_KINDS]
    return len(found), f"{len(found)} N+1 pattern{'' if len(found) == 1 else 's'} detected", None


def evaluate_budget(
    trace: ScopeTrace, budget: Mapping[str, Any], n_plus_one: Sequence[Mapping[str, Any]], origin: str = "inline"
) -> list[dict[str, Any]]:
    """Evaluate a budget against a scope trace. Returns one finding per exceeded limit."""
    queries = counted_queries(trace, budget)
    findings: list[dict[str, Any]] = []
    for metric in BUDGET_METRICS:
        limit = budget.get(metric)
        if limit is None:
            continue
        warn, error = _thresholds(limit, budget.get("level"))
        actual, detail, worst = _measure(metric, queries, n_plus_one)
        if error is not None and actual > error:
            severity, allowed = "error", error
        elif warn is not None and actual > warn:
            severity, allowed = "warning", warn
        else:
            continue
        timing = metric in ("maxQueryDurationMs", "maxTotalDurationMs")
        findings.append(
            {
                "id": finding_id("budget", trace.ref.key, metric, origin),
                "kind": "budget",
                "severity": severity,
                "title": f"Query budget exceeded: {metric}",
                "message": f"{detail}; the {origin} budget allows {allowed} {LABELS[metric]}.",
                "remediation": (
                    "Inspect the slow statement with EXPLAIN; durations depend on the environment, "
                    "so prefer count-based budgets for gating."
                    if timing
                    else "Reduce the number of statements (batch, join or eager-load), or raise the budget if the new count is intended."
                ),
                "scope": trace.ref.to_json(),
                "fingerprint": worst.fingerprint if worst is not None else None,
                "sql": worst.statement.sql if worst is not None else None,
                "executions": actual if metric == "maxQueriesPerFingerprint" else None,
                "impact": None,
                "source": worst.source if worst is not None else None,
                "data": {"metric": metric, "actual": actual, "limit": allowed, "level": severity, "origin": origin},
            }
        )
    return findings
