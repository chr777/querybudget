# Python

The `querybudget` package (Python 3.11 to 3.14, no runtime dependencies) records the SQL your tests run and enforces budgets inside tests. It writes capture files in the same format as the Node.js packages, so the `querybudget` CLI and the GitHub Action analyze Python and Node.js projects the same way.

## Install

The package is not on PyPI yet. Install it from the GitHub release, with extras for the integrations you use:

```sh
pip install "querybudget[sqlalchemy] @ https://github.com/chr777/querybudget/releases/download/v0.1.0/querybudget-0.1.0-py3-none-any.whl"
uv add "querybudget[django] @ https://github.com/chr777/querybudget/releases/download/v0.1.0/querybudget-0.1.0-py3-none-any.whl"
# or from Git:
pip install "querybudget @ git+https://github.com/chr777/querybudget@v0.1.0#subdirectory=python"
```

The extras are `psycopg`, `sqlalchemy` and `django`. The pytest plugin registers itself through the `pytest11` entry point.

## Integrations

All of them are tested against PostgreSQL 18 in CI, on Python 3.11 to 3.14.

### psycopg 3

```python
import psycopg
import querybudget.psycopg

conn = psycopg.connect(DATABASE_URL)
querybudget.psycopg.instrument(conn)      # returns conn; works for AsyncConnection too
```

The integration installs cursor subclasses on that connection, covering client-side, server-side and async cursors, `execute` and `executemany`, and `sql.Composable` statements. It records row counts and SQLSTATEs. `querybudget.psycopg.uninstall(conn)` removes them, and calling `instrument` again does nothing.

### SQLAlchemy 2

```python
import querybudget.sqlalchemy

engine = create_engine(URL)               # or create_async_engine(...)
uninstall = querybudget.sqlalchemy.instrument(engine)
```

It uses engine events (`before_cursor_execute`, `after_cursor_execute`, `handle_error`), so it covers ORM and Core queries, lazy loads included, on sync and async engines. The integration is tested with psycopg 3. Other DBAPI drivers go through the same events but are untested.

### Django

```python
INSTALLED_APPS = [..., "querybudget.django"]
MIDDLEWARE = [..., "querybudget.django.middleware.QueryBudgetMiddleware"]   # optional: request scopes

QUERYBUDGET = {
    "request_budget": {"max_queries": 20, "max_n_plus_one": 0},
    "on_violation": "log",   # "raise" makes violations fail tests that go through the test client; or "ignore"
}
```

The app installs an execute wrapper on every database connection, including connections created later on other threads. The middleware opens one scope per request, works with sync and async views, and names it after the resolved URL pattern, for example `GET books/<int:pk>/`. It never uses the raw path with its ids, nor the query string. Violations are logged through the `querybudget` logger.

It is tested with Django 5.2 and 6.1 on psycopg 3, using pytest-django.

### pytest

The plugin is active as soon as the package is installed.

```python
import pytest

@pytest.mark.query_budget(max_queries=5)                    # positional max_queries also works: query_budget(5)
def test_dashboard(client):
    client.get("/dashboard/")

@pytest.mark.query_budget(max_n_plus_one=0, max_writes=2)
def test_checkout(client): ...
```

- `pytest --querybudget` writes `.querybudget/captures/pytest-<worker>-<pid>.json`, one file per session or xdist worker. Without `querybudget capture`, files from earlier pytest runs are removed at session start. `--querybudget-dir DIR` changes the directory.
- A scope is opened only for the **test call**: fixture setup and teardown are never measured. Scopes are named from the node id (`tests/test_x.py > TestClass > test_y`) and record the outcome.
- When the marker's budget is exceeded, the test fails with `QueryBudgetError`, whether capture is on or not.

## Inline checks

```python
from querybudget import query_budget, assert_no_n_plus_one, track_queries, ignore_queries, QueryBudgetError

def test_authors(session):
    with assert_no_n_plus_one():                            # or assert_no_n_plus_one(threshold=3)
        list_authors(session)

    with query_budget(max_queries=2, max_queries_per_fingerprint=1) as check:
        list_authors(session)
    print(check.scope.count, check.findings)

    with track_queries("seed") as scope:                    # record only
        ...
    with ignore_queries():                                  # not recorded at all
        seed(session)

@query_budget(10)                                           # as a decorator, sync or async
def build_report(): ...

async def handler():
    async with query_budget(max_queries=3):
        await load()
```

`query_budget` accepts the same limits as the configuration file, in snake case:

- `max_queries`, `max_queries_per_fingerprint`, `max_writes`;
- `max_query_duration_ms`, `max_total_duration_ms`, `max_n_plus_one`;
- each one either a number or `{"warn": n, "error": m}`.

It also takes `count_utility`, `level`, `name` and `n_plus_one` (overrides such as `{"threshold": 10}`). Unknown override keys raise `ValueError`.

Errors raise `QueryBudgetError`, a subclass of `AssertionError` with `.findings` and `.query_count`. Warnings emit `QueryBudgetWarning`. If the block itself raises, its exception is never masked.

Checks record their result in the capture. A violation that the test catches, for example `with pytest.raises(QueryBudgetError), query_budget(...)`, is reported as info by `querybudget analyze` and doesn't fail CI.

## Analyzing

The CLI is a Node.js program. Use it with `npx`, or let the GitHub Action do it (nothing to install):

```sh
pytest --querybudget
npx querybudget analyze            # with @querybudget/cli installed from the release
```

Or let the CLI run pytest for you: `npx querybudget capture -- pytest`.

## Configuration

The package reads the `capture` and `nPlusOne` sections of `querybudget.config.json`, from the working directory up to the repository root. See [configuration.md](configuration.md). `configure()` sets options in code, and the environment variables `QUERYBUDGET_CAPTURE`, `QUERYBUDGET_DIR` and `QUERYBUDGET_RUN_ID` are honored.

## Wrappers and call sites

Call sites skip the package itself, the standard library and `site-packages`. Register your own database helpers so that findings point at their callers:

```python
from querybudget import register_internal_path
register_internal_path(__file__)          # this file only; pass a directory to skip everything below it
```

## Low-level API

To integrate another driver, use `begin_query(sql, param_style=...)` with `end_query(handle, integration=..., params=..., rows=..., error=...)`, or `record_query(sql, integration=..., params=..., rows=..., param_style=...)`. The parameter style is `"numeric"` (`$1`) or `"pyformat"` (`%s`, `%(name)s`).
