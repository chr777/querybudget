/**
 * Vitest setup file: `test.setupFiles: ['@querybudget/vitest/setup']`.
 *
 * Registers the `toRespectQueryBudget` / `toHaveNoNPlusOne` matchers and, when
 * capture is enabled (`QUERYBUDGET_CAPTURE=1` or `capture.enabled` in the
 * config), gives every test its own scope and writes one capture file per test
 * file to `.querybudget/captures/vitest-<hash>.json`.
 */
import { installTestHooks, queryBudgetMatchers, type TestInfo } from '@querybudget/core';
import { afterAll, afterEach, beforeEach, expect, type TestContext } from 'vitest';

expect.extend(queryBudgetMatchers);

function testInfo(context: TestContext): TestInfo {
  const task = context.task;
  return {
    id: task.id,
    name: task.fullTestName ?? task.name,
    file: task.file?.filepath ?? null,
  };
}

installTestHooks({
  runner: 'vitest',
  beforeEach: (fn) => beforeEach(async (context) => void (await fn(testInfo(context)))),
  afterEach: (fn) =>
    afterEach((context) => {
      const result = context.task.result;
      const failed = result?.state === 'fail' || (result?.errors?.length ?? 0) > 0;
      fn({ ...testInfo(context), outcome: failed ? 'failed' : 'passed' });
    }),
  afterAll: (fn) => afterAll(() => void fn()),
});
