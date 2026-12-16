# Research

The questions behind QueryBudget's design, what we found, and what we decided. The decisions themselves are in [ARCHITECTURE.md](ARCHITECTURE.md). For other tools, see [COMPETITIVE_ANALYSIS.md](COMPETITIVE_ANALYSIS.md).

## 1. Where to observe queries

| Option                                                                    | Sees                                                 | Problems                                                                     |
| ------------------------------------------------------------------------- | ---------------------------------------------------- | ---------------------------------------------------------------------------- |
| ORM hooks (Prisma middleware, SQLAlchemy events, Django execute wrappers) | the ORM's queries, sometimes with relationship names | one integration per ORM; misses raw SQL and other libraries                  |
| **Driver instrumentation** (`pg.Client#query`, psycopg cursors)           | every statement from every library on that driver    | no relationship names; one integration per driver                            |
| Database side (`pg_stat_statements`, `log_statement`, `auto_explain`)     | everything, including other processes                | cannot attribute statements to a test or request; needs server configuration |
| Wire protocol proxy                                                       | everything                                           | extra process and network hop; attribution needs side channels               |

**Decision.** Instrument at the driver level for Node.js, where `pg` sits under Prisma 7 (with `@prisma/adapter-pg`), Drizzle, TypeORM, Knex, Kysely, Sequelize and MikroORM. In Python we instrument at the **lowest common hook per stack**: psycopg 3 cursors, SQLAlchemy engine events, and Django's `connection.execute_wrapper`. All three integrations produce the same capture format.

Attribution uses async context: `AsyncLocalStorage` in Node.js and `contextvars` in Python. A scope is a test, a request, or an inline `queryBudget` block. Test runners and their hooks don't share an async context with test bodies, so test runner integrations also maintain an _ambient_ scope, opened in `beforeEach` and closed in `afterEach`.

**Finding: concurrent tests in one process can't be separated by ambient scopes.** Vitest's `test.concurrent` runs two tests interleaved in the same worker. Their queries go to whichever ambient scope is current. We flag overlapping test scopes as `concurrent` and cap their N+1 severity at warning. We document this instead of guessing, and a test asserts the behavior.

**Finding: pools lose the call site.** `pool.query()` may queue a request until a connection is free. The actual `client.query()` then runs from pg-pool's internal callback, so the application frame is no longer on the stack. The instrumentation therefore takes a stack snapshot at `pool.query()` and carries it through the queue. The snapshot is only taken for executions whose call site is kept: the 2nd and 3rd execution of a statement in a scope. This cut the instrumentation overhead on a local round trip from about 19 µs to about 7 µs (see the benchmark in the README).

## 2. N+1 detection: which signals exist at the driver level

A driver integration doesn't see objects or relationships. It sees a sequence of statements, each with a fingerprint, a keyed hash of its values, a row count, timing, and the scope it ran in. The detector groups the statements of a scope by fingerprint. For each group that reaches the threshold (default 5), it looks at these signals:

| Signal                                                                                              | Used to distinguish                                                                                                     |
| --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| distinct value sets (from the keyed values hash)                                                    | **N+1** (different values each time) vs **repeated identical query** (same values: a missing cache, a lookup in a loop) |
| the nearest earlier `SELECT` with another fingerprint returned _n_ rows and the group ran _n_ times | the classic "one query per row of the parent query" shape; raises confidence and severity                               |
| statement is a write                                                                                | **N+1 writes** (INSERT/UPDATE/DELETE per row) vs reads                                                                  |
| statement is already a batch (`IN (…)`, `= ANY($1)`, multi-row `VALUES`)                            | **batch loading**: list length never changes the fingerprint, and batches issued in a loop get a lower severity         |
| identical values at a regular interval of 50 ms or more (low coefficient of variation)              | **polling**, reported as info                                                                                           |
| reads of a table re-issued after writes to that table                                               | **legitimate repeats** (read-after-write); not reported                                                                 |
| executions overlap in time                                                                          | **concurrent fan-out** (`Promise.all`); still N+1, and the message says so                                              |
| the same call site for every execution                                                              | higher confidence                                                                                                       |

Severity is a function of count and confidence. It is critical when the count is at least 4× the threshold, or at least 2× the threshold when the count also matches the parent query's rows. A pattern is reported once, on the innermost scope that contains it, so an N+1 inside an inline `queryBudget` block is not reported again on the test around it.

These cases are conformance vectors (`conformance/analysis-cases.json`, 17 N+1 cases and 10 budget cases), and both implementations must produce identical findings for them.

**Inline checks and the analyzer.** A test can trigger a violation on purpose and assert that it's reported, for example `await expect(queryBudget(…)).rejects.toThrow()` or `expect(fn).not.toHaveNoNPlusOne()`. The analyzer must not then fail CI on that violation. Inline checks therefore record their result in the capture (`scope.check`). A violation is reported as _info, expected by the test_ in two cases: when a `.not` matcher expected it, or when the check threw inside a test that still passed. If the check overrode the N+1 settings, they are recorded too and the analyzer applies them. We found this problem by running our own example: the first version of the analyzer failed CI on exactly these tests.

## 3. SQL fingerprinting

The fingerprint must be stable across values, list lengths, whitespace, comments, case and parameter styles: `$1` (node-postgres and the server itself) and `%s` / `%(name)s` (psycopg, Django). `?` is deliberately not treated as a placeholder, because it is a JSONB operator in PostgreSQL. It must be identical in TypeScript and Python, and it must never contain literal values.

We looked at two approaches.

**Using the PostgreSQL parser** (libpg_query, through the `libpg-query` WASM package for Node.js and `pglast` for Python). This gives an exact parse tree, and libpg_query even has its own fingerprint function. But:

- there are two bindings of different libpg_query versions in two languages, and a version mismatch changes fingerprints;
- the parser rejects SQL it can't parse: driver-specific placeholders before conversion, syntax from newer server versions, and fragments, so a fallback is needed anyway;
- it adds a native or WASM dependency to every user's test environment.

**A PostgreSQL-aware tokenizer with structural normalization.** This is a real lexer, not a set of regexes. It handles:

- strings in all their forms: `'…'` with `''`, `E'…'`, `U&'…'`, `B'…'`/`X'…'`, and dollar quoting;
- quoted identifiers;
- nested `/* */` comments and `--` comments;
- `::` casts;
- numeric literals, including `1e-3`, `.5`, `0x1F` and `1_000`;
- the placeholder styles of node-postgres (`$n`) and psycopg (`%s`, `%(name)s`, with `%%` escapes).

Literals become `$n`, lists of placeholders collapse, keywords are uppercased, and the command and the tables it reads and writes are extracted from the token stream.

**Decision.** We use the tokenizer, implemented line by line in both languages and locked together by 83 shared conformance cases with golden output. We use the PostgreSQL parser as a **test oracle**: for every case whose input libpg_query accepts, the normalized output must also be accepted. That proves normalization never produces invalid SQL, and it's also what lets `querybudget plans` run `EXPLAIN` on the normalized text. Changing the algorithm requires bumping `FINGERPRINT_VERSION`, and baselines with another version are rejected with an explicit message.

## 4. Execution plans in CI

Our goal was to catch plan regressions such as a lost index, a new sequential scan or a new sort, without executing application statements and without production access.

### What can run safely

All of this was tested on PostgreSQL 18.7. The script is [`research/pg18-stats-experiment.sql`](research/pg18-stats-experiment.sql) and the output is [`research/pg18-stats-experiment.out.txt`](research/pg18-stats-experiment.out.txt).

- `EXPLAIN (GENERIC_PLAN)` (PostgreSQL 16+) plans a statement containing `$n` placeholders without values. That's exactly what normalized SQL looks like. Nothing is executed.
- `EXPLAIN` of `INSERT`/`UPDATE` works inside `BEGIN READ ONLY`, but `EXPLAIN ANALYZE` of the same statement fails there with "cannot execute UPDATE in a read-only transaction". A read-only transaction is therefore a second, server-enforced line of defense if anything ever tried to execute.
- `EXPLAIN` takes the same locks as planning, so `lock_timeout` and `statement_timeout` are set per statement. Each statement runs in its own savepoint, so one failure doesn't abort the rest.
- A role with only `SELECT` on the tables can plan them. A statement on a table without the grant fails with `42501`. QueryBudget records that as a failed plan, it is not a crash, and the integration tests check it with a real least-privilege role.

**Decision.** `querybudget plans` and the action's `collect-plans` only run `EXPLAIN (GENERIC_PLAN, FORMAT JSON)`, inside `BEGIN READ ONLY`, with timeouts and a savepoint per statement. They refuse to run on servers older than 16. Captured statements are treated as untrusted (a capture can come from a pull request), so the SQL is re-analyzed rather than trusted. Anything that isn't exactly one `SELECT`/`INSERT`/`UPDATE`/`DELETE`/`MERGE` statement with all constants replaced by placeholders is skipped before it reaches the server. `EXPLAIN ANALYZE` is never used. `--refresh-statistics` (off by default) runs plain `ANALYZE` on the captured tables to refresh planner statistics on the CI database, and it requires `MAINTAIN` or ownership.

### Planner statistics

Plans depend on table sizes and statistics, and a CI database is small. PostgreSQL 18 added `pg_restore_relation_stats` and `pg_restore_attribute_stats`, so we tested whether production statistics could be injected into CI:

1. Empty table, never analyzed: `Bitmap Heap Scan` with an estimate of 5 rows.
2. Empty table, after injecting `reltuples = 10M`, `relpages = 125k`: **`Seq Scan … rows=1`**. The planner reads the table's physical size: it has zero pages, so it estimates zero or one row, whatever the injected numbers say.
3. With 5,000 real rows (42 pages) plus the injected statistics: estimate of 20 rows. The planner scales the injected density (`reltuples / relpages`) by the _physical_ page count. It does not use the injected size.
4. Injecting statistics needs `MAINTAIN` on the table: a `SELECT`-only role gets "permission denied".
5. `pg_stats.most_common_vals` contains **real column values** (`{delivered,pending}` in the experiment), so exporting statistics exports data.

**Conclusion.** On stock PostgreSQL 18, injected statistics do not make a small CI database plan like production, and exporting them leaks data. QueryBudget therefore does **not** claim to reconstruct production plans, and it provides no statistics export. Plans are compared CI-to-CI: the same schema and seed data on the base and head branches. That reliably catches structural changes such as a dropped index, a query rewritten into a sequential scan or a new sort. It does not catch problems that only appear at production scale.

Third parties have published approaches to close this gap, such as a server extension from the RegreSQL authors. We have not evaluated them, and QueryBudget doesn't depend on them.

## 5. Capture format and privacy

- Capture files are committed to artifacts, and baselines are committed to Git. Neither must contain data or secrets. The defaults are:
  - **SQL:** normalized only.
  - **Parameters:** count, types and an HMAC-SHA-256 of the values. The HMAC key comes from `crypto.randomBytes` / `secrets.token_bytes` and is never written anywhere. The HMAC can only tell "same values" from "different values" within one process, which is exactly what N+1 detection needs, and it can't be brute-forced offline because the key is gone.
  - **Errors:** the SQLSTATE code only. Messages can contain values, such as the key in a unique-violation message.
  - **Call sites:** paths relative to the working directory, never absolute paths, which would contain home directories.
- Raw SQL capture exists (`capture.sql: "raw"`) for local debugging, and it is off by default.
- Every file is validated with a strict schema before use. Unknown fields, wrong versions and a fingerprint-version mismatch are rejected with a message naming the file. The schemas are published as JSON Schema in `packages/core/schemas/`.

## 6. Python and Node.js parity

The CLI and the action are written in Node.js. Python projects produce captures in the same format, and the Node.js CLI analyzes them. Parity is enforced by:

- `conformance/sql-cases.json` and `sql-expected.json`: identical normalization, fingerprints, commands, tables and directives;
- `conformance/analysis-cases.json`: identical N+1 findings and budget violations, including finding ids;
- a cross-language test that writes a capture from Python and analyzes it with the built Node.js CLI. In CI it's required to run (`QB_REQUIRE_NODE=1`).

## Sources

- PostgreSQL documentation: `EXPLAIN` (`GENERIC_PLAN`, PostgreSQL 16+), statistics import functions (PostgreSQL 18), `pg_stats`.
- The experiment in [`research/`](research), run on PostgreSQL 18.7 (`postgres:18` Docker image).
- Mailing-list threads and blog posts on PostgreSQL 18 statistics import, all of which agree that relation size comes from the physical file. These were only used as pointers; the conclusions above come from our own experiment.
