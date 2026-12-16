import type { Budget, BudgetMetric, Limit } from '../model/budget.js';
import type { BudgetsConfig } from '../model/config.js';
import type { Finding, Severity } from '../model/findings.js';
import { WRITE_COMMANDS } from '../sql/classify.js';
import { findingId } from './ids.js';
import { scopeMatches } from './ignore.js';
import { N_PLUS_ONE_KINDS } from './nplusone.js';
import { isUtility, type ScopeTrace, type TraceQuery } from './trace.js';

interface Measurement {
  readonly actual: number;
  readonly detail: string;
  readonly worst?: TraceQuery;
}

const LABELS: Readonly<Record<BudgetMetric, string>> = {
  maxQueries: 'queries',
  maxQueriesPerFingerprint: 'executions of one statement',
  maxWrites: 'write statements',
  maxQueryDurationMs: 'ms for a single query',
  maxTotalDurationMs: 'ms of total database time',
  maxNPlusOne: 'N+1 patterns',
};

function thresholds(
  limit: Limit,
  level: Budget['level'],
): { warn: number | null; error: number | null } {
  if (typeof limit === 'number')
    return level === 'warning' ? { warn: limit, error: null } : { warn: null, error: limit };
  return { warn: limit.warn ?? null, error: limit.error ?? null };
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Queries a budget counts: utility statements and `querybudget:ignore budget` statements are excluded by default. */
export function countedQueries(
  trace: ScopeTrace,
  budget: Pick<Budget, 'countUtility'> = {},
): TraceQuery[] {
  return trace.queries.filter(
    (q) =>
      (budget.countUtility === true || !isUtility(q.statement.command)) &&
      !q.directives.includes('ignore') &&
      !q.directives.includes('ignore:budget'),
  );
}

function measure(
  metric: BudgetMetric,
  queries: readonly TraceQuery[],
  nPlusOne: readonly Finding[],
): Measurement {
  switch (metric) {
    case 'maxQueries':
      return { actual: queries.length, detail: `${queries.length} queries executed` };
    case 'maxWrites': {
      const writes = queries.filter((q) => WRITE_COMMANDS.has(q.statement.command));
      return { actual: writes.length, detail: `${writes.length} write statements executed` };
    }
    case 'maxQueriesPerFingerprint': {
      const counts = new Map<string, TraceQuery[]>();
      for (const q of queries) {
        const list = counts.get(q.fingerprint);
        if (list === undefined) counts.set(q.fingerprint, [q]);
        else list.push(q);
      }
      let worst: TraceQuery[] = [];
      for (const list of counts.values()) if (list.length > worst.length) worst = list;
      const first = worst[0];
      return first === undefined
        ? { actual: 0, detail: 'no queries' }
        : {
            actual: worst.length,
            detail: `\`${first.statement.sql}\` executed ${worst.length} times`,
            worst: first,
          };
    }
    case 'maxQueryDurationMs': {
      let worst: TraceQuery | undefined;
      for (const q of queries)
        if (
          q.durationMs !== null &&
          (worst === undefined || q.durationMs > (worst.durationMs ?? 0))
        )
          worst = q;
      return worst === undefined
        ? { actual: 0, detail: 'no timed queries' }
        : {
            actual: round(worst.durationMs ?? 0),
            detail: `slowest query took ${round(worst.durationMs ?? 0)} ms: \`${worst.statement.sql}\``,
            worst,
          };
    }
    case 'maxTotalDurationMs': {
      const total = round(queries.reduce((s, q) => s + (q.durationMs ?? 0), 0));
      return { actual: total, detail: `${total} ms total database time` };
    }
    case 'maxNPlusOne': {
      const found = nPlusOne.filter((f) => N_PLUS_ONE_KINDS.has(f.kind));
      return {
        actual: found.length,
        detail: `${found.length} N+1 pattern${found.length === 1 ? '' : 's'} detected`,
      };
    }
  }
}

export interface BudgetContext {
  /** N+1 findings already detected for this scope (used by `maxNPlusOne`). */
  readonly nPlusOne: readonly Finding[];
  /** Where the budget came from, for messages: inline call, config file, or global. */
  readonly origin: 'inline' | 'config' | 'global';
}

/** Evaluate a budget against a scope trace. Returns one finding per exceeded limit. */
export function evaluateBudget(
  trace: ScopeTrace,
  budget: Budget,
  context: BudgetContext,
): Finding[] {
  const queries = countedQueries(trace, budget);
  const findings: Finding[] = [];
  const metrics = Object.keys(LABELS) as BudgetMetric[];
  for (const metric of metrics) {
    const limit = budget[metric];
    if (limit === undefined) continue;
    const { warn, error } = thresholds(limit, budget.level);
    const m = measure(metric, queries, context.nPlusOne);
    let severity: Severity | null = null;
    let allowed = 0;
    if (error !== null && m.actual > error) {
      severity = 'error';
      allowed = error;
    } else if (warn !== null && m.actual > warn) {
      severity = 'warning';
      allowed = warn;
    }
    if (severity === null) continue;
    findings.push({
      id: findingId('budget', trace.ref.key, metric, context.origin),
      kind: 'budget',
      severity,
      title: `Query budget exceeded: ${metric}`,
      message: `${m.detail}; the ${context.origin} budget allows ${allowed} ${LABELS[metric]}.`,
      remediation:
        metric === 'maxQueryDurationMs' || metric === 'maxTotalDurationMs'
          ? 'Inspect the slow statement with EXPLAIN; durations depend on the environment, so prefer count-based budgets for gating.'
          : 'Reduce the number of statements (batch, join or eager-load), or raise the budget if the new count is intended.',
      scope: trace.ref,
      fingerprint: m.worst?.fingerprint ?? null,
      sql: m.worst?.statement.sql ?? null,
      executions: metric === 'maxQueriesPerFingerprint' ? m.actual : null,
      impact: null,
      source: m.worst?.source ?? null,
      data: { metric, actual: m.actual, limit: allowed, level: severity, origin: context.origin },
    });
  }
  return findings;
}

/** Merge budgets: fields of later budgets override earlier ones. */
export function mergeBudgets(...budgets: ReadonlyArray<Budget | null | undefined>): Budget | null {
  let merged: Budget | null = null;
  for (const b of budgets) {
    if (b === null || b === undefined) continue;
    merged = { ...(merged ?? {}), ...b };
  }
  return merged;
}

/**
 * The configured budget for a scope: `budgets.default` (test and request
 * scopes) overridden by matching `budgets.rules` in order. Inline budgets
 * are evaluated separately so their findings stay attributable.
 */
export function configuredBudget(trace: ScopeTrace, config: BudgetsConfig): Budget | null {
  const { kind } = trace.scope;
  if (kind === 'budget') return null;
  const parts: Array<Budget | undefined> = [];
  if (kind === 'test' || kind === 'request') parts.push(config.default);
  for (const rule of config.rules) {
    if (rule.kind !== undefined && rule.kind !== kind) continue;
    if (!scopeMatches(rule.match, trace.ref)) continue;
    const { match: _match, kind: _kind, ...budget } = rule;
    parts.push(budget);
  }
  return mergeBudgets(...parts);
}
