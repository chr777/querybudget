/* eslint-disable no-console -- a script that prints its results */
// QueryBudget overhead benchmarks. Run after `pnpm build`:
//   node benchmarks/overhead.mjs            (DATABASE_URL or docker compose for the driver part)
// Prints medians of several rounds; numbers vary by machine, so compare runs on the same one.
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { analyzeSql, recordQuery, resetRuntime, trackQueries, VERSION } from '@querybudget/core';
import { instrumentPg } from '@querybudget/pg';

const ROUNDS = 7;
const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
const fmt = (n, unit) => `${n < 10 ? n.toFixed(2) : n.toFixed(1)} ${unit}`;

async function bench(fn) {
  const times = [];
  for (let r = 0; r < ROUNDS; r++) {
    const start = performance.now();
    await fn(r);
    times.push(performance.now() - start);
  }
  return median(times);
}

const statements = [
  'SELECT id, email FROM users WHERE id = $1',
  "SELECT p.id, p.title, u.name FROM posts p JOIN users u ON u.id = p.author_id WHERE p.published AND p.created_at > now() - interval '7 days' ORDER BY p.created_at DESC LIMIT 20",
  'INSERT INTO events (kind, payload, created_at) VALUES ($1, $2, $3), ($4, $5, $6) RETURNING id',
  'WITH recent AS (SELECT author_id, count(*) AS n FROM posts GROUP BY author_id) SELECT u.*, r.n FROM users u LEFT JOIN recent r ON r.author_id = u.id WHERE u.id = ANY($1)',
];

const rows = [];
const add = (name, value, note) => rows.push({ name, value, note });

// 1. SQL analysis (tokenize, normalize, fingerprint, classify), uncached.
{
  const N = 20_000;
  const ms = await bench((r) => {
    for (let i = 0; i < N; i++) analyzeSql(`${statements[i % statements.length]} /* ${r}-${i} */`);
  });
  add(
    'SQL fingerprint, uncached',
    fmt((ms * 1000) / N, 'µs/statement'),
    'distinct statement text every time',
  );
}

// 2. Recording a query in a scope: what a driver integration adds per query (no I/O).
{
  const N = 50_000;
  const outside = await bench(() => {
    for (let i = 0; i < N; i++)
      recordQuery(statements[i % 4], { integration: 'bench', params: [i, 'x'], rows: 1 });
  });
  add(
    'recordQuery, no active scope',
    fmt((outside * 1e6) / N, 'ns/query'),
    'instrumented code outside tests',
  );
  const inside = await bench(async () => {
    resetRuntime();
    await trackQueries(() => {
      for (let i = 0; i < N; i++)
        recordQuery(statements[i % 4], { integration: 'bench', params: [i, 'x'], rows: 1 });
    });
  });
  add(
    'recordQuery, in a scope',
    fmt((inside * 1000) / N, 'µs/query'),
    'cached analysis, hashed params, call sites for repeats only',
  );
}

// 3. Real driver round trips: SELECT 1 through a pg.Pool, plain vs instrumented in a scope.
{
  const url =
    process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:54329/querybudget';
  const pool = new pg.Pool({ connectionString: url, max: 1 });
  try {
    await pool.query('SELECT 1');
    const N = 2_000;
    const run = async () => {
      for (let i = 0; i < N; i++) await pool.query('SELECT $1::int AS n', [i]);
    };
    const plain = await bench(run);
    instrumentPg(pg);
    const instrumented = await bench(async () => {
      resetRuntime();
      await trackQueries(run);
    });
    add(
      'pg round trip, plain',
      fmt((plain * 1000) / N, 'µs/query'),
      'local PostgreSQL, one connection',
    );
    add(
      'pg round trip, instrumented',
      fmt((instrumented * 1000) / N, 'µs/query'),
      `+${fmt(((instrumented - plain) * 1000) / N, 'µs')} (${(((instrumented - plain) / plain) * 100).toFixed(1)}%)`,
    );
  } catch (error) {
    add('pg round trip', 'skipped', `no PostgreSQL (${error.code ?? 'connection failed'})`);
  } finally {
    await pool.end();
  }
}

console.log(
  `QueryBudget ${VERSION} · Node ${process.version} · ${os.cpus()[0]?.model ?? 'unknown CPU'} · ${os.platform()} ${os.arch()}`,
);
console.log(`median of ${ROUNDS} rounds\n`);
const w = Math.max(...rows.map((r) => r.name.length));
const v = Math.max(...rows.map((r) => r.value.length));
for (const r of rows) console.log(`${r.name.padEnd(w)}  ${r.value.padStart(v)}  ${r.note}`);
