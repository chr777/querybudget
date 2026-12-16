# Architecture

This document explains how QueryBudget is put together and why. The reasoning behind the main decisions is in [RESEARCH.md](RESEARCH.md).

## Overview

```mermaid
flowchart TB
  subgraph node["Node.js process (tests)"]
    D1["@querybudget/pg<br/>patches pg.Client / pg.Pool"] --> R1["@querybudget/core runtime<br/>scopes (AsyncLocalStorage)"]
    T1["@querybudget/vitest · @querybudget/jest<br/>per-test scopes, matchers"] --> R1
  end
  subgraph py["Python process (tests)"]
    D2["querybudget.psycopg / .sqlalchemy / .django"] --> R2["querybudget runtime<br/>scopes (contextvars)"]
    T2["pytest plugin"] --> R2
  end
  R1 --> C[("captures/*.json<br/>querybudget/capture v1")]
  R2 --> C
  C --> P["querybudget plans<br/>EXPLAIN (GENERIC_PLAN)"]
  P --> PL[("plans.json")]
  C --> A["analyze()"]
  PL --> A
  BL[("baseline.json")] --> A
  CFG[("querybudget.config.json")] --> A
  A --> REP[("report (JSON)")]
  REP --> F["text · markdown · GitHub annotations"]
  A -.-> CLI["@querybudget/cli"]
  A -.-> GHA["GitHub Action (bundled)"]
```

## Repository layout

| Path                               | Contents                                                                                                                                                              |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `packages/core`                    | `@querybudget/core`: SQL analysis, models and schemas, runtime (scopes, recording), analysis, plan normalization and diff, reports, test-runner glue, HTTP middleware |
| `packages/pg`                      | `@querybudget/pg`: node-postgres instrumentation and plan collection                                                                                                  |
| `packages/vitest`, `packages/jest` | test runner integrations: setup files, matchers, type augmentation                                                                                                    |
| `packages/cli`                     | `@querybudget/cli`: the `querybudget` command                                                                                                                         |
| `packages/github-action`           | the action's source; bundled with esbuild into `dist/index.mjs`, which is committed and referenced by the root `action.yml`                                           |
| `python/`                          | the `querybudget` Python package                                                                                                                                      |
| `conformance/`                     | shared test vectors both implementations must satisfy                                                                                                                 |
| `tests/integration`                | Node.js tests against a real PostgreSQL (pg, Prisma, Drizzle, TypeORM, middleware, plans, CLI)                                                                        |
| `examples/`                        | runnable examples, checked in CI                                                                                                                                      |
| `benchmarks/`                      | overhead measurements                                                                                                                                                 |

## `@querybudget/core`

### SQL (`src/sql`)

`analyzeSql(sql, { paramStyle })` returns the normalized SQL, the fingerprint, the command, the tables read and written, whether the statement is a batch, the statement count, the placeholders, and any `/* querybudget:… */` directives. The steps are:

1. **lexer.ts**: a PostgreSQL tokenizer. It handles every string form, including dollar quotes, plus quoted identifiers, nested comments, operators, casts and the placeholder styles `$n` (node-postgres, PostgreSQL itself) and `%s` / `%(name)s` (psycopg, Django). `?` is not a placeholder: in PostgreSQL it is a JSONB operator.
2. **normalize.ts**: literals become `$n`, placeholders are renumbered in order of appearance, lists of placeholders collapse, keywords are uppercased, comments are removed, and whitespace is canonicalized.
3. **classify.ts**: the command (including `WITH … INSERT` and `EXPLAIN`), the tables (FROM/JOIN/INTO/UPDATE/DELETE, minus CTE names), batch detection (`IN (…)`, `ANY($n)`, multi-row `VALUES`), and directives.
4. **analyze.ts**: the fingerprint is the first 16 hex characters of a SHA-256 over a canonical form of the normalized statement. `FINGERPRINT_VERSION` is recorded in baselines, and a baseline with another version is rejected. `SqlAnalysisCache` is a bounded memo keyed by SQL text; when it is full, the oldest half is evicted.

### Models (`src/model`)

Zod schemas for every file QueryBudget reads or writes:

- config;
- capture: scopes and queries;
- baseline: per-scope counts, plan signatures and known findings;
- plans: generic plans per fingerprint;
- report: findings and summary.

They are the single source of truth. `packages/core/schemas/*.json` is generated from them; a test fails when the files drift. Each file carries `format` and `version` fields, and readers reject files they don't understand.

### Runtime (`src/runtime`)

- **state.ts**: process-wide state, stored on `globalThis` under a `Symbol.for` key. Two copies of the package (common in monorepos) therefore share the same scopes. The state holds the settings, an LRU of analyzed SQL, a random HMAC key, finished scopes and the ambient scope stack.
- **scope.ts**: `ActiveScope` has an id, a parent, a kind (`test`, `request`, `budget` or `custom`), a name, a file, its queries (up to `capture.maxQueriesPerScope`), children, its outcome, a `concurrent` flag and an inline `check`.
- **api.ts**: `runInScope`/`trackQueries` (AsyncLocalStorage), `beginTestScope`/`endTestScope` (ambient scopes for test hooks), `ignoreQueries`, and `withCallSiteHint` (keeps the application frame across a pool's queue).
- **record.ts**: `beginQuery`/`endQuery`/`recordQuery`. Driver integrations call `beginQuery(sql)` before a statement and `endQuery(handle, { rows, error, … })` after it. Recording costs about 2.4 µs per query.
- **values.ts**: parameter types and the keyed hash of values. It covers primitives, dates, buffers, arrays and plain objects, with a stable encoding.
- **call-site.ts**: finds the first stack frame outside QueryBudget, `node_modules` and registered wrappers. The resulting path is relative to the working directory, so it is never absolute.
- **budget.ts**: the inline checks `queryBudget` and `assertNoNPlusOne`. They evaluate the scope with the same analysis code the CLI uses, throw `QueryBudgetError` on errors, warn on warnings, and record the result in `scope.check`.
- **http.ts**: `queryBudgetMiddleware()` is Connect/Express-style middleware. It opens one scope per request, names it by route pattern (or by path with ids collapsed, never including the query string), and reports violations through a callback.

### Analysis (`src/analysis`)

`analyze({ captures, config, plans, baseline, omitKnown })` is a pure function from inputs to a `Report`:

1. **trace.ts**: rebuilds the scope tree from capture records. A scope's trace contains its own queries and its descendants' queries.
2. **nplusone.ts**: groups queries by fingerprint and classifies each group as N+1, N+1 writes, an identical repeated query, or polling, from the signals described in [RESEARCH.md](RESEARCH.md#2-n1-detection-which-signals-exist-at-the-driver-level). Detection runs innermost scope first; a pattern is reported once, and inline checks that recorded their own N+1 settings keep governing their queries.
3. **budget.ts**: evaluates budgets from three sources: the inline budget recorded on the scope, configured rules (`budgets.default` plus matching `rules`, where later rules win), and `budgets.global` over the whole run. A plain number is reported at the budget's `level`; `{ warn, error }` gives two thresholds.
4. **baseline.ts**: compares query counts per scope and fingerprint with the baseline (`warnOnIncrease`, `errorIncreaseAbsolute` and `errorIncreasePercent`) and builds new baselines. A baseline is byte-stable: entries are sorted, there are no timestamps, and it is serialized with stable keys.
5. **plans.ts**: plan findings (lint for large sequential scans; a diff against the baseline's plan signatures).
6. Post-processing:
   - violations a test expected become info (`data.expected`);
   - findings in the baseline are marked known, or become info with `newFindingsOnly`;
   - with `omitKnown` (`compare`), known findings are dropped;
   - findings are sorted deterministically;
   - the summary is computed and `status` is decided against `failOn`.

Every finding has a stable `id`: a hash of its kind, scope key, fingerprint and code. Baselines can therefore recognize findings across runs.

### Plans (`src/plans`)

- **normalize.ts** turns `EXPLAIN (FORMAT JSON)` output into a compact tree: node type, relation, index, join type, sort keys, estimated rows and cost. It also produces a **signature** that covers structure only, not costs.
- **diff.ts** compares two normalized plans and reports `seq-scan-introduced`, `sort-introduced`, `join-strategy-changed`, `index-changed`, `rows-increase`, `cost-increase` and `structure-changed`, with thresholds from `plans.*`.
- **lint.ts** checks a single plan: sequential scans with a filter above `seqScanCostWarning`.

### Reports (`src/report`)

- `formatReportText` produces colored text for terminals (honoring `NO_COLOR` and `FORCE_COLOR`).
- `formatReportMarkdown` is used for the job summary and the pull request comment. It HTML-escapes text and picks a code fence longer than any backtick run inside the SQL.
- `formatGithubAnnotations` emits `::error file=…,line=…::` workflow commands with escaped properties.

### Test runner glue (`src/testing`)

- `installTestHooks(adapter)` is shared by Vitest and Jest. It opens an ambient scope per test in `beforeEach`, closes it with the test's outcome in `afterEach`, and flushes one capture file per test file in `afterAll`. The file name is `<runner>-<hash of path>.json`.
- `queryBudgetMatchers` provides `toRespectQueryBudget` and `toHaveNoNPlusOne`. Both are async and record the check's status, including `expected` for `.not`.

## `@querybudget/pg`

- `instrumentPg(pg)` patches `Client.prototype.query`, so every pool's clients are covered. It also patches `Pool.prototype.query`/`connect` to carry the async context and call-site hint through pg-pool's queue. It handles the promise, callback and config-object forms (including `rowMode: 'array'`), and Submittables such as `pg.Query`, pg-cursor and pg-query-stream. Submittables are recorded when they end. Rows come from `rowCount`, and from arrays of results for multi-statement queries.
- The patch is idempotent, it records nothing outside a scope, it does nothing under `NODE_ENV=production` unless `allowInProduction` is set, and it can be removed with `uninstall()`.
- `collectPlans(client, statements, options)` is the safe plan collector described in [plans.md](plans.md).

## `@querybudget/cli`

The `commander` program lives in `src/cli.ts`, and each command is in `src/commands`. A `CliContext` holds cwd, env, stdout and stderr, so every command can be tested in-process. The rules:

- **Exit codes:** 0 passed, 1 failed, 2 usage or runtime error. Unexpected errors print a one-line message, and `QUERYBUDGET_DEBUG=1` shows the stack.
- **Connection strings:** only read from environment variables (`--database-url-env`), never from arguments, which would end up in shell history and process lists. Error messages pass through `sanitizeDatabaseError`, which removes the URL, the password and the user name.
- **`capture`:** spawns the command without a shell (except on Windows), forwards signals and exits with the child's code.
- **`init`:** reads `package.json`, the lock files, `pyproject.toml`, `requirements*.txt`, `setup.cfg` and `Pipfile`. It reports each driver, ORM and test runner with its support status and writes a config.

## GitHub Action

`action.yml` at the repository root declares `runs.using: node24` with `main: packages/github-action/dist/index.mjs`. That is one bundled file, so the action needs no `npm install`. The action:

1. masks the token and the database URL;
2. loads the config;
3. optionally runs the `run` command with capture enabled;
4. loads the captures;
5. optionally collects plans;
6. picks the baseline (`baseline`) or the compare base (`base`);
7. analyzes and writes the JSON report;
8. prints text plus annotations;
9. writes the job summary;
10. optionally upserts a single PR comment, found by a hidden marker (403 or 404 become a warning that explains fork pull requests);
11. sets the outputs.

The action uses no third-party actions and no `@actions/*` packages. Its I/O (inputs, outputs, summary, masking) is implemented in about 65 lines in `toolkit.ts`, following the documented runner file protocols. CI checks that the committed bundle matches a fresh build.

## Python package

`python/src/querybudget` mirrors core:

- `sql/` and `analysis/` are line-by-line ports, kept in lockstep by `conformance/`.
- `runtime.py` holds the scopes (contextvars plus an ambient stack for pytest), recording, call sites, HMAC values and the capture writer. Captures use the same JSON schema, and the language is `python`.
- `budget.py` provides `query_budget` (a sync or async context manager and decorator, with a positional `max_queries`), `assert_no_n_plus_one` and `track_queries`.
- `psycopg.py` installs per-connection cursor-class subclasses, covering sync, async and server-side cursors.
- `sqlalchemy.py` uses engine events (`before_cursor_execute`, `after_cursor_execute`, `handle_error`) and works for `Engine` and `AsyncEngine`.
- `django/` contains `QueryBudgetConfig` (installs an execute wrapper on every connection) and `QueryBudgetMiddleware` (a scope per request with an optional budget).
- `pytest_plugin.py` has the `--querybudget` option, the `query_budget` marker, a scope per test (named from the node id), and a capture file per session or xdist worker. Stale files are removed when the run isn't driven by `querybudget capture`.

The Python package has no runtime dependencies. Analysis and reporting at the repository level stay in the Node.js CLI and the action.

## Formats and compatibility

| File     | `format`               | Version | Notes                                                               |
| -------- | ---------------------- | ------- | ------------------------------------------------------------------- |
| capture  | `querybudget/capture`  | 1       | written by Node.js and Python; contains the scope tree and queries  |
| baseline | `querybudget/baseline` | 1       | committed; carries `fingerprintVersion` and is rejected on mismatch |
| plans    | `querybudget/plans`    | 1       | normalized plans; the raw EXPLAIN JSON is optional (`--no-raw`)     |
| report   | `querybudget/report`   | 1       | output of `analyze --json`; input of `report`                       |

The JSON Schemas are in `packages/core/schemas/`.

## Testing strategy

| Layer                            | What it covers                                                                                                                                                                               |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Unit (Vitest, `packages/*/test`) | lexer, normalization, classification; N+1 and budget rules; plans; reports; schemas; CLI commands in-process; action run with a fake GitHub API; the committed action bundle as a subprocess |
| Conformance                      | 83 SQL cases (normalization, fingerprints, tables, directives) and 27 analysis cases; normalized SQL validated by libpg_query                                                                |
| End to end                       | Vitest and Jest fixtures run as real subprocesses with the setup files; capture files checked                                                                                                |
| Integration (real PostgreSQL 18) | pg (pool, client, cursors, errors), Prisma 7 + adapter-pg, Drizzle, TypeORM, HTTP middleware, plan collection with a least-privilege role, CLI against the database                          |
| Python (pytest, real PostgreSQL) | conformance, runtime, plugin (pytester), psycopg sync and async, SQLAlchemy sync and async, Django (subprocess mini project with pytest-django), cross-language capture → Node.js CLI        |
| Examples                         | `scripts/check-examples.sh`: the fixed code passes and the reintroduced N+1 fails, in both languages                                                                                         |
