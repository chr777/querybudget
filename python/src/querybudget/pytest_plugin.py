"""pytest plugin (registered through the ``pytest11`` entry point).

* ``pytest --querybudget`` (or ``QUERYBUDGET_CAPTURE=1``, or ``capture.enabled``
  in ``querybudget.config.json``) records every test's queries and writes
  ``.querybudget/captures/pytest-<worker>.json`` for ``querybudget analyze``
  and the GitHub Action.
* ``@pytest.mark.query_budget(max_queries=5, max_n_plus_one=0)`` enforces a
  budget on the test body, with or without capture.

Only the test body is measured: fixture setup and teardown are not.
"""

from __future__ import annotations

import os
from collections.abc import Generator
from pathlib import Path
from typing import Any

import pytest

from .budget import QueryBudgetError, check_scope, describe_scope, make_budget
from .config import ConfigError
from .runtime import (
    Scope,
    begin_test_scope,
    configure,
    end_test_scope,
    flush_capture,
    is_capture_enabled,
    register_internal_path,
    settings,
)

register_internal_path(os.path.dirname(pytest.__file__))

_STASH_SCOPES = pytest.StashKey[list[Any]]()


def pytest_addoption(parser: pytest.Parser) -> None:
    group = parser.getgroup("querybudget", "QueryBudget: query capture and budgets")
    group.addoption("--querybudget", action="store_true", default=None, help="record every test's queries to a capture file")
    group.addoption("--querybudget-dir", default=None, metavar="DIR", help="capture directory (default: capture.directory, .querybudget)")


def pytest_configure(config: pytest.Config) -> None:
    config.addinivalue_line(
        "markers",
        "query_budget(max_queries=None, *, max_queries_per_fingerprint=None, max_writes=None, "
        "max_n_plus_one=None, max_query_duration_ms=None, max_total_duration_ms=None, level=None): "
        "fail the test when its body exceeds the query budget",
    )
    try:
        configure(capture=config.getoption("querybudget"), directory=config.getoption("querybudget_dir"))
    except ConfigError as error:
        raise pytest.UsageError(f"querybudget: {error}") from None
    config.stash[_STASH_SCOPES] = []


def _scope_name(item: pytest.Item) -> tuple[str, str | None]:
    file, _, rest = item.nodeid.partition("::")
    return (rest.replace("::", " > ") or item.name), (file or None)


def _marker_budget(item: pytest.Item) -> dict[str, Any] | None:
    marker = item.get_closest_marker("query_budget")
    if marker is None:
        return None
    if len(marker.args) > 1:
        raise pytest.UsageError("@pytest.mark.query_budget takes at most one positional argument (max_queries)")
    kwargs = dict(marker.kwargs)
    if marker.args:
        kwargs["max_queries"] = marker.args[0]
    try:
        return make_budget(**kwargs)
    except TypeError as error:
        raise pytest.UsageError(f"@pytest.mark.query_budget on {item.nodeid}: {error}") from None


@pytest.hookimpl(wrapper=True)
def pytest_runtest_call(item: pytest.Item) -> Generator[None, Any, Any]:
    budget = _marker_budget(item)
    if budget is None and not is_capture_enabled():
        return (yield)
    name, file = _scope_name(item)
    scope = begin_test_scope(name, file)
    scope.budget = budget
    item.config.stash[_STASH_SCOPES].append(scope)
    try:
        result = yield
    except pytest.skip.Exception:
        end_test_scope(scope, "skipped")
        raise
    except BaseException:
        end_test_scope(scope, "failed")
        raise
    end_test_scope(scope, "passed")
    if budget is not None:
        _enforce(scope, budget)
    return result


def _enforce(scope: Scope, budget: dict[str, Any]) -> None:
    trace, findings = check_scope(scope, budget)
    errors = [f for f in findings if f["severity"] in ("error", "critical")]
    if errors:
        scope.outcome = "failed"
        raise QueryBudgetError(describe_scope(trace, errors, f'Query budget exceeded in "{scope.name}":'), errors, len(trace.queries))


def pytest_sessionstart(session: pytest.Session) -> None:
    # `querybudget capture` empties the capture directory before the run (and sets
    # QUERYBUDGET_RUN_ID). Without it, remove this plugin's files from earlier runs
    # so they are not analysed twice. Only the controller does this, never xdist workers.
    if not is_capture_enabled() or hasattr(session.config, "workerinput") or os.environ.get("QUERYBUDGET_RUN_ID"):
        return
    for stale in (Path(settings().capture.directory) / "captures").glob("pytest-*.json"):
        stale.unlink(missing_ok=True)


def pytest_sessionfinish(session: pytest.Session) -> None:
    if not is_capture_enabled():
        return
    worker = getattr(session.config, "workerinput", {}).get("workerid", "main")
    path = flush_capture(f"pytest-{worker}-{os.getpid()}")
    if path is not None:
        session.config.stash[_STASH_SCOPES].append(path)  # type: ignore[arg-type]


def pytest_terminal_summary(terminalreporter: Any, config: pytest.Config) -> None:
    if not is_capture_enabled() or hasattr(config, "workerinput"):
        return
    entries = config.stash.get(_STASH_SCOPES, [])
    scopes = [e for e in entries if isinstance(e, Scope)]
    files = [e for e in entries if not isinstance(e, Scope)]
    queries = sum(s.count for s in scopes)
    target = files[0] if files else "(see worker output)"
    terminalreporter.write_sep("-", "querybudget")
    terminalreporter.write_line(f"captured {queries} queries in {len(scopes)} tests -> {target}")
    if queries == 0:
        terminalreporter.write_line(
            "no queries were recorded: instrument your connection (querybudget.psycopg / .sqlalchemy) "
            "or add 'querybudget.django' to INSTALLED_APPS"
        )
