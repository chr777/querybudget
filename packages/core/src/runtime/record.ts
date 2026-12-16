import type { SourceLocation } from '../model/capture.js';
import type { SqlAnalysis } from '../sql/analyze.js';
import { captureCallSite, parseCallSite } from './call-site.js';
import { round3, type ActiveScope, type CapturedQuery } from './scope.js';
import { currentScope } from './api.js';
import { getState } from './state.js';
import { hashValues, paramList, paramType, sanitizeErrorMessage } from './values.js';

/**
 * Opaque token returned by `beginQuery`. Integrations hold it while the
 * statement runs and pass it to `endQuery` when it settles.
 */
export interface QueryHandle {
  readonly scope: ActiveScope;
  readonly sql: string;
  readonly analysis: SqlAnalysis;
  readonly start: number;
  readonly source: SourceLocation | null;
}

export interface QueryOutcome {
  /** Driver identifier, e.g. `pg`, `psycopg`. */
  readonly integration: string;
  /** Bound parameter values (array or named object). Never persisted; see `capture.params`. */
  readonly params?: unknown;
  readonly rows?: number | null;
  readonly error?: unknown;
  readonly connection?: { id: string; database: string | null } | null;
}

/**
 * Called synchronously when a statement is issued. Returns null (and costs
 * almost nothing) when no scope is active or recording is suppressed.
 * Must run in the caller's async context so the right scope is picked up.
 */
export function beginQuery(sql: string): QueryHandle | null {
  const scope = currentScope();
  if (scope === null || scope.ended) return null;
  const state = getState();
  const analysis = state.sqlCache.get(sql);
  const executions = scope.bumpRepeat(analysis.fingerprint);
  const mode = state.settings.stackTraces;
  let source: SourceLocation | null = null;
  if (mode === 'always' || (mode === 'repeated' && executions >= 2 && executions <= 3)) {
    const hint = state.als.getStore()?.hint?.stack;
    source = (hint === undefined ? null : parseCallSite(hint)) ?? captureCallSite();
  }
  return { scope, sql, analysis, start: performance.now(), source };
}

function errorInfo(error: unknown, includeMessage: boolean): CapturedQuery['error'] {
  if (error === undefined || error === null) return null;
  const e = error as { code?: unknown; message?: unknown };
  const code = typeof e.code === 'string' ? e.code : null;
  if (includeMessage && typeof e.message === 'string')
    return { code, message: sanitizeErrorMessage(e.message) };
  return { code };
}

/** Record a statement that started with `beginQuery`. */
export function endQuery(handle: QueryHandle, outcome: QueryOutcome): void {
  const end = performance.now();
  const state = getState();
  const { settings } = state;
  const values = paramList(outcome.params);
  const params: CapturedQuery['params'] = {
    count: Math.max(values.length, handle.analysis.paramCount),
  };
  if (settings.params !== 'none') params.types = values.map(paramType);
  if (settings.params === 'hashed')
    params.valuesHash = hashValues(state.valueKey, values, handle.analysis.literals);
  const rows = outcome.rows;
  const query: CapturedQuery = {
    seq: ++state.seq,
    scopeId: handle.scope.id,
    analysis: handle.analysis,
    startMs: round3(handle.start),
    durationMs: round3(end - handle.start),
    rows: typeof rows === 'number' && Number.isFinite(rows) && rows >= 0 ? rows : null,
    params,
    error: errorInfo(outcome.error, settings.errorMessages),
    source: handle.source,
    connection: outcome.connection ?? null,
    integration: outcome.integration,
    ...(settings.sql === 'raw' ? { rawSql: handle.sql } : {}),
  };
  handle.scope.add(query);
}

/** One-shot recording for integrations that only observe completed statements. */
export function recordQuery(
  sql: string,
  outcome: QueryOutcome & { durationMs?: number | null },
): void {
  const handle = beginQuery(sql);
  if (handle === null) return;
  if (outcome.durationMs !== undefined && outcome.durationMs !== null) {
    const shifted: QueryHandle = { ...handle, start: performance.now() - outcome.durationMs };
    endQuery(shifted, outcome);
    return;
  }
  endQuery(handle, outcome);
}
