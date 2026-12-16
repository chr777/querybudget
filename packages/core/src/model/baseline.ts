import { z } from 'zod';
import { PlanNodeSchema } from './plans.js';

export const BASELINE_FORMAT = 'querybudget/baseline';
export const BASELINE_VERSION = 1;

export const BaselineScopeSchema = z.strictObject({
  key: z.string(),
  queries: z.number().int().nonnegative(),
  /** Executions per fingerprint (utility statements excluded unless counted by budget). */
  fingerprints: z.record(z.string(), z.number().int().positive()),
});
export type BaselineScope = z.infer<typeof BaselineScopeSchema>;

export const BaselinePlanSchema = z.strictObject({
  fingerprint: z.string(),
  sql: z.string(),
  signature: z.string(),
  plan: PlanNodeSchema,
});
export type BaselinePlan = z.infer<typeof BaselinePlanSchema>;

/** A finding that already existed when the baseline was written. */
export const BaselineFindingSchema = z.strictObject({
  id: z.string(),
  kind: z.string(),
  /** Scope key, for readable diffs. */
  scope: z.string().nullable(),
  title: z.string(),
});
export type BaselineFinding = z.infer<typeof BaselineFindingSchema>;

/**
 * Committed to the repository. Contains no timings, so it is byte-stable
 * across runs and produces readable diffs in pull requests.
 */
export const BaselineFileSchema = z.strictObject({
  format: z.literal(BASELINE_FORMAT),
  version: z.literal(BASELINE_VERSION),
  fingerprintVersion: z.number().int().positive(),
  scopes: z.array(BaselineScopeSchema),
  plans: z.array(BaselinePlanSchema),
  /** Findings present when the baseline was written (see `compare.newFindingsOnly`). */
  findings: z.array(BaselineFindingSchema).default([]),
});
export type BaselineFile = z.infer<typeof BaselineFileSchema>;
