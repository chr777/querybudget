import type { CaptureFile, QueryRecord, ScopeRecord, Statement } from '../model/capture.js';
import type { ScopeRef } from '../model/findings.js';
import type { ActiveScope, CapturedQuery } from '../runtime/scope.js';
import type { SqlCommand } from '../sql/classify.js';

/** A statement execution joined with its statement metadata. */
export interface TraceQuery {
  readonly seq: number;
  readonly scopeId: string;
  readonly fingerprint: string;
  readonly statement: Statement;
  readonly startMs: number;
  readonly durationMs: number | null;
  readonly rows: number | null;
  readonly valuesHash: string | null;
  readonly paramCount: number;
  readonly error: { code: string | null } | null;
  readonly source: QueryRecord['source'];
  readonly directives: readonly string[];
}

/** One scope with every query it contains (its own and its descendants'), in execution order. */
export interface ScopeTrace {
  readonly scope: ScopeRecord;
  readonly ref: ScopeRef;
  readonly queries: readonly TraceQuery[];
  readonly childIds: readonly string[];
}

const UTILITY: ReadonlySet<SqlCommand> = new Set(['TRANSACTION', 'UTILITY']);

/** BEGIN/COMMIT/SAVEPOINT/SET/SHOW…: excluded from counts unless `countUtility` is set. */
export function isUtility(command: SqlCommand): boolean {
  return UTILITY.has(command);
}

export function scopeKey(scope: Pick<ScopeRecord, 'kind' | 'file' | 'name'>): string {
  return `${scope.kind}:${scope.file ?? ''}:${scope.name}`;
}

export function scopeRef(scope: ScopeRecord): ScopeRef {
  return { key: scopeKey(scope), name: scope.name, kind: scope.kind, file: scope.file };
}

function fromRecord(q: QueryRecord, statement: Statement): TraceQuery {
  return {
    seq: q.seq,
    scopeId: q.scope,
    fingerprint: q.fingerprint,
    statement,
    startMs: q.startMs,
    durationMs: q.durationMs,
    rows: q.rows,
    valuesHash: q.params.valuesHash ?? null,
    paramCount: q.params.count,
    error: q.error,
    source: q.source,
    directives: q.directives ?? [],
  };
}

/** Build one trace per scope from a capture file. */
export function tracesFromCapture(capture: CaptureFile): ScopeTrace[] {
  const own = new Map<string, TraceQuery[]>();
  for (const q of capture.queries) {
    const statement = capture.statements[q.fingerprint];
    if (statement === undefined) continue; // validated earlier; defensive
    let list = own.get(q.scope);
    if (list === undefined) own.set(q.scope, (list = []));
    list.push(fromRecord(q, statement));
  }
  const children = new Map<string, string[]>();
  for (const s of capture.scopes) {
    if (s.parent === null) continue;
    let list = children.get(s.parent);
    if (list === undefined) children.set(s.parent, (list = []));
    list.push(s.id);
  }
  const inclusive = (id: string): TraceQuery[] => {
    const result = [...(own.get(id) ?? [])];
    for (const child of children.get(id) ?? []) result.push(...inclusive(child));
    return result;
  };
  return capture.scopes.map((scope) => ({
    scope,
    ref: scopeRef(scope),
    queries: inclusive(scope.id).sort((a, b) => a.seq - b.seq),
    childIds: children.get(scope.id) ?? [],
  }));
}

export function statementOf(q: CapturedQuery): Statement {
  const a = q.analysis;
  return {
    sql: a.normalized,
    command: a.command,
    tables: [...a.tables],
    writeTables: [...a.writeTables],
    batch: a.batch,
  };
}

/** Build a trace for a live scope (used by inline budgets and matchers). */
export function traceFromScope(scope: ActiveScope): ScopeTrace {
  const record = scope.toRecord();
  const queries = scope.allQueries().map((q): TraceQuery => ({
    seq: q.seq,
    scopeId: q.scopeId,
    fingerprint: q.analysis.fingerprint,
    statement: statementOf(q),
    startMs: q.startMs,
    durationMs: q.durationMs,
    rows: q.rows,
    valuesHash: q.params.valuesHash ?? null,
    paramCount: q.params.count,
    error: q.error,
    source: q.source,
    directives: q.analysis.directives,
  }));
  return {
    scope: record,
    ref: scopeRef(record),
    queries,
    childIds: scope.children.map((c) => c.id),
  };
}
