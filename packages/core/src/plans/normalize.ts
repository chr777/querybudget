import type { PlanNode } from '../model/plans.js';

type RawNode = Record<string, unknown>;

function str(node: RawNode, key: string): string | null {
  const v = node[key];
  return typeof v === 'string' ? v : null;
}

function num(node: RawNode, key: string): number | null {
  const v = node[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

/** Unwrap `EXPLAIN (FORMAT JSON)` output (`[{ "Plan": … }]`) to the root plan node. */
function rootOf(explain: unknown): RawNode {
  let value = explain;
  if (Array.isArray(value)) value = value[0];
  if (value !== null && typeof value === 'object' && 'Plan' in value) value = value.Plan;
  if (
    value === null ||
    typeof value !== 'object' ||
    typeof (value as RawNode)['Node Type'] !== 'string'
  ) {
    throw new TypeError('not an EXPLAIN (FORMAT JSON) plan');
  }
  return value as RawNode;
}

function convert(node: RawNode): PlanNode {
  const type = str(node, 'Node Type') ?? 'Unknown';
  const children = Array.isArray(node.Plans) ? (node.Plans as RawNode[]).map(convert) : [];
  const relation = str(node, 'Relation Name');
  const schema = str(node, 'Schema');
  return {
    type,
    relation:
      relation === null
        ? null
        : schema === null || schema === 'public'
          ? relation
          : `${schema}.${relation}`,
    index: str(node, 'Index Name'),
    joinType: str(node, 'Join Type'),
    strategy: str(node, 'Strategy') ?? str(node, 'Operation') ?? str(node, 'Command'),
    parallel: node['Parallel Aware'] === true,
    hasFilter: typeof node.Filter === 'string' || typeof node['Join Filter'] === 'string',
    estRows: num(node, 'Plan Rows') ?? 0,
    startupCost: round2(num(node, 'Startup Cost') ?? 0),
    totalCost: round2(num(node, 'Total Cost') ?? 0),
    actualRows: num(node, 'Actual Rows'),
    loops: num(node, 'Actual Loops'),
    children,
  };
}

/**
 * Normalise EXPLAIN JSON into a `PlanNode` tree. Aliases, output column
 * lists, expressions with constants, timing and buffer counters are dropped:
 * they vary between runs without meaning anything for regressions.
 */
export function normalizePlan(explain: unknown): PlanNode {
  return convert(rootOf(explain));
}

const TRANSPARENT = new Set(['Gather', 'Gather Merge']);

function signatureOf(node: PlanNode): string {
  if (TRANSPARENT.has(node.type)) return node.children.map(signatureOf).join(',');
  const type = node.type.replace(/^Parallel /, '');
  const attrs = [node.relation, node.index, node.joinType, node.strategy].filter((a) => a !== null);
  const head = attrs.length === 0 ? type : `${type}[${attrs.join('|')}]`;
  return node.children.length === 0 ? head : `${head}(${node.children.map(signatureOf).join(',')})`;
}

/**
 * Structural signature: node types, relations, indexes, join types and
 * strategies. Costs, row estimates and parallelism (which depends on worker
 * settings of the machine) are excluded.
 */
export function planSignature(node: PlanNode): string {
  return signatureOf(node);
}

export function walkPlan(
  node: PlanNode,
  visit: (n: PlanNode, parent: PlanNode | null) => void,
  parent: PlanNode | null = null,
): void {
  visit(node, parent);
  for (const c of node.children) walkPlan(c, visit, node);
}

export const INDEX_SCANS = new Set(['Index Scan', 'Index Only Scan', 'Bitmap Heap Scan']);

export function isSeqScan(node: PlanNode): boolean {
  return node.type === 'Seq Scan' || node.type === 'Parallel Seq Scan';
}

/** All relation names accessed under a node. */
export function relationsUnder(node: PlanNode): string[] {
  const out = new Set<string>();
  walkPlan(node, (n) => {
    if (n.relation !== null) out.add(n.relation);
  });
  return [...out].sort();
}
