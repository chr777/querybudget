// Run by ../setup.test.ts in a child Jest process, against the built package.
const path = require('node:path');

module.exports = {
  rootDir: __dirname,
  testMatch: ['**/*.fixture.cjs'],
  setupFilesAfterEnv: [path.resolve(__dirname, '../../dist/setup.cjs')],
  testEnvironment: 'node',
};
