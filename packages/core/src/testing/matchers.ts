import type { Budget } from '../model/budget.js';
import {
  describeScope,
  checkScope,
  nestedName,
  type QueryBudgetOptions,
} from '../runtime/budget.js';
import { trackQueries } from '../runtime/api.js';
import { atLeast } from '../model/findings.js';

export interface MatcherResult {
  pass: boolean;
  message: () => string;
}

function ensureFunction(received: unknown, matcher: string): asserts received is () => unknown {
  if (typeof received !== 'function') {
    throw new TypeError(
      `${matcher} expects a function, e.g. expect(() => loadUsers()).${matcher}(...)`,
    );
  }
}

/** The part of Jest's and Vitest's matcher context these matchers use. */
interface MatcherContext {
  readonly isNot?: boolean;
}

async function runBudget(
  context: MatcherContext | undefined,
  received: unknown,
  budget: Budget,
  options: QueryBudgetOptions,
  matcher: string,
): Promise<MatcherResult> {
  ensureFunction(received, matcher);
  const name = options.name ?? nestedName(matcher);
  const { scope } = await trackQueries(received, { name, kind: 'budget', budget });
  const { trace, findings } = checkScope(scope, budget, options.nPlusOne);
  const failing = findings.filter((f) => atLeast(f.severity, 'error'));
  const pass = failing.length === 0;
  // A negated matcher expects the violation: `querybudget analyze` reports it as info.
  if (context?.isNot === true && !pass && scope.check !== null)
    scope.check = { ...scope.check, status: 'expected' };
  return {
    pass,
    message: () =>
      pass
        ? `expected the query budget to be exceeded, but ${trace.queries.length} queries stayed within it`
        : describeScope(trace, failing, `expected the code to respect its query budget:`),
  };
}

/**
 * Matcher implementations shared by `@querybudget/vitest` and `@querybudget/jest`.
 * Both are async: use `await expect(fn).toRespectQueryBudget(...)`.
 */
export const queryBudgetMatchers = {
  toRespectQueryBudget(
    this: MatcherContext | undefined,
    received: unknown,
    budget: Budget,
    options: QueryBudgetOptions = {},
  ): Promise<MatcherResult> {
    return runBudget(this, received, budget, options, 'toRespectQueryBudget');
  },
  toHaveNoNPlusOne(
    this: MatcherContext | undefined,
    received: unknown,
    options: QueryBudgetOptions & { threshold?: number } = {},
  ): Promise<MatcherResult> {
    const { threshold, ...rest } = options;
    const nPlusOne = threshold === undefined ? rest.nPlusOne : { ...rest.nPlusOne, threshold };
    return runBudget(
      this,
      received,
      { maxNPlusOne: 0 },
      { ...rest, ...(nPlusOne === undefined ? {} : { nPlusOne }) },
      'toHaveNoNPlusOne',
    );
  },
};
