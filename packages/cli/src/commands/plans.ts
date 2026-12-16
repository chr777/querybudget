import { join } from 'node:path';
import { stableStringify, writeFileAtomic, type Statement } from '@querybudget/core';
import { collectPlans, planSkipReason } from '@querybudget/pg';
import pg from 'pg';
import { CliError, EXIT, println, resolvePath, type CliContext } from '../context.js';
import { databaseUrl, sanitizeDatabaseError } from '../database.js';
import { captureSet, projectConfig } from '../inputs.js';

export interface PlansOptions {
  readonly config?: string;
  readonly out?: string;
  readonly databaseUrlEnv?: string;
  readonly refreshStatistics?: boolean;
  readonly statementTimeout?: number;
  readonly lockTimeout?: number;
  readonly raw?: boolean;
}

/**
 * EXPLAIN (GENERIC_PLAN) every captured data statement against a database
 * (never EXPLAIN ANALYZE; nothing is executed). Run it against a CI database
 * seeded with representative data, never production.
 */
export async function plansCommand(
  ctx: CliContext,
  path: string | undefined,
  options: PlansOptions,
): Promise<number> {
  const { config } = await projectConfig(ctx, options.config);
  const { captures } = captureSet(ctx, config, path);
  const statements = new Map<string, Pick<Statement, 'sql' | 'tables'>>();
  for (const capture of captures) {
    for (const [fingerprint, statement] of Object.entries(capture.statements))
      statements.set(fingerprint, statement);
  }
  const plannable = [...statements.values()].filter((s) => planSkipReason(s.sql) === null).length;
  if (plannable === 0)
    throw new CliError(
      'No plannable statements in the captures (only data statements without literals are explained).',
    );

  const { url, variable } = databaseUrl(ctx, options.databaseUrlEnv);
  const client = new pg.Client({ connectionString: url, application_name: 'querybudget-plans' });
  let file;
  try {
    await client.connect();
    file = await collectPlans(client, statements, {
      ...(options.statementTimeout === undefined
        ? {}
        : { statementTimeoutMs: options.statementTimeout }),
      ...(options.lockTimeout === undefined ? {} : { lockTimeoutMs: options.lockTimeout }),
      refreshStatistics: options.refreshStatistics === true,
      includeRaw: options.raw !== false,
    });
  } catch (error) {
    throw new CliError(
      `Plan collection failed (database from ${variable}): ${sanitizeDatabaseError(error, url)}`,
    );
  } finally {
    await client.end().catch(() => undefined);
  }

  const target = resolvePath(ctx, options.out ?? join(config.capture.directory, 'plans.json'));
  writeFileAtomic(target, stableStringify(file));
  const ok = file.plans.filter((p) => p.status === 'ok').length;
  const failed = file.plans.filter((p) => p.status === 'error');
  const skipped = file.plans.filter((p) => p.status === 'skipped').length;
  println(
    ctx.stdout,
    `Collected ${ok} plans (${failed.length} failed, ${skipped} skipped) from PostgreSQL ${file.server.version} → ${target}`,
  );
  for (const entry of failed.slice(0, 5))
    println(
      ctx.stdout,
      `  failed: ${entry.sql.slice(0, 100)} — ${entry.reason ?? 'unknown error'}`,
    );
  return EXIT.ok;
}
