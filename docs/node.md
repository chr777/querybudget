# Node.js integrations

Packages: `@querybudget/core` (runtime, analysis, middleware), `@querybudget/pg` (driver), `@querybudget/vitest` or `@querybudget/jest` (test runners), and `@querybudget/cli`. They need Node.js 22.12 or newer. See the [README](../README.md#install) for installing from the GitHub release.

## The driver: node-postgres

Call `instrumentPg` once, before or after creating pools: it patches the prototypes, so existing pools are covered too.

```ts
import pg from 'pg';
import { instrumentPg } from '@querybudget/pg';

const instrumentation = instrumentPg(pg); // { active, uninstall() }
```

- Queries are recorded only inside a scope (a test, a request, or `trackQueries`/`queryBudget`). Outside a scope the cost is a context lookup (about 55 ns).
- It is a no-op when `NODE_ENV=production`, unless you pass `instrumentPg(pg, { allowInProduction: true })`.
- It is idempotent, and `uninstall()` restores the original methods.
- **One `pg` per process matters.** In monorepos, a library such as an ORM adapter can resolve its own copy of `pg`, and patching a different copy records nothing. If `querybudget capture` reports 0 queries, instrument the instance the library uses:
  - `instrumentPool(pool)` for an existing `pg.Pool`;
  - `instrumentClient(client)` for a client;
  - or pass your instrumented `pg` to the library (TypeORM's `driver` option, below).

The integration supports promise, callback and config-object queries (including `rowMode: 'array'`), and Submittables (`pg.Query`, pg-cursor, pg-query-stream). It records row counts, the SQLSTATE of failed statements, the connection's database and the call site. Queries queued by `pg.Pool` keep the call site of the code that called `pool.query()`.

## ORMs on node-postgres

All of these are covered by integration tests against PostgreSQL 18 (`tests/integration`).

**Prisma 7** with the `pg` driver adapter:

```ts
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { instrumentPg } from '@querybudget/pg';
instrumentPg(pg);
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
```

Prisma without a driver adapter uses its own query engine, which doesn't go through `pg`, so it is not supported.

**Drizzle** (`drizzle-orm/node-postgres`): `drizzle(pool, { schema })` with an instrumented `pg`.

**TypeORM** (`type: 'postgres'`): pass the instrumented module explicitly so that TypeORM uses the same copy:

```ts
new DataSource({ type: 'postgres', url: process.env.DATABASE_URL, driver: pg, entities: [...] });
```

**Knex, Kysely, Sequelize, MikroORM** also use `pg` and should be captured once `pg` is instrumented. They are **untested** so far; reports are welcome.

**Not supported:** postgres.js (`postgres`), `@neondatabase/serverless` and `pg-native` don't use `pg`'s JavaScript client.

## Test runners

### Vitest (5+)

```ts
// vitest.config.ts
export default defineConfig({
  test: { setupFiles: ['@querybudget/vitest/setup', './test/querybudget.ts'] },
});
```

The setup file:

- opens one scope per test, named like the test (`describe > it`) and attributed to its file;
- records each test's outcome;
- registers the matchers;
- when capture is enabled, writes `<dir>/captures/vitest-<hash of test file>.json` after each file.

Tests in one file that run with `test.concurrent` overlap in a single worker. Their queries can't be attributed to the right test, so those scopes are flagged `concurrent` and their N+1 severity is capped at warning. Tests in different files are fine, since each file runs in its own context.

### Jest (tested with 30)

```js
// jest.config.js
module.exports = { setupFilesAfterEnv: ['@querybudget/jest/setup', './test/querybudget.js'] };
```

The API is the same as Vitest, imported from `@querybudget/jest`. Both CommonJS and ESM builds are provided.

### Matchers and inline budgets

```ts
import { queryBudget, assertNoNPlusOne, trackQueries, ignoreQueries } from '@querybudget/vitest';

await expect(() => listAuthors()).toHaveNoNPlusOne(); // threshold from config, or { threshold }
await expect(() => listAuthors()).toRespectQueryBudget({ maxQueries: 2, maxNPlusOne: 0 });

const users = await queryBudget({ maxQueries: 5 }, () => loadUsers()); // returns the result; throws QueryBudgetError
await assertNoNPlusOne(() => loadFeed(), { threshold: 3 });

const { result, scope } = await trackQueries(() => work()); // just record
await ignoreQueries(() => seed()); // never recorded
```

`QueryBudgetError` carries `findings` and `queryCount`. Its message lists every violation with a per-statement breakdown and call sites. Warning-level violations call `onWarning`, which defaults to `console.warn`, and don't throw.

A violation the test expects, `await expect(queryBudget(...)).rejects.toThrow()` or `expect(fn).not.toHaveNoNPlusOne()`, is recorded as expected. `querybudget analyze` then reports it as info instead of failing CI.

## Request scopes (Express, Connect, `node:http`)

```ts
import { queryBudgetMiddleware } from '@querybudget/core';

app.use(
  queryBudgetMiddleware({
    budget: { maxQueries: 20, maxNPlusOne: 0 },
    onViolation: (findings, message, req) => logger.warn({ route: req.url, findings }, message),
  }),
);
```

Each request gets its own scope. Concurrent requests are attributed correctly, because AsyncLocalStorage keeps their contexts apart; an integration test checks this. The scope is named after the route pattern (`GET /books/:id`) when the framework provides one. Otherwise it uses the path with numeric, UUID and hex ids collapsed. Query strings are never used. Use this in end-to-end or staging tests; like the driver instrumentation, it isn't meant for production traffic.

## Wrappers and call sites

If your code sends queries through your own helper, register it so that call sites point at the helper's callers:

```ts
import { registerInternalPath } from '@querybudget/core';
registerInternalPath(import.meta.url); // inside db/helpers.ts: skips this file only
```

Passing a directory, `registerInternalPath(new URL('./db/', import.meta.url).pathname)`, skips everything below it.

## Low-level API

`beginQuery(sql)` and `endQuery(handle, { integration, params, rows, error })`, or `recordQuery(sql, { integration, … })`, let you integrate another driver. `runInScope(init, fn)` and `beginTestScope`/`endTestScope` let you integrate another test runner. `analyze`, `buildBaseline` and the formatters are exported for custom tooling. TypeScript types are included.
