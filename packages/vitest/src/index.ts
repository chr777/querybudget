import type { Budget, QueryBudgetOptions } from '@querybudget/core';

export {
  queryBudget,
  assertNoNPlusOne,
  trackQueries,
  ignoreQueries,
  runInScope,
  QueryBudgetError,
  queryBudgetMatchers,
  type Budget,
  type QueryBudgetOptions,
} from '@querybudget/core';

/** Both matchers are asynchronous: always `await` them. */
export interface QueryBudgetMatchers {
  /** `await expect(() => fn()).toRespectQueryBudget({ maxQueries: 5 })` */
  toRespectQueryBudget(budget: Budget, options?: QueryBudgetOptions): Promise<void>;
  /** `await expect(() => fn()).toHaveNoNPlusOne()` */
  toHaveNoNPlusOne(options?: QueryBudgetOptions & { threshold?: number }): Promise<void>;
}

// Vitest 5 declares `interface Matchers<R extends void | Promise<void>, T>`.
/* eslint-disable @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars -- the declaration must match Vitest's own */
declare module 'vitest' {
  interface Matchers<
    R extends void | Promise<void> = void | Promise<void>,
    T = unknown,
  > extends QueryBudgetMatchers {}
}
/* eslint-enable @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars */
