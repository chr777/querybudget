# Examples

Each example contains an N+1 and its fix, and runs in CI (`scripts/check-examples.sh`):
the fixed code passes `querybudget analyze`, and switching the page back to the N+1
(`EXAMPLE_NAIVE=1`) makes it fail.

| Example                                              | Stack                           | Shows                                                                                                    |
| ---------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [node-pg-vitest](node-pg-vitest)                     | node-postgres, Vitest           | `instrumentPg`, Vitest matchers, `queryBudget`, config budget rules, `querybudget capture` / `analyze`   |
| [python-sqlalchemy-pytest](python-sqlalchemy-pytest) | SQLAlchemy 2, psycopg 3, pytest | `querybudget.sqlalchemy.instrument`, `@pytest.mark.query_budget`, `query_budget`, `pytest --querybudget` |

Both need PostgreSQL: `docker compose up -d --wait` at the repository root (port 54329), or set `DATABASE_URL`.
They use the packages from this repository (pnpm workspace / uv path dependency); in your own project
install them as described in the [main README](../README.md#install).
