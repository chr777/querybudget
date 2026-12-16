# @querybudget/pg

[QueryBudget](https://github.com/chr777/querybudget) instrumentation for [node-postgres](https://node-postgres.com) (`pg` 8). It also covers the ORMs built on it: Prisma 7 with `@prisma/adapter-pg`, Drizzle and TypeORM are tested; Knex, Kysely, Sequelize and MikroORM are untested.

```ts
import pg from 'pg';
import { instrumentPg } from '@querybudget/pg';

instrumentPg(pg); // or instrumentPool(pool) / instrumentClient(client)
```

Every statement that runs inside a QueryBudget scope (a test, a request, or `queryBudget`/`trackQueries`) is recorded, with its normalized SQL, row count, SQLSTATE on failure and call site. Bound values are never stored. Outside a scope it records nothing, and under `NODE_ENV=production` the instrumentation is a no-op unless `allowInProduction` is set.

The package also exports `collectPlans()`, the safe plan collector used by `querybudget plans`. It runs `EXPLAIN (GENERIC_PLAN)` only, read-only and with timeouts, on PostgreSQL 16+.

Documentation: [Node.js guide](https://github.com/chr777/querybudget/blob/main/docs/node.md) · [Plans](https://github.com/chr777/querybudget/blob/main/docs/plans.md)

License: MIT
