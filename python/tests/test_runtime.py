from __future__ import annotations

import asyncio
import json
import threading
import warnings
from pathlib import Path

import pytest

import querybudget.runtime as runtime
from querybudget import (
    QueryBudgetError,
    QueryBudgetWarning,
    assert_no_n_plus_one,
    configure,
    current_scope,
    flush_capture,
    ignore_queries,
    query_budget,
    record_query,
    track_queries,
)
from querybudget.config import ConfigError, Settings, load_settings


def q(sql: str, *params: object, rows: int = 1) -> None:
    record_query(sql, integration="test", params=list(params), rows=rows, param_style="pyformat")


def n_plus_one(n: int = 6) -> None:
    q("SELECT * FROM posts LIMIT %s", 10, rows=n)
    for i in range(n):
        q("SELECT * FROM users WHERE id = %s", i)


def test_nothing_is_recorded_outside_a_scope() -> None:
    q("SELECT 1")
    assert current_scope() is None


def test_track_queries_and_nesting() -> None:
    with track_queries("outer") as outer:
        q("SELECT 1")
        with track_queries("inner") as inner:
            q("SELECT 2")
            q("SELECT 3")
    assert inner.count == 2
    assert outer.count == 3
    assert [c.name for c in outer.children] == ["inner"]
    assert inner.parent is outer and inner.ended and outer.ended


def test_scopes_follow_asyncio_tasks() -> None:
    async def work(name: str, n: int) -> int:
        with track_queries(name) as scope:
            for _ in range(n):
                await asyncio.sleep(0)
                q("SELECT %s", name)
        return scope.count

    async def main() -> list[int]:
        return list(await asyncio.gather(*(work(f"t{i}", i + 1) for i in range(5))))

    assert asyncio.run(main()) == [1, 2, 3, 4, 5]


def test_ambient_test_scope_receives_queries_from_other_threads() -> None:
    scope = runtime.begin_test_scope("threaded", "tests/x.py")
    worker = threading.Thread(target=lambda: q("SELECT 1"))
    worker.start()
    worker.join()
    runtime.end_test_scope(scope, "passed")
    assert scope.count == 1
    assert scope.concurrent is False


def test_overlapping_test_scopes_are_flagged_concurrent() -> None:
    a = runtime.begin_test_scope("a", None)
    b = runtime.begin_test_scope("b", None)
    runtime.end_test_scope(b)
    runtime.end_test_scope(a)
    assert a.concurrent and b.concurrent


def test_ignore_queries() -> None:
    with track_queries() as scope:
        q("SELECT 1")
        with ignore_queries():
            q("SELECT 2")
    assert scope.count == 1


def test_query_budget_passes_and_fails_with_explanation() -> None:
    with query_budget(max_queries=3) as budget:
        q("SELECT 1")
    assert budget.findings == []

    with pytest.raises(QueryBudgetError) as info, query_budget(max_queries=3, name="list posts"):
        n_plus_one()
    message = str(info.value)
    assert 'Query budget exceeded in "list posts"' in message
    assert "7 queries executed; the inline budget allows 3 queries." in message
    assert "SELECT * FROM users WHERE id = $1" in message
    assert info.value.query_count == 7
    assert isinstance(info.value, AssertionError)


def test_n_plus_one_budget_reports_the_pattern_and_source() -> None:
    with pytest.raises(QueryBudgetError) as info, assert_no_n_plus_one():
        n_plus_one()
    kinds = [f["kind"] for f in info.value.findings]
    assert kinds == ["budget", "n-plus-one"]
    n1 = info.value.findings[1]
    assert n1["title"] == "N+1 query on users"
    assert n1["data"]["parentMatch"] is True
    assert n1["source"]["file"] == "tests/test_runtime.py"
    assert n1["source"]["function"] == "q"


def test_threshold_override_and_batch_is_fine() -> None:
    with assert_no_n_plus_one():
        q("SELECT * FROM users WHERE id = ANY(%s)", [1, 2, 3])
    with assert_no_n_plus_one(threshold=10):
        n_plus_one(6)


def test_warning_level_limits_warn() -> None:
    with warnings.catch_warnings(record=True) as caught:
        warnings.simplefilter("always")
        with query_budget(max_queries={"warn": 1, "error": 10}):
            q("SELECT 1")
            q("SELECT 2")
    assert [w.category for w in caught] == [QueryBudgetWarning]


def test_original_exception_is_never_masked() -> None:
    with pytest.raises(ZeroDivisionError), query_budget(max_queries=0):
        q("SELECT 1")
        1 / 0  # noqa: B018


def test_decorator_sync_and_async() -> None:
    @query_budget(max_queries=1)
    def ok() -> str:
        q("SELECT 1")
        return "done"

    @query_budget(max_queries=1)
    async def too_many() -> None:
        q("SELECT 1")
        q("SELECT 2")

    assert ok() == "done"
    with pytest.raises(QueryBudgetError, match="too_many"):
        asyncio.run(too_many())


def test_utility_statements_are_not_counted() -> None:
    with query_budget(max_queries=1):
        q("BEGIN")
        q("SELECT 1")
        q("COMMIT")


def test_capture_file_contains_no_values(tmp_path: Path) -> None:
    configure(Settings(), capture=True, directory=str(tmp_path))
    secret = "alice@example.com"
    with track_queries("signup", kind="test"):
        q("SELECT * FROM users WHERE email = %s", secret)
        q("SELECT * FROM users WHERE email = 'bob@example.com'")
    path = flush_capture("python-test")
    assert path == tmp_path / "captures" / "python-test.json"
    text = path.read_text()
    assert secret not in text and "bob@example.com" not in text
    capture = json.loads(text)
    assert capture["format"] == "querybudget/capture" and capture["version"] == 1
    assert capture["tool"]["language"] == "python"
    assert capture["settings"] == {"sql": "normalized", "params": "hashed", "fingerprintVersion": 1}
    first = capture["queries"][0]
    assert set(first) == {
        "seq",
        "scope",
        "fingerprint",
        "startMs",
        "durationMs",
        "rows",
        "params",
        "error",
        "source",
        "connection",
        "integration",
    }
    assert first["params"]["count"] == 1 and first["params"]["types"] == ["string"]
    statements = capture["statements"]
    assert [s["sql"] for s in statements.values()] == ["SELECT * FROM users WHERE email = $1"]
    assert capture["scopes"][0]["startedAt"].endswith("Z")
    assert flush_capture() is None  # nothing left


def test_value_hashes_distinguish_values_within_a_process() -> None:
    with track_queries() as scope:
        q("SELECT * FROM t WHERE a = %s", 1)
        q("SELECT * FROM t WHERE a = %s", 1)
        q("SELECT * FROM t WHERE a = %s", 2)
        q("SELECT * FROM t WHERE a = %s", True)
    hashes = [x.params["valuesHash"] for x in scope.queries]
    assert hashes[0] == hashes[1] != hashes[2]
    assert hashes[3] not in hashes[:3]


def test_params_none_and_raw_sql_settings(tmp_path: Path) -> None:
    settings = Settings()
    settings.capture.params = "none"
    settings.capture.sql = "raw"
    configure(settings, capture=True, directory=str(tmp_path))
    with track_queries("raw", kind="test"):
        q("SELECT %s", 42)
    capture = json.loads(flush_capture("raw").read_text())  # type: ignore[union-attr]
    assert capture["queries"][0]["params"] == {"count": 1}
    assert capture["queries"][0]["rawSql"] == "SELECT %s"


def test_errors_keep_only_sqlstate_by_default() -> None:
    class Boom(Exception):
        sqlstate = "23505"

    with track_queries() as scope:
        record_query(
            "INSERT INTO t VALUES (%s)", integration="test", params=[1], error=Boom("duplicate key value (id)=(1)"), param_style="pyformat"
        )
    assert scope.queries[0].error == {"code": "23505"}


def test_scope_cap_counts_dropped_queries() -> None:
    settings = Settings()
    settings.capture.max_queries_per_scope = 2
    configure(settings)
    with track_queries() as scope:
        for _ in range(5):
            q("SELECT 1")
    assert len(scope.queries) == 2 and scope.dropped == 3 and scope.query_count == 5


def test_config_file_and_environment(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    (tmp_path / ".git").mkdir()
    (tmp_path / "querybudget.config.json").write_text(json.dumps({"capture": {"directory": "qb"}, "nPlusOne": {"threshold": 3}}))
    nested = tmp_path / "pkg" / "sub"
    nested.mkdir(parents=True)
    monkeypatch.chdir(nested)
    settings = load_settings()
    assert settings.capture.directory == "qb" and settings.n_plus_one["threshold"] == 3

    monkeypatch.setenv("QUERYBUDGET_CAPTURE", "1")
    monkeypatch.setenv("QUERYBUDGET_DIR", "/tmp/elsewhere")
    resolved = configure()
    assert resolved.capture.enabled and resolved.capture.directory == "/tmp/elsewhere"

    (tmp_path / "querybudget.config.json").write_text(json.dumps({"nPlusOne": {"threshold": 1}}))
    with pytest.raises(ConfigError, match=r"nPlusOne\.threshold"):
        load_settings()


def test_inline_checks_record_their_status_and_overrides() -> None:
    from querybudget import QueryBudgetError, query_budget, record_query, track_queries

    def n_plus_one() -> None:
        record_query("SELECT * FROM posts LIMIT %s", integration="t", params=[8], rows=8, param_style="pyformat")
        for i in range(8):
            record_query("SELECT * FROM users WHERE id = %s", integration="t", params=[i], param_style="pyformat")

    with track_queries("t", kind="test"):
        with pytest.raises(QueryBudgetError), query_budget(max_n_plus_one=0, name="caught") as failing:
            n_plus_one()
        with query_budget(50, name="loose", n_plus_one={"threshold": 20}) as loose:
            n_plus_one()
    assert failing.scope is not None and failing.scope.to_record()["check"] == {"status": "failed", "nPlusOne": None}
    assert loose.scope is not None
    check = loose.scope.to_record()["check"]
    assert check["status"] == "passed"
    assert check["nPlusOne"]["threshold"] == 20
    assert set(check["nPlusOne"]) == {"enabled", "threshold", "includeWrites", "pollingMinIntervalMs", "ignore"}


def test_unknown_n_plus_one_settings_are_rejected() -> None:
    from querybudget import query_budget

    with pytest.raises(ValueError, match="include_writes"):
        query_budget(5, n_plus_one={"include_writes": False})


def test_call_sites_are_relative_and_registration_is_exact(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    from querybudget import runtime

    app = tmp_path / "app"
    app.mkdir()
    monkeypatch.chdir(app)
    assert runtime._relative_file(str(tmp_path / "shared" / "db.py"), str(app)) == "../shared/db.py"
    assert runtime._relative_file(str(app / "pkg" / "x.py"), str(app)) == "pkg/x.py"

    wrapper = app / "wrapper.py"
    wrapper.write_text("")
    runtime.register_internal_path(wrapper)
    try:
        assert runtime._is_internal(str(wrapper.resolve()))
        assert not runtime._is_internal(str((app / "users.py").resolve()))
    finally:
        runtime._INTERNAL_FILES.discard(str(wrapper.resolve()))
