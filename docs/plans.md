# Execution plans

QueryBudget can collect the planner's plan for every statement your tests ran and compare it with the plans recorded in the baseline. It reports changes such as a new sequential scan, a lost index, a new sort, a different join strategy or a large cost increase. It also flags expensive filtered sequential scans even without a baseline.

## Collecting plans

```sh
npx querybudget capture -- npm test
QUERYBUDGET_DATABASE_URL=postgres://ci_reader:…@localhost:5432/app_test npx querybudget plans
npx querybudget analyze                 # uses .querybudget/plans.json when present
```

With the GitHub Action, set `collect-plans: true` and `database-url: …`.

## What runs against the database

For each distinct captured statement:

```sql
BEGIN READ ONLY;
SET LOCAL statement_timeout = 5000;     -- --statement-timeout
SET LOCAL lock_timeout = 1000;          -- --lock-timeout
SAVEPOINT querybudget_plan;
EXPLAIN (GENERIC_PLAN, FORMAT JSON, COSTS) <normalized statement with $1, $2, …>;
RELEASE SAVEPOINT querybudget_plan;     -- or ROLLBACK TO SAVEPOINT on failure
…
ROLLBACK;
```

- **Nothing is executed.** `EXPLAIN` without `ANALYZE` only plans. QueryBudget **never** runs `EXPLAIN ANALYZE`, whatever the configuration.
- **Read-only, enforced by the server.** The transaction is `READ ONLY`. If anything tried to execute a write, PostgreSQL would refuse it ("cannot execute UPDATE in a read-only transaction").
- **Bounded.** Each statement has a statement and lock timeout. A failure, such as a timeout or missing permission, is recorded as `failed` with a sanitized reason, and the next statement continues from the savepoint.
- **Untrusted input.** Capture files can come from a pull request, so the statement text is re-analyzed rather than trusted. Only a single `SELECT`, `INSERT`, `UPDATE`, `DELETE` or `MERGE` whose constants have all been replaced by placeholders is planned. Everything else is recorded as `skipped` with a reason: utility statements, `SET`/`SHOW`, DDL, multiple statements, or text with inline constants.
- **Generic plans.** `GENERIC_PLAN` (PostgreSQL 16+) plans statements with `$n` placeholders without values. On older servers the command refuses to run.

**`--refresh-statistics`** is off by default. When set, plain `ANALYZE <table>` runs for each captured table before planning, so the planner works from current statistics on the CI database. `ANALYZE` reads the table and updates statistics; it doesn't change data. It needs `MAINTAIN` (PostgreSQL 17+) or table ownership.

## Least privilege

Create a role for plan collection with `SELECT` only:

```sql
CREATE ROLE querybudget_plans LOGIN PASSWORD '…';
GRANT USAGE ON SCHEMA public TO querybudget_plans;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO querybudget_plans;
```

That's enough to plan `SELECT` statements. Planning writes (`EXPLAIN INSERT …`) needs the corresponding privilege on the table, even though nothing is executed; without it, those statements are recorded as failed (`42501`). The integration tests run plan collection as exactly this kind of role.

The connection string comes from an environment variable only. It never appears on the command line, and it is removed from error messages. In GitHub Actions, it is masked.

**Never point plan collection at production.** It is designed for the CI database your tests already use.

## What is stored

`plans.json` (`querybudget/plans` v1) holds one entry per fingerprint:

- the status (`ok`, `failed` or `skipped`, with a reason);
- the normalized plan: node types, relations, indexes, join types, sort keys, estimated rows, and startup and total cost;
- a **signature** of the plan's structure, without costs;
- the raw EXPLAIN JSON, unless `--no-raw` is given.

The server version is recorded too. The baseline stores the normalized plans that `analyze` compares against.

## What is reported

With a baseline, each plan is compared with the baseline's plan for the same fingerprint:

| Code                    | Meaning                                                                         | Severity                                                                                       |
| ----------------------- | ------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `seq-scan-introduced`   | a sequential scan appears on a relation that was read through an index          | error from `plans.minRows` estimated rows, otherwise warning                                   |
| `index-changed`         | a different index is used for a relation                                        | info                                                                                           |
| `join-strategy-changed` | the join between two relations changed type                                     | error when it became a Nested Loop over at least `plans.minRows` outer rows, otherwise warning |
| `sort-introduced`       | a new Sort node                                                                 | error from `plans.minRows` estimated rows, otherwise warning                                   |
| `cost-increase`         | total cost grew by at least `plans.costIncreaseRatio`× and `plans.minCostDelta` | error at 5× the ratio, otherwise warning                                                       |
| `rows-increase`         | estimated rows grew at least 10× and reached `plans.minRows`                    | warning                                                                                        |
| `structure-changed`     | the plan signature changed in another way                                       | info                                                                                           |

When the baseline has no plan for a statement (or there is no baseline), the plan is checked on its own:

| Code                    | Meaning                                                                                  | Severity |
| ----------------------- | ---------------------------------------------------------------------------------------- | -------- |
| `seq-scan-introduced`   | a filtered sequential scan with an estimated cost of at least `plans.seqScanCostWarning` | warning  |
| `join-strategy-changed` | a Nested Loop rescans a relation sequentially for at least `plans.minRows` outer rows    | warning  |

Findings point at the source line of the code that issued the statement.

## Limitations

- **The plans come from the CI database**, with its data volume and statistics. QueryBudget catches _structural_ changes, the kind caused by a migration, a rewritten query or a dropped index. It does not predict production latency.
- **It does not import production statistics.** We tested PostgreSQL 18's `pg_restore_relation_stats`: the planner scales estimates by the table's physical size, so injected numbers don't make a small database plan like a large one. `pg_stats` also exposes real column values. Details are in [RESEARCH.md](RESEARCH.md#planner-statistics).
- Generic plans can differ from the custom plans PostgreSQL picks for specific values: for example with skewed data, partition pruning or `LIKE` prefixes.
- Plans only exist for statements that ran in captured tests.
- Cost thresholds are heuristics. Tune `plans.*`, or suppress with `plans.ignore`.
