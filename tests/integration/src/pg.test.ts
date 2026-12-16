import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  analyze,
  assertNoNPlusOne,
  beginTestScope,
  configureRuntime,
  endTestScope,
  flushCapture,
  loadCaptures,
  queryBudget,
  QueryBudgetError,
  resetRuntime,
  resolveConfig,
  runInScope,
  trackQueries,
} from '@querybudget/core';
import { instrumentPg } from '@querybudget/pg';
import pg from 'pg';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { AUTHORS, DATABASE_URL, newPool } from './db.js';

const instrumentation = instrumentPg(pg);
const pool = newPool();

afterEach(() => {
  resetRuntime();
  delete process.env.QUERYBUDGET_CAPTURE;
});
afterAll(async () => {
  await pool.end();
});

async function authorsWithBooksNPlusOne(): Promise<number> {
  const { rows: authors } = await pool.query<{ id: number }>(
    'SELECT id, name FROM authors ORDER BY id',
  );
  let books = 0;
  for (const a of authors) {
    const { rows } = await pool.query('SELECT id, title FROM books WHERE author_id = $1', [a.id]);
    books += rows.length;
  }
  return books;
}

async function authorsWithBooksBatched(): Promise<number> {
  const { rows: authors } = await pool.query<{ id: number }>(
    'SELECT id, name FROM authors ORDER BY id',
  );
  const { rows } = await pool.query(
    'SELECT id, title, author_id FROM books WHERE author_id = ANY($1)',
    [authors.map((a) => a.id)],
  );
  return rows.length;
}

describe('pg instrumentation (real PostgreSQL)', () => {
  it('is active', () => {
    expect(instrumentation.active).toBe(true);
  });

  it('captures promise, callback and config-object queries with row counts', async () => {
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      const { scope } = await trackQueries(async () => {
        await client.query('SELECT * FROM authors WHERE id <= $1', [3]);
        await new Promise<void>((resolve, reject) => {
          client.query('SELECT * FROM books WHERE author_id = $1', [1], (err) =>
            err ? reject(err) : resolve(),
          );
        });
        await client.query({ text: 'SELECT count(*) FROM books', rowMode: 'array' });
      });
      expect(scope.queries.map((q) => [q.analysis.command, q.rows])).toEqual([
        ['SELECT', 3],
        ['SELECT', 3],
        ['SELECT', 1],
      ]);
      expect(scope.queries[0]?.connection).toMatchObject({ database: 'querybudget' });
      expect(scope.queries.every((q) => (q.durationMs ?? -1) >= 0)).toBe(true);
    } finally {
      await client.end();
    }
  });

  it('captures Submittable queries (pg.Query, as used by pg-cursor and pg-query-stream)', async () => {
    const client = new pg.Client({ connectionString: DATABASE_URL });
    await client.connect();
    try {
      const { scope } = await trackQueries(async () => {
        const query = client.query(new pg.Query('SELECT id FROM authors WHERE id <= $1', [4]));
        await new Promise<void>((resolve, reject) => {
          query.once('end', () => resolve());
          query.once('error', reject);
        });
        const failing = client.query(new pg.Query('SELECT * FROM no_such_table'));
        await new Promise<void>((resolve) => failing.once('error', () => resolve()));
      });
      expect(scope.queries.map((q) => [q.analysis.command, q.rows, q.error?.code ?? null])).toEqual(
        [
          ['SELECT', 4, null],
          ['SELECT', null, '42P01'],
        ],
      );
    } finally {
      await client.end();
    }
  });

  it('records SQLSTATE codes for failed statements but not error messages', async () => {
    const { scope } = await trackQueries(async () => {
      await pool
        .query('SELECT * FROM missing_table WHERE secret = $1', ['hunter2'])
        .catch(() => undefined);
    });
    expect(scope.queries[0]?.error).toEqual({ code: '42P01' });
  });

  it('keeps concurrent scopes isolated on a shared pool', async () => {
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        trackQueries(async () => {
          for (let k = 0; k <= i % 5; k++) await pool.query('SELECT $1::int AS n', [k]);
        }),
      ),
    );
    expect(results.map((r) => r.scope.queryCount)).toEqual(
      Array.from({ length: 25 }, (_, i) => (i % 5) + 1),
    );
  });

  it('detects a real N+1 and accepts the batched version', async () => {
    await expect(assertNoNPlusOne(authorsWithBooksNPlusOne)).rejects.toThrow(
      /N\+1 query on books[\s\S]*once per row returned by the preceding query/,
    );
    await expect(assertNoNPlusOne(authorsWithBooksBatched)).resolves.toBe(AUTHORS * 3);
    await expect(queryBudget({ maxQueries: 2 }, authorsWithBooksBatched)).resolves.toBe(
      AUTHORS * 3,
    );
  });

  it('excludes transaction control from budgets by default', async () => {
    const work = async () => {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query('SELECT 1');
        await client.query('SAVEPOINT s1');
        await client.query('SELECT 2');
        await client.query('COMMIT');
      } finally {
        client.release();
      }
    };
    await expect(queryBudget({ maxQueries: 2 }, work)).resolves.toBeUndefined();
    await expect(queryBudget({ maxQueries: 2, countUtility: true }, work)).rejects.toBeInstanceOf(
      QueryBudgetError,
    );
  });

  it('writes capture files the analyzer reads back, without parameter values', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qb-it-'));
    process.env.QUERYBUDGET_CAPTURE = '1';
    configureRuntime({ capture: { directory: dir } });
    const test = beginTestScope({ name: 'lists authors with books', file: 'src/pg.test.ts' });
    await authorsWithBooksNPlusOne();
    await pool.query('SELECT * FROM authors WHERE name = $1', ['Author Secret Name']);
    endTestScope(test, 'passed');
    flushCapture({ fileName: 'pg-it' });

    const { captures, files } = loadCaptures(dir);
    expect(files).toHaveLength(1);
    const raw = JSON.stringify(captures);
    expect(raw).not.toContain('Author Secret Name');
    const report = analyze({
      captures,
      config: resolveConfig({ budgets: { default: { maxQueries: 5 } } }),
    });
    expect(report.status).toBe('failed');
    expect(report.summary).toMatchObject({ nPlusOne: 1, budgetViolations: 1 });
    expect(report.findings[0]?.source?.file).toMatch(/pg\.test\.ts$/);
  });

  it('records nothing outside scopes and after uninstall', async () => {
    const outside = await pool.query('SELECT 1 AS one');
    expect(outside.rows[0]).toEqual({ one: 1 });
    const local = instrumentPg(pg);
    expect(local.active).toBe(false); // already installed: idempotent
    instrumentation.uninstall();
    const { scope } = await trackQueries(() => pool.query('SELECT 1'));
    expect(scope.queryCount).toBe(0);
    const again = instrumentPg(pg);
    expect(again.active).toBe(true);
    const { scope: after } = await trackQueries(() => pool.query('SELECT 1'));
    expect(after.queryCount).toBe(1);
  });

  it('is a no-op in production unless explicitly allowed', () => {
    const env = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      class FakeClient {
        query(): string {
          return 'original';
        }
      }
      expect(instrumentPg({ Client: FakeClient }).active).toBe(false);
      expect(instrumentPg({ Client: FakeClient }, { allowInProduction: true }).active).toBe(true);
    } finally {
      process.env.NODE_ENV = env;
    }
  });

  it('handles multi-statement simple queries and nested request scopes', async () => {
    const { scope } = await trackQueries(async () => {
      await pool.query('SELECT 1; SELECT 2');
      await runInScope({ name: 'GET /authors', kind: 'request' }, () =>
        pool.query('SELECT * FROM authors'),
      );
    });
    expect(scope.queries[0]?.analysis.statementCount).toBe(2);
    expect(scope.allQueries()).toHaveLength(2);
    expect(scope.children[0]?.queries[0]?.rows).toBe(AUTHORS);
  });
});
