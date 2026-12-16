import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { analyze, readCapture, resolveConfig } from '@querybudget/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const fixture = fileURLToPath(new URL('./fixture/', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const jestBin = join(dirname(require.resolve('jest/package.json')), 'bin', 'jest.js');

// Jest loads the built CommonJS output; `pnpm build` must have run.
const built =
  existsSync(fileURLToPath(new URL('../dist/setup.cjs', import.meta.url))) &&
  existsSync(fileURLToPath(new URL('../../core/dist/index.cjs', import.meta.url)));
if (!built && process.env.CI)
  throw new Error('Run `pnpm build` before the @querybudget/jest end-to-end test.');

function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    // FORCE_COLOR (set by CI) would win over NO_COLOR in the child and colour its output.
    if (
      !key.startsWith('VITEST') &&
      key !== 'NODE_OPTIONS' &&
      key !== 'FORCE_COLOR' &&
      !key.startsWith('QUERYBUDGET_')
    )
      env[key] = value;
  }
  return { ...env, NO_COLOR: '1', ...extra };
}

describe.skipIf(!built)('@querybudget/jest setup (end to end, built package)', () => {
  let dir: string;
  let result: ReturnType<typeof spawnSync>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'qb-jest-'));
    result = spawnSync(
      process.execPath,
      [jestBin, '--config', join(fixture, 'jest.config.cjs'), '--ci'],
      {
        cwd: repoRoot,
        env: childEnv({
          QUERYBUDGET_CAPTURE: '1',
          QUERYBUDGET_DIR: dir,
          QUERYBUDGET_RUN_ID: 'e2e-jest',
        }),
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  }, 70_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('runs the matchers', () => {
    const output = stripVTControlCharacters(`${String(result.stdout)}\n${String(result.stderr)}`);
    expect(output).toMatch(/Tests:\s+6 passed, 6 total/);
    expect(result.status).toBe(0);
  });

  it('writes one capture with a scope per test that the analyzer understands', () => {
    const files = readdirSync(join(dir, 'captures'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^jest-[0-9a-f]{12}\.json$/);
    const capture = readCapture(join(dir, 'captures', files[0]!));
    expect(capture.runId).toBe('e2e-jest');

    const tests = new Map(capture.scopes.filter((s) => s.parent === null).map((s) => [s.name, s]));
    expect(tests.get('library loads books one by one')).toMatchObject({
      kind: 'test',
      file: 'packages/jest/test/fixture/queries.fixture.cjs',
      queryCount: 7,
    });
    expect(tests.get('library loads books in one query')?.queryCount).toBe(2);

    const report = analyze({ captures: [capture], config: resolveConfig({}) });
    const scopes = report.findings.filter((f) => f.kind === 'n-plus-one').map((f) => f.scope?.name);
    expect(scopes).toContain('library loads books one by one');
    expect(scopes).not.toContain('library loads books in one query');
  });
});
