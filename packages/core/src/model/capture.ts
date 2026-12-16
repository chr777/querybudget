import { z } from 'zod';
import { SQL_COMMANDS } from '../sql/classify.js';
import { BudgetSchema } from './budget.js';
import { NPlusOneConfigSchema } from './nplusone.js';

export const CAPTURE_FORMAT = 'querybudget/capture';
export const CAPTURE_VERSION = 1;

export const ScopeKindSchema = z.enum(['test', 'request', 'budget', 'custom']);
export type ScopeKind = z.infer<typeof ScopeKindSchema>;

export const ParamTypeSchema = z.enum([
  'null',
  'string',
  'number',
  'bigint',
  'boolean',
  'date',
  'buffer',
  'array',
  'object',
  'other',
]);
export type ParamType = z.infer<typeof ParamTypeSchema>;

export const SourceLocationSchema = z.strictObject({
  file: z.string(),
  line: z.number().int().nonnegative(),
  column: z.number().int().nonnegative().nullable(),
  function: z.string().nullable(),
});
export type SourceLocation = z.infer<typeof SourceLocationSchema>;

const fingerprintString = z
  .string()
  .regex(/^[0-9a-f]{16}$/, 'fingerprints are 16 lowercase hex characters');

/** Statement metadata shared by every execution of a fingerprint. */
export const StatementSchema = z.strictObject({
  /** Normalised SQL: constants replaced by $n placeholders. Never contains values. */
  sql: z.string(),
  command: z.enum(SQL_COMMANDS),
  tables: z.array(z.string()),
  writeTables: z.array(z.string()),
  batch: z.boolean(),
});
export type Statement = z.infer<typeof StatementSchema>;

export const QueryRecordSchema = z.strictObject({
  seq: z.number().int().nonnegative(),
  scope: z.string().min(1),
  fingerprint: fingerprintString,
  /** Start time in milliseconds on the capturing process's monotonic clock. */
  startMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative().nullable(),
  /** Rows returned or affected, when the driver reports it. */
  rows: z.number().int().nonnegative().nullable(),
  params: z.strictObject({
    count: z.number().int().nonnegative(),
    types: z.array(ParamTypeSchema).optional(),
    /**
     * Keyed hash (HMAC-SHA-256 with a random per-process key that is never
     * written anywhere) of the bound values and inline literals. Only useful
     * to tell "same values" from "different values" within one process.
     */
    valuesHash: z.string().optional(),
  }),
  error: z.strictObject({ code: z.string().nullable(), message: z.string().optional() }).nullable(),
  source: SourceLocationSchema.nullable(),
  connection: z.strictObject({ id: z.string(), database: z.string().nullable() }).nullable(),
  integration: z.string().min(1),
  directives: z.array(z.string()).optional(),
  /** Raw SQL text. Only present when `capture.sql` is `raw`. */
  rawSql: z.string().optional(),
});
export type QueryRecord = z.infer<typeof QueryRecordSchema>;

export const ScopeRecordSchema = z.strictObject({
  id: z.string().min(1),
  parent: z.string().nullable(),
  kind: ScopeKindSchema,
  name: z.string(),
  file: z.string().nullable(),
  startedAt: z.iso.datetime(),
  /** Start time on the same monotonic clock as `QueryRecord.startMs`. */
  startMs: z.number().nonnegative(),
  durationMs: z.number().nonnegative().nullable(),
  budget: BudgetSchema.nullable(),
  /** Statements recorded directly in this scope, including dropped ones. */
  queryCount: z.number().int().nonnegative(),
  /** Statements not stored because `capture.maxQueriesPerScope` was reached. */
  dropped: z.number().int().nonnegative(),
  outcome: z.enum(['passed', 'failed', 'skipped']).nullable(),
  /** Another test scope overlapped this one, so attribution may be mixed. */
  concurrent: z.boolean(),
  /** Set on scopes of inline checks (`queryBudget`, matchers, `query_budget`): what the check concluded. */
  check: z
    .strictObject({
      /**
       * `passed`: within budget. `failed`: the check threw or the matcher failed.
       * `expected`: a negated matcher (`expect(fn).not.…`) saw the violation it expected.
       */
      status: z.enum(['passed', 'failed', 'expected']),
      /** Effective N+1 settings when the check overrode the config; `querybudget analyze` applies them too. */
      nPlusOne: NPlusOneConfigSchema.nullable(),
    })
    .nullable()
    .default(null),
});
export type ScopeRecord = z.infer<typeof ScopeRecordSchema>;

export const CaptureFileSchema = z.strictObject({
  format: z.literal(CAPTURE_FORMAT),
  version: z.literal(CAPTURE_VERSION),
  runId: z.string().min(1),
  createdAt: z.iso.datetime(),
  tool: z.strictObject({
    name: z.string(),
    version: z.string(),
    language: z.enum(['node', 'python']),
    runtime: z.string(),
  }),
  settings: z.strictObject({
    sql: z.enum(['normalized', 'raw']),
    params: z.enum(['none', 'types', 'hashed']),
    fingerprintVersion: z.number().int().positive(),
  }),
  scopes: z.array(ScopeRecordSchema),
  statements: z.record(fingerprintString, StatementSchema),
  queries: z.array(QueryRecordSchema),
});
export type CaptureFile = z.infer<typeof CaptureFileSchema>;
