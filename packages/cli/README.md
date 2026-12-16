# @querybudget/cli

The `querybudget` command from [QueryBudget](https://github.com/chr777/querybudget). It analyzes captures from Node.js and Python test suites for N+1 queries, query budget violations, query-count regressions against a committed baseline, and execution plan regressions.

```sh
npx querybudget init                      # detect the project, write querybudget.config.json
npx querybudget capture -- npx vitest run # or: -- pytest
npx querybudget analyze                   # text, --format json|markdown|github
npx querybudget baseline                  # commit .querybudget/baseline.json
npx querybudget compare <base>            # only what changed
QUERYBUDGET_DATABASE_URL=… npx querybudget plans   # EXPLAIN (GENERIC_PLAN) only
```

Exit codes: `0` passed, `1` findings at or above `failOn`, `2` usage or runtime error. Requires Node.js 22.12+.

Documentation: [CLI reference](https://github.com/chr777/querybudget/blob/main/docs/cli.md) · [Configuration](https://github.com/chr777/querybudget/blob/main/docs/configuration.md) · [GitHub Action](https://github.com/chr777/querybudget/blob/main/docs/github-action.md)

License: MIT
