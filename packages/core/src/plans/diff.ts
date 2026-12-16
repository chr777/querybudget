import type { PlansConfig } from '../model/config.js';
import type { Severity } from '../model/findings.js';
import type { PlanNode } from '../model/plans.js';
import { INDEX_SCANS, isSeqScan, planSignature, relationsUnder, walkPlan } from './normalize.js';

export type PlanChangeCode =
  | 'seq-scan-introduced'
  | 'index-changed'
  | 'join-strategy-changed'
  | 'sort-introduced'
  | 'cost-increase'
  | 'rows-increase'
  | 'structure-changed';

export interface PlanChange {
  readonly code: PlanChangeCode;
  readonly severity: Severity;
  readonly message: string;
  readonly data: Record<string, string | number | boolean | null>;
}

interface Access {
  readonly seq: PlanNode[];
  readonly indexes: Set<string>;
  readonly indexed: boolean;
}

function accessByRelation(root: PlanNode): Map<string, Access> {
  const map = new Map<string, { seq: PlanNode[]; indexes: Set<string>; indexed: boolean }>();
  const entry = (rel: string) => {
    let e = map.get(rel);
    if (e === undefined) map.set(rel, (e = { seq: [], indexes: new Set(), indexed: false }));
    return e;
  };
  walkPlan(root, (n) => {
    if (n.relation === null) return;
    const e = entry(n.relation);
    if (isSeqScan(n)) e.seq.push(n);
    if (INDEX_SCANS.has(n.type.replace(/^Parallel /, ''))) {
      e.indexed = true;
      if (n.index !== null) e.indexes.add(n.index);
      // Bitmap Heap Scan carries the index on its Bitmap Index Scan children.
      walkPlan(n, (c) => {
        if (c.index !== null) e.indexes.add(c.index);
      });
    }
  });
  return map;
}

const JOIN_TYPES = new Set(['Nested Loop', 'Hash Join', 'Merge Join']);

function joinsByRelations(root: PlanNode): Map<string, PlanNode> {
  const map = new Map<string, PlanNode>();
  walkPlan(root, (n) => {
    if (JOIN_TYPES.has(n.type)) map.set(relationsUnder(n).join(','), n);
  });
  return map;
}

function sortNodes(root: PlanNode): PlanNode[] {
  const out: PlanNode[] = [];
  walkPlan(root, (n) => {
    if (n.type === 'Sort' || n.type === 'Incremental Sort') out.push(n);
  });
  return out;
}

/** Compare two normalised plans of the same statement and list meaningful regressions. */
export function diffPlans(base: PlanNode, current: PlanNode, config: PlansConfig): PlanChange[] {
  const changes: PlanChange[] = [];

  const baseAccess = accessByRelation(base);
  const curAccess = accessByRelation(current);
  for (const [rel, cur] of curAccess) {
    const before = baseAccess.get(rel);
    if (before === undefined) continue;
    if (before.indexed && !cur.indexed && cur.seq.length > 0) {
      const rows = Math.max(...cur.seq.map((n) => n.estRows));
      changes.push({
        code: 'seq-scan-introduced',
        severity: rows >= config.minRows ? 'error' : 'warning',
        message: `${rel} was read through an index (${[...before.indexes].join(', ') || 'index'}) and is now read with a sequential scan (estimated ${rows} rows).`,
        data: {
          relation: rel,
          previousIndexes: [...before.indexes].join(','),
          estimatedRows: rows,
        },
      });
    } else if (before.indexed && cur.indexed && before.indexes.size > 0 && cur.indexes.size > 0) {
      const lost = [...before.indexes].filter((i) => !cur.indexes.has(i));
      const gained = [...cur.indexes].filter((i) => !before.indexes.has(i));
      if (lost.length > 0 && gained.length > 0) {
        changes.push({
          code: 'index-changed',
          severity: 'info',
          message: `${rel} now uses ${gained.join(', ')} instead of ${lost.join(', ')}.`,
          data: { relation: rel, previous: lost.join(','), current: gained.join(',') },
        });
      }
    }
  }

  const baseJoins = joinsByRelations(base);
  for (const [key, cur] of joinsByRelations(current)) {
    const before = baseJoins.get(key);
    if (before === undefined || before.type === cur.type) continue;
    const outerRows = cur.children[0]?.estRows ?? 0;
    const risky = cur.type === 'Nested Loop' && outerRows >= config.minRows;
    changes.push({
      code: 'join-strategy-changed',
      severity: risky ? 'error' : 'warning',
      message: `Join of ${key.replaceAll(',', ', ')} changed from ${before.type} to ${cur.type}${cur.type === 'Nested Loop' ? ` (outer side estimated at ${outerRows} rows)` : ''}.`,
      data: { relations: key, previous: before.type, current: cur.type, outerRows },
    });
  }

  const baseSorts = sortNodes(base);
  const curSorts = sortNodes(current);
  if (curSorts.length > baseSorts.length) {
    const rows = Math.max(...curSorts.map((n) => n.estRows));
    changes.push({
      code: 'sort-introduced',
      severity: rows >= config.minRows ? 'error' : 'warning',
      message: `The plan now sorts ${rows} estimated rows explicitly (${curSorts.length} sort node${curSorts.length === 1 ? '' : 's'}, was ${baseSorts.length}). An index matching the ORDER BY may have been lost.`,
      data: { previousSorts: baseSorts.length, currentSorts: curSorts.length, estimatedRows: rows },
    });
  }

  const ratio = current.totalCost / Math.max(base.totalCost, 0.01);
  const delta = current.totalCost - base.totalCost;
  if (ratio >= config.costIncreaseRatio && delta >= config.minCostDelta) {
    changes.push({
      code: 'cost-increase',
      severity: ratio >= config.costIncreaseRatio * 5 ? 'error' : 'warning',
      message: `Estimated total cost rose from ${base.totalCost} to ${current.totalCost} (${Math.round(ratio * 10) / 10}×).`,
      data: {
        previousCost: base.totalCost,
        currentCost: current.totalCost,
        ratio: Math.round(ratio * 100) / 100,
      },
    });
  }

  if (current.estRows >= config.minRows && current.estRows >= Math.max(base.estRows, 1) * 10) {
    changes.push({
      code: 'rows-increase',
      severity: 'warning',
      message: `Estimated result size rose from ${base.estRows} to ${current.estRows} rows.`,
      data: { previousRows: base.estRows, currentRows: current.estRows },
    });
  }

  if (changes.length === 0) {
    const before = planSignature(base);
    const after = planSignature(current);
    if (before !== after) {
      changes.push({
        code: 'structure-changed',
        severity: 'info',
        message: 'The plan shape changed without a detected regression.',
        data: { previousSignature: before, currentSignature: after },
      });
    }
  }
  return changes;
}
