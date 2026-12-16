import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertNoNPlusOne,
  beginTestScope,
  buildCapture,
  CaptureFileSchema,
  configureRuntime,
  currentScope,
  endTestScope,
  flushCapture,
  ignoreQueries,
  queryBudget,
  QueryBudgetError,
  readCapture,
  recordQuery,
  resetRuntime,
  runInScope,
  serializeCapture,
  trackQueries,
} from '../src/index.js';

/** Simulates a driver: records a statement with the given values after an await. */
async function exec(sql: string, params: unknown[] = [], rows = 1): Promise<void> {
  await new Promise((r) => setTimeout(r, 1));
  recordQuery(sql, { integration: 'test', params, rows, durationMs: 0.2 });
}

afterEach(() => {
  resetRuntime();
  delete process.env.QUERYBUDGET_CAPTURE;
});

describe('scopes', () => {
  it('records nothing outside a scope', async () => {
    expect(currentScope()).toBeNull();
    await exec('SELECT 1');
    const { scope } = await trackQueries(() => undefined);
    expect(scope.queryCount).toBe(0);
  });

  it('isolates concurrent scopes (AsyncLocalStorage)', async () => {
    const results = await Promise.all(
      [3, 5, 7].map((n) =>
        trackQueries(async () => {
          for (let i = 0; i < n; i++) await exec('SELECT * FROM users WHERE id = $1', [i]);
        }),
      ),
    );
    expect(results.map((r) => r.scope.queryCount)).toEqual([3, 5, 7]);
  });

  it('attributes nested scope queries to the inner scope and counts them for the outer', async () => {
    const { scope: outer } = await trackQueries(async () => {
      await exec('SELECT 1');
      await runInScope({ name: 'inner' }, async () => {
        await exec('SELECT 2');
        await exec('SELECT 3');
      });
    });
    expect(outer.queryCount).toBe(1);
    expect(outer.children[0]?.queryCount).toBe(2);
    expect(outer.allQueries()).toHaveLength(3);
  });

  it('skips queries inside ignoreQueries', async () => {
    const { scope } = await trackQueries(async () => {
      await ignoreQueries(() => exec('INSERT INTO seed VALUES ($1)', [1]));
      await exec('SELECT 1');
    });
    expect(scope.queryCount).toBe(1);
  });

  it('ends a scope as failed when the callback throws', async () => {
    let captured: ReturnType<typeof currentScope> = null;
    await expect(
      runInScope({ name: 'boom' }, async (s) => {
        captured = s;
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(captured).not.toBeNull();
    expect((captured as unknown as { outcome: string }).outcome).toBe('failed');
  });

  it('flags overlapping test scopes as concurrent', () => {
    const a = beginTestScope({ name: 'a' });
    const b = beginTestScope({ name: 'b' });
    expect(currentScope()).toBe(b);
    endTestScope(b);
    endTestScope(a);
    expect(a.concurrent && b.concurrent).toBe(true);
    expect(currentScope()).toBeNull();
  });

  it('keeps sequential test scopes independent (no leakage between tests)', async () => {
    const first = beginTestScope({ name: 'first' });
    await exec('SELECT 1');
    endTestScope(first);
    const second = beginTestScope({ name: 'second' });
    await exec('SELECT 2');
    await exec('SELECT 3');
    endTestScope(second);
    expect([first.queryCount, second.queryCount]).toEqual([1, 2]);
    expect(first.concurrent || second.concurrent).toBe(false);
  });

  it('caps stored queries per scope but keeps counting', async () => {
    configureRuntime({ capture: { maxQueriesPerScope: 3 } });
    const { scope } = await trackQueries(async () => {
      for (let i = 0; i < 5; i++) await exec('SELECT $1::int', [i]);
    });
    expect(scope.queries).toHaveLength(3);
    expect(scope.queryCount).toBe(5);
    expect(scope.dropped).toBe(2);
  });
});

describe('privacy', () => {
  it('never writes parameter values or inline literals to the capture', async () => {
    const { scope } = await trackQueries(async () => {
      await exec("SELECT * FROM users WHERE email = 'alice@example.com' AND token = $1", [
        's3cr3t-token',
      ]);
    });
    const json = serializeCapture(buildCapture([scope]));
    expect(json).not.toContain('alice@example.com');
    expect(json).not.toContain('s3cr3t-token');
    expect(json).toContain('"types":["string"]');
  });

  it('distinguishes equal from different values with an unlinkable hash', async () => {
    const { scope } = await trackQueries(async () => {
      await exec('SELECT * FROM t WHERE id = $1', [1]);
      await exec('SELECT * FROM t WHERE id = $1', [1]);
      await exec('SELECT * FROM t WHERE id = $1', [2]);
    });
    const [a, b, c] = scope.queries.map((q) => q.params.valuesHash);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('honours params: none and sql: raw settings', async () => {
    configureRuntime({ capture: { params: 'none', sql: 'raw' } });
    const { scope } = await trackQueries(() => exec('SELECT * FROM t WHERE id = $1', [42]));
    expect(scope.queries[0]?.params).toEqual({ count: 1 });
    expect(scope.queries[0]?.rawSql).toBe('SELECT * FROM t WHERE id = $1');
  });
});

describe('call sites', () => {
  it('captures the application frame only for repeated statements', async () => {
    const { scope } = await trackQueries(async () => {
      for (let i = 0; i < 4; i++) await exec('SELECT * FROM t WHERE id = $1', [i]);
    });
    const sources = scope.queries.map((q) => q.source);
    expect(sources[0]).toBeNull();
    expect(sources[1]?.file).toMatch(/runtime\.test\.ts$/);
    expect(sources[3]).toBeNull();
  });
});

describe('capture files', () => {
  it('flushes finished scopes, validates on read and serialises deterministically', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'qb-capture-'));
    process.env.QUERYBUDGET_CAPTURE = '1';
    configureRuntime({ capture: { directory: dir } });
    const test = beginTestScope({ name: 'writes a capture', file: 'test/x.test.ts' });
    await exec('SELECT * FROM users WHERE id = $1', [1]);
    endTestScope(test, 'passed');
    const path = flushCapture({ fileName: 'unit' });
    expect(path).toBe(join(dir, 'captures', 'unit.json'));
    const capture = readCapture(path as string);
    expect(CaptureFileSchema.safeParse(capture).success).toBe(true);
    expect(capture.scopes[0]).toMatchObject({
      name: 'writes a capture',
      kind: 'test',
      outcome: 'passed',
    });
    expect(serializeCapture(capture)).toBe(readFileSync(path as string, 'utf8'));
    expect(flushCapture()).toBeNull();
  });
});

describe('queryBudget', () => {
  it('returns the result when within budget', async () => {
    await expect(
      queryBudget({ maxQueries: 2 }, async () => (await exec('SELECT 1'), 'ok')),
    ).resolves.toBe('ok');
  });

  it('throws a descriptive error listing the statements', async () => {
    const error = await queryBudget({ maxQueries: 2 }, async () => {
      for (let i = 0; i < 3; i++) await exec('SELECT * FROM users WHERE id = $1', [i]);
    }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(QueryBudgetError);
    const message = (error as Error).message;
    expect(message).toContain('maxQueries');
    expect(message).toContain('3 queries executed');
    expect(message).toMatch(/3×\s+SELECT \* FROM users WHERE id = \$1/);
  });

  it('reports warnings without throwing', async () => {
    const onWarning = vi.fn();
    await queryBudget(
      { maxQueries: { warn: 1 } },
      async () => {
        await exec('SELECT 1');
        await exec('SELECT 2');
      },
      { onWarning },
    );
    expect(onWarning).toHaveBeenCalledOnce();
  });

  it('assertNoNPlusOne detects a loop of lookups', async () => {
    await expect(
      assertNoNPlusOne(async () => {
        await exec('SELECT * FROM posts LIMIT $1', [6], 6);
        for (let i = 0; i < 6; i++) await exec('SELECT * FROM users WHERE id = $1', [i]);
      }),
    ).rejects.toThrow(/N\+1 query on users/);
  });

  it('does not evaluate the budget when the callback fails', async () => {
    await expect(
      queryBudget({ maxQueries: 0 }, () => Promise.reject(new Error('original'))),
    ).rejects.toThrow('original');
  });
});
