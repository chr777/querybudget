import type { Budget } from '../model/budget.js';
import type { ScopeKind, ScopeRecord, SourceLocation } from '../model/capture.js';
import type { SqlAnalysis } from '../sql/analyze.js';
import type { RuntimeState } from './state.js';

export interface ScopeInit {
  name: string;
  kind?: ScopeKind;
  /** Source file the scope belongs to (e.g. the test file), relative to cwd. */
  file?: string | null;
  budget?: Budget | null;
}

/** An executed statement as held in memory. */
export interface CapturedQuery {
  readonly seq: number;
  readonly scopeId: string;
  readonly analysis: SqlAnalysis;
  readonly startMs: number;
  readonly durationMs: number | null;
  readonly rows: number | null;
  readonly params: { count: number; types?: string[]; valuesHash?: string };
  readonly error: { code: string | null; message?: string } | null;
  readonly source: SourceLocation | null;
  readonly connection: { id: string; database: string | null } | null;
  readonly integration: string;
  readonly rawSql?: string;
}

export type ScopeOutcome = 'passed' | 'failed' | 'skipped';

export class ActiveScope {
  readonly id: string;
  readonly parent: ActiveScope | null;
  readonly kind: ScopeKind;
  /** Mutable so request scopes can be named after routing has resolved. */
  name: string;
  readonly file: string | null;
  readonly budget: Budget | null;
  readonly startedAt: Date;
  readonly startMs: number;
  readonly queries: CapturedQuery[] = [];
  readonly children: ActiveScope[] = [];
  queryCount = 0;
  dropped = 0;
  durationMs: number | null = null;
  outcome: ScopeOutcome | null = null;
  concurrent = false;
  /** Result of the inline check that owns this scope (set by `queryBudget` and the matchers). */
  check: ScopeRecord['check'] = null;
  readonly #state: RuntimeState;
  readonly #repeats = new Map<string, number>();

  constructor(state: RuntimeState, init: ScopeInit, parent: ActiveScope | null) {
    this.#state = state;
    this.id = `${state.processTag}-${++state.scopeCounter}`;
    this.parent = parent;
    this.kind = init.kind ?? 'custom';
    this.name = init.name;
    this.file = init.file ?? parent?.file ?? null;
    this.budget = init.budget ?? null;
    this.startedAt = new Date();
    this.startMs = performance.now();
    parent?.children.push(this);
  }

  get ended(): boolean {
    return this.durationMs !== null;
  }

  /** Executions of a fingerprint in this scope so far. */
  peekRepeat(fingerprint: string): number {
    return this.#repeats.get(fingerprint) ?? 0;
  }

  /** Increment and return the execution count of a fingerprint in this scope. */
  bumpRepeat(fingerprint: string): number {
    const n = (this.#repeats.get(fingerprint) ?? 0) + 1;
    this.#repeats.set(fingerprint, n);
    return n;
  }

  add(query: CapturedQuery): void {
    this.queryCount++;
    if (this.queries.length >= this.#state.settings.maxQueriesPerScope) {
      this.dropped++;
      return;
    }
    this.queries.push(query);
  }

  end(outcome: ScopeOutcome | null = null): void {
    if (this.ended) return;
    this.durationMs = performance.now() - this.startMs;
    this.outcome = outcome;
    if (this.parent === null && this.#state.captureEnabled) this.#state.finished.push(this);
  }

  /** Queries of this scope and all of its descendants, in execution order. */
  allQueries(): CapturedQuery[] {
    if (this.children.length === 0) return this.queries.slice();
    const all: CapturedQuery[] = [];
    const visit = (s: ActiveScope): void => {
      all.push(...s.queries);
      for (const c of s.children) visit(c);
    };
    visit(this);
    return all.sort((a, b) => a.seq - b.seq);
  }

  /** This scope and every descendant, depth first. */
  descendants(): ActiveScope[] {
    const out: ActiveScope[] = [this];
    for (const c of this.children) out.push(...c.descendants());
    return out;
  }

  toRecord(): ScopeRecord {
    return {
      id: this.id,
      parent: this.parent?.id ?? null,
      kind: this.kind,
      name: this.name,
      file: this.file,
      startedAt: this.startedAt.toISOString(),
      startMs: round3(this.startMs),
      durationMs: this.durationMs === null ? null : round3(this.durationMs),
      budget: this.budget,
      queryCount: this.queryCount,
      dropped: this.dropped,
      outcome: this.outcome,
      concurrent: this.concurrent,
      check: this.check,
    };
  }
}

export function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
