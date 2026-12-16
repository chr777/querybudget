#!/usr/bin/env node
// Sets one version across every published package:
//   node scripts/set-version.mjs 0.2.0
// npm packages (packages/*/package.json), the VERSION constant in @querybudget/core
// and the Python package (python/src/querybudget/_version.py).
// packages/core/test/version.test.ts fails when they drift apart.
import { readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version)) {
  console.error('Usage: node scripts/set-version.mjs <major.minor.patch[-prerelease]>');
  process.exit(2);
}

const replaceIn = (file, pattern, replacement) => {
  const before = readFileSync(file, 'utf8');
  if (!pattern.test(before)) throw new Error(`No version found in ${file}`);
  writeFileSync(file, before.replace(pattern, replacement));
  console.error(`  ${file.slice(root.length)}`);
};

console.error(`Setting version ${version}:`);
for (const name of readdirSync(join(root, 'packages'))) {
  const file = join(root, 'packages', name, 'package.json');
  if (existsSync(file)) replaceIn(file, /^( {2}"version": )"[^"]+"/m, `$1"${version}"`);
}
replaceIn(
  join(root, 'packages/core/src/version.ts'),
  /export const VERSION = '[^']+'/,
  `export const VERSION = '${version}'`,
);
replaceIn(
  join(root, 'python/src/querybudget/_version.py'),
  /__version__ = "[^"]+"/,
  `__version__ = "${version}"`,
);
console.error(
  'Done. Rebuild (pnpm build) so the committed GitHub Action bundle picks it up, and update CHANGELOG.md.',
);
