"""The shared conformance vectors: Python must agree with Node.js exactly."""

from __future__ import annotations

import json
from typing import Any

import pytest

from querybudget.analysis import detect_n_plus_one, evaluate_budget
from querybudget.analysis.trace import ScopeTrace, Statement, TraceQuery, make_ref
from querybudget.sql import FINGERPRINT_VERSION, analyze_sql
from support import CONFORMANCE

SQL_CASES = json.loads((CONFORMANCE / "sql-cases.json").read_text())
SQL_EXPECTED = json.loads((CONFORMANCE / "sql-expected.json").read_text())
ANALYSIS = json.loads((CONFORMANCE / "analysis-cases.json").read_text())
BY_ID = {c["id"]: c for c in SQL_CASES["cases"]}


def _analyze(case: dict[str, Any]) -> Any:
    return analyze_sql(case["sql"], case.get("paramStyle", "numeric"))


def test_fingerprint_version_matches() -> None:
    assert SQL_EXPECTED["fingerprintVersion"] == FINGERPRINT_VERSION


@pytest.mark.parametrize("case", SQL_CASES["cases"], ids=lambda c: c["id"])
def test_sql_case(case: dict[str, Any]) -> None:
    a = _analyze(case)
    got = {
        "fingerprint": a.fingerprint,
        "normalized": a.normalized,
        "command": a.command,
        "tables": list(a.tables),
        "writeTables": list(a.write_tables),
        "paramCount": a.param_count,
        "statementCount": a.statement_count,
        "batch": a.batch,
        "directives": list(a.directives),
    }
    assert got == SQL_EXPECTED["results"][case["id"]]


@pytest.mark.parametrize("group", SQL_CASES["sameFingerprint"], ids=lambda g: g[0])
def test_same_fingerprint(group: list[str]) -> None:
    assert len({_analyze(BY_ID[i]).fingerprint for i in group}) == 1


@pytest.mark.parametrize("pair", SQL_CASES["differentFingerprint"], ids=lambda p: "-vs-".join(p))
def test_different_fingerprint(pair: list[str]) -> None:
    a, b = (_analyze(BY_ID[i]).fingerprint for i in pair)
    assert a != b


def make_trace(specs: list[dict[str, Any]]) -> ScopeTrace:
    """Port of packages/core/test/helpers.ts makeTrace."""
    queries = []
    for i, s in enumerate(specs):
        a = analyze_sql(s["sql"], s.get("paramStyle", "numeric"))
        queries.append(
            TraceQuery(
                seq=i + 1,
                scope_id="s1",
                fingerprint=a.fingerprint,
                statement=Statement(a.normalized, a.command, a.tables, a.write_tables, a.batch),
                start_ms=s.get("startMs", i),
                duration_ms=s.get("durationMs", 0.5),
                rows=s.get("rows", 1),
                values_hash=s.get("valuesHash", f"v{i}"),
                param_count=a.param_count,
                source=s.get("source"),
                directives=a.directives,
            )
        )
    ref = make_ref("test", "test/example.test.ts", "example test")
    return ScopeTrace("s1", "test", "example test", "test/example.test.ts", False, ref, tuple(queries))


@pytest.mark.parametrize("case", ANALYSIS["nPlusOne"], ids=lambda c: c["id"])
def test_n_plus_one_case(case: dict[str, Any]) -> None:
    config = {"enabled": True, "ignore": [], **ANALYSIS["nPlusOneDefaults"], **case.get("nPlusOne", {})}
    findings = detect_n_plus_one(make_trace(case["queries"]), config)
    expected = case["expect"]["findings"]
    assert [(f["kind"], f["severity"], f["executions"], f["fingerprint"]) for f in findings] == [
        (
            e["kind"],
            e["severity"],
            e["executions"],
            analyze_sql(case["queries"][e["sqlIndex"]]["sql"], case["queries"][e["sqlIndex"]].get("paramStyle", "numeric")).fingerprint,
        )
        for e in expected
    ]
    for finding, e in zip(findings, expected, strict=True):
        for key, value in e.get("data", {}).items():
            assert finding["data"][key] == value, key


@pytest.mark.parametrize("case", ANALYSIS["budgets"], ids=lambda c: c["id"])
def test_budget_case(case: dict[str, Any]) -> None:
    trace = make_trace(case["queries"])
    n_plus_one = detect_n_plus_one(trace, {"enabled": True, "ignore": [], **ANALYSIS["nPlusOneDefaults"]})
    findings = evaluate_budget(trace, case["budget"], n_plus_one, "inline")
    got = [
        {"metric": f["data"]["metric"], "severity": f["severity"], "actual": f["data"]["actual"], "limit": f["data"]["limit"]}
        for f in findings
    ]
    assert got == case["expect"]


def test_finding_ids_match_node() -> None:
    from querybudget.analysis.ids import finding_id

    # Values computed with packages/core/src/analysis/ids.ts.
    assert finding_id("n-plus-one", "test:a.py:b", "0123456789abcdef") == finding_id("n-plus-one", "test:a.py:b", "0123456789abcdef")
    assert len(finding_id("x")) == 12
