# Configuration

QueryBudget reads `querybudget.config.json` (JSON works for Node.js and Python), or `querybudget.config.ts`/`.mts`/`.js`/`.mjs`/`.cjs` (Node.js only). It looks in the working directory and walks upward until it finds one, stopping at the repository root (`.git`). Python only reads the JSON file and uses defaults if the first config it finds is a JavaScript or TypeScript file.

Every field is optional. The JSON Schema at `packages/core/schemas/config.schema.json` gives editor completion through `$schema`.

```json
{
  "$schema": "https://raw.githubusercontent.com/chr777/querybudget/main/packages/core/schemas/config.schema.json",
  "capture": { "directory": ".querybudget", "sql": "normalized", "params": "hashed" },
  "nPlusOne": { "threshold": 5, "ignore": [] },
  "budgets": { "default": {}, "global": {}, "rules": [] },
  "plans": { "minRows": 1000, "costIncreaseRatio": 2 },
  "compare": { "baseline": ".querybudget/baseline.json", "newFindingsOnly": false },
  "failOn": "error"
}
```

In TypeScript, `defineConfig` from `@querybudget/core` gives you types:

```ts
// querybudget.config.ts (Node.js 22.18+, or use .mjs)
import { defineConfig } from '@querybudget/core';
export default defineConfig({ nPlusOne: { threshold: 3 } });
```

## `capture`

| Field                | Default          | Meaning                                                                                                                                             |
| -------------------- | ---------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabled`            | `false`          | write capture files. Usually left off and enabled by `querybudget capture`, `QUERYBUDGET_CAPTURE=1` or `pytest --querybudget`                       |
| `directory`          | `".querybudget"` | where `captures/`, `plans.json` and reports go                                                                                                      |
| `sql`                | `"normalized"`   | `"raw"` also stores the exact SQL text, literals included. For local debugging only                                                                 |
| `params`             | `"hashed"`       | `"hashed"`: count, types and a keyed hash (needed to tell N+1 from repeated identical queries). `"types"`: count and types. `"none"`: count only    |
| `stackTraces`        | `"repeated"`     | call sites for the 2nd and 3rd execution of each statement in a scope (cheap and enough to locate loops). Alternatives are `"always"` and `"never"` |
| `maxQueriesPerScope` | `10000`          | statements beyond this are counted but not stored                                                                                                   |
| `errorMessages`      | `false`          | store sanitized database error messages. By default only the SQLSTATE code is stored                                                                |

## `nPlusOne`

| Field                  | Default | Meaning                                                                                        |
| ---------------------- | ------- | ---------------------------------------------------------------------------------------------- |
| `enabled`              | `true`  |                                                                                                |
| `threshold`            | `5`     | minimum executions of one fingerprint in one scope before it can be reported                   |
| `includeWrites`        | `true`  | report repeated INSERT/UPDATE/DELETE as N+1 writes                                             |
| `pollingMinIntervalMs` | `50`    | identical statements at a regular interval at least this long are classified as polling (info) |
| `ignore`               | `[]`    | suppression rules, see below                                                                   |

Inline checks can override these settings for their own block, for example `queryBudget(budget, fn, { nPlusOne: { threshold: 10 } })` or `query_budget(..., n_plus_one={"threshold": 10})`. The override is recorded in the capture, and `querybudget analyze` applies it to that block too.

## Suppressing findings

There are three ways to suppress a finding, from narrowest to broadest:

1. **In the SQL**: a comment directive in the statement itself.

   ```sql
   SELECT * FROM settings WHERE key = $1 /* querybudget:ignore n-plus-one */
   ```

   `querybudget:ignore` without a rule ignores the statement for N+1 detection and budget counting. You can name a rule: `n-plus-one` or `budget`.

2. **In code**: `ignoreQueries(() => …)` in Node.js, or `with ignore_queries():` in Python. Statements inside are not recorded at all, which is useful for seeding data inside a measured test.
3. **In the config**: `nPlusOne.ignore` and `plans.ignore` rules.

   ```json
   { "fingerprint": "2282f767c0d4b7fb", "reason": "batched by DataLoader upstream" }
   { "pattern": "FROM feature_flags", "reason": "cached" }
   { "pattern": "/^SELECT .* FROM pg_catalog/i" }
   { "scope": "*legacy report*" }
   ```

   `pattern` is a substring of the normalized SQL, or a `/regex/flags`. `scope` is a glob matched against the scope name and against `file > name`. The fields of one rule are combined with AND, and every rule should have a `reason`.

## `budgets`

A **budget** limits what a scope may do:

| Limit                      | Counts                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| `maxQueries`               | statements (excluding BEGIN/COMMIT/SAVEPOINT/SET and similar unless `countUtility: true`) |
| `maxQueriesPerFingerprint` | executions of any single statement shape                                                  |
| `maxWrites`                | INSERT/UPDATE/DELETE/MERGE statements                                                     |
| `maxQueryDurationMs`       | slowest single statement                                                                  |
| `maxTotalDurationMs`       | total database time in the scope                                                          |
| `maxNPlusOne`              | N+1 findings (reads and writes) inside the scope, nested scopes included                  |

Each limit is either a number, which is reported at the budget's `level` (default `"error"`), or `{ "warn": n, "error": m }`.

There are three levels of budget:

- **`budgets.default`** applies to every test and request scope.
- **`budgets.rules`** applies per scope, matched by glob on the scope name (or `file > name`), optionally restricted by `kind` (`test`, `request`, `budget` or `custom`). Rules are merged over the default in order, so later rules win.
- **`budgets.global`** applies once to the whole run (all scopes together).

```json
{
  "budgets": {
    "default": { "maxQueriesPerFingerprint": { "warn": 10 }, "maxNPlusOne": 0 },
    "rules": [
      { "match": "GET /api/orders*", "kind": "request", "maxQueries": { "warn": 10, "error": 20 } },
      { "match": "test/admin/*", "maxQueries": 100, "level": "warning" }
    ],
    "global": { "maxTotalDurationMs": { "warn": 60000 } }
  }
}
```

**Inline budgets** live in the test itself: `queryBudget(...)`, `toRespectQueryBudget(...)`, `@pytest.mark.query_budget(...)` and `with query_budget(...)`. They fail the test immediately, and they are also recorded so that the CLI report includes them. A violation that the test expected and caught is reported as info and never fails `analyze`.

## `plans`

| Field                | Default | Meaning                                                                                 |
| -------------------- | ------- | --------------------------------------------------------------------------------------- |
| `enabled`            | `true`  | use plans when a plans file is present                                                  |
| `minRows`            | `1000`  | estimated rows at which a new sequential scan or sort is an error rather than a warning |
| `costIncreaseRatio`  | `2`     | current / baseline total cost reported as a regression                                  |
| `minCostDelta`       | `100`   | ignore cost changes smaller than this (planner units)                                   |
| `seqScanCostWarning` | `10000` | flag a filtered sequential scan above this cost even without a baseline                 |
| `ignore`             | `[]`    | same rule format as `nPlusOne.ignore`                                                   |

## `compare`

| Field                   | Default                        | Meaning                                                                                                 |
| ----------------------- | ------------------------------ | ------------------------------------------------------------------------------------------------------- |
| `baseline`              | `".querybudget/baseline.json"` | baseline file used by `analyze`, `baseline` and the action                                              |
| `warnOnIncrease`        | `true`                         | any query-count increase against the baseline is a warning                                              |
| `errorIncreaseAbsolute` | `3`                            | an increase is an error when it is at least this many queries…                                          |
| `errorIncreasePercent`  | `25`                           | …and at least this percentage of the baseline count                                                     |
| `newFindingsOnly`       | `false`                        | findings already recorded in the baseline become info and can't fail the run, so only new problems fail |

## `failOn`

The lowest severity that makes `analyze`, `compare` and the action fail: `"critical"`, `"error"` (default), `"warning"` or `"never"`.

## Python settings

The pytest plugin and the runtimes read the same JSON file, specifically the `capture` and `nPlusOne` sections. Django settings add request budgets:

```python
QUERYBUDGET = {
    "request_budget": {"max_queries": 20, "max_n_plus_one": 0},
    "on_violation": "log",   # "raise" (useful in tests) or "ignore"
}
```
