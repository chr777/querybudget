import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyze,
  beginTestScope,
  buildCapture,
  CaptureFileSchema,
  endTestScope,
  formatGithubAnnotations,
  formatReportText,
  parseCallSite,
  queryBudget,
  queryBudgetMatchers,
  recordQuery,
  registerInternalPackage,
  registerInternalPath,
  resetRuntime,
  resolveConfig,
  serializeCapture,
} from '../src/index.js';

function exec(sql: string, params: unknown[] = [], rows = 1): void {
  recordQuery(sql, { integration: 'test', params, rows });
}
const nPlusOne = () => {
  exec('SELECT * FROM posts LIMIT $1', [8], 8);
  for (let i = 0; i < 8; i++) exec('SELECT * FROM users WHERE id = $1', [i]);
};

afterEach(() => resetRuntime());

/** Run `body` inside a test scope (as the Vitest/Jest hooks do) and analyse the capture. */
async function analyzeTest(body: () => Promise<void>, outcome: 'passed' | 'failed' = 'passed') {
  const test = beginTestScope({ name: 'a test', kind: 'test', file: 'test/a.test.ts' });
  await body();
  endTestScope(test, outcome);
  const capture = CaptureFileSchema.parse(JSON.parse(serializeCapture(buildCapture([test]))));
  return { capture, report: analyze({ captures: [capture], config: resolveConfig({}) }) };
}

describe('inline checks in captures', () => {
  it('records the check status and only overridden N+1 settings', async () => {
    const { capture } = await analyzeTest(async () => {
      await queryBudget({ maxQueries: 50 }, nPlusOne, { name: 'plain', nPlusOne: undefined });
      await queryBudget({ maxQueries: 50 }, nPlusOne, {
        name: 'no n+1 detection',
        nPlusOne: { enabled: false },
      });
    });
    const byName = new Map(capture.scopes.map((s) => [s.name, s]));
    expect(byName.get('a test')?.check).toBeNull();
    expect(byName.get('plain')?.check).toEqual({ status: 'passed', nPlusOne: null });
    expect(byName.get('no n+1 detection')?.check?.nPlusOne).toMatchObject({
      enabled: false,
      threshold: 5,
    });
  });

  it('applies the N+1 settings an inline check ran with', async () => {
    const { report } = await analyzeTest(async () => {
      await queryBudget({ maxQueries: 50 }, nPlusOne, {
        name: 'reference',
        nPlusOne: { enabled: false },
      });
    });
    expect(report.findings.filter((f) => f.kind === 'n-plus-one')).toEqual([]);
    expect(report.status).toBe('passed');
  });

  it('reports violations the test caught as info, marked expected', async () => {
    const { report } = await analyzeTest(async () => {
      await expect(queryBudget({ maxNPlusOne: 0 }, nPlusOne, { name: 'caught' })).rejects.toThrow(
        'N+1',
      );
    });
    expect(report.status).toBe('passed');
    expect(report.findings.length).toBeGreaterThan(0);
    for (const f of report.findings) {
      expect(f.severity).toBe('info');
      expect(f.data).toMatchObject({ expected: true });
    }
    expect(formatReportText(report, { verbose: true })).toContain('(expected by the test)');
  });

  it('keeps the severity when the enclosing test failed', async () => {
    const { report } = await analyzeTest(async () => {
      await queryBudget({ maxNPlusOne: 0 }, nPlusOne, { name: 'thrown' }).catch(() => undefined);
    }, 'failed');
    expect(report.status).toBe('failed');
    expect(report.findings.find((f) => f.kind === 'n-plus-one')?.severity).toBe('error');
  });

  it('treats a negated matcher that saw its violation as expected', async () => {
    const { capture, report } = await analyzeTest(async () => {
      const result = await queryBudgetMatchers.toHaveNoNPlusOne.call({ isNot: true }, nPlusOne);
      expect(result.pass).toBe(false); // i.e. `.not` passes
    });
    expect(capture.scopes.find((s) => s.kind === 'budget')?.check?.status).toBe('expected');
    expect(report.status).toBe('passed');
    expect(report.findings.every((f) => f.severity === 'info')).toBe(true);
  });

  it('still reports an N+1 inside a passing inline budget that does not limit N+1', async () => {
    const { report } = await analyzeTest(async () => {
      await queryBudget({ maxQueries: 50 }, nPlusOne, { name: 'loose budget' });
    });
    expect(report.status).toBe('failed');
    expect(report.findings[0]).toMatchObject({ kind: 'n-plus-one', severity: 'error' });
    expect(report.findings[0]?.scope?.name).toBe('loose budget');
  });
});

describe('call sites', () => {
  const root = mkdtempSync(join(tmpdir(), 'qb-callsite-'));

  const stack = (...files: string[]) =>
    ['Error', ...files.map((f, i) => `    at fn${i} (${f}:${i + 10}:5)`)].join('\n');

  it('skips both src/ and dist/ of a registered package', () => {
    const pkg = join(root, 'packages', 'wrapper');
    registerInternalPackage(`file://${join(pkg, 'dist', 'index.mjs')}`);
    const site = parseCallSite(
      stack(
        join(pkg, 'src', 'runtime', 'api.ts'),
        join(pkg, 'dist', 'index.mjs'),
        join(root, 'app', 'users.ts'),
      ),
      join(root, 'app'),
    );
    expect(site).toMatchObject({ file: 'users.ts', line: 12, function: 'fn2' });
  });

  it('registers exactly one file, or one directory', () => {
    const dir = join(root, 'app', 'db');
    mkdirSync(dir, { recursive: true });
    const wrapper = join(dir, 'wrapper.ts');
    writeFileSync(wrapper, '');
    registerInternalPath(wrapper);
    const cwd = join(root, 'app');
    expect(parseCallSite(stack(wrapper, join(dir, 'users.ts')), cwd)?.file).toBe('db/users.ts');
    registerInternalPath(join(root, 'app', 'helpers') + sep);
    expect(
      parseCallSite(stack(join(root, 'app', 'helpers', 'x.ts'), join(root, 'app', 'b.ts')), cwd)
        ?.file,
    ).toBe('b.ts');
    rmSync(dir, { recursive: true, force: true });
  });

  it('never stores absolute paths, even outside the working directory', () => {
    const site = parseCallSite(stack(join(root, 'shared', 'db.ts')), join(root, 'app'));
    expect(site?.file).toBe('../shared/db.ts');
  });
});

describe('untrusted capture content in reports', () => {
  it('cannot inject workflow commands or terminal escapes into the text report', async () => {
    const hostile = 'lists\n::warning::injected\r::add-mask::x \u001b[2J\u009b31m';
    const test = beginTestScope({ name: hostile, kind: 'test', file: 'test/\n::error::f.ts' });
    nPlusOne();
    exec('SELECT * FROM "evil\n::error::table" WHERE id = $1', [1]);
    endTestScope(test, 'passed');
    const capture = CaptureFileSchema.parse(JSON.parse(serializeCapture(buildCapture([test]))));
    const report = analyze({ captures: [capture], config: resolveConfig({}) });
    expect(report.findings.length).toBeGreaterThan(0);
    for (const output of [
      formatReportText(report, { verbose: true }),
      // eslint-disable-next-line no-control-regex -- control characters are what this test is about
      formatReportText(report, { verbose: true, color: true }).replace(/\u001b\[[0-9;]*m/g, ''),
      formatGithubAnnotations(report),
    ]) {
      for (const line of output.split('\n'))
        expect(line.trimStart().startsWith('::warning::injected')).toBe(false);
      expect(output).not.toMatch(/^\s*::(?:add-mask|error::f|warning::injected)/m);
      // eslint-disable-next-line no-control-regex -- control characters are what this test is about
      expect(output).not.toMatch(/[\u0000-\u0008\u000b-\u001a\u001c-\u001f\u007f-\u009f]/);
    }
    expect(formatReportText(report)).not.toContain('\u001b');
    expect(formatReportText(report)).toContain('\\u001b[2J');
  });
});
