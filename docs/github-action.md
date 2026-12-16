# GitHub Action

```yaml
- uses: chr777/querybudget@v1
```

The action runs on `node24`, and the analyzer is bundled into the action itself, so there is nothing to install. It works for Node.js and Python projects. It analyzes capture files and reports findings as annotations on the lines that issued the queries, in the job summary, optionally in one pull request comment, and in its exit status.

## Permissions

The action needs no secrets and no personal access token.

```yaml
permissions:
  contents: read
  pull-requests: write # only needed with `comment: true`
```

`github-token` defaults to the workflow's `GITHUB_TOKEN`, and the action only uses it to create or update its pull request comment. GitHub gives pull requests from **forks** a read-only token. When the comment can't be written (HTTP 403 or 404), the action logs a warning that explains why, and the report stays in the job summary and annotations. Don't switch to `pull_request_target` just to post comments, because that runs untrusted code with write permissions.

The database URL and the token are masked in the log.

## Typical workflows

### Node.js: run the tests through the action

```yaml
name: queries
on: pull_request
permissions: { contents: read, pull-requests: write }
jobs:
  querybudget:
    runs-on: ubuntu-latest
    services:
      postgres:
        image: postgres:18
        env: { POSTGRES_PASSWORD: postgres }
        ports: ['5432:5432']
        options: --health-cmd pg_isready --health-interval 2s --health-retries 30
    env:
      DATABASE_URL: postgres://postgres:postgres@localhost:5432/postgres
    steps:
      - uses: actions/checkout@v7
      - uses: actions/setup-node@v7
        with: { node-version: 24, cache: npm }
      - run: npm ci
      - uses: chr777/querybudget@v1
        with:
          run: npx vitest run
          collect-plans: true
          database-url: ${{ env.DATABASE_URL }}
          comment: true
```

### Python: capture with pytest, analyze with the action

```yaml
- uses: astral-sh/setup-uv@v10.4.2
- run: uv sync --locked
- run: uv run pytest --querybudget # writes .querybudget/captures/pytest-*.json
- uses: chr777/querybudget@v1
  if: ${{ !cancelled() }} # report even when tests failed
```

### Catching regressions with a committed baseline

1. Locally or on `main`, generate a baseline and commit it:

   ```sh
   npx querybudget capture -- npm test && npx querybudget plans && npx querybudget baseline
   git add .querybudget/baseline.json
   ```

2. The action uses `compare.baseline` automatically when the file exists. Query-count increases and plan regressions are then reported against it.

3. Optionally, make sure the baseline is updated together with intentional changes:

   ```yaml
   - run: npx querybudget baseline --check
   ```

For an existing codebase, set `"compare": { "newFindingsOnly": true }`. Findings that are already in the baseline are then reported as info, and only new ones fail.

### Comparing with the base branch (no committed baseline)

Run the base branch's tests in the same job, then pass their captures as `base`:

```yaml
- uses: actions/checkout@v7
  with: { ref: '${{ github.base_ref }}', path: base }
- run: cd base && npm ci && npx querybudget capture -- npx vitest run
- uses: chr777/querybudget@v1
  with:
    run: npx vitest run
    base: base/.querybudget/captures
```

In compare mode, only changes are reported: new findings, query-count increases and plan regressions. Problems that also exist in the base are left out.

## Inputs

| Input               | Default               | Description                                                                                                                         |
| ------------------- | --------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `run`               |                       | command, run through the shell, that executes your tests with capture enabled. Leave it empty when an earlier step already captured |
| `working-directory` | `.`                   | directory with the config and captures                                                                                              |
| `config`            |                       | config file (default: `querybudget.config.*` found from `working-directory`)                                                        |
| `captures`          |                       | capture file or directory (default: `capture.directory`)                                                                            |
| `baseline`          |                       | baseline file (default: `compare.baseline` if it exists); `false` disables it                                                       |
| `base`              |                       | compare mode: a baseline file or base-branch captures                                                                               |
| `plans`             |                       | plans file from `querybudget plans`, or the output path for `collect-plans`                                                         |
| `collect-plans`     | `false`               | run `EXPLAIN (GENERIC_PLAN)` for captured statements (see [plans.md](plans.md))                                                     |
| `database-url`      |                       | connection string for `collect-plans`; masked. Use a CI database, never production                                                  |
| `fail-on`           |                       | `critical`, `error`, `warning` or `never` (default from the config: `error`)                                                        |
| `annotations`       | `true`                | emit file annotations                                                                                                               |
| `summary`           | `true`                | write the report to the job summary                                                                                                 |
| `comment`           | `false`               | create or update one pull request comment (needs `pull-requests: write`)                                                            |
| `github-token`      | `${{ github.token }}` | used only for the comment                                                                                                           |
| `report`            |                       | path of the JSON report (default `<capture directory>/report.json`)                                                                 |

## Outputs

| Output              | Description                                 |
| ------------------- | ------------------------------------------- |
| `status`            | `passed` or `failed`                        |
| `report`            | path of the JSON report                     |
| `findings`          | findings at warning level or above          |
| `n-plus-one`        | N+1 patterns, excluding info                |
| `budget-violations` | budget violations, excluding info           |
| `regressions`       | query-count increases plus plan regressions |
| `queries`           | captured queries                            |

## Exit status

The step fails when the report fails (findings at or above `fail-on`). It also fails when the `run` command fails. In that case the report is still written and shown, so you see both.

## Versioning

`v1` is the action's major-version tag. It versions the action's interface (its inputs, outputs and behavior), and it is moved forward to each compatible release. It currently points at release `v0.1.0`; the npm and Python packages are still 0.x. For full reproducibility, pin a release tag (`@v0.1.0`) or a commit SHA. The action source is in `packages/github-action`, and CI checks that the committed bundle matches a fresh build.
