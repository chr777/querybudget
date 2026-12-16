# QueryBudget

Catch PostgreSQL performance regressions in pull requests. Detect N+1 queries, enforce query budgets, and compare execution plans across Node.js and Python applications.

QueryBudget records the SQL your test suite runs (one scope per test or request), then reports **N+1 queries**, **query budget violations**, **query-count increases against a committed baseline**, and **execution plan regressions**. It does this in the terminal, as GitHub annotations, in the job summary and in a pull request comment.

> **Status: 0.1.0, early release.** The packages are **not yet on npm or PyPI**. Install them from the
> [GitHub release](https://github.com/chr777/querybudget/releases) (instructions below). The capture,
> baseline and report formats are versioned, and they may still change before 1.0.

```text
$ npx querybudget capture -- vitest run && npx querybudget analyze

 CRITICAL   N+1 query on example_books  test/authors-page.test.ts > authors page > lists every author with their books
  `SELECT id, title FROM example_books WHERE author_id = $1 ORDER BY id` ran 8 times with 8 different value sets,
  once per row returned by the preceding query (it returned 8 rows) from src/authors.ts:24. This is the N+1 pattern:
  one round trip per item instead of one query for the whole set.
  at src/authors.ts:24:38
  Fix: Load the example_books rows in one query: use eager loading (Prisma `include`, Drizzle `with`, TypeORM `relations`,
  SQLAlchemy `selectinload`, Django `select_related`/`prefetch_related`), or batch the lookups with `WHERE … = ANY($1)` / a DataLoader.
  fingerprint 2282f767c0d4b7fb · 8 executions · 7 avoidable · 6.43 ms · confidence high

ERROR  Query budget exceeded: maxQueries  test/authors-page.test.ts > authors page > lists every author with their books
  9 queries executed; the config budget allows 2 queries.
  Fix: Reduce the number of statements (batch, join or eager-load), or raise the budget if the new count is intended.

Result: FAILED (1 critical, 1 errors, 0 warnings, 2 info; failing on error and above)
```

This is real output from [`examples/node-pg-vitest`](examples/node-pg-vitest); the test has no QueryBudget assertions in it.

## How it works

```mermaid
flowchart LR
  subgraph suite["Your test suite"]
    N["Node.js<br/>pg · Prisma (adapter-pg) · Drizzle · TypeORM<br/>Vitest · Jest"]
    P["Python<br/>psycopg 3 · SQLAlchemy 2 · Django<br/>pytest"]
  end
  N -- "instrumented driver,<br/>one scope per test / request" --> C[("capture files<br/>querybudget/capture v1<br/>normalized SQL, hashed params")]
  P -- "same format" --> C
  C --> A["querybudget analyze / compare<br/>(CLI or GitHub Action)"]
  B[("baseline.json<br/>(committed)")] --> A
  C --> X["querybudget plans"]
  DB[("CI PostgreSQL 16+")] -- "EXPLAIN (GENERIC_PLAN)<br/>read-only, never ANALYZE" --> X
  X --> A
  A --> R["text · JSON · Markdown<br/>GitHub annotations · job summary · PR comment"]
```

1. **Capture.** A driver integration records each statement into the current scope: a test, a request, or an inline `queryBudget` block. Node.js uses AsyncLocalStorage and Python uses contextvars. SQL is stored **normalized**, with literals replaced by `$n`. Parameters are reduced to their count, their types and a keyed hash. The hash key is random per process and never written anywhere.
2. **Fingerprint.** SQL is tokenized by a PostgreSQL-aware lexer that handles dollar quoting, `E''` strings, nested comments and `::` casts, not by regexes. Statements that differ only in their values share a fingerprint. Node.js and Python produce **identical** fingerprints; shared conformance vectors enforce this.
3. **Analyze.** N+1 heuristics tell apart N+1 reads and writes, batch loading, legitimate repeats, polling and repeated cache misses. Budgets come from the config file or from inline checks. Counts are compared with the committed baseline. Optionally, generic plans collected from a CI database are compared too.
4. **Report.** You get human-readable text, a JSON report, Markdown, and GitHub annotations at the source line that issued the query. The exit code is 1 when the report fails and 2 when the tool could not run.

## Install

QueryBudget is not on npm or PyPI yet. Each [release](https://github.com/chr777/querybudget/releases) contains npm tarballs and a Python wheel.

**Node.js** (22.12 or newer; `.ts` config files need 22.18+). Install the packages you need together, so they resolve to each other:

```sh
V=0.1.0; R=https://github.com/chr777/querybudget/releases/download/v$V
npm install -D $R/querybudget-core-$V.tgz $R/querybudget-pg-$V.tgz $R/querybudget-cli-$V.tgz \
  $R/querybudget-vitest-$V.tgz   # or $R/querybudget-jest-$V.tgz
```

**Python** (3.11 to 3.14):

```sh
pip install "querybudget[sqlalchemy] @ https://github.com/chr777/querybudget/releases/download/v0.1.0/querybudget-0.1.0-py3-none-any.whl"
# or from source: pip install "querybudget @ git+https://github.com/chr777/querybudget@v0.1.0#subdirectory=python"
```

The CLI (`querybudget analyze` and the other commands) is a Node.js program. Python projects use it too, or they use the GitHub Action, which needs nothing installed.

Then run `npx querybudget init`. It detects your ecosystem, drivers, ORMs and test runners, writes `querybudget.config.json`, and adds the capture output to `.gitignore`.

## Quick start

### Node.js with Vitest

```ts
// vitest.config.ts
export default defineConfig({
  test: { setupFiles: ['@querybudget/vitest/setup', './test/querybudget.ts'] },
});

// test/querybudget.ts: record every query sent through node-postgres
import pg from 'pg';
import { instrumentPg } from '@querybudget/pg';
instrumentPg(pg);
```

```ts
import { queryBudget } from '@querybudget/vitest';

it('lists authors without an N+1', async () => {
  await expect(() => listAuthors(db)).toHaveNoNPlusOne();
  await expect(() => listAuthors(db)).toRespectQueryBudget({ maxQueries: 2 });
  await queryBudget({ maxQueries: 5, maxNPlusOne: 0 }, () => loadDashboard(db)); // throws QueryBudgetError
});
```

For Jest, use `setupFilesAfterEnv: ['@querybudget/jest/setup', …]` and import from `@querybudget/jest`.

Assertions are optional. `npx querybudget capture -- vitest run` records every test, and `npx querybudget analyze` checks all of them against the config.

### Python with pytest

```python
# conftest.py
import querybudget.sqlalchemy
querybudget.sqlalchemy.instrument(engine)        # or querybudget.psycopg.instrument(conn); Django: INSTALLED_APPS

# tests
from querybudget import query_budget, assert_no_n_plus_one

@pytest.mark.query_budget(max_queries=5)
def test_dashboard(client): ...

def test_authors(session):
    with assert_no_n_plus_one():
        list_authors(session)
    with query_budget(max_queries=2):
        list_authors(session)
```

`pytest --querybudget` writes capture files that the same CLI and Action analyze.

### GitHub Actions

```yaml
permissions:
  contents: read
  pull-requests: write # only for `comment: true`

jobs:
  queries:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:18
        env: { POSTGRES_PASSWORD: postgres }
        ports: ['5432:5432']
        options: --health-cmd pg_isready --health-interval 2s --health-retries 30
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24 }
      - run: npm ci
      - uses: chr777/querybudget@v1
        with:
          run: npx vitest run # executed with capture enabled
          collect-plans: true # EXPLAIN (GENERIC_PLAN) against the service database
          database-url: postgres://postgres:postgres@localhost:5432/postgres
          comment: true
```

The action needs no token beyond the default `GITHUB_TOKEN`, and it only uses that token to post the comment. On pull requests from forks, that token is read-only. The action then logs a warning and keeps the report in the job summary. See [docs/github-action.md](docs/github-action.md).

## Integrations

Every integration listed as **Tested** has tests that run against a real PostgreSQL in CI.

| Integration                                          | Status        | Notes                                                                                                                                       |
| ---------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| node-postgres (`pg`) 8                               | Tested        | `instrumentPg(pg)`, `instrumentPool`, `instrumentClient`; pool queueing keeps the call site                                                 |
| Prisma 7 with `@prisma/adapter-pg`                   | Tested        | through the `pg` driver adapter. Prisma's built-in engine without a driver adapter is **not supported**                                     |
| Drizzle ORM (node-postgres driver)                   | Tested        |                                                                                                                                             |
| TypeORM (`postgres` driver)                          | Tested        |                                                                                                                                             |
| Knex, Kysely, Sequelize, MikroORM on `pg`            | Untested      | they send queries through `pg`, so `instrumentPg` should apply; no tests yet                                                                |
| postgres.js, `@neondatabase/serverless`, `pg-native` | Not supported | they do not use `pg`'s JavaScript client                                                                                                    |
| Vitest 5                                             | Tested        | `@querybudget/vitest`: per-test scopes, matchers, captures. `test.concurrent` tests in one file cannot be told apart (flagged `concurrent`) |
| Jest 30                                              | Tested        | `@querybudget/jest` (peer range `>=29`; only 30 is tested)                                                                                  |
| Express / Connect / `node:http` middleware           | Tested        | `queryBudgetMiddleware` in `@querybudget/core`: one scope per request, optional per-request budget                                          |
| psycopg 3 (sync and async)                           | Tested        | `querybudget.psycopg.instrument(conn)`                                                                                                      |
| SQLAlchemy 2 (sync and asyncio)                      | Tested        | engine events; tested with psycopg 3                                                                                                        |
| Django 5.2 / 6.1                                     | Tested        | app config, execute wrapper, request middleware; tested with psycopg 3                                                                      |
| pytest 8.2+                                          | Tested (9.2)  | plugin: `--querybudget`, `@pytest.mark.query_budget`                                                                                        |
| psycopg2, asyncpg (directly)                         | Not supported | under SQLAlchemy or Django they go through the ORM hooks, which are untested with these drivers                                             |

## CLI

| Command                        | What it does                                                                                                 |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------ |
| `querybudget init`             | detect the project and write `querybudget.config.json`                                                       |
| `querybudget capture -- <cmd>` | run your tests with capture enabled (cleans old captures, summarizes what was recorded, keeps the exit code) |
| `querybudget analyze`          | N+1, budgets, baseline and plan regressions; `--format text\|json\|markdown\|github`                         |
| `querybudget baseline`         | write a byte-stable baseline to commit; `--check` fails when it is out of date                               |
| `querybudget compare <base>`   | report only what changed against a baseline file or base-branch captures                                     |
| `querybudget plans`            | collect generic plans (`EXPLAIN (GENERIC_PLAN)`, nothing is executed) from a CI database                     |
| `querybudget report <json>`    | re-render a JSON report                                                                                      |

Exit codes: `0` passed, `1` findings at or above `failOn`, `2` usage or runtime error. See [docs/cli.md](docs/cli.md).

## Configuration

One JSON file serves Node.js and Python. Node.js also accepts `.ts`/`.mjs`/`.js` files.

```json
{
  "$schema": "https://raw.githubusercontent.com/chr777/querybudget/main/packages/core/schemas/config.schema.json",
  "nPlusOne": {
    "threshold": 5,
    "ignore": [{ "pattern": "FROM feature_flags", "reason": "cached upstream" }]
  },
  "budgets": {
    "default": { "maxQueriesPerFingerprint": { "warn": 10 } },
    "rules": [{ "match": "checkout*", "maxQueries": { "warn": 15, "error": 25 }, "maxNPlusOne": 0 }]
  },
  "compare": { "baseline": ".querybudget/baseline.json", "newFindingsOnly": true },
  "failOn": "error"
}
```

`compare.newFindingsOnly` lets you adopt QueryBudget in an existing codebase. Record the current findings in the baseline, and from then on only new problems fail. See [docs/configuration.md](docs/configuration.md).

## Execution plans

`querybudget plans` (or `collect-plans: true` in the action) runs `EXPLAIN (GENERIC_PLAN, FORMAT JSON)` for each captured statement against a database you point it at. It never runs `EXPLAIN ANALYZE`, so nothing is executed. Planning happens inside a `READ ONLY` transaction with `statement_timeout` and `lock_timeout`, one savepoint per statement. Captured SQL is treated as untrusted input. It needs PostgreSQL 16 or newer, and a role with `SELECT` on the tables is enough.

The plans are normalized: costs and rows are kept, and volatile details are dropped. They are compared with the baseline: a new sequential scan, a new sort, a changed join strategy, a lost index or a large cost increase is reported.

**Limitations, plainly:** generic plans reflect the CI database's size and statistics, not production's. QueryBudget does **not** export production statistics into CI. We tested PostgreSQL 18's `pg_restore_relation_stats`: the planner still scales by the table's physical size, so injected statistics do not reproduce production plans on a small CI database. `pg_stats` also contains real column values. See [docs/RESEARCH.md](docs/RESEARCH.md#planner-statistics) and [docs/plans.md](docs/plans.md).

## Privacy and security

By default:

- SQL is stored only in normalized form, with literal values replaced by placeholders.
- Bound parameters are never stored: only their count, their types, and an HMAC whose key is random per process and never written down.
- Database error messages are not stored; only the SQLSTATE code is kept.
- Connection strings are only read from environment variables, they are masked in GitHub logs, and they are stripped from error messages.
- Capture, baseline and plan files are validated against their schemas before they are used.

Details are in [docs/security.md](docs/security.md). To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Overhead

Measured by `node benchmarks/overhead.mjs` on an Apple M4 with Node 24 and a local PostgreSQL 18. It reports the median of 7 rounds:

| Measurement                                                   | Result                            |
| ------------------------------------------------------------- | --------------------------------- |
| SQL fingerprint, uncached                                     | 9.9 µs per statement              |
| recording a query in a scope (cached analysis, hashed params) | 2.4 µs per query                  |
| instrumented code outside any scope                           | 55 ns per query                   |
| `pg` round trip `SELECT $1::int`, plain → instrumented        | 190.5 → 197.9 µs (+7.4 µs, 3.9 %) |

The Node.js driver instrumentation refuses to activate when `NODE_ENV=production` unless you opt in (`allowInProduction`). QueryBudget is meant for tests and CI.

## Limitations

- Only PostgreSQL is supported.
- Concurrent tests that share one process and an ambient scope, such as Vitest's `test.concurrent`, can't be attributed precisely. Their scopes are flagged `concurrent`, and N+1 findings in them are capped at warning level.
- N+1 detection is heuristic. Each finding comes with a confidence level, and you can suppress findings by fingerprint, SQL pattern or scope.
- Plans come from the CI database. They catch structural regressions like a lost index or a new sequential scan, but they don't show production latency.
- The CLI requires Node.js, Python projects included. The GitHub Action bundles it.

The full list is in [docs/limitations.md](docs/limitations.md).

## Documentation

- [CLI](docs/cli.md) · [Configuration](docs/configuration.md) · [GitHub Action](docs/github-action.md) · [Node.js integrations](docs/node.md) · [Python](docs/python.md) · [Plans](docs/plans.md)
- [Architecture](docs/ARCHITECTURE.md) · [Research](docs/RESEARCH.md) · [Competitive analysis](docs/COMPETITIVE_ANALYSIS.md) · [Roadmap](docs/ROADMAP.md) · [Security model](docs/security.md) · [Limitations](docs/limitations.md)
- [Examples](examples) · [Progress](PROGRESS.md) · [Changelog](CHANGELOG.md)

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) explains how to run the tests: the unit tests, the PostgreSQL integration tests via Docker Compose, the Python suite, and the cross-language conformance vectors.

## License

[MIT](LICENSE)
