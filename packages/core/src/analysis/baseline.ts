import {
  BASELINE_FORMAT,
  BASELINE_VERSION,
  type BaselineFile,
  type BaselineFinding,
  type BaselineScope,
} from '../model/baseline.js';
import type { CompareConfig } from '../model/config.js';
import { atLeast, type Finding, type Severity } from '../model/findings.js';
import type { PlansFile } from '../model/plans.js';
import { FINGERPRINT_VERSION } from '../sql/analyze.js';
import { countedQueries } from './budget.js';
import { findingId } from './ids.js';
import type { ScopeTrace } from './trace.js';

function summarize(trace: ScopeTrace): BaselineScope {
  const fingerprints: Record<string, number> = {};
  const queries = countedQueries(trace);
  for (const q of queries) fingerprints[q.fingerprint] = (fingerprints[q.fingerprint] ?? 0) + 1;
  return { key: trace.ref.key, queries: queries.length, fingerprints };
}

/**
 * Per-key summaries. Inline `budget` scopes are excluded (they are covered
 * by their test). When a key occurs several times (a request hit repeatedly,
 * a retried test), the occurrence with the most queries is kept.
 */
export function scopeSummaries(traces: readonly ScopeTrace[]): Map<string, BaselineScope> {
  const out = new Map<string, BaselineScope>();
  for (const t of traces) {
    if (t.scope.kind === 'budget') continue;
    const s = summarize(t);
    const prev = out.get(s.key);
    if (prev === undefined || s.queries > prev.queries) out.set(s.key, s);
  }
  return out;
}

/** Finding kinds a baseline remembers. Regressions are relative to the baseline itself. */
const KNOWN_KINDS: ReadonlySet<string> = new Set([
  'n-plus-one',
  'repeated-write',
  'repeated-query',
  'budget',
  'plan-warning',
]);

function knownFindings(findings: readonly Finding[]): BaselineFinding[] {
  const byId = new Map<string, BaselineFinding>();
  for (const f of findings) {
    if (!KNOWN_KINDS.has(f.kind) || !atLeast(f.severity, 'warning')) continue;
    byId.set(f.id, { id: f.id, kind: f.kind, scope: f.scope?.key ?? null, title: f.title });
  }
  return [...byId.values()].sort(
    (a, b) =>
      (a.scope ?? '').localeCompare(b.scope ?? '') ||
      a.kind.localeCompare(b.kind) ||
      a.id.localeCompare(b.id),
  );
}

/**
 * Build a byte-stable baseline (no timings, sorted) from traces, optional
 * plans and the findings of the same run (from `analyze`).
 */
export function buildBaseline(
  traces: readonly ScopeTrace[],
  plans: PlansFile | null = null,
  findings: readonly Finding[] = [],
): BaselineFile {
  const scopes = [...scopeSummaries(traces).values()].sort((a, b) => a.key.localeCompare(b.key));
  const planEntries = (plans?.plans ?? [])
    .filter((p) => p.status === 'ok' && p.plan !== null && p.signature !== null)
    .map((p) => ({
      fingerprint: p.fingerprint,
      sql: p.sql,
      signature: p.signature as string,
      plan: p.plan as NonNullable<typeof p.plan>,
    }))
    .sort((a, b) => a.fingerprint.localeCompare(b.fingerprint));
  return {
    format: BASELINE_FORMAT,
    version: BASELINE_VERSION,
    fingerprintVersion: FINGERPRINT_VERSION,
    scopes,
    plans: planEntries,
    findings: knownFindings(findings),
  };
}

/** Query-count regressions of current traces against a baseline. */
export function compareQueryCounts(
  traces: readonly ScopeTrace[],
  baseline: BaselineFile,
  config: CompareConfig,
): Finding[] {
  const baseByKey = new Map(baseline.scopes.map((s) => [s.key, s]));
  const refs = new Map(traces.map((t) => [t.ref.key, t.ref]));
  const findings: Finding[] = [];
  for (const [key, cur] of scopeSummaries(traces)) {
    const base = baseByKey.get(key);
    if (base === undefined || cur.queries <= base.queries) continue;
    const increase = cur.queries - base.queries;
    const percent = base.queries === 0 ? Infinity : (increase / base.queries) * 100;
    let severity: Severity | null = null;
    if (increase >= config.errorIncreaseAbsolute && percent >= config.errorIncreasePercent)
      severity = 'error';
    else if (config.warnOnIncrease) severity = 'warning';
    if (severity === null) continue;
    const added = Object.keys(cur.fingerprints).filter((fp) => base.fingerprints[fp] === undefined);
    const grown = Object.entries(cur.fingerprints)
      .filter(([fp, n]) => base.fingerprints[fp] !== undefined && n > (base.fingerprints[fp] ?? 0))
      .map(([fp]) => fp);
    findings.push({
      id: findingId('query-count-regression', key),
      kind: 'query-count-regression',
      severity,
      title: 'Query count increased',
      message: `Queries went from ${base.queries} to ${cur.queries} (+${increase}${Number.isFinite(percent) ? `, +${Math.round(percent)}%` : ''}). ${added.length} new statement${added.length === 1 ? '' : 's'}, ${grown.length} statement${grown.length === 1 ? '' : 's'} executed more often.`,
      remediation:
        'If the increase is intended, update the baseline (`querybudget baseline`) in this pull request so reviewers see the change.',
      scope: refs.get(key) ?? null,
      fingerprint: added[0] ?? grown[0] ?? null,
      sql: null,
      executions: cur.queries,
      impact: { avoidableQueries: increase, totalDurationMs: null },
      source: null,
      data: {
        baseline: base.queries,
        current: cur.queries,
        increase,
        newStatements: added.length,
        grownStatements: grown.length,
      },
    });
  }
  return findings;
}
