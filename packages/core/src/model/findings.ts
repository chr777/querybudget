import { z } from 'zod';
import { ScopeKindSchema, SourceLocationSchema } from './capture.js';

export const SEVERITIES = ['critical', 'error', 'warning', 'info'] as const;
export const SeveritySchema = z.enum(SEVERITIES);
export type Severity = z.infer<typeof SeveritySchema>;

export const FINDING_KINDS = [
  'n-plus-one',
  'repeated-query',
  'repeated-write',
  'polling',
  'budget',
  'query-count-regression',
  'plan-regression',
  'plan-warning',
] as const;
export const FindingKindSchema = z.enum(FINDING_KINDS);
export type FindingKind = z.infer<typeof FindingKindSchema>;

export const ScopeRefSchema = z.strictObject({
  key: z.string(),
  name: z.string(),
  kind: ScopeKindSchema,
  file: z.string().nullable(),
});
export type ScopeRef = z.infer<typeof ScopeRefSchema>;

export const FindingSchema = z.strictObject({
  /** Stable across runs for the same problem: usable for suppression and deduplication. */
  id: z.string(),
  kind: FindingKindSchema,
  severity: SeveritySchema,
  title: z.string(),
  message: z.string(),
  remediation: z.string().nullable(),
  scope: ScopeRefSchema.nullable(),
  fingerprint: z.string().nullable(),
  sql: z.string().nullable(),
  executions: z.number().int().nonnegative().nullable(),
  impact: z
    .strictObject({
      avoidableQueries: z.number().int().nonnegative().nullable(),
      totalDurationMs: z.number().nonnegative().nullable(),
    })
    .nullable(),
  source: SourceLocationSchema.nullable(),
  /** Machine-readable details specific to the finding kind. */
  data: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.null()])),
});
export type Finding = z.infer<typeof FindingSchema>;

export const SEVERITY_RANK: Readonly<Record<Severity, number>> = {
  critical: 3,
  error: 2,
  warning: 1,
  info: 0,
};

export function compareSeverity(a: Severity, b: Severity): number {
  return SEVERITY_RANK[a] - SEVERITY_RANK[b];
}

export function atLeast(severity: Severity, threshold: Severity): boolean {
  return SEVERITY_RANK[severity] >= SEVERITY_RANK[threshold];
}
