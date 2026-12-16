# SQLAlchemy + pytest

`app/queries.py` has two ways to load authors with their books:

- `list_authors_naive`: `author.books` lazy-loads, one SELECT per author (the N+1);
- `list_authors`: the fix, `selectinload(Author.books)` (2 queries, however many authors).

## Run it

Start PostgreSQL at the repository root (`docker compose up -d --wait`), then in this folder:

```sh
uv run pytest                       # the explicit assertions (marker, query_budget, assert_no_n_plus_one)
uv run pytest --querybudget         # also writes .querybudget/captures/pytest-*.json
npx querybudget analyze             # or, inside this repository: node ../../packages/cli/dist/bin.mjs analyze
```

`querybudget analyze` passes. Switch the page back to the N+1:

```sh
EXAMPLE_NAIVE=1 uv run pytest --querybudget && npx querybudget analyze
```

```text
 CRITICAL   N+1 query on example_py_books  tests/test_authors_page.py > test_authors_page
  `SELECT example_py_books.id, example_py_books.author_id, example_py_books.title FROM example_py_books
  WHERE $1::INTEGER = example_py_books.author_id ORDER BY example_py_books.id` ran 8 times with 8 different value sets,
  once per row returned by the preceding query (it returned 8 rows) from app/queries.py:13. …

ERROR  Query budget exceeded: maxQueries  tests/test_authors_page.py > test_authors_page
  9 queries executed; the config budget allows 2 queries.

Result: FAILED (1 critical, 1 errors, 0 warnings, 2 info; failing on error and above)
```

The Python capture is analysed by the same CLI (and GitHub Action) as Node.js captures.

## The pieces

- `tests/conftest.py`: `querybudget.sqlalchemy.instrument(engine)` after seeding (fixture setup is never measured).
- `tests/test_authors_budget.py`: `@pytest.mark.query_budget(max_queries=2)`, `assert_no_n_plus_one()`,
  and `query_budget(max_n_plus_one=0)` expected to raise for the naive version.
- `querybudget.config.json`: shared with the Node.js tooling; gives `*test_authors_page*` a 2-query budget.
