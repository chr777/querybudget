import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  analyzeSql,
  type Budget,
  detectNPlusOne,
  evaluateBudget,
  NPlusOneConfigSchema,
} from '../src/index.js';
import { makeTrace, type QuerySpec } from './helpers.js';

interface ExpectedFinding {
  kind: string;
  severity: string;
  executions: number;
  sqlIndex: number;
  data?: Record<string, unknown>;
}
interface Cases {
  nPlusOneDefaults: Record<string, unknown>;
  nPlusOne: {
    id: string;
    nPlusOne?: Record<string, unknown>;
    queries: QuerySpec[];
    expect: { findings: ExpectedFinding[] };
  }[];
  budgets: {
    id: string;
    budget: Budget;
    queries: QuerySpec[];
    expect: { metric: string; severity: string; actual: number; limit: number }[];
  }[];
}

const path = fileURLToPath(new URL('../../../conformance/analysis-cases.json', import.meta.url));
const cases = JSON.parse(readFileSync(path, 'utf8')) as Cases;

function fingerprintOf(q: QuerySpec): string {
  return analyzeSql(q.sql, q.paramStyle === undefined ? {} : { paramStyle: q.paramStyle })
    .fingerprint;
}

describe('N+1 conformance cases (shared with Python)', () => {
  it.each(cases.nPlusOne.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const config = NPlusOneConfigSchema.parse({ ...cases.nPlusOneDefaults, ...c.nPlusOne });
    const findings = detectNPlusOne(makeTrace(c.queries), config);
    expect(
      findings.map((f) => ({
        kind: f.kind,
        severity: f.severity,
        executions: f.executions,
        fingerprint: f.fingerprint,
      })),
    ).toEqual(
      c.expect.findings.map((e) => ({
        kind: e.kind,
        severity: e.severity,
        executions: e.executions,
        fingerprint: fingerprintOf(c.queries[e.sqlIndex] as QuerySpec),
      })),
    );
    c.expect.findings.forEach((e, i) => {
      if (e.data !== undefined) expect(findings[i]?.data).toMatchObject(e.data);
    });
  });
});

describe('budget conformance cases (shared with Python)', () => {
  it.each(cases.budgets.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const trace = makeTrace(c.queries);
    const nPlusOne = detectNPlusOne(trace, NPlusOneConfigSchema.parse(cases.nPlusOneDefaults));
    const findings = evaluateBudget(trace, c.budget, { nPlusOne, origin: 'inline' });
    expect(
      findings.map((f) => ({
        metric: f.data.metric,
        severity: f.severity,
        actual: f.data.actual,
        limit: f.data.limit,
      })),
    ).toEqual(c.expect);
  });
});
