import type { BaselineFile } from '../model/baseline.js';
import type { PlansConfig } from '../model/config.js';
import type { Finding, ScopeRef } from '../model/findings.js';
import type { PlansFile } from '../model/plans.js';
import type { SourceLocation } from '../model/capture.js';
import { diffPlans, type PlanChange } from '../plans/diff.js';
import { lintPlan } from '../plans/lint.js';
import { findingId } from './ids.js';
import { isIgnored } from './ignore.js';

export interface PlanContext {
  readonly sources: ReadonlyMap<string, { scope: ScopeRef; source: SourceLocation | null }>;
}

const TITLES: Readonly<Record<PlanChange['code'], string>> = {
  'seq-scan-introduced': 'Sequential scan replaced an index scan',
  'index-changed': 'Different index chosen',
  'join-strategy-changed': 'Join strategy changed',
  'sort-introduced': 'New sort step',
  'cost-increase': 'Estimated cost increased',
  'rows-increase': 'Estimated rows increased',
  'structure-changed': 'Plan shape changed',
};

const REMEDIATION: Readonly<Record<PlanChange['code'], string>> = {
  'seq-scan-introduced':
    'Check whether an index was dropped or the WHERE clause changed so it no longer matches an index (functions on columns, type casts, OR conditions).',
  'index-changed': 'Usually harmless; confirm the new index is as selective as the old one.',
  'join-strategy-changed':
    'Compare both plans (e.g. in PEV2); a new nested loop over many rows usually means a missing join index or a bad row estimate.',
  'sort-introduced': 'Add or restore an index whose column order matches the ORDER BY / GROUP BY.',
  'cost-increase':
    'Inspect the plan for new scans or joins; the change in this pull request altered how PostgreSQL executes the statement.',
  'rows-increase': 'A filter may have been removed or become less selective.',
  'structure-changed': 'No action needed unless the new shape is unexpected.',
};

/** Plan regressions (against the baseline) and plan warnings (single plan) as findings. */
export function planFindings(
  plans: PlansFile,
  baseline: BaselineFile | null,
  config: PlansConfig,
  ctx: PlanContext,
): { findings: Finding[]; compared: number } {
  if (!config.enabled) return { findings: [], compared: 0 };
  const basePlans = new Map((baseline?.plans ?? []).map((p) => [p.fingerprint, p]));
  const findings: Finding[] = [];
  let compared = 0;
  for (const entry of plans.plans) {
    if (entry.status !== 'ok' || entry.plan === null) continue;
    const located = ctx.sources.get(entry.fingerprint);
    if (
      config.ignore.some((r) =>
        isIgnored(r, {
          fingerprint: entry.fingerprint,
          sql: entry.sql,
          scope: located?.scope ?? null,
        }),
      )
    )
      continue;
    const base = basePlans.get(entry.fingerprint);
    const regressions = base === undefined ? [] : diffPlans(base.plan, entry.plan, config);
    if (base !== undefined) compared++;
    const changes = base === undefined ? lintPlan(entry.plan, config) : regressions;
    for (const change of changes) {
      const kind = base === undefined ? 'plan-warning' : 'plan-regression';
      findings.push({
        id: findingId(
          kind,
          entry.fingerprint,
          change.code,
          String(change.data.relation ?? change.data.relations ?? ''),
        ),
        kind,
        severity: change.severity,
        title: TITLES[change.code],
        message: change.message,
        remediation: REMEDIATION[change.code],
        scope: located?.scope ?? null,
        fingerprint: entry.fingerprint,
        sql: entry.sql,
        executions: null,
        impact: null,
        source: located?.source ?? null,
        data: { code: change.code, ...change.data },
      });
    }
  }
  return { findings, compared };
}
