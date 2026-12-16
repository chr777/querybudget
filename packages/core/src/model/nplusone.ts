import { z } from 'zod';

/** Suppress findings by fingerprint, SQL pattern (substring or /regex/flags) and/or scope glob. */
export const IgnoreRuleSchema = z
  .strictObject({
    fingerprint: z.string().optional(),
    pattern: z.string().optional(),
    scope: z.string().optional(),
    reason: z.string().optional(),
  })
  .refine((r) => r.fingerprint !== undefined || r.pattern !== undefined || r.scope !== undefined, {
    message: 'an ignore rule needs `fingerprint`, `pattern` or `scope`',
  });
export type IgnoreRule = z.infer<typeof IgnoreRuleSchema>;

export const NPlusOneConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** Minimum executions of one fingerprint within one scope before it is reported. */
  threshold: z.number().int().min(2).default(5),
  /** Report repeated INSERT/UPDATE/DELETE as "N+1 writes". */
  includeWrites: z.boolean().default(true),
  /** Identical statements spaced at least this far apart, at a regular cadence, are classified as polling. */
  pollingMinIntervalMs: z.number().nonnegative().default(50),
  ignore: z.array(IgnoreRuleSchema).default([]),
});
export type NPlusOneConfig = z.infer<typeof NPlusOneConfigSchema>;
