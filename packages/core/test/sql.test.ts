import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadModule, parseSync } from 'libpg-query';
import { beforeAll, describe, expect, it } from 'vitest';
import { analyzeSql, SqlAnalysisCache, tokenize, type ParamStyle } from '../src/index.js';

const casesPath = fileURLToPath(new URL('../../../conformance/sql-cases.json', import.meta.url));
const { cases } = JSON.parse(readFileSync(casesPath, 'utf8')) as {
  cases: { id: string; sql: string; paramStyle?: ParamStyle }[];
};

function parses(sql: string): boolean {
  try {
    parseSync(sql);
    return true;
  } catch {
    return false;
  }
}

describe('tokenize', () => {
  it('keeps nested block comments as one token', () => {
    const toks = tokenize('SELECT /* a /* b */ c */ 1');
    expect(toks.map((t) => t.kind)).toEqual(['word', 'comment', 'number']);
  });

  it('handles dollar quoting with tags and does not confuse $1 with a tag', () => {
    const toks = tokenize('SELECT $x$ $1 $$ $x$, $1');
    expect(toks.map((t) => [t.kind, t.text])).toEqual([
      ['word', 'SELECT'],
      ['string', '$x$ $1 $$ $x$'],
      ['punct', ','],
      ['param', '$1'],
    ]);
  });

  it('treats backslashes as escapes only in E-strings', () => {
    expect(tokenize("SELECT 'a\\', 1").map((t) => t.kind)).toEqual([
      'word',
      'string',
      'punct',
      'number',
    ]);
    expect(tokenize("SELECT E'a\\'b'").map((t) => t.text)).toEqual(['SELECT', "E'a\\'b'"]);
  });

  it('splits operators the way PostgreSQL does', () => {
    expect(tokenize('a=-1').map((t) => t.text)).toEqual(['a', '=', '-', '1']);
    expect(tokenize('a @- b').map((t) => t.text)).toEqual(['a', '@-', 'b']);
    expect(tokenize('a--comment').map((t) => t.kind)).toEqual(['word', 'comment']);
    expect(tokenize('x::int').map((t) => t.text)).toEqual(['x', '::', 'int']);
  });

  it('recognises pyformat placeholders only when asked', () => {
    expect(tokenize('id=%s', { paramStyle: 'pyformat' }).map((t) => t.kind)).toEqual([
      'word',
      'operator',
      'param',
    ]);
    expect(tokenize('id=%s').map((t) => t.kind)).toEqual(['word', 'operator', 'word']);
    expect(tokenize("x LIKE 'a%%' AND y = %(y)s", { paramStyle: 'pyformat' }).at(-1)?.kind).toBe(
      'param',
    );
  });

  it('never throws on malformed input', () => {
    for (const sql of ["'unterminated", '"open', '/* open', '$tag$ open', '\\', '$', '%(x']) {
      expect(() => analyzeSql(sql)).not.toThrow();
      expect(() => analyzeSql(sql, { paramStyle: 'pyformat' })).not.toThrow();
    }
  });
});

describe('analyzeSql', () => {
  it('extracts inline literals for value hashing without persisting them', () => {
    const a = analyzeSql("SELECT * FROM users WHERE email = 'bob@example.com' AND age > 30");
    expect(a.literals).toEqual(["'bob@example.com'", '30']);
    expect(a.normalized).not.toContain('bob@example.com');
  });

  it('gives batch loading a stable fingerprint regardless of list length', () => {
    const sizes = [2, 3, 10, 100].map((n) =>
      analyzeSql(
        `SELECT * FROM posts WHERE author_id IN (${Array.from({ length: n }, (_, i) => `$${i + 1}`).join(', ')})`,
      ),
    );
    expect(new Set(sizes.map((s) => s.fingerprint)).size).toBe(1);
    expect(sizes.every((s) => s.batch)).toBe(true);
  });

  it('distinguishes different tables and columns', () => {
    expect(analyzeSql('SELECT * FROM users WHERE id = $1').fingerprint).not.toBe(
      analyzeSql('SELECT * FROM posts WHERE id = $1').fingerprint,
    );
    expect(analyzeSql('SELECT * FROM users WHERE id = $1').fingerprint).not.toBe(
      analyzeSql('SELECT * FROM users WHERE email = $1').fingerprint,
    );
  });
});

describe('normalised SQL is valid PostgreSQL (checked with libpg_query)', () => {
  beforeAll(async () => {
    await loadModule();
  });

  const executable = cases.filter((c) => c.sql.trim() !== '' && !c.id.startsWith('only-comment'));
  it.each(executable.map((c) => [c.id, c] as const))('%s', (_id, c) => {
    const original = c.paramStyle === 'pyformat' ? null : c.sql;
    const normalized = analyzeSql(
      c.sql,
      c.paramStyle === undefined ? {} : { paramStyle: c.paramStyle },
    ).normalized;
    // Inputs that are themselves invalid (e.g. unterminated strings) are exempt.
    if (original !== null && !parses(original)) return;
    expect(parses(normalized), normalized).toBe(true);
  });
});

describe('SqlAnalysisCache', () => {
  it('memoises by exact SQL text and evicts when full', () => {
    const cache = new SqlAnalysisCache(4);
    const first = cache.get('SELECT 1');
    expect(cache.get('SELECT 1')).toBe(first);
    for (let i = 0; i < 10; i++) cache.get(`SELECT ${i} FROM t${i}`);
    expect(cache.size).toBeLessThanOrEqual(4);
  });

  it('is fast enough to run on every query', () => {
    const sql =
      'SELECT u.id, u.name, p.title FROM users u JOIN posts p ON p.user_id = u.id WHERE u.id = $1 AND p.published = true ORDER BY p.created_at DESC LIMIT 10';
    const iterations = 2000;
    const start = performance.now();
    for (let i = 0; i < iterations; i++) analyzeSql(sql);
    const perCallUs = ((performance.now() - start) * 1000) / iterations;
    // Uncached analysis must stay well under the cost of a database round trip.
    expect(perCallUs).toBeLessThan(200);
  });
});
