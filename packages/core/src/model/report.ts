import { z } from 'zod';
import { FindingSchema, SeveritySchema } from './findings.js';

export const REPORT_FORMAT = 'querybudget/report';
export const REPORT_VERSION = 1;

export const ReportSchema = z.strictObject({
  format: z.literal(REPORT_FORMAT),
  version: z.literal(REPORT_VERSION),
  generatedAt: z.iso.datetime(),
  status: z.enum(['passed', 'failed']),
  failOn: z.enum(['critical', 'error', 'warning', 'never']),
  summary: z.strictObject({
    scopes: z.number().int().nonnegative(),
    queries: z.number().int().nonnegative(),
    fingerprints: z.number().int().nonnegative(),
    totalDurationMs: z.number().nonnegative(),
    nPlusOne: z.number().int().nonnegative(),
    repeatedQueries: z.number().int().nonnegative(),
    budgetViolations: z.number().int().nonnegative(),
    queryCountRegressions: z.number().int().nonnegative(),
    planRegressions: z.number().int().nonnegative(),
    plansCompared: z.number().int().nonnegative(),
    bySeverity: z.record(SeveritySchema, z.number().int().nonnegative()),
  }),
  findings: z.array(FindingSchema),
});
export type Report = z.infer<typeof ReportSchema>;
