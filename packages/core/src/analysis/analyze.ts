import type { BaselineFile } from '../model/baseline.js';
import type { CaptureFile } from '../model/capture.js';
import type { Config } from '../model/config.js';
import {
  atLeast,
  type Finding,
  SEVERITIES,
  SEVERITY_RANK,
  type ScopeRef,
} from '../model/findings.js';
import type { PlansFile } from '../model/plans.js';
import { REPORT_FORMAT, REPORT_VERSION, type Report } from '../model/report.js';
import type { SourceLocation } from '../model/capture.js';
import { compareQueryCounts } from './baseline.js';
import { configuredBudget, evaluateBudget } from './budget.js';
import { detectNPlusOne, N_PLUS_ONE_KINDS } from './nplusone.js';
import { planFindings } from './plans.js';
import { tracesFromCapture, type ScopeTrace } from './trace.js';

export interface AnalyzeInput {
  readonly captures: readonly CaptureFile[];
  readonly config: Config;
  readonly plans?: PlansFile | null;
  readonly baseline?: BaselineFile | null;
  /** Drop findings already recorded in the baseline (used by `querybudget compare`). */
  readonly omitKnown?: boolean;
}

const KIND_ORDER: readonly Finding['kind'][] = [
  'n-plus-one',
  'repeated-write',
  'budget',
  'query-count-regression',
  'plan-regression',
  'repeated-query',
  'plan-warning',
  'polling',
];

/** Within plan findings, root causes first: a lost index explains the cost increase it causes. */
const PLAN_CODE_ORDER = [
  'seq-scan-introduced',
  'join-strategy-changed',
  'sort-introduced',
  'index-changed',
  'rows-increase',
  'cost-increase',
  'structure-changed',
];

function planRank(f: Finding): number {
  const i = PLAN_CODE_ORDER.indexOf(String(f.data.code ?? ''));
  return i === -1 ? PLAN_CODE_ORDER.length : i;
}

function depthOf(trace: ScopeTrace, byId: ReadonlyMap<string, ScopeTrace>): number {
  let depth = 0;
  let parent = trace.scope.parent;
  while (parent !== null) {
    depth++;
    parent = byId.get(parent)?.scope.parent ?? null;
  }
  return depth;
}

/**
 * Run N+1 detection innermost scope first, so a pattern inside an inline
 * `queryBudget` block is reported once (on that block), not again on the test.
 */
function nPlusOneFindings(traces: readonly ScopeTrace[], config: Config): Map<string, Finding[]> {
  const byId = new Map(traces.map((t) => [t.scope.id, t]));
  const ordered = [...traces].sort((a, b) => depthOf(b, byId) - depthOf(a, byId));
  const reportedBelow = new Map<string, Set<string>>();
  const result = new Map<string, Finding[]>();
  for (const trace of ordered) {
    const skip = new Set<string>();
    for (const child of trace.childIds)
      for (const fp of reportedBelow.get(child) ?? []) skip.add(fp);
    // An inline check that overrode the N+1 settings recorded them: use the same here.
    const found = detectNPlusOne(trace, trace.scope.check?.nPlusOne ?? config.nPlusOne, { skip });
    result.set(trace.scope.id, found);
    for (const f of found) if (f.fingerprint !== null) skip.add(f.fingerprint);
    // A scope that ran with its own N+1 settings governs its statements: the
    // enclosing scopes must not re-detect them with the config's settings.
    const own = trace.scope.check?.nPlusOne;
    if (own !== null && own !== undefined) for (const q of trace.queries) skip.add(q.fingerprint);
    reportedBelow.set(trace.scope.id, skip);
  }
  return result;
}

/** Outcome of the test that encloses a scope (inline checks run inside tests). */
function enclosingTestOutcome(
  trace: ScopeTrace,
  byId: ReadonlyMap<string, ScopeTrace>,
): ScopeTrace['scope']['outcome'] {
  let parent = trace.scope.parent;
  while (parent !== null) {
    const p = byId.get(parent);
    if (p === undefined) return null;
    if (p.scope.kind === 'test') return p.scope.outcome;
    parent = p.scope.parent;
  }
  return null;
}

/**
 * Scopes whose violations the test itself expected: a negated matcher that saw
 * its violation, or an inline check that threw inside a test that still passed
 * (the test caught the `QueryBudgetError`). Nested scopes inherit it.
 */
function expectedScopes(
  traces: readonly ScopeTrace[],
  byId: ReadonlyMap<string, ScopeTrace>,
): Set<string> {
  const direct = new Set<string>();
  for (const t of traces) {
    const check = t.scope.check;
    if (check === null) continue;
    if (check.status === 'expected') direct.add(t.scope.id);
    else if (check.status === 'failed' && enclosingTestOutcome(t, byId) === 'passed')
      direct.add(t.scope.id);
  }
  const result = new Set<string>();
  for (const t of traces) {
    let id: string | null = t.scope.id;
    while (id !== null) {
      if (direct.has(id)) {
        result.add(t.scope.id);
        break;
      }
      id = byId.get(id)?.scope.parent ?? null;
    }
  }
  return result;
}

function markExpected(f: Finding): Finding {
  if (f.severity === 'info') return { ...f, data: { ...f.data, expected: true } };
  return {
    ...f,
    severity: 'info',
    data: { ...f.data, expected: true, originalSeverity: f.severity },
  };
}

function sourceIndex(
  traces: readonly ScopeTrace[],
): Map<string, { scope: ScopeRef; source: SourceLocation | null }> {
  const index = new Map<string, { scope: ScopeRef; source: SourceLocation | null }>();
  for (const t of traces) {
    for (const q of t.queries) {
      const known = index.get(q.fingerprint);
      if (known === undefined || (known.source === null && q.source !== null))
        index.set(q.fingerprint, { scope: t.ref, source: q.source });
    }
  }
  return index;
}

/** A trace that is not a real scope, e.g. the whole run for global budgets. */
function syntheticTrace(id: string, name: string, queries: ScopeTrace['queries']): ScopeTrace {
  return {
    scope: {
      id,
      parent: null,
      kind: 'custom',
      name,
      file: null,
      startedAt: new Date(0).toISOString(),
      startMs: 0,
      durationMs: null,
      budget: null,
      queryCount: queries.length,
      dropped: 0,
      outcome: null,
      concurrent: false,
      check: null,
    },
    ref: { key: id, name, kind: 'custom', file: null },
    queries,
    childIds: [],
  };
}

function sortFindings(findings: Finding[]): Finding[] {
  return findings.sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind) ||
      planRank(a) - planRank(b) ||
      (a.scope?.key ?? '').localeCompare(b.scope?.key ?? '') ||
      (a.fingerprint ?? '').localeCompare(b.fingerprint ?? '') ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Flag findings already present in the baseline (`data.known`). With
 * `compare.newFindingsOnly` they are downgraded to `info` so only new
 * problems can fail the run.
 */
function markKnown(findings: Finding[], baseline: BaselineFile, config: Config): void {
  const known = new Set(baseline.findings.map((f) => f.id));
  for (let i = 0; i < findings.length; i++) {
    const f = findings[i]!;
    if (!known.has(f.id)) continue;
    findings[i] = config.compare.newFindingsOnly
      ? { ...f, severity: 'info', data: { ...f.data, known: true, originalSeverity: f.severity } }
      : { ...f, data: { ...f.data, known: true } };
  }
}

/** Analyse captures (and optionally plans and a baseline) into a report. */
export function analyze(input: AnalyzeInput): Report {
  const { config } = input;
  const traces = input.captures.flatMap(tracesFromCapture);
  const findings: Finding[] = [];

  const nPlusOne = nPlusOneFindings(traces, config);
  const byId = new Map(traces.map((t) => [t.scope.id, t]));
  const expected = expectedScopes(traces, byId);
  // N+1 budgets count patterns anywhere inside the scope, including nested
  // scopes, except patterns a nested check expected (they are not the test's problem).
  const nPlusOneWithin = (t: ScopeTrace): Finding[] => [
    ...(nPlusOne.get(t.scope.id) ?? []),
    ...t.childIds.flatMap((id) => {
      const child = byId.get(id);
      if (child === undefined || (expected.has(id) && !expected.has(t.scope.id))) return [];
      return nPlusOneWithin(child);
    }),
  ];

  for (const trace of traces) {
    const scoped: Finding[] = [...(nPlusOne.get(trace.scope.id) ?? [])];
    const inScope = nPlusOneWithin(trace);
    if (trace.scope.budget !== null) {
      scoped.push(
        ...evaluateBudget(trace, trace.scope.budget, { nPlusOne: inScope, origin: 'inline' }),
      );
    }
    const configured = configuredBudget(trace, config.budgets);
    if (configured !== null)
      scoped.push(...evaluateBudget(trace, configured, { nPlusOne: inScope, origin: 'config' }));
    findings.push(...(expected.has(trace.scope.id) ? scoped.map(markExpected) : scoped));
  }

  if (config.budgets.global !== undefined) {
    const all = traces
      .filter((t) => t.scope.parent === null)
      .flatMap((t) => t.queries)
      .sort((a, b) => a.seq - b.seq);
    const globalTrace = syntheticTrace('global', 'all scopes', all);
    findings.push(
      ...evaluateBudget(globalTrace, config.budgets.global, {
        nPlusOne: [...nPlusOne.entries()].flatMap(([id, f]) => (expected.has(id) ? [] : f)),
        origin: 'global',
      }),
    );
  }

  if (input.baseline !== undefined && input.baseline !== null) {
    findings.push(...compareQueryCounts(traces, input.baseline, config.compare));
  }

  let plansCompared = 0;
  if (input.plans !== undefined && input.plans !== null) {
    const result = planFindings(input.plans, input.baseline ?? null, config.plans, {
      sources: sourceIndex(traces),
    });
    findings.push(...result.findings);
    plansCompared = result.compared;
  }

  if (input.baseline !== undefined && input.baseline !== null) {
    markKnown(findings, input.baseline, config);
    if (input.omitKnown === true) {
      const fresh = findings.filter((f) => f.data.known !== true);
      findings.length = 0;
      findings.push(...fresh);
    }
  }

  sortFindings(findings);
  const bySeverity = Object.fromEntries(
    SEVERITIES.map((s) => [s, findings.filter((f) => f.severity === s).length]),
  ) as Report['summary']['bySeverity'];
  const failed =
    config.failOn !== 'never' &&
    findings.some((f) => atLeast(f.severity, config.failOn as Exclude<Config['failOn'], 'never'>));
  const issues = findings.filter((f) => f.severity !== 'info');
  const roots = traces.filter((t) => t.scope.parent === null);
  const rootQueries = roots.flatMap((t) => t.queries);
  return {
    format: REPORT_FORMAT,
    version: REPORT_VERSION,
    generatedAt: new Date().toISOString(),
    status: failed ? 'failed' : 'passed',
    failOn: config.failOn,
    summary: {
      scopes: traces.length,
      queries: rootQueries.length,
      fingerprints: new Set(rootQueries.map((q) => q.fingerprint)).size,
      totalDurationMs:
        Math.round(rootQueries.reduce((s, q) => s + (q.durationMs ?? 0), 0) * 100) / 100,
      // Counts leave out info findings (expected by a test, known with newFindingsOnly, …).
      nPlusOne: issues.filter((f) => N_PLUS_ONE_KINDS.has(f.kind)).length,
      repeatedQueries: issues.filter((f) => f.kind === 'repeated-query').length,
      budgetViolations: issues.filter((f) => f.kind === 'budget').length,
      queryCountRegressions: findings.filter((f) => f.kind === 'query-count-regression').length,
      planRegressions: findings.filter((f) => f.kind === 'plan-regression' && f.severity !== 'info')
        .length,
      plansCompared,
      bySeverity,
    },
    findings,
  };
}
