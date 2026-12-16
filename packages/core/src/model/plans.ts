import { z } from 'zod';

export const PLANS_FORMAT = 'querybudget/plans';
export const PLANS_VERSION = 1;

/** A normalised plan node: the parts of EXPLAIN output that matter for regressions. */
export interface PlanNode {
  type: string;
  relation: string | null;
  index: string | null;
  joinType: string | null;
  strategy: string | null;
  parallel: boolean;
  hasFilter: boolean;
  estRows: number;
  startupCost: number;
  totalCost: number;
  actualRows: number | null;
  loops: number | null;
  children: PlanNode[];
}

export const PlanNodeSchema: z.ZodType<PlanNode> = z.lazy(() =>
  z.strictObject({
    type: z.string(),
    relation: z.string().nullable(),
    index: z.string().nullable(),
    joinType: z.string().nullable(),
    strategy: z.string().nullable(),
    parallel: z.boolean(),
    hasFilter: z.boolean(),
    estRows: z.number(),
    startupCost: z.number(),
    totalCost: z.number(),
    actualRows: z.number().nullable(),
    loops: z.number().nullable(),
    children: z.array(PlanNodeSchema),
  }),
);

export const PlanEntrySchema = z.strictObject({
  fingerprint: z.string(),
  sql: z.string(),
  status: z.enum(['ok', 'error', 'skipped']),
  /** Why the plan is missing (status error/skipped). Never contains data values. */
  reason: z.string().nullable(),
  plan: PlanNodeSchema.nullable(),
  /** Structural signature: node types, relations, indexes and join strategies, without costs. */
  signature: z.string().nullable(),
  /** Original EXPLAIN (FORMAT JSON) output, for visualisers such as PEV2. */
  raw: z.unknown().optional(),
});
export type PlanEntry = z.infer<typeof PlanEntrySchema>;

export const PlansFileSchema = z.strictObject({
  format: z.literal(PLANS_FORMAT),
  version: z.literal(PLANS_VERSION),
  createdAt: z.iso.datetime(),
  server: z.strictObject({ version: z.string(), versionNum: z.number().int() }),
  method: z.literal('generic-plan'),
  plans: z.array(PlanEntrySchema),
});
export type PlansFile = z.infer<typeof PlansFileSchema>;
