# CLI

```text
querybudget <command> [options]
```

`querybudget` is installed by `@querybudget/cli` (Node.js 22.12+). Every command looks for `querybudget.config.json`, or `.ts`/`.mts`/`.js`/`.mjs`/`.cjs`, starting in the current directory and walking upward. Use `-c, --config <file>` to point at a specific file.

**Exit codes**

| Code | Meaning                                                                                                                                      |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `0`  | passed (or nothing to fail on)                                                                                                               |
| `1`  | the report failed: findings at or above `failOn`; or `baseline --check` found a stale baseline; or `capture` passes on the child's exit code |
| `2`  | usage error, invalid input file, or a runtime error such as a database connection failure. Set `QUERYBUDGET_DEBUG=1` for a stack trace       |

**Output formats** (`-f, --format`): `text` (default, colored on a TTY; honors `NO_COLOR`, `FORCE_COLOR`, `--color` and `--no-color`), `json`, `markdown`, and `github`, which is text plus `::error`/`::warning` workflow commands.

## `init`

Detects the project and writes `querybudget.config.json`.

```text
$ npx querybudget init
Detected:
  Node.js project (pnpm, vitest)
  ✓ node-postgres (pg): instrumentPg(pg) records every query.
  ✓ Drizzle ORM: drizzle-orm/node-postgres runs on pg and is captured.

Wrote /work/app/querybudget.config.json
Added 3 entries to .gitignore

Next steps:
  1. Node.js: install the packages (see the README: they are not on npm yet), then call instrumentPg(pg) once before creating pools.
  2. Vitest: add '@querybudget/vitest/setup' to test.setupFiles.
  3. Run your tests through `querybudget capture -- <test command>`, then `querybudget analyze`.
  4. Commit a baseline with `querybudget baseline` to catch regressions in pull requests.
```

It reads `package.json` dependencies, lock files, `pyproject.toml`, `requirements*.txt`, `setup.cfg` and `Pipfile`. Each driver, ORM and test runner is reported as supported, partial or unsupported, with a reason. Options: `--force` overwrites an existing config, `--dry-run` prints the config without writing it, and `--no-gitignore` leaves `.gitignore` alone.

## `capture -- <command…>`

Runs your test command with capture enabled. It sets `QUERYBUDGET_CAPTURE=1`, `QUERYBUDGET_DIR` and `QUERYBUDGET_RUN_ID`.

```sh
npx querybudget capture -- npx vitest run
npx querybudget capture -- pytest
npx querybudget capture -- sh -c "vitest run && pytest"   # several runners, one run
```

- It empties `<dir>/captures` first. Pass `--append` to keep earlier files.
- The command runs without a shell (except on Windows), so shell syntax needs `sh -c`.
- Signals are forwarded, and the exit code is the command's own.
- Afterwards it prints `captured N queries in M scopes (F files) → <dir>/captures`. If nothing was captured, it says so and lists what to check (the instrumentation and the test runner setup).

Options: `-d, --dir <directory>` (default `capture.directory`, `.querybudget`).

## `analyze [captures]`

Analyzes captures (a file or directory; default `<capture.directory>/captures`).

- `--baseline <file>`: compare query counts and plans with a baseline. Default: `compare.baseline` if the file exists. `--no-baseline` turns it off.
- `--plans <file>`: plans from `querybudget plans`. Default: `<dir>/plans.json` if it exists. `--no-plans` turns it off.
- `--fail-on critical|error|warning|never`: overrides `failOn`.
- `-o, --out <file>`: write the formatted report to a file. `--json <file>`: also write the JSON report.
- `--verbose`: include info-level findings in text output.

In text mode, a one-line summary goes to stderr so that stdout stays clean for piping.

## `baseline [captures]`

Writes the baseline to commit (default `compare.baseline`, `.querybudget/baseline.json`):

- query counts per scope and fingerprint;
- plan signatures, when plans are available;
- the known findings at warning level and above.

The file is **byte-stable**: the same captures always produce the same bytes, so diffs only show real changes.

```text
$ npx querybudget baseline
Baseline written: .querybudget/baseline.json (42 scopes, 17 plans, 3 known findings)
```

- `--check` writes nothing. It exits 1 when the baseline is missing or would change, which is useful in CI to make sure it gets updated with the code.
- An empty capture set is refused, so a broken capture can't wipe the baseline.
- `--plans <file>` and `--no-plans` work as in `analyze`.

## `compare <base> [head]`

Reports only what changed. `<base>` is either a baseline file, recognized by its `format` field, or a capture file or directory from the base branch. `[head]` defaults to the current captures.

Findings that also exist in the base are dropped; what remains is new findings, query-count increases and plan regressions. `--plans` gives the head plans and `--base-plans` the base plans when the base is a capture directory.

```sh
git stash && npx querybudget capture -d /tmp/base -- npm test && git stash pop
npx querybudget capture -- npm test
npx querybudget compare /tmp/base/captures
```

## `plans [captures]`

Collects generic execution plans for the captured statements. See [plans.md](plans.md) for the safety model.

```sh
QUERYBUDGET_DATABASE_URL=postgres://ci_reader@localhost/app_test npx querybudget plans
# Collected 17 plans (1 failed, 3 skipped) from PostgreSQL 18.7
```

- The connection string is read from an environment variable only: `--database-url-env <NAME>`, default `QUERYBUDGET_DATABASE_URL`, then `DATABASE_URL`. It is never accepted as an argument.
- `--statement-timeout <ms>` defaults to 5000 and `--lock-timeout <ms>` to 1000.
- `--refresh-statistics` runs `ANALYZE` on the captured tables first (statistics only, nothing is executed). It needs `MAINTAIN` or ownership.
- `--no-raw` doesn't store the raw EXPLAIN JSON next to the normalized plan.
- `-o, --out <file>` defaults to `<dir>/plans.json`.

Statements that fail to plan, for example with permission denied (`42501`), are recorded as `failed` with a sanitized reason. They don't stop the run.

## `report <report.json>`

Re-renders a JSON report written by `analyze --json` or `compare --json`, for example as Markdown for a comment:

```sh
npx querybudget report .querybudget/report.json --format markdown -o comment.md
```

## Environment variables

| Variable                                   | Used by  | Meaning                                            |
| ------------------------------------------ | -------- | -------------------------------------------------- |
| `QUERYBUDGET_CAPTURE=1`                    | runtimes | write capture files (set by `capture`)             |
| `QUERYBUDGET_DIR`                          | runtimes | capture directory (set by `capture`)               |
| `QUERYBUDGET_RUN_ID`                       | runtimes | groups capture files of one run (set by `capture`) |
| `QUERYBUDGET_DATABASE_URL`, `DATABASE_URL` | `plans`  | connection string for plan collection              |
| `QUERYBUDGET_DEBUG=1`                      | CLI      | print stack traces for unexpected errors           |
| `NO_COLOR`, `FORCE_COLOR`                  | CLI      | color control                                      |
