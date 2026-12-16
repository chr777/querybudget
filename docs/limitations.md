# Limitations

What QueryBudget does not do, or does only partly, as of 0.1.0. Each item says what to expect and, where one exists, the workaround.

## Scope of support

- **PostgreSQL only.** The SQL lexer, the plan features (`EXPLAIN (GENERIC_PLAN)`) and the heuristics assume PostgreSQL. MySQL and SQLite are not supported.
- **Node.js drivers.** Only `pg` (node-postgres) is instrumented. postgres.js, `@neondatabase/serverless` and `pg-native` are not supported. Prisma is supported only with `@prisma/adapter-pg`; its built-in query engine bypasses `pg`.
- **Untested ORMs.** Knex, Kysely, Sequelize and MikroORM use `pg` and should work once `pg` is instrumented, but they have no tests yet.
- **Python drivers.** psycopg 3 is instrumented directly. psycopg2 and asyncpg are only reachable through SQLAlchemy or Django hooks, and that path is untested with those drivers.
- **Test runners.** Vitest 5+ (typed matchers need Vitest 5's `Matchers` signature), Jest (only 30 is tested) and pytest. Mocha, `node:test`, unittest and Django's test runner have no dedicated integration. Use `trackQueries`/`queryBudget` or `track_queries`/`query_budget` directly; with Django, pytest-django is the tested route.
- **The CLI needs Node.js 22.12+**, also for Python projects. The GitHub Action bundles it, so CI needs nothing extra.

## Attribution

- **Concurrent tests in one process**, such as Vitest's `test.concurrent` within a file, share one ambient scope while they overlap. Their queries can't be told apart. Such scopes are flagged `concurrent`, and N+1 severity in them is capped at warning. Separate test files and separate workers are not affected. Neither are request scopes, which use AsyncLocalStorage.
- **Work that escapes the async context**, such as callbacks scheduled through native addons or custom thread pools, or queries issued after a test finished, is not attributed to the test. Statements outside any scope are not recorded.
- **Python threads.** `contextvars` aren't inherited by threads started with `threading.Thread`, so queries from such threads only land in the pytest ambient test scope. `asyncio` tasks inherit the context correctly.

## Detection

- **N+1 detection is heuristic.** It sees SQL, not ORM relationships, so it can't name the relationship (`User.posts`) the way ORM-level tools can. It reports the table and the source line instead. A loop that issues fewer statements than `nPlusOne.threshold` (default 5) is not reported; lower the threshold for small fixtures.
- **Fixture size matters.** A test with 2 rows can't show an N+1 at threshold 5. Seed enough rows in tests that guard performance-sensitive paths.
- **Values are compared by keyed hash** within one process. With `capture.params: "types"` or `"none"`, N+1 and identical repeats can't be told apart: every repeat is reported as an N+1 with confidence `low`.
- **Call sites** are only collected for the 2nd and 3rd execution of a statement in a scope, by default. That's enough to locate loops, but single statements have no call site unless `capture.stackTraces: "always"`.

## Plans

- **Plans come from your CI database**, not production. They catch structural changes (lost index, new sequential scan, new sort, changed join), not production latency.
- **No production statistics.** QueryBudget does not export or import planner statistics. We tested PostgreSQL 18's statistics import: it doesn't make a small database plan like a large one, and `pg_stats` contains data values. See [RESEARCH.md](RESEARCH.md#planner-statistics).
- **Generic plans** (`GENERIC_PLAN`) can differ from the custom plans chosen for specific values.
- **PostgreSQL 16+** is required for plan collection. Capture and analysis work with any version.
- Planning writes needs write privileges on those tables, even though nothing is executed. Without them, those statements are recorded as failed.

## Formats

- Capture, baseline, plans and report formats are at version 1 and may change before 1.0. Baselines record `fingerprintVersion`, and a fingerprint algorithm change invalidates them with a clear message.
- **Baselines are per scope name.** Renaming a test makes its history start over.

## Distribution

- **The packages are not published to npm or PyPI yet.** Install them from the GitHub release assets, as described in the README. Publishing needs the maintainer's registry accounts; it's on the [roadmap](ROADMAP.md).
