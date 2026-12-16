# Security model

QueryBudget runs inside test suites and CI. It records information about database access and publishes reports in places such as pull request comments, which may be public. This document explains what it stores, what it never stores, and how it handles untrusted input. To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## What capture files contain

| Data                   | Default                                                                                               | Notes                                                                                                          |
| ---------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| SQL text               | **normalized**: every literal replaced by `$n`                                                        | `capture.sql: "raw"` stores exact text, for local debugging only                                               |
| Bound parameter values | **never stored**                                                                                      | count, types (`int`, `text`, `json`, …) and an HMAC-SHA-256 of the values                                      |
| HMAC key               | random per process (`crypto.randomBytes(32)` / `secrets.token_bytes(32)`), **never written anywhere** | the hash only tells same from different values within one process; it can't be checked against guesses offline |
| Error messages         | **not stored**; SQLSTATE code only                                                                    | messages can contain values (e.g. a duplicate key). `capture.errorMessages: true` stores sanitized messages    |
| Call sites             | file (relative to the working directory, never absolute), line, function                              |                                                                                                                |
| Scope names            | test names, request route patterns                                                                    | request scopes never include query strings, and ids in paths are collapsed                                     |
| Connection info        | a connection id and the database name                                                                 | no host, user or password                                                                                      |
| Timing, row counts     | yes                                                                                                   |                                                                                                                |

Baselines contain normalized SQL, counts, plan structure and known findings (title, kind and scope). Reports contain the same kind of information.

**Inline literals.** Normalization replaces string, numeric, boolean-like and bit literals with placeholders. Identifiers (table and column names) are kept. If your schema itself is sensitive, don't publish reports.

## Credentials

- The CLI only reads connection strings from environment variables (`--database-url-env`, default `QUERYBUDGET_DATABASE_URL`, then `DATABASE_URL`). They are never accepted as arguments, which would leak into shell history, process lists and CI logs.
- Database errors are passed through `sanitizeDatabaseError`, which removes the connection string, the password, and the user name in quoted form, as well as `postgres://…` and `password=…` fragments.
- The GitHub Action masks `database-url` and `github-token` with `::add-mask::` before doing anything else.
- Nothing QueryBudget writes contains credentials. The repository's `.gitignore` excludes `.env` files and key files.

## Untrusted input

Capture files and plans can be produced by code from a pull request, including one from a fork. QueryBudget treats them as untrusted:

- Every file is parsed with strict schemas: unknown fields, wrong `format` or `version`, invalid values. A failure names the file and the problem, never dumps its content, and exits with code 2.
- Baselines whose `fingerprintVersion` differs from the tool's are rejected.
- Plan collection re-analyzes each statement and plans only a single data statement whose constants have been replaced by placeholders. It runs `EXPLAIN` without `ANALYZE` inside `BEGIN READ ONLY`, with statement and lock timeouts, one savepoint per statement, and only on PostgreSQL 16+. See [plans.md](plans.md).
- Report rendering escapes what it outputs. In Markdown, text is HTML-escaped and SQL is fenced with a backtick run longer than any inside it. GitHub annotation properties and messages are escaped according to the workflow command format. Terminal output contains no escape sequences taken from input.

## Least privilege

- **Database:** plan collection needs `SELECT` on the tables involved, and that's enough. `--refresh-statistics` (`ANALYZE`) is optional and needs `MAINTAIN` or ownership. Use a CI database. QueryBudget is not designed to connect to production, and it never executes the captured statements.
- **GitHub:** `contents: read`, plus `pull-requests: write` only if you enable PR comments. No personal access tokens. Don't use `pull_request_target` to get write access on fork pull requests.

## Production

QueryBudget is built for tests and CI:

- The Node.js driver instrumentation is a no-op under `NODE_ENV=production` unless `allowInProduction: true` is passed.
- Request scopes (`queryBudgetMiddleware`, `QueryBudgetMiddleware`) are intended for end-to-end and staging tests.
- Capture files are only written when capture is enabled explicitly.

## Dependencies

- `@querybudget/core` depends only on `zod`. `@querybudget/pg` depends on core, with `pg` as a peer. The CLI adds `commander` and `pg`.
- The Python package has no runtime dependencies.
- The GitHub Action is one bundled file built from this repository. It uses no third-party actions, and CI checks that the committed bundle matches a fresh build.
- Dependabot monitors the npm, pip and GitHub Actions dependencies.
