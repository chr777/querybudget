import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // 1. QueryBudget's Vitest hooks (one scope per test, matchers, capture files)
    // 2. our own setup, which instruments the pg driver
    setupFiles: ['@querybudget/vitest/setup', './test/setup.ts'],
    globalSetup: ['./test/global-setup.ts'],
  },
});
