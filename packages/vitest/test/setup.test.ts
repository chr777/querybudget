import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyze, readCapture, resolveConfig } from '@querybudget/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const fixture = fileURLToPath(new URL('./fixture/', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const vitestBin = join(dirname(require.resolve('vitest/package.json')), 'vitest.mjs');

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

describe('@querybudget/vitest setup (end to end)', () => {
  let dir: string;
  let result: ReturnType<typeof spawnSync>;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'qb-vitest-'));
    result = spawnSync(process.execPath, [vitestBin, 'run', '--root', fixture], {
      env: childEnv({ QUERYBUDGET_CAPTURE: '1', QUERYBUDGET_DIR: dir, QUERYBUDGET_RUN_ID: 'e2e' }),
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 60_000,
    });
  }, 70_000);

  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('runs the matchers and fails only the deliberately failing test', () => {
    const output = `${String(result.stdout)}\n${String(result.stderr)}`;
    expect(output).toMatch(/1 failed/);
    expect(output).toMatch(/7 passed/);
    expect(result.status).toBe(1);
  });

  it('writes one capture with a scope per test', () => {
    const files = readdirSync(join(dir, 'captures'));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^vitest-[0-9a-f]{12}\.json$/);
    const capture = readCapture(join(dir, 'captures', files[0]!));
    expect(capture.runId).toBe('e2e');

    const tests = new Map(capture.scopes.filter((s) => s.parent === null).map((s) => [s.name, s]));
    expect(tests.get('library > loads books one by one')).toMatchObject({
      kind: 'test',
      file: 'packages/vitest/test/fixture/queries.fixture.ts',
      queryCount: 7,
      outcome: 'passed',
      concurrent: false,
    });
    expect(tests.get('library > loads books in one query')?.queryCount).toBe(2);
    // Overlapping concurrent tests cannot be told apart by per-test scopes (queries go to the
    // most recently started test), so both are flagged and the analyzer caps their severity.
    const two = tests.get('concurrent tests are flagged > two queries');
    const three = tests.get('concurrent tests are flagged > three queries');
    expect(two?.concurrent).toBe(true);
    expect(three?.concurrent).toBe(true);
    expect((two?.queryCount ?? 0) + (three?.queryCount ?? 0)).toBe(5);
    expect(tests.get('a failing test is recorded as failed')).toMatchObject({
      queryCount: 1,
      outcome: 'failed',
    });

    // Matcher scopes are nested under their test.
    const matcherScopes = capture.scopes.filter((s) => s.kind === 'budget');
    expect(matcherScopes.length).toBeGreaterThanOrEqual(4);
    expect(matcherScopes.every((s) => s.parent !== null)).toBe(true);
  });

  it('feeds the analyzer: the loop is an N+1, the batched variant is not', () => {
    const files = readdirSync(join(dir, 'captures'));
    const capture = readCapture(join(dir, 'captures', files[0]!));
    const report = analyze({ captures: [capture], config: resolveConfig({}) });
    const nPlusOne = report.findings.filter((f) => f.kind === 'n-plus-one');
    const scopes = nPlusOne.map((f) => f.scope?.name);
    expect(scopes).toContain('library > loads books one by one');
    expect(scopes).not.toContain('library > loads books in one query');
  });
});
