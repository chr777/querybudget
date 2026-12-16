import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { analyzeSql, FINGERPRINT_VERSION, type ParamStyle } from '../src/index.js';

interface SqlCase {
  id: string;
  sql: string;
  paramStyle?: ParamStyle;
}
interface SqlCases {
  cases: SqlCase[];
  sameFingerprint: string[][];
  differentFingerprint: [string, string][];
}

const dir = fileURLToPath(new URL('../../../conformance/', import.meta.url));
const cases = JSON.parse(readFileSync(`${dir}sql-cases.json`, 'utf8')) as SqlCases;
const expectedPath = `${dir}sql-expected.json`;

function compute(c: SqlCase) {
  const a = analyzeSql(c.sql, c.paramStyle === undefined ? {} : { paramStyle: c.paramStyle });
  return {
    fingerprint: a.fingerprint,
    normalized: a.normalized,
    command: a.command,
    tables: a.tables,
    writeTables: a.writeTables,
    paramCount: a.paramCount,
    statementCount: a.statementCount,
    batch: a.batch,
    directives: a.directives,
  };
}

const actual = Object.fromEntries(cases.cases.map((c) => [c.id, compute(c)]));

if (process.env.QB_UPDATE_CONFORMANCE === '1') {
  const golden = { fingerprintVersion: FINGERPRINT_VERSION, results: actual };
  writeFileSync(expectedPath, `${JSON.stringify(golden, null, 2)}\n`);
}

const expected = JSON.parse(readFileSync(expectedPath, 'utf8')) as {
  fingerprintVersion: number;
  results: Record<string, ReturnType<typeof compute>>;
};

describe('SQL conformance vectors (shared with the Python implementation)', () => {
  it('matches the golden fingerprint version', () => {
    expect(expected.fingerprintVersion).toBe(FINGERPRINT_VERSION);
  });

  it.each(cases.cases.map((c) => [c.id, c] as const))('%s', (id, c) => {
    expect(compute(c)).toEqual(expected.results[id]);
  });

  it.each(cases.sameFingerprint.map((g) => [g.join(' = '), g] as const))(
    'same fingerprint: %s',
    (_n, group) => {
      const prints = new Set(group.map((id) => actual[id]?.fingerprint));
      expect(prints.size).toBe(1);
    },
  );

  it.each(cases.differentFingerprint.map((p) => [p.join(' != '), p] as const))(
    'different fingerprint: %s',
    (_n, [a, b]) => {
      expect(actual[a]?.fingerprint).not.toBe(actual[b]?.fingerprint);
    },
  );
});
