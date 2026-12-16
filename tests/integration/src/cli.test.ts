import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BaselineFileSchema,
  buildCapture,
  PlansFileSchema,
  ReportSchema,
  resetRuntime,
  serializeCapture,
  trackQueries,
  writeFileAtomic,
} from '@querybudget/core';
import { run, type CliContext } from '@querybudget/cli';
import { instrumentPool } from '@querybudget/pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_URL, newPool } from './db.js';

const ROLE = 'querybudget_plans_ro';
const ROLE_PASSWORD = 'qb-plans-only-for-tests';

async function cli(args: string[], cwd: string, env: Record<string, string>) {
  let stdout = '';
  let stderr = '';
  const ctx: CliContext = {
    cwd,
    env: { NO_COLOR: '1', ...env },
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  };
  return { code: await run(args, ctx), stdout, stderr };
}

/** The same database, as a role that can only SELECT from authors and books. */
function readOnlyUrl(): string {
  const url = new URL(DATABASE_URL);
  url.username = ROLE;
  url.password = ROLE_PASSWORD;
  return url.toString();
}

describe('querybudget CLI against PostgreSQL', () => {
  const admin = new pg.Client({ connectionString: DATABASE_URL });
  let dir: string;

  beforeAll(async () => {
    await admin.connect();
    await admin
      .query(
        `
      DROP TABLE IF EXISTS cli_secrets;
      CREATE TABLE cli_secrets (id int PRIMARY KEY, value text);
      DROP OWNED BY ${ROLE} CASCADE;
    `,
      )
      .catch(async () => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin.query(`CREATE ROLE ${ROLE} LOGIN PASSWORD '${ROLE_PASSWORD}'`);
    await admin.query(`GRANT USAGE ON SCHEMA public TO ${ROLE}`);
    await admin.query(`GRANT SELECT ON authors, books TO ${ROLE}`);
    await admin.query(`CREATE TABLE IF NOT EXISTS cli_secrets (id int PRIMARY KEY, value text)`);

    // Capture a real N+1 through the instrumented pool.
    dir = mkdtempSync(join(tmpdir(), 'qb-cli-pg-'));
    resetRuntime();
    const pool = newPool(2);
    const instrumentation = instrumentPool(pool);
    const { scope } = await trackQueries(
      async () => {
        const { rows } = await pool.query<{ id: number }>(
          'SELECT id, name FROM authors ORDER BY id',
        );
        for (const author of rows)
          await pool.query('SELECT id, title FROM books WHERE author_id = $1', [author.id]);
        await pool.query('SELECT value FROM cli_secrets WHERE id = $1', [1]);
        await pool.query('SHOW search_path');
      },
      { name: 'lists authors with books', kind: 'test', file: 'test/authors.test.ts' },
    );
    writeFileAtomic(
      join(dir, '.querybudget', 'captures', 'run.json'),
      serializeCapture(buildCapture([scope])),
    );
    instrumentation.uninstall();
    await pool.end();
    resetRuntime();
  });

  afterAll(async () => {
    await admin.query(`DROP TABLE IF EXISTS cli_secrets`);
    await admin.query(`DROP OWNED BY ${ROLE} CASCADE`).catch(() => undefined);
    await admin.query(`DROP ROLE IF EXISTS ${ROLE}`);
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  });

  it('collects generic plans as a SELECT-only role, without executing anything', async () => {
    const result = await cli(['plans'], dir, { QUERYBUDGET_DATABASE_URL: readOnlyUrl() });
    expect(result.stderr).toBe('');
    expect(result.code).toBe(0);
    expect(result.stdout).toMatch(
      /Collected 2 plans \(1 failed, 1 skipped\) from PostgreSQL 1[6-9]/,
    );
    expect(result.stdout).toContain('42501'); // permission denied on cli_secrets
    expect(result.stdout).not.toContain(ROLE_PASSWORD);

    const plans = PlansFileSchema.parse(
      JSON.parse(readFileSync(join(dir, '.querybudget', 'plans.json'), 'utf8')),
    );
    const byTable = Object.fromEntries(
      plans.plans
        .filter((p) => p.status !== 'skipped')
        .map((p) => [p.sql.replace(/^.* FROM (\w+).*$/, '$1'), p.status]),
    );
    expect(byTable).toEqual({ authors: 'ok', books: 'ok', cli_secrets: 'error' });
    // Utility statements are recorded as skipped and never sent to EXPLAIN.
    expect(plans.plans.find((p) => p.status === 'skipped')).toMatchObject({
      sql: 'SHOW search_path',
    });
  });

  it('builds a baseline with plans and analyzes captures plus plans', async () => {
    const baseline = await cli(['baseline'], dir, {});
    expect(baseline.code).toBe(0);
    const file = BaselineFileSchema.parse(
      JSON.parse(readFileSync(join(dir, '.querybudget', 'baseline.json'), 'utf8')),
    );
    expect(file.plans.length).toBe(2);
    expect(file.findings.map((f) => f.kind)).toEqual(['n-plus-one']);

    const analyzed = await cli(['analyze', '--format', 'json', '--no-baseline'], dir, {});
    expect(analyzed.code).toBe(1);
    const report = ReportSchema.parse(JSON.parse(analyzed.stdout));
    expect(report.summary.nPlusOne).toBe(1);
    expect(report.findings[0]).toMatchObject({ kind: 'n-plus-one', title: 'N+1 query on books' });

    const compared = await cli(
      ['compare', '.querybudget/baseline.json', '--plans', '.querybudget/plans.json'],
      dir,
      {},
    );
    expect(compared.code).toBe(0);
    expect(compared.stdout).toMatch(/Plan regressions\s+0 \(2 plans compared\)/);
  });

  it('fails cleanly on a wrong password without echoing it', async () => {
    const url = new URL(DATABASE_URL);
    url.password = 'wrong-password-123';
    const result = await cli(['plans', '--out', 'other.json'], dir, {
      DATABASE_URL: url.toString(),
    });
    expect(result.code).toBe(2);
    expect(result.stderr).toContain('Plan collection failed');
    expect(result.stderr).not.toContain('wrong-password-123');
    expect(existsSync(join(dir, 'other.json'))).toBe(false);
  });
});
