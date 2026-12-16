/**
 * Jest setup file: `setupFilesAfterEnv: ['@querybudget/jest/setup']`.
 *
 * Registers the `toRespectQueryBudget` / `toHaveNoNPlusOne` matchers and, when
 * capture is enabled (`QUERYBUDGET_CAPTURE=1` or `capture.enabled` in the
 * config), gives every test its own scope and writes one capture file per test
 * file to `.querybudget/captures/jest-<hash>.json`.
 *
 * Uses the globals Jest injects (`expect`, `beforeEach`, ...), so it works with
 * and without `injectGlobals` imports from `@jest/globals`.
 */
import { installTestHooks, queryBudgetMatchers, type TestInfo } from '@querybudget/core';

interface JestGlobals {
  expect: {
    extend(matchers: object): void;
    getState(): { currentTestName?: string; testPath?: string };
  };
  beforeEach(fn: () => unknown): void;
  afterEach(fn: () => unknown): void;
  afterAll(fn: () => unknown): void;
}

const globals = globalThis as unknown as Partial<JestGlobals>;
if (
  globals.expect === undefined ||
  globals.beforeEach === undefined ||
  globals.afterEach === undefined ||
  globals.afterAll === undefined
) {
  throw new Error(
    '@querybudget/jest/setup must be listed in Jest "setupFilesAfterEnv" (the Jest globals are not available here).',
  );
}
const runner = globals as JestGlobals;
runner.expect.extend(queryBudgetMatchers);

function testInfo(): TestInfo {
  const state = runner.expect.getState();
  const name = state.currentTestName ?? 'unknown test';
  // Jest runs beforeEach/afterEach hooks serially per test, so the name is a sufficient key.
  return { id: name, name, file: state.testPath ?? null };
}

installTestHooks({
  runner: 'jest',
  beforeEach: (fn) => runner.beforeEach(() => fn(testInfo())),
  afterEach: (fn) => runner.afterEach(() => fn(testInfo())),
  afterAll: (fn) => runner.afterAll(fn),
});
