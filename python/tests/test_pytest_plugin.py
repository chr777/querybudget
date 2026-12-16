from __future__ import annotations

import json

import pytest

TESTS = """
import pytest
from querybudget import record_query, query_budget

def q(sql, *params, rows=1):
    record_query(sql, integration="fake", params=list(params), rows=rows, param_style="pyformat")

def load_books_one_by_one():
    q("SELECT id FROM authors", rows=6)
    for i in range(6):
        q("SELECT * FROM books WHERE author_id = %s", i)

@pytest.fixture
def seeded():
    q("INSERT INTO authors (name) VALUES (%s)", "fixture data")  # setup: not measured
    return True

def test_n_plus_one(seeded):
    load_books_one_by_one()

def test_batched():
    q("SELECT id FROM authors", rows=6)
    q("SELECT * FROM books WHERE author_id = ANY(%s)", [1, 2])

@pytest.mark.query_budget(max_queries=2)
def test_marker_passes():
    q("SELECT 1")

@pytest.mark.query_budget(3)
def test_marker_fails():
    load_books_one_by_one()

@pytest.mark.query_budget(max_n_plus_one=0)
def test_marker_n_plus_one():
    load_books_one_by_one()

def test_skipped():
    q("SELECT 1")
    pytest.skip("not today")

def test_failing():
    q("SELECT 1")
    assert False

class TestGroup:
    def test_inline(self):
        with query_budget(max_queries=1):
            q("SELECT 1")
"""


def test_markers_enforce_budgets_without_capture(pytester: pytest.Pytester) -> None:
    pytester.makepyfile(test_app=TESTS)
    result = pytester.runpytest("-p", "no:cacheprovider", "-p", "no:asyncio")
    result.assert_outcomes(passed=4, failed=3, skipped=1)
    result.stdout.fnmatch_lines(['*QueryBudgetError: Query budget exceeded in "test_marker_fails"*'])
    result.stdout.fnmatch_lines(["*N+1 query on books*"])
    assert not (pytester.path / ".querybudget").exists()


def test_capture_writes_one_file_per_session(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("QUERYBUDGET_RUN_ID", "py-e2e")
    pytester.makepyfile(test_app=TESTS)
    result = pytester.runpytest("-p", "no:cacheprovider", "-p", "no:asyncio", "--querybudget")
    result.assert_outcomes(passed=4, failed=3, skipped=1)
    result.stdout.fnmatch_lines(["*captured * queries in 8 tests -> *pytest-main-*.json"])

    files = list((pytester.path / ".querybudget" / "captures").glob("pytest-main-*.json"))
    assert len(files) == 1
    capture = json.loads(files[0].read_text())
    assert capture["runId"] == "py-e2e"
    roots = {s["name"]: s for s in capture["scopes"] if s["parent"] is None}
    assert set(roots) == {
        "test_n_plus_one", "test_batched", "test_marker_passes", "test_marker_fails",
        "test_marker_n_plus_one", "test_skipped", "test_failing", "TestGroup > test_inline",
    }  # fmt: skip
    assert roots["test_n_plus_one"]["queryCount"] == 7  # the fixture's INSERT is not counted
    assert roots["test_n_plus_one"]["file"] == "test_app.py"
    assert roots["test_skipped"]["outcome"] == "skipped"
    assert roots["test_failing"]["outcome"] == "failed"
    assert roots["test_marker_fails"]["outcome"] == "failed"
    assert roots["test_marker_fails"]["budget"] == {"maxQueries": 3}
    inline = [s for s in capture["scopes"] if s["kind"] == "budget"]
    assert inline[0]["name"] == "TestGroup > test_inline > query_budget"
    assert "fixture data" not in files[0].read_text()


def test_invalid_config_is_a_usage_error(pytester: pytest.Pytester) -> None:
    (pytester.path / "querybudget.config.json").write_text(json.dumps({"capture": {"sql": "everything"}}))
    pytester.makepyfile(test_x="def test_x(): pass")
    result = pytester.runpytest("-p", "no:cacheprovider", "-p", "no:asyncio")
    assert result.ret == pytest.ExitCode.USAGE_ERROR
    result.stderr.fnmatch_lines(["*capture.sql: expected one of normalized, raw*"])


def test_a_rerun_replaces_the_previous_capture(pytester: pytest.Pytester, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("QUERYBUDGET_RUN_ID", raising=False)
    pytester.makepyfile(test_app=TESTS)
    captures = pytester.path / ".querybudget" / "captures"
    (captures).mkdir(parents=True)
    (captures / "vitest-0123456789ab.json").write_text("{}")  # another runner's file: kept
    for _ in range(2):  # separate processes: different pids, so different file names
        pytester.runpytest_subprocess("-p", "no:cacheprovider", "-p", "no:asyncio", "--querybudget")
    names = sorted(p.name for p in captures.iterdir())
    assert len(names) == 2, names
    assert names[0].startswith("pytest-main-")
    assert names[1] == "vitest-0123456789ab.json"
