import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Finding, queryBudgetMiddleware } from '@querybudget/core';
import { instrumentPg } from '@querybudget/pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newPool } from './db.js';

instrumentPg(pg);
const pool = newPool(4);
const violations: Array<{ name: string; findings: readonly Finding[] }> = [];
const middleware = queryBudgetMiddleware({
  budget: { maxQueries: 3 },
  onViolation: (findings, _message, req) =>
    violations.push({ name: `${req.method} ${req.url}`, findings }),
});

let server: Server;
let base = '';

beforeAll(async () => {
  server = createServer((req, res) => {
    middleware(req, res, () => {
      void (async () => {
        const authors = (await pool.query<{ id: number }>('SELECT id FROM authors ORDER BY id'))
          .rows;
        if (req.url?.startsWith('/n-plus-one')) {
          for (const a of authors)
            await pool.query('SELECT * FROM books WHERE author_id = $1', [a.id]);
        } else {
          await pool.query('SELECT * FROM books WHERE author_id = ANY($1)', [
            authors.map((a) => a.id),
          ]);
        }
        res.end('ok');
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  await pool.end();
});

describe('request scopes (queryBudgetMiddleware)', () => {
  it('attributes queries per request under concurrency and reports only the bad route', async () => {
    const urls = ['/fast/1', '/n-plus-one/2', '/fast/3', '/fast/4', '/n-plus-one/5', '/fast/6'];
    await Promise.all(urls.map((u) => fetch(base + u).then((r) => r.text())));
    await new Promise((r) => setTimeout(r, 50));
    expect(violations.map((v) => v.name).sort()).toEqual([
      'GET /n-plus-one/2',
      'GET /n-plus-one/5',
    ]);
    for (const v of violations) {
      expect(v.findings.map((f) => f.kind).sort()).toEqual(['budget', 'n-plus-one']);
      expect(v.findings.find((f) => f.kind === 'budget')?.data.actual).toBe(11);
    }
  });
});
