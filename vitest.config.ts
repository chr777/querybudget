import { defineConfig } from 'vitest/config';

const resolve = { conditions: ['@querybudget/source'] };

export default defineConfig({
  resolve,
  ssr: { resolve: { conditions: ['@querybudget/source'] } },
  test: {
    projects: [
      {
        resolve,
        ssr: { resolve: { conditions: ['@querybudget/source'] } },
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        resolve,
        ssr: { resolve: { conditions: ['@querybudget/source'] } },
        test: {
          name: 'integration',
          include: ['tests/integration/src/**/*.test.ts'],
          environment: 'node',
          globalSetup: ['tests/integration/src/global-setup.ts'],
          testTimeout: 30_000,
          hookTimeout: 60_000,
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['packages/*/src/**/*.ts'],
      exclude: ['packages/github-action/**'],
    },
  },
});
