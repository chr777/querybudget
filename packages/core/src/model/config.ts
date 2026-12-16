import { z } from 'zod';
import { BudgetSchema } from './budget.js';
import { ScopeKindSchema } from './capture.js';
import { IgnoreRuleSchema, NPlusOneConfigSchema } from './nplusone.js';

export {
  IgnoreRuleSchema,
  NPlusOneConfigSchema,
  type IgnoreRule,
  type NPlusOneConfig,
} from './nplusone.js';

export const CaptureConfigSchema = z.strictObject({
  /** Write capture files. Also enabled by QUERYBUDGET_CAPTURE=1 (as set by `querybudget capture`). */
  enabled: z.boolean().default(false),
  directory: z.string().default('.querybudget'),
  /** `normalized` (default) never persists literal values; `raw` stores exact SQL text for debugging. */
  sql: z.enum(['normalized', 'raw']).default('normalized'),
  /** `hashed` (default): count, types and a keyed hash of values. `types`: no hash. `none`: count only. */
  params: z.enum(['none', 'types', 'hashed']).default('hashed'),
  /** Capture call sites: only for repeated statements (default), always, or never. */
  stackTraces: z.enum(['repeated', 'always', 'never']).default('repeated'),
  maxQueriesPerScope: z.number().int().positive().default(10_000),
  /** Store (sanitised) database error messages. Default false: only SQLSTATE codes are kept. */
  errorMessages: z.boolean().default(false),
});
export type CaptureConfig = z.infer<typeof CaptureConfigSchema>;

export const BudgetRuleSchema = BudgetSchema.extend({
  /** Glob matched against the scope name and against "file > name". */
  match: z.string(),
  kind: ScopeKindSchema.optional(),
});
export type BudgetRule = z.infer<typeof BudgetRuleSchema>;

export const BudgetsConfigSchema = z.strictObject({
  /** Applied to every test and request scope. */
  default: BudgetSchema.optional(),
  /** Applied to the whole run (all scopes together). */
  global: BudgetSchema.optional(),
  /** Per-scope overrides; later rules win. */
  rules: z.array(BudgetRuleSchema).default([]),
});
export type BudgetsConfig = z.infer<typeof BudgetsConfigSchema>;

export const PlansConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** Estimated rows at which a new sequential scan or sort is an error rather than a warning. */
  minRows: z.number().nonnegative().default(1000),
  /** Total cost ratio (current / baseline) reported as a regression. */
  costIncreaseRatio: z.number().min(1).default(2),
  /** Ignore cost changes smaller than this absolute amount (planner cost units). */
  minCostDelta: z.number().nonnegative().default(100),
  /** Sequential scans with a filter above this cost are flagged even without a baseline. */
  seqScanCostWarning: z.number().nonnegative().default(10_000),
  ignore: z.array(IgnoreRuleSchema).default([]),
});
export type PlansConfig = z.infer<typeof PlansConfigSchema>;

export const CompareConfigSchema = z.strictObject({
  baseline: z.string().default('.querybudget/baseline.json'),
  /** Any query-count increase is a warning when true. */
  warnOnIncrease: z.boolean().default(true),
  /** An increase is an error when it is at least this many queries… */
  errorIncreaseAbsolute: z.number().int().nonnegative().default(3),
  /** …and at least this percentage of the baseline. */
  errorIncreasePercent: z.number().nonnegative().default(25),
  /**
   * When true, findings already recorded in the baseline are reported as
   * `info` and cannot fail the run: only new problems do. Useful to adopt
   * QueryBudget in an existing codebase.
   */
  newFindingsOnly: z.boolean().default(false),
});
export type CompareConfig = z.infer<typeof CompareConfigSchema>;

export const ConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  database: z.literal('postgresql').default('postgresql'),
  capture: CaptureConfigSchema.prefault({}),
  nPlusOne: NPlusOneConfigSchema.prefault({}),
  budgets: BudgetsConfigSchema.prefault({}),
  plans: PlansConfigSchema.prefault({}),
  compare: CompareConfigSchema.prefault({}),
  /** Lowest severity that fails `analyze`/`compare`. */
  failOn: z.enum(['critical', 'error', 'warning', 'never']).default('error'),
});
/** Fully resolved configuration (defaults applied). */
export type Config = z.infer<typeof ConfigSchema>;
/** Configuration as written by users. */
export type UserConfig = z.input<typeof ConfigSchema>;

export function defineConfig(config: UserConfig): UserConfig {
  return config;
}

export function resolveConfig(input: unknown = {}): Config {
  return ConfigSchema.parse(input);
}
