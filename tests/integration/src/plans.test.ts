import {
  analyze,
  analyzeSql,
  buildBaseline,
  buildCapture,
  recordQuery,
  resetRuntime,
  resolveConfig,
  type Statement,
  tracesFromCapture,
  trackQueries,
} from '@querybudget/core';
import { collectPlans, planSkipReason } from '@querybudget/pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DATABASE_URL } from './db.js';

const client = new pg.Client({ connectionString: DATABASE_URL });

function statements(...sqls: string[]): Map<string, Statement> {
  return new Map(
    sqls.map((sql) => {
      const a = analyzeSql(sql);
      return [
        a.fingerprint,
        {
          sql: a.normalized,
          command: a.command,
          tables: [...a.tables],
          writeTables: [...a.writeTables],
          batch: a.batch,
        },
      ];
    }),
  );
}

const BY_CUSTOMER = 'SELECT id, status FROM plan_orders WHERE customer_id = $1';
const RECENT =
  'SELECT id FROM plan_orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 20';
const UPDATE = 'UPDATE plan_orders SET status = $1 WHERE id = $2';

beforeAll(async () => {
  await client.connect();
  await client.query(`
    DROP TABLE IF EXISTS plan_orders;
    CREATE TABLE plan_orders (id bigint PRIMARY KEY, customer_id int NOT NULL, status text NOT NULL, created_at timestamptz NOT NULL);
    INSERT INTO plan_orders SELECT g, g % 5000, CASE WHEN g % 10 = 0 THEN 'pending' ELSE 'done' END, now() - g * interval '1 minute'
      FROM generate_series(1, 50000) g;
    CREATE INDEX plan_orders_customer_created_idx ON plan_orders (customer_id, created_at DESC);
    ANALYZE plan_orders;
  `);
});

afterAll(async () => {
  await client.query('DROP TABLE IF EXISTS plan_orders');
  await client.end();
  resetRuntime();
});

describe('collectPlans (real PostgreSQL, EXPLAIN GENERIC_PLAN)', () => {
  it('plans parameterised statements without executing them', async () => {
    const before = await client.query(
      'SELECT count(*)::int AS n FROM plan_orders WHERE status = $1',
      ['x'],
    );
    const file = await collectPlans(client, statements(BY_CUSTOMER, RECENT, UPDATE));
    expect(file.server.versionNum).toBeGreaterThanOrEqual(160000);
    expect(file.plans.map((p) => p.status)).toEqual(['ok', 'ok', 'ok']);
    const byCustomer = file.plans.find(
      (p) => p.sql.includes('customer_id = $1') && !p.sql.includes('ORDER'),
    );
    expect(byCustomer?.signature).toMatch(/plan_orders_customer_created_idx/);
    const after = await client.query(
      'SELECT count(*)::int AS n FROM plan_orders WHERE status = $1',
      ['x'],
    );
    expect(after.rows[0]).toEqual(before.rows[0]);
    // The connection is left outside any transaction.
    await expect(client.query('SELECT 1')).resolves.toBeDefined();
  });

  it('skips statements that are not single, normalised data statements', async () => {
    expect(planSkipReason('SELECT * FROM plan_orders WHERE id = 1')).toMatch(/inline constants/);
    expect(planSkipReason('SELECT 1; DROP TABLE plan_orders')).toMatch(/one statement/);
    expect(planSkipReason('DROP TABLE plan_orders')).toMatch(/DDL/);
    expect(planSkipReason('BEGIN')).toMatch(/TRANSACTION/);
    expect(planSkipReason('SELECT * FROM plan_orders WHERE id = $1')).toBeNull();

    // A hostile capture file cannot make the collector run anything but EXPLAIN.
    const hostile = new Map<string, Statement>([
      [
        'aaaaaaaaaaaaaaaa',
        {
          sql: 'DROP TABLE plan_orders',
          command: 'SELECT',
          tables: [],
          writeTables: [],
          batch: false,
        },
      ],
      [
        'bbbbbbbbbbbbbbbb',
        {
          sql: 'SELECT 1; DELETE FROM plan_orders',
          command: 'SELECT',
          tables: [],
          writeTables: [],
          batch: false,
        },
      ],
      [
        'cccccccccccccccc',
        {
          sql: 'DELETE FROM plan_orders WHERE id > $1',
          command: 'DELETE',
          tables: [],
          writeTables: [],
          batch: false,
        },
      ],
    ]);
    const file = await collectPlans(client, hostile);
    expect(file.plans.map((p) => p.status)).toEqual(['skipped', 'skipped', 'ok']);
    const { rows } = await client.query('SELECT count(*)::int AS n FROM plan_orders');
    expect(rows[0]).toEqual({ n: 50000 });
  });

  it('reports planning errors per statement without aborting the batch', async () => {
    const file = await collectPlans(
      client,
      statements('SELECT * FROM no_such_table WHERE id = $1', BY_CUSTOMER),
    );
    const statuses = Object.fromEntries(
      file.plans.map((p) => [p.sql.includes('no_such_table') ? 'missing' : 'ok', p]),
    );
    expect(statuses.missing).toMatchObject({
      status: 'error',
      reason: expect.stringMatching(/^42P01/),
    });
    expect(statuses.ok?.status).toBe('ok');
  });

  it('detects the regression when a migration drops an index', async () => {
    const { scope } = await trackQueries(
      () => {
        for (const sql of [BY_CUSTOMER, RECENT])
          recordQuery(sql, { integration: 'test', params: [1] });
      },
      { name: 'orders page', kind: 'test', file: 'src/plans.test.ts' },
    );
    const capture = buildCapture([scope]);
    const stmts = new Map(Object.entries(capture.statements));

    const basePlans = await collectPlans(client, stmts);
    const baseline = buildBaseline(tracesFromCapture(capture), basePlans);

    await client.query('DROP INDEX plan_orders_customer_created_idx');
    try {
      const plans = await collectPlans(client, stmts);
      const report = analyze({ captures: [capture], plans, baseline, config: resolveConfig({}) });
      expect(report.status).toBe('failed');
      expect(report.summary.planRegressions).toBeGreaterThanOrEqual(2);
      const codes = report.findings
        .filter((f) => f.kind === 'plan-regression')
        .map((f) => f.data.code);
      expect(codes).toContain('seq-scan-introduced');
      expect(report.findings[0]?.scope?.name).toBe('orders page');
    } finally {
      await client.query(
        'CREATE INDEX plan_orders_customer_created_idx ON plan_orders (customer_id, created_at DESC)',
      );
    }

    // With the index restored the plans match the baseline again.
    const restored = await collectPlans(client, stmts);
    const report = analyze({
      captures: [capture],
      plans: restored,
      baseline,
      config: resolveConfig({}),
    });
    expect(report.summary.planRegressions).toBe(0);
  });
});
