# @querybudget/jest

[QueryBudget](https://github.com/chr777/querybudget) for Jest (tested with Jest 30). It opens one scope per test, provides query budget matchers, and writes capture files for `querybudget analyze`. It ships CommonJS and ESM builds.

```js
// jest.config.js
module.exports = { setupFilesAfterEnv: ['@querybudget/jest/setup', './test/instrument-pg.js'] };
```

```ts
import { queryBudget } from '@querybudget/jest';

test('lists authors in two queries', async () => {
  await expect(() => listAuthors()).toHaveNoNPlusOne();
  await expect(() => listAuthors()).toRespectQueryBudget({ maxQueries: 2 });
});
```

Pair it with [`@querybudget/pg`](https://github.com/chr777/querybudget/tree/main/packages/pg) to record queries, and with [`@querybudget/cli`](https://github.com/chr777/querybudget/tree/main/packages/cli) to analyze runs.

Documentation: [Node.js guide](https://github.com/chr777/querybudget/blob/main/docs/node.md)

License: MIT
