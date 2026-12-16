# @querybudget/core

The core of [QueryBudget](https://github.com/chr777/querybudget), which catches PostgreSQL performance regressions in pull requests. It contains:

- SQL fingerprinting: a PostgreSQL-aware lexer, normalization and classification;
- the capture runtime: scopes through AsyncLocalStorage, and recording;
- N+1 detection and query budgets;
- baselines, plan normalization and diffing;
- the text, Markdown and GitHub reports;
- Express/Connect/`node:http` request middleware;
- the Zod schemas of every file format.

Most projects use it through [`@querybudget/pg`](https://github.com/chr777/querybudget/tree/main/packages/pg), [`@querybudget/vitest`](https://github.com/chr777/querybudget/tree/main/packages/vitest) or [`@querybudget/jest`](https://github.com/chr777/querybudget/tree/main/packages/jest), and [`@querybudget/cli`](https://github.com/chr777/querybudget/tree/main/packages/cli).

```ts
import { queryBudget, trackQueries, queryBudgetMiddleware, analyzeSql } from '@querybudget/core';

await queryBudget({ maxQueries: 5, maxNPlusOne: 0 }, () => loadDashboard());
analyzeSql('SELECT * FROM users WHERE id = 42').fingerprint; // same as for id = 7
```

Requires Node.js 22.12+. Documentation: [Node.js guide](https://github.com/chr777/querybudget/blob/main/docs/node.md) · [Configuration](https://github.com/chr777/querybudget/blob/main/docs/configuration.md) · [Architecture](https://github.com/chr777/querybudget/blob/main/docs/ARCHITECTURE.md). JSON Schemas are in `schemas/`.

License: MIT
