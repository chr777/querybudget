import {
  analyzeSql,
  DATA_COMMANDS,
  normalizePlan,
  type PlanEntry,
  PLANS_FORMAT,
  PLANS_VERSION,
  type PlansFile,
  planSignature,
  sanitizeErrorMessage,
  type Statement,
} from '@querybudget/core';

/** Minimal client interface: a single connection (pg.Client or a client checked out of a Pool). */
export interface PlanClient {
  query(text: string): Promise<{ rows: Array<Record<string, unknown>> }>;
}

export interface CollectPlansOptions {
  /** Per-statement planning timeout. Default 5000 ms. */
  readonly statementTimeoutMs?: number;
  /** Lock wait timeout (EXPLAIN takes the same locks as planning). Default 1000 ms. */
  readonly lockTimeoutMs?: number;
  /**
   * Run `ANALYZE` (statistics collection, not EXPLAIN ANALYZE) on the tables
   * referenced by the statements before planning, so plans use fresh
   * statistics. This writes to pg_statistic: use it only on disposable
   * CI/test databases. Default false.
   */
  readonly refreshStatistics?: boolean;
  /** Keep the original EXPLAIN JSON (for PEV2 and similar viewers). Default true. */
  readonly includeRaw?: boolean;
}

export const MIN_SERVER_VERSION = 160000;

export class PlanCollectionError extends Error {
  override readonly name = 'PlanCollectionError';
}

function quoteIdent(name: string): string {
  return name
    .split('.')
    .map((part) => `"${part.replaceAll('"', '""')}"`)
    .join('.');
}

/**
 * Validate a statement before it is planned. Capture files are untrusted
 * input (they can come from a pull request), so the SQL is re-analysed here
 * rather than trusting the file: it must be one data statement (SELECT,
 * INSERT, UPDATE, DELETE, MERGE) whose constants have all been replaced by
 * placeholders. Returns a reason to skip, or null when it may be planned.
 */
export function planSkipReason(sql: string): string | null {
  const a = analyzeSql(sql);
  if (a.statementCount !== 1) return 'not exactly one statement';
  if (!DATA_COMMANDS.has(a.command)) return `${a.command} statements are not planned`;
  if (a.literals.length > 0) return 'statement contains inline constants (expected normalised SQL)';
  return null;
}

function errorReason(error: unknown): string {
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? `${e.code}: ` : '';
  return `${code}${sanitizeErrorMessage(typeof e.message === 'string' ? e.message : String(error))}`;
}

/**
 * Collect generic plans (`EXPLAIN (GENERIC_PLAN, FORMAT JSON)`) for normalised
 * statements. Requires PostgreSQL 16+. Never executes the statements:
 * planning happens in a READ ONLY transaction with timeouts, each statement
 * under its own savepoint, and the transaction is rolled back. EXPLAIN
 * ANALYZE is never used.
 */
export async function collectPlans(
  client: PlanClient,
  statements: ReadonlyMap<string, Pick<Statement, 'sql' | 'tables'>>,
  options: CollectPlansOptions = {},
): Promise<PlansFile> {
  const { rows } = await client.query('SHOW server_version_num');
  const versionNum = Number(rows[0]?.server_version_num);
  const versionRows = await client.query('SHOW server_version');
  const rawVersion: unknown = versionRows.rows[0]?.server_version;
  const version = typeof rawVersion === 'string' ? rawVersion : 'unknown';
  if (!Number.isFinite(versionNum) || versionNum < MIN_SERVER_VERSION) {
    throw new PlanCollectionError(
      `Plan collection needs PostgreSQL 16 or newer for EXPLAIN (GENERIC_PLAN); server is ${version}.`,
    );
  }

  const ordered = [...statements.entries()].sort(([a], [b]) => a.localeCompare(b));
  const plannable = ordered.filter(([, s]) => planSkipReason(s.sql) === null);

  if (options.refreshStatistics === true) {
    const tables = new Set(plannable.flatMap(([, s]) => s.tables));
    for (const table of [...tables].sort()) {
      try {
        await client.query(`ANALYZE ${quoteIdent(table)}`);
      } catch {
        // Tables referenced through views, CTE-like names or missing relations: plan anyway.
      }
    }
  }

  const statementTimeout = Math.max(1, Math.floor(options.statementTimeoutMs ?? 5000));
  const lockTimeout = Math.max(1, Math.floor(options.lockTimeoutMs ?? 1000));
  const plans: PlanEntry[] = [];
  await client.query('BEGIN READ ONLY');
  try {
    await client.query(`SET LOCAL statement_timeout = ${statementTimeout}`);
    await client.query(`SET LOCAL lock_timeout = ${lockTimeout}`);
    for (const [fingerprint, statement] of ordered) {
      const skip = planSkipReason(statement.sql);
      if (skip !== null) {
        plans.push({
          fingerprint,
          sql: statement.sql,
          status: 'skipped',
          reason: skip,
          plan: null,
          signature: null,
        });
        continue;
      }
      await client.query('SAVEPOINT querybudget_plan');
      try {
        const result = await client.query(
          `EXPLAIN (GENERIC_PLAN, FORMAT JSON, COSTS) ${statement.sql}`,
        );
        const raw: unknown = result.rows[0]?.['QUERY PLAN'];
        const plan = normalizePlan(raw);
        plans.push({
          fingerprint,
          sql: statement.sql,
          status: 'ok',
          reason: null,
          plan,
          signature: planSignature(plan),
          ...(options.includeRaw === false ? {} : { raw }),
        });
        await client.query('RELEASE SAVEPOINT querybudget_plan');
      } catch (error) {
        await client.query('ROLLBACK TO SAVEPOINT querybudget_plan');
        plans.push({
          fingerprint,
          sql: statement.sql,
          status: 'error',
          reason: errorReason(error),
          plan: null,
          signature: null,
        });
      }
    }
  } finally {
    await client.query('ROLLBACK');
  }

  return {
    format: PLANS_FORMAT,
    version: PLANS_VERSION,
    createdAt: new Date().toISOString(),
    server: { version, versionNum },
    method: 'generic-plan',
    plans,
  };
}
