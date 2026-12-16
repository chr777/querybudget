# Roadmap

Where QueryBudget is going. Items move into [CHANGELOG.md](../CHANGELOG.md) when they ship, and [PROGRESS.md](../PROGRESS.md) tracks the current state in detail. Priorities follow user feedback, so please open an issue if something here (or missing from here) matters to you.

## Done in 0.1.0

- Query capture for node-postgres (with Prisma 7 + adapter-pg, Drizzle and TypeORM tested), psycopg 3, SQLAlchemy 2 and Django; Vitest, Jest and pytest integrations; request middleware for Express/Connect/`node:http` and Django.
- Versioned capture, baseline, plans and report formats, with published JSON Schemas.
- A PostgreSQL-aware SQL fingerprinting implementation, identical in TypeScript and Python (shared conformance vectors).
- N+1 detection: N+1 reads and writes, identical repeats, polling, batch loading and read-after-write, with severity, confidence, source location and remediation.
- Query budgets: inline, per test, per request and global, with warning and error levels.
- A committed, byte-stable baseline; `compare` for pull requests; `newFindingsOnly` for adoption.
- Safe generic plan collection (`EXPLAIN (GENERIC_PLAN)`, read-only, timeouts) and a plan diff.
- The CLI (`init`, `capture`, `analyze`, `baseline`, `compare`, `plans`, `report`) and a GitHub Action with annotations, job summary and PR comment.

## Next (0.2)

- **Publish to npm and PyPI**, with provenance (npm `--provenance`, PyPI trusted publishing), so installation no longer goes through release assets.
- **Tests for Knex, Kysely, Sequelize and MikroORM** on `pg`, moving them from "untested" to "tested" (or documenting what breaks).
- **psycopg2 and asyncpg** under SQLAlchemy and Django: add tests, and fix what they reveal.
- **Fastify and Hono request scopes** (Fastify hooks, Hono middleware), plus a Next.js route handler recipe.
- **`querybudget explain <fingerprint>`**: print the plan, the statement and every scope that ran it.
- **A Markdown report diff view** in the PR comment: a per-scope table of query counts, base → head.

## Later

- **`node:test` and Mocha** test integrations; a Django `TestCase` mixin for projects without pytest.
- **Better attribution for `test.concurrent`** by correlating with Vitest's per-test context, if the runner exposes enough.
- **Capture sampling and size limits** for very large suites (sharded captures, compressed artifacts).
- **SARIF output** for GitHub code scanning.
- **More plan checks**: estimated-vs-actual row warnings for statements the user explicitly allows to run with `EXPLAIN ANALYZE` against a disposable database (opt-in, never the default).
- **Other databases**: only if the design holds up. MySQL would need its own lexer rules and plan model.

## Not planned

- **Running `EXPLAIN ANALYZE` against production, or anything else automatically.** QueryBudget never executes captured statements.
- **Exporting production statistics into CI.** It doesn't reproduce production plans on stock PostgreSQL, and it leaks data (see [RESEARCH.md](RESEARCH.md#planner-statistics)). We will revisit this only if PostgreSQL itself changes.
- **Production monitoring.** That's what APM tools are for; QueryBudget is a pre-merge gate.
