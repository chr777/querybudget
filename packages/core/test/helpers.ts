import type { ScopeRecord, SourceLocation } from '../src/index.js';
import {
  analyzeSql,
  scopeKey,
  type ParamStyle,
  type ScopeTrace,
  type TraceQuery,
} from '../src/index.js';

export interface QuerySpec {
  sql: string;
  valuesHash?: string | null;
  rows?: number | null;
  startMs?: number;
  durationMs?: number | null;
  source?: SourceLocation | null;
  paramStyle?: ParamStyle;
}

export function scopeRecord(overrides: Partial<ScopeRecord> = {}): ScopeRecord {
  return {
    id: 's1',
    parent: null,
    kind: 'test',
    name: 'example test',
    file: 'test/example.test.ts',
    startedAt: new Date(0).toISOString(),
    startMs: 0,
    durationMs: 10,
    budget: null,
    queryCount: 0,
    dropped: 0,
    outcome: 'passed',
    concurrent: false,
    check: null,
    ...overrides,
  };
}

/** Build a scope trace from compact query specs (as used by the conformance files). */
export function makeTrace(
  specs: readonly QuerySpec[],
  scope: Partial<ScopeRecord> = {},
): ScopeTrace {
  const record = scopeRecord({ queryCount: specs.length, ...scope });
  const queries = specs.map((s, i): TraceQuery => {
    const a = analyzeSql(s.sql, s.paramStyle === undefined ? {} : { paramStyle: s.paramStyle });
    return {
      seq: i + 1,
      scopeId: record.id,
      fingerprint: a.fingerprint,
      statement: {
        sql: a.normalized,
        command: a.command,
        tables: [...a.tables],
        writeTables: [...a.writeTables],
        batch: a.batch,
      },
      startMs: s.startMs ?? i,
      durationMs: s.durationMs === undefined ? 0.5 : s.durationMs,
      rows: s.rows === undefined ? 1 : s.rows,
      valuesHash: s.valuesHash === undefined ? `v${i}` : s.valuesHash,
      paramCount: a.paramCount,
      error: null,
      source: s.source ?? null,
      directives: a.directives,
    };
  });
  return {
    scope: record,
    ref: { key: scopeKey(record), name: record.name, kind: record.kind, file: record.file },
    queries,
    childIds: [],
  };
}
