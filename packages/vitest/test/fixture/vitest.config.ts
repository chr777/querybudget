import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const conditions = ['@querybudget/source'];

export default defineConfig({
  resolve: { conditions },
  ssr: { resolve: { conditions } },
  test: {
    include: ['*.fixture.ts'],
    setupFiles: [fileURLToPath(new URL('../../src/setup.ts', import.meta.url))],
  },
});
