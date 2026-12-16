import { z } from 'zod';

/**
 * A limit is either a number (exceeding it is reported at the budget's
 * `level`, default `error`) or explicit warning/error thresholds.
 */
export const LimitSchema = z.union([
  z.number().nonnegative(),
  z
    .strictObject({
      warn: z.number().nonnegative().optional(),
      error: z.number().nonnegative().optional(),
    })
    .refine((l) => l.warn !== undefined || l.error !== undefined, {
      message: 'a limit object needs `warn`, `error` or both',
    }),
]);
export type Limit = z.infer<typeof LimitSchema>;

export const BudgetSchema = z.strictObject({
  /** Maximum number of statements in the scope. */
  maxQueries: LimitSchema.optional(),
  /** Maximum executions of any single statement fingerprint. */
  maxQueriesPerFingerprint: LimitSchema.optional(),
  /** Maximum number of INSERT/UPDATE/DELETE/MERGE statements. */
  maxWrites: LimitSchema.optional(),
  /** Maximum duration of any single statement, in milliseconds. */
  maxQueryDurationMs: LimitSchema.optional(),
  /** Maximum total database time in the scope, in milliseconds. */
  maxTotalDurationMs: LimitSchema.optional(),
  /** Maximum number of N+1 findings tolerated in the scope (usually 0). */
  maxNPlusOne: LimitSchema.optional(),
  /** Count BEGIN/COMMIT/SAVEPOINT/SET and similar statements too. Default: false. */
  countUtility: z.boolean().optional(),
  /** Level used for plain-number limits. Default: `error`. */
  level: z.enum(['error', 'warning']).optional(),
});
export type Budget = z.infer<typeof BudgetSchema>;

export const BUDGET_METRICS = [
  'maxQueries',
  'maxQueriesPerFingerprint',
  'maxWrites',
  'maxQueryDurationMs',
  'maxTotalDurationMs',
  'maxNPlusOne',
] as const;
export type BudgetMetric = (typeof BUDGET_METRICS)[number];
