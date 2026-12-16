# Contributing to QueryBudget

Thanks for helping. Bug reports, integration reports ("works with Kysely", "breaks with psycopg2"), documentation fixes and code are all welcome.

## Ground rules

- **Correctness and honesty over features.** An integration is "tested" only once it has tests against a real PostgreSQL. Don't add an adapter just to list it.
- **Privacy is a feature.** Never persist parameter values, error messages, absolute paths or credentials by default. See [docs/security.md](docs/security.md).
- **Parity.** A change to fingerprinting or detection must be made in both TypeScript and Python, and covered by the conformance vectors in [`conformance/`](conformance).
- Be kind. This project follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

You need Node.js 24 (see `.nvmrc`; 22.12+ works), pnpm 12, Docker for PostgreSQL, and [uv](https://docs.astral.sh/uv/) for Python.

```sh
pnpm install
pnpm db:up                 # PostgreSQL 18 on localhost:54329 (docker compose)
pnpm build                 # all packages, including the GitHub Action bundle
```

## Checks

| Command                                                                           | What it runs                                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm lint` / `pnpm format:check`                                                 | ESLint (type-aware) and Prettier                                                         |
| `pnpm typecheck`                                                                  | `tsc --noEmit` in every package                                                          |
| `pnpm test`                                                                       | unit tests: core, pg, cli, action, vitest/jest end-to-end fixtures, schemas, conformance |
| `pnpm test:integration`                                                           | against PostgreSQL: pg, Prisma, Drizzle, TypeORM, middleware, plans, CLI                 |
| `pnpm examples`                                                                   | `scripts/check-examples.sh`: both examples, fixed and with the N+1                       |
| `pnpm bench`                                                                      | overhead benchmarks                                                                      |
| `cd python && uv sync && uv run pytest`                                           | Python: conformance, runtime, plugin, psycopg, SQLAlchemy, Django, cross-language        |
| `cd python && uv run ruff check . && uv run ruff format --check . && uv run mypy` | Python lint and types                                                                    |

Integration tests use `DATABASE_URL` when it is set, or the docker compose database otherwise. In CI (`CI=1`) the Python database tests and the cross-language test must run (`QB_REQUIRE_NODE=1`); locally, they skip when PostgreSQL or the built CLI is missing.

The Prisma client used by the integration tests is generated: `pnpm --filter @querybudget/integration-tests generate`.

## Changing things

- **SQL fingerprinting or N+1 rules.** Update `packages/core/src/sql` (or `analysis`) **and** `python/src/querybudget/sql` (or `analysis`). Add cases to `conformance/*.json`. If fingerprints change, bump `FINGERPRINT_VERSION` in both languages and regenerate the golden file with `QB_UPDATE_CONFORMANCE=1 pnpm test conformance`. Review the diff line by line, and call it out in the changelog, because it invalidates baselines.
- **File formats (Zod schemas in `packages/core/src/model`).** Regenerate the published JSON Schemas with `QB_UPDATE_SCHEMAS=1 pnpm test schemas`. Python captures must still validate, so update `python/src/querybudget/runtime.py` too.
- **The GitHub Action.** Edit `packages/github-action/src`, then run `pnpm build` and commit `packages/github-action/dist/index.mjs`. CI fails when the committed bundle differs from a fresh build. A test also checks that `action.yml` declares exactly the inputs and outputs the code uses.
- **Docs.** Keep [PROGRESS.md](PROGRESS.md) and the integration table in the README truthful.

## Commits and pull requests

- Keep commits focused, with messages in the imperative mood ("Add Kysely integration test").
- Every pull request runs the full CI. Please include tests: integration tests for anything touching a driver or ORM.
- Note user-facing changes under "Unreleased" in [CHANGELOG.md](CHANGELOG.md).

## Releasing (maintainers)

1. `node scripts/set-version.mjs X.Y.Z` updates every `package.json`, the core `VERSION` and the Python `_version.py`; a test checks that they match.
2. Update `CHANGELOG.md`, then run `pnpm build` (this refreshes the action bundle) and commit.
3. Tag and push: `git tag vX.Y.Z && git push origin vX.Y.Z`. The release workflow builds the npm tarballs and the Python wheel and sdist, and attaches them to a GitHub release.
4. Move the action's major tag: `git tag -f v1 vX.Y.Z && git push -f origin v1` (only for compatible releases).
5. Publishing to npm and PyPI is manual for now (`pnpm -r publish --access public`, `uv publish`) and needs the maintainer's registry credentials.
