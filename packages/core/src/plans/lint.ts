import type { PlansConfig } from '../model/config.js';
import type { PlanNode } from '../model/plans.js';
import type { PlanChange } from './diff.js';
import { isSeqScan, walkPlan } from './normalize.js';

/** Single-plan checks that need no baseline. Conservative: only clear cost-based signals. */
export function lintPlan(root: PlanNode, config: PlansConfig): PlanChange[] {
  const out: PlanChange[] = [];
  walkPlan(root, (n, parent) => {
    if (
      isSeqScan(n) &&
      n.hasFilter &&
      n.relation !== null &&
      n.totalCost >= config.seqScanCostWarning
    ) {
      out.push({
        code: 'seq-scan-introduced',
        severity: 'warning',
        message: `Sequential scan with a filter on ${n.relation} (estimated cost ${n.totalCost}). An index on the filtered columns may help.`,
        data: { relation: n.relation, cost: n.totalCost, estimatedRows: n.estRows },
      });
    }
    if (
      parent?.type === 'Nested Loop' &&
      parent.children[1] === n &&
      isSeqScan(n) &&
      (parent.children[0]?.estRows ?? 0) >= config.minRows
    ) {
      out.push({
        code: 'join-strategy-changed',
        severity: 'warning',
        message: `Nested loop re-scans ${n.relation ?? 'a relation'} sequentially for each of ~${parent.children[0]?.estRows ?? 0} outer rows.`,
        data: { relation: n.relation, outerRows: parent.children[0]?.estRows ?? 0 },
      });
    }
  });
  return out;
}
