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
export interface QueryBudgetMatchers<R = unknown> {
  /** `await expect(() => fn()).toRespectQueryBudget({ maxQueries: 5 })` */
  toRespectQueryBudget(budget: Budget, options?: QueryBudgetOptions): Promise<R>;
  /** `await expect(() => fn()).toHaveNoNPlusOne()` */
  toHaveNoNPlusOne(options?: QueryBudgetOptions & { threshold?: number }): Promise<R>;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace jest {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type, @typescript-eslint/no-unused-vars
    interface Matchers<R, T = unknown> extends QueryBudgetMatchers<R> {}
  }
}
