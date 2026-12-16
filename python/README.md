# querybudget (Python)

Catch PostgreSQL N+1 queries and enforce query budgets in Python tests.
Part of [QueryBudget](https://github.com/chr777/querybudget): captures written
by this package use the same format as the Node.js tools, so the
`querybudget` CLI and the GitHub Action analyse them unchanged.

```python
from querybudget import query_budget


def test_book_list(client):
    with query_budget(max_queries=5, max_n_plus_one=0):
        client.get("/books/")
```

```python
import pytest


@pytest.mark.query_budget(max_queries=3)
def test_author_page(client):
    client.get("/authors/1/")
```

| Integration | How |
| --- | --- |
| Django 4.2+ (tested with 5.2 and 6.1 on psycopg 3) | add `"querybudget.django"` to `INSTALLED_APPS` |
| SQLAlchemy 2 (sync and async engines) | `querybudget.sqlalchemy.instrument(engine)` |
| psycopg 3 (sync and async) | `querybudget.psycopg.instrument(connection)` |
| pytest | automatic; `pytest --querybudget` writes captures |

No runtime dependencies. Python 3.11+.

Not on PyPI yet: install the wheel from the
[GitHub release](https://github.com/chr777/querybudget/releases), e.g.
`pip install "querybudget[sqlalchemy] @ https://github.com/chr777/querybudget/releases/download/v0.1.0/querybudget-0.1.0-py3-none-any.whl"`.

Bound parameter values are never written to disk: captures contain normalized
SQL, parameter counts and types, and a keyed hash (random per-process key,
never persisted) used only to tell "same values" from "different values".

Full documentation: [docs/python.md](https://github.com/chr777/querybudget/blob/main/docs/python.md).
