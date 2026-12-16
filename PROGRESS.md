# Progress

The project's current state: what's done and how it was verified, what's limited, and what comes next. It's kept up to date with the code. Last updated: 2026-12-16 (release 0.1.0).

## Status

**0.1.0, early release, published on 2026-12-16.** All features below are implemented and tested.

- [Release v0.1.0](https://github.com/chr777/querybudget/releases/tag/v0.1.0): five npm tarballs (`core`, `pg`, `vitest`, `jest`, `cli`), the Python wheel and sdist, and `SHA256SUMS`, built by the release workflow ([run](https://github.com/chr777/querybudget/actions/runs/49760911669)).
- The GitHub Action tag `v1` points at the same commit as `v0.1.0`.
- The packages are not on npm or PyPI yet.

## Completed

| Area                      | What                                                                                                                                                       | Verified by                                                                                                                                 |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| SQL fingerprinting        | PostgreSQL-aware lexer, normalization, classification, directives; TypeScript and Python                                                                   | 83 shared conformance cases with golden output; normalized SQL accepted by libpg_query                                                      |
| Capture runtime (Node.js) | scopes (AsyncLocalStorage and ambient test scopes), recording, keyed value hashes, call sites, capture files                                               | unit tests; concurrency tests (concurrent requests, concurrent tests flagged)                                                               |
| node-postgres             | `instrumentPg`/`instrumentPool`/`instrumentClient`; promise, callback, config and Submittable queries; call sites through pool queueing; production guard  | integration tests (PostgreSQL 18)                                                                                                           |
| ORMs on `pg`              | Prisma 7 + adapter-pg, Drizzle, TypeORM                                                                                                                    | integration tests                                                                                                                           |
| Vitest / Jest             | setup files, matchers, per-test scopes, capture files                                                                                                      | end-to-end runs of real Vitest 5.1 and Jest 30.5 subprocesses                                                                               |
| HTTP middleware           | `queryBudgetMiddleware` (Express/Connect/`node:http`)                                                                                                      | integration test with concurrent requests                                                                                                   |
| N+1 detection             | N+1 reads and writes, identical repeats, polling, batch loading, read-after-write, fan-out; severity, confidence, impact, source, remediation; suppression | 17 shared N+1 conformance cases; unit tests                                                                                                 |
| Budgets                   | six limits, warning and error levels; inline, default, rules, global                                                                                       | 10 shared budget conformance cases; unit tests                                                                                              |
| Inline checks in captures | `scope.check`: the analyzer applies the check's N+1 settings, and violations a test expected become info                                                   | unit tests; Python → Node.js CLI cross-language test                                                                                        |
| Baselines and compare     | byte-stable baselines with known findings; `compare` against a baseline or captures; `newFindingsOnly`                                                     | unit and CLI tests                                                                                                                          |
| Plans                     | `EXPLAIN (GENERIC_PLAN)` collection (read-only, timeouts, savepoints, untrusted input); normalization; diff; lint                                          | unit tests; integration tests with a least-privilege role                                                                                   |
| Reports                   | text, JSON, Markdown, GitHub annotations; escaping; no injection from captures                                                                             | unit tests including a hostile capture                                                                                                      |
| CLI                       | `init`, `capture`, `analyze`, `baseline`, `compare`, `plans`, `report`; exit codes 0/1/2                                                                   | in-process CLI tests; CLI against PostgreSQL                                                                                                |
| GitHub Action             | bundled node24 action: annotations, summary, PR comment (fork-aware), outputs                                                                              | unit tests with a fake GitHub API; committed bundle run as a subprocess; `action.yml` checked against the code; CI self-test on the example |
| Python package            | psycopg 3, SQLAlchemy 2, Django 5.2/6.1, pytest plugin, `query_budget`                                                                                     | 161 pytest tests against PostgreSQL 18 on Python 3.11 to 3.14                                                                               |
| Examples                  | node-postgres + Vitest; SQLAlchemy + pytest                                                                                                                | `scripts/check-examples.sh`: the fixed code passes and the N+1 fails                                                                        |
| Benchmarks                | fingerprinting, recording, and `pg` round-trip overhead                                                                                                    | `benchmarks/overhead.mjs` (numbers in the README)                                                                                           |
| Docs                      | README, research, competitive analysis, architecture, roadmap, guides, security model, limitations                                                         |                                                                                                                                             |
| Project                   | CI, release workflow, Dependabot, issue and PR templates, security policy, code of conduct, contributing guide, changelog                                  | actionlint                                                                                                                                  |

## Test results

Local run on 2026-12-16 (macOS, Node.js 24.11, PostgreSQL 18.7 in Docker):

| Suite                                                                              | Result                                         |
| ---------------------------------------------------------------------------------- | ---------------------------------------------- |
| Node.js unit (Vitest), including Vitest/Jest end-to-end runs and the action bundle | 303 passed                                     |
| Node.js integration (PostgreSQL 18)                                                | 26 passed                                      |
| Python (pytest, PostgreSQL 18, cross-language required)                            | 161 passed (Python 3.12; CI runs 3.11 to 3.14) |
| Examples (`scripts/check-examples.sh`)                                             | 4/4 checks                                     |
| ESLint, Prettier, `tsc --noEmit` (all packages), ruff, ruff format, mypy (strict)  | clean                                          |
| actionlint (workflows)                                                             | clean                                          |

CI on GitHub for the released commit (`caf1d38`, [run](https://github.com/chr777/querybudget/actions/runs/49760582453)): all eight jobs passed.

| Job                     | Result                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Node.js 22 and 24       | 303 unit and 26 integration tests (PostgreSQL 18 service), build, action bundle drift check, typecheck; lint on Node 24 |
| Python 3.11 to 3.14     | 161 tests each, with the Node.js CLI required for the cross-language tests; ruff and mypy on 3.13; wheel build          |
| Examples                | the fixed code passes and the N+1 fails, for Node.js and Python                                                         |
| GitHub Action self-test | the action (`uses: ./`) passes the fixed example (26 queries) and fails the naive one (1 N+1, 1 budget violation)       |

After publishing, the release was checked from outside the repository:

- The assets were downloaded and match `SHA256SUMS`.
- The README's `npm install` command, run against the release URLs in an empty project, installed the packages. A Vitest test with a loop over `pg` was then captured, and `querybudget analyze` exited 1 with an N+1 error at the loop's line. A loop caught by `.not.toHaveNoNPlusOne()` became info.
- The README's `pip install` command installed the wheel in a fresh Python 3.13 environment. `query_budget(max_queries=5)` passed 3 SQLAlchemy queries and raised `QueryBudgetError` at 8.

## Issues found and fixed through dogfooding

Running the examples end to end found real bugs, which are fixed and covered by tests:

- Call sites pointed into QueryBudget itself when source maps were applied (monorepos), and paths outside the working directory were stored as absolute paths. Absolute paths would leak home directories into committed baselines.
- `registerInternalPath` registered a whole `src/` folder for any file inside it.
- The analyzer ignored the N+1 settings of inline checks, and it failed CI on violations a test had deliberately triggered and caught.
- `pytest --querybudget` kept stale capture files across runs, so they were analyzed twice.
- `action.yml` was invalid YAML (unquoted `: ` in descriptions).
- `instrumentPool` didn't type-check with a real `pg.Pool`.
- Call-site snapshots were taken for every pooled query, even though they're only kept for the 2nd and 3rd execution. Fixing this cut the overhead from about 19 µs to about 7 µs per round trip.
- Text reports printed newlines and control characters from capture files. A malicious capture could have injected GitHub workflow commands.

The first CI runs found problems that local runs had hidden:

- pnpm 12 fails a fresh install when dependency build scripts are neither approved nor denied. None is needed, so `pnpm-workspace.yaml` denies them.
- `astral-sh/setup-uv` has no floating `v10` tag; the workflows pin `v10.4.2`.
- Type-aware lint and `tsc` need the generated Prisma client, so CI and the release workflow generate it first.
- `FORCE_COLOR=1` in CI coloured the Jest subprocess output that a test matched on.
- The SQLAlchemy tests didn't accept a `postgres://` `DATABASE_URL`.

## Known limitations

See [docs/limitations.md](docs/limitations.md). The most important ones:

- PostgreSQL only.
- Only `pg` among Node.js drivers.
- Knex, Kysely, Sequelize and MikroORM are untested.
- psycopg2 and asyncpg are untested.
- Concurrent tests within one file can't be attributed precisely.
- Plans reflect the CI database, not production. QueryBudget doesn't import production statistics; PostgreSQL 18 doesn't make that work on a small database, as RESEARCH.md shows.
- Not on npm or PyPI yet.

## Remaining tasks

- Publish `@querybudget/*` to npm and `querybudget` to PyPI. This needs the maintainer's registry accounts; npm was not authenticated in the build environment.
- Review Dependabot's first pull request, which moves TypeScript from 6 to 7 and `@types/node` from 24 to 26 (both major versions).
- Integration tests for Knex, Kysely, Sequelize, MikroORM, psycopg2 and asyncpg.
- Fastify and Hono request scopes.

## Next steps

See [docs/ROADMAP.md](docs/ROADMAP.md). Next up are registry publishing with provenance, the untested integrations, and a per-scope query-count diff table in the PR comment.
