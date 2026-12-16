# @querybudget/vitest

[QueryBudget](https://github.com/chr777/querybudget) for Vitest 5. It opens one scope per test, provides query budget matchers, and writes capture files for `querybudget analyze`.

```ts
// vitest.config.ts
export default defineConfig({
  test: { setupFiles: ['@querybudget/vitest/setup', './test/instrument-pg.ts'] },
});
```

```ts
import { queryBudget } from '@querybudget/vitest';

it('lists authors in two queries', async () => {
  await expect(() => listAuthors()).toHaveNoNPlusOne();
  await expect(() => listAuthors()).toRespectQueryBudget({ maxQueries: 2 });
  await queryBudget({ maxQueries: 5 }, () => loadDashboard()); // throws QueryBudgetError
});
```

Pair it with [`@querybudget/pg`](https://github.com/chr777/querybudget/tree/main/packages/pg) to record queries. Run `querybudget capture -- vitest run` from [`@querybudget/cli`](https://github.com/chr777/querybudget/tree/main/packages/cli) to check every test against your config. Tests that use `test.concurrent` inside one file can't be told apart; they are flagged `concurrent`.

Documentation: [Node.js guide](https://github.com/chr777/querybudget/blob/main/docs/node.md)

License: MIT
