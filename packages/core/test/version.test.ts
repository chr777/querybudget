import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { VERSION } from '../src/index.js';

const root = fileURLToPath(new URL('../../../', import.meta.url));

describe('version', () => {
  it('is the same in every npm package, the core constant and the Python package', () => {
    const versions: Record<string, string> = { 'packages/core/src/version.ts': VERSION };
    for (const name of readdirSync(join(root, 'packages'))) {
      const file = join(root, 'packages', name, 'package.json');
      if (!existsSync(file)) continue;
      versions[`packages/${name}/package.json`] = (
        JSON.parse(readFileSync(file, 'utf8')) as { version: string }
      ).version;
    }
    const python = /__version__ = "([^"]+)"/.exec(
      readFileSync(join(root, 'python/src/querybudget/_version.py'), 'utf8'),
    );
    versions['python/src/querybudget/_version.py'] = python?.[1] ?? 'missing';
    expect(Object.keys(versions).length).toBeGreaterThanOrEqual(8);
    for (const [file, version] of Object.entries(versions)) expect(version, file).toBe(VERSION);
  });
});
