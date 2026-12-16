# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/). Before 1.0, minor versions may contain breaking changes, and they are called out below.

## [Unreleased]

## [0.1.0] - 2026-12-16

First public release. The packages are distributed as GitHub release assets (npm tarballs, Python wheel and sdist); they are not yet on npm or PyPI.

### Added

- **Capture**
  - `@querybudget/pg` instruments node-postgres. It is tested with `pg` 8.23, Prisma 7.10 + `@prisma/adapter-pg`, Drizzle 0.45 and TypeORM 1.1. Call sites are kept through pool queueing.
  - Python: `querybudget.psycopg` (psycopg 3, sync and async), `querybudget.sqlalchemy` (SQLAlchemy 2, sync and asyncio) and `querybudget.django` (Django 5.2 and 6.1, plus request middleware).
  - Scopes per test, per request and per inline check, through AsyncLocalStorage or contextvars, with ambient scopes for test runners and detection of concurrent overlap.
  - Privacy by default: normalized SQL; parameter values replaced by count, types and an HMAC with a per-process key that is never written; SQLSTATE codes instead of error messages; relative paths only.
  - Capture format `querybudget/capture` v1, shared by Node.js and Python, with JSON Schemas for every format.
- **SQL fingerprinting** with a PostgreSQL-aware lexer: dollar quoting, `E''` strings, nested comments, casts, and the `$n`/`%s`/`%(name)s` placeholder styles. The TypeScript and Python implementations are identical, as 83 shared conformance cases verify, and normalized SQL is checked against libpg_query.
- **N+1 detection**: N+1 reads and writes, identical repeated queries, polling, batch loading, read-after-write and concurrent fan-out. Findings carry severity, confidence, impact (avoidable queries, time), source location, an explanation and a remediation. They can be suppressed with SQL comment directives, `ignoreQueries`/`ignore_queries`, or config rules by fingerprint, SQL pattern or scope.
- **Query budgets**: `maxQueries`, `maxQueriesPerFingerprint`, `maxWrites`, `maxQueryDurationMs`, `maxTotalDurationMs` and `maxNPlusOne`, with warning and error levels. They can be set inline, as config defaults, as rules per scope, or globally.
- **Test runners**:
  - `@querybudget/vitest` (Vitest 5) and `@querybudget/jest` (tested with Jest 30) provide setup files, the `toRespectQueryBudget` and `toHaveNoNPlusOne` matchers, and `queryBudget`/`assertNoNPlusOne`.
  - The pytest plugin provides `--querybudget` and `@pytest.mark.query_budget`, plus the inline helpers `query_budget` and `assert_no_n_plus_one`.
- **Inline checks recorded in captures**. `querybudget analyze` applies the same N+1 settings, and reports violations that a test expected (a `.not` matcher, or a caught `QueryBudgetError`) as info.
- **Baselines**: byte-stable per-scope query counts, plan signatures and known findings. `compare.newFindingsOnly` makes adopting QueryBudget in an existing codebase easier.
- **Plans**:
  - `querybudget plans` collects `EXPLAIN (GENERIC_PLAN, FORMAT JSON)` inside `BEGIN READ ONLY`, with timeouts and a savepoint per statement, on PostgreSQL 16+. It never runs `EXPLAIN ANALYZE`.
  - Captured statements are treated as untrusted.
  - Plans are normalized, and a diff reports new sequential scans, sorts, join strategy changes, index changes, and cost and row increases.
- **CLI** (`@querybudget/cli`): `init` (detects ecosystems, drivers, ORMs and test runners), `capture`, `analyze`, `baseline` (with `--check`), `compare`, `plans` and `report`. Output is text, JSON, Markdown or GitHub annotations. Exit codes: 0 passed, 1 failed, 2 error.
- **GitHub Action** `chr777/querybudget@v1`: runs on node24 as one bundled file with no dependencies to install. It provides annotations, a job summary, an optional single PR comment (and degrades gracefully on fork pull requests) and outputs. It needs only the default token.
- Examples (node-postgres + Vitest; SQLAlchemy + pytest), checked in CI in both their fixed and N+1 forms. Overhead benchmarks.

### Security

- Text reports neutralize control characters and newlines that come from capture files, so a malicious capture can't inject GitHub workflow commands or terminal escape sequences.
- Connection strings are read from environment variables only, masked in the action, and stripped from error messages.
