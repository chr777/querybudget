# node-postgres + Vitest

`src/authors.ts` has two ways to load authors with their books:

- `listAuthorsNaive`: one query for the authors, then one per author (the N+1, 9 queries for 8 authors);
- `listAuthors`: the fix, one more query with `WHERE author_id = ANY($1)` (2 queries, however many authors).

## Run it

From the repository root: `docker compose up -d --wait`, `pnpm install`, `pnpm build`. Then, in this folder:

```sh
pnpm test                # the explicit assertions in test/authors-budget.test.ts
pnpm querybudget         # querybudget capture -- vitest run && querybudget analyze
```

`querybudget analyze` passes. Now switch the page back to the N+1:

```sh
EXAMPLE_NAIVE=1 pnpm querybudget
```

```text
 CRITICAL   N+1 query on example_books  test/authors-page.test.ts > authors page > lists every author with their books
  `SELECT id, title FROM example_books WHERE author_id = $1 ORDER BY id` ran 8 times with 8 different value sets,
  once per row returned by the preceding query (it returned 8 rows) from src/authors.ts:24. …
  at src/authors.ts:24:38
  Fix: Load the example_books rows in one query: use eager loading (…), or batch the lookups with `WHERE … = ANY($1)` / a DataLoader.

ERROR  Query budget exceeded: maxQueries  test/authors-page.test.ts > authors page > lists every author with their books
  9 queries executed; the config budget allows 2 queries.

Result: FAILED (1 critical, 1 errors, 0 warnings, 2 info; failing on error and above)
```

The test in `test/authors-page.test.ts` has no QueryBudget assertions at all: the N+1 is found
from the captured queries, and the 2-query budget comes from `querybudget.config.json`.

The two `info` findings come from `test/authors-budget.test.ts`, which runs the naive version on
purpose and expects the `QueryBudgetError`. A violation that a passing test caught, or that a
`.not` matcher expected, is reported as info and never fails `analyze`.

## The pieces

- `test/setup.ts`: `instrumentPg(pg)` records every query of every pool.
- `vitest.config.ts`: `setupFiles: ['@querybudget/vitest/setup', './test/setup.ts']`.
- `querybudget.config.json`: N+1 threshold 3, a 2-query budget for `authors page*` tests.
