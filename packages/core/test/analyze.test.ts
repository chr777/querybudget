import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  analyze,
  buildBaseline,
  buildCapture,
  type CaptureFile,
  formatGithubAnnotations,
  formatReportMarkdown,
  formatReportText,
  loadConfig,
  normalizePlan,
  planSignature,
  PLANS_FORMAT,
  type PlansFile,
  QueryBudgetFileError,
  recordQuery,
  resetRuntime,
  resolveConfig,
  runInScope,
  stableStringify,
  tracesFromCapture,
  trackQueries,
} from '../src/index.js';

function exec(sql: string, params: unknown[] = [], rows = 1): void {
  recordQuery(sql, { integration: 'test', params, rows, durationMs: 0.3 });
}

async function captureOf(
  build: () => void | Promise<void>,
  name = 'lists posts',
): Promise<CaptureFile> {
  const { scope } = await trackQueries(build, { name, kind: 'test', file: 'test/posts.test.ts' });
  return buildCapture([scope]);
}

const nPlusOneRun = () => {
  exec('SELECT * FROM posts LIMIT $1', [10], 10);
  for (let i = 0; i < 10; i++) exec('SELECT * FROM users WHERE id = $1', [i]);
};
const fixedRun = () => {
  exec('SELECT * FROM posts LIMIT $1', [10], 10);
  exec('SELECT * FROM users WHERE id = ANY($1)', [[1, 2, 3]], 3);
};

afterEach(() => resetRuntime());

describe('analyze', () => {
  it('reports N+1 and config budgets, and fails on error', async () => {
    const capture = await captureOf(nPlusOneRun);
    const report = analyze({
      captures: [capture],
      config: resolveConfig({ budgets: { default: { maxQueries: 5 } } }),
    });
    expect(report.status).toBe('failed');
    expect(report.summary).toMatchObject({ queries: 11, nPlusOne: 1, budgetViolations: 1 });
    expect(report.findings[0]).toMatchObject({
      kind: 'n-plus-one',
      severity: 'critical',
      executions: 10,
    });
  });

  it('passes a fixed version', async () => {
    const report = analyze({
      captures: [await captureOf(fixedRun)],
      config: resolveConfig({ budgets: { default: { maxQueries: 5 } } }),
    });
    expect(report.status).toBe('passed');
    expect(report.findings).toEqual([]);
  });

  it('respects failOn', async () => {
    const capture = await captureOf(nPlusOneRun);
    expect(
      analyze({ captures: [capture], config: resolveConfig({ failOn: 'never' }) }).status,
    ).toBe('passed');
  });

  it('applies budget rules by scope glob, later rules winning', async () => {
    const capture = await captureOf(fixedRun);
    const config = resolveConfig({
      nPlusOne: { enabled: false },
      budgets: {
        default: { maxQueries: 50 },
        rules: [
          { match: 'test/posts.test.ts > *', maxQueries: 1 },
          { match: 'lists*', maxQueries: { warn: 1 } },
        ],
      },
    });
    const findings = analyze({ captures: [capture], config }).findings;
    expect(findings).toMatchObject([
      { kind: 'budget', severity: 'warning', data: { origin: 'config', limit: 1 } },
    ]);
  });

  it('reports an N+1 inside a nested inline budget once', async () => {
    const { scope } = await trackQueries(
      () => runInScope({ name: 'inner', kind: 'budget', budget: { maxNPlusOne: 0 } }, nPlusOneRun),
      { name: 'outer', kind: 'test' },
    );
    const report = analyze({ captures: [buildCapture([scope])], config: resolveConfig({}) });
    expect(report.findings.filter((f) => f.kind === 'n-plus-one')).toHaveLength(1);
    expect(report.findings.find((f) => f.kind === 'n-plus-one')?.scope?.name).toBe('inner');
    expect(
      report.findings.some((f) => f.kind === 'budget' && f.data.metric === 'maxNPlusOne'),
    ).toBe(true);
  });

  it('evaluates a global budget across all scopes', async () => {
    const a = await captureOf(fixedRun, 'a');
    const b = await captureOf(fixedRun, 'b');
    const report = analyze({
      captures: [a, b],
      config: resolveConfig({ budgets: { global: { maxQueries: 3 } } }),
    });
    expect(report.findings).toMatchObject([
      { kind: 'budget', data: { origin: 'global', actual: 4 } },
    ]);
  });
});

describe('baselines', () => {
  it('is byte-stable for identical runs', async () => {
    const one = stableStringify(buildBaseline(tracesFromCapture(await captureOf(fixedRun))));
    resetRuntime();
    const two = stableStringify(buildBaseline(tracesFromCapture(await captureOf(fixedRun))));
    expect(one).toBe(two);
    expect(one).not.toMatch(/durationMs|startMs/);
  });

  it('reports query count regressions against the baseline', async () => {
    const baseline = buildBaseline(tracesFromCapture(await captureOf(fixedRun)));
    const report = analyze({
      captures: [await captureOf(nPlusOneRun)],
      baseline,
      config: resolveConfig({ nPlusOne: { enabled: false } }),
    });
    expect(report.findings).toMatchObject([
      {
        kind: 'query-count-regression',
        severity: 'error',
        data: { baseline: 2, current: 11, newStatements: 1 },
      },
    ]);
  });

  it('records known findings and, with newFindingsOnly, fails only on new ones', async () => {
    const config = resolveConfig({ budgets: { default: { maxQueries: 5 } } });
    const before = await captureOf(nPlusOneRun);
    const first = analyze({ captures: [before], config });
    const baseline = buildBaseline(tracesFromCapture(before), null, first.findings);
    expect(baseline.findings.map((f) => f.kind).sort()).toEqual(['budget', 'n-plus-one']);
    expect(baseline.findings[0]?.scope).toBe('test:test/posts.test.ts:lists posts');

    resetRuntime();
    const again = await captureOf(nPlusOneRun);
    const marked = analyze({ captures: [again], baseline, config });
    expect(marked.status).toBe('failed');
    expect(marked.findings.every((f) => f.data.known === true)).toBe(true);
    expect(formatReportText(marked)).toContain('(already in baseline)');

    const lenient = resolveConfig({
      budgets: { default: { maxQueries: 5 } },
      compare: { newFindingsOnly: true },
    });
    const allowed = analyze({ captures: [again], baseline, config: lenient });
    expect(allowed.status).toBe('passed');
    expect(allowed.findings.map((f) => [f.severity, f.data.originalSeverity])).toContainEqual([
      'info',
      'error',
    ]);

    resetRuntime();
    const worse = await captureOf(() => {
      nPlusOneRun();
      for (let i = 0; i < 6; i++) exec('SELECT * FROM comments WHERE post_id = $1', [i]);
    });
    const regressed = analyze({ captures: [worse], baseline, config: lenient });
    expect(regressed.status).toBe('failed');
    const failing = regressed.findings.filter((f) => f.severity !== 'info');
    expect(failing.map((f) => f.title)).toContain('N+1 query on comments');
    expect(failing.some((f) => f.data.known === true)).toBe(false);
  });

  it('escapes HTML and fences SQL safely in markdown', async () => {
    const capture = await captureOf(nPlusOneRun, 'renders <img src=x onerror=alert(1)>');
    const md = formatReportMarkdown(analyze({ captures: [capture], config: resolveConfig({}) }));
    expect(md).not.toContain('<img');
    expect(md).toContain('&lt;img');
  });

  it('compares plans against the baseline', async () => {
    const capture = await captureOf(fixedRun);
    const indexed = normalizePlan({
      Plan: {
        'Node Type': 'Index Scan',
        'Relation Name': 'users',
        'Index Name': 'users_pkey',
        'Total Cost': 8,
        'Plan Rows': 3,
      },
    });
    const seq = normalizePlan({
      Plan: {
        'Node Type': 'Seq Scan',
        'Relation Name': 'users',
        'Total Cost': 2000,
        'Plan Rows': 5000,
        Filter: 'x',
      },
    });
    const fp = capture.queries[1]?.fingerprint as string;
    const plansFile = (plan: typeof seq): PlansFile => ({
      format: PLANS_FORMAT,
      version: 1,
      createdAt: new Date().toISOString(),
      server: { version: '18.1', versionNum: 180001 },
      method: 'generic-plan',
      plans: [
        {
          fingerprint: fp,
          sql: 'SELECT * FROM users WHERE id = ANY ($1)',
          status: 'ok',
          reason: null,
          plan,
          signature: planSignature(plan),
        },
      ],
    });
    const baseline = buildBaseline(tracesFromCapture(capture), plansFile(indexed));
    const report = analyze({
      captures: [capture],
      baseline,
      plans: plansFile(seq),
      config: resolveConfig({}),
    });
    expect(report.summary.planRegressions).toBeGreaterThan(0);
    expect(report.findings[0]).toMatchObject({
      kind: 'plan-regression',
      severity: 'error',
      data: { code: 'seq-scan-introduced' },
    });
  });
});

describe('reporters', () => {
  it('render text, markdown and GitHub annotations', async () => {
    const report = analyze({
      captures: [await captureOf(nPlusOneRun)],
      config: resolveConfig({ budgets: { default: { maxQueries: 5 } } }),
    });
    const text = formatReportText(report);
    expect(text).toContain('QueryBudget Analysis');
    expect(text).toMatch(/N\+1 issues\s+1/);
    expect(text).toContain('Result: FAILED');
    expect(formatReportMarkdown(report)).toContain('<!-- querybudget-report -->');
    const annotations = formatGithubAnnotations(report).split('\n');
    expect(annotations[0]).toMatch(
      /^::error file=[^,]*analyze\.test\.ts,line=\d+,title=QueryBudget%3A N\+1 query on users::/,
    );
    expect(annotations.every((l) => !l.slice(3).includes('\n'))).toBe(true);
  });
});

describe('loadConfig', () => {
  it('returns defaults without a config file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qb-cfg-'));
    const { config, path } = await loadConfig({ cwd: dir });
    expect(path).toBeNull();
    expect(config.nPlusOne.threshold).toBe(5);
    expect(config.capture.directory).toBe('.querybudget');
  });

  it('loads and validates JSON and ESM config files', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qb-cfg-'));
    writeFileSync(
      join(dir, 'querybudget.config.mjs'),
      'export default { nPlusOne: { threshold: 3 }, budgets: { default: { maxQueries: 9 } } };',
    );
    const { config } = await loadConfig({ cwd: dir });
    expect(config.nPlusOne.threshold).toBe(3);
    expect(config.budgets.default?.maxQueries).toBe(9);

    writeFileSync(
      join(dir, 'bad.json'),
      JSON.stringify({ nPlusOne: { threshold: 1 }, unknownKey: true }),
    );
    const error = await loadConfig({ cwd: dir, path: 'bad.json' }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryBudgetFileError);
    expect((error as Error).message).toMatch(/nPlusOne\.threshold/);
    expect((error as Error).message).toMatch(/unknownKey|Unrecognized/);
  });
});
