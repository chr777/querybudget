import { classifyTokens, extractDirectives, type SqlCommand } from './classify.js';
import { tokenize, type ParamStyle, type Token } from './lexer.js';
import { normalizeTokens } from './normalize.js';

export interface SqlAnalysis {
  /** 16 hex chars; equal for statements that differ only in literals, placeholders, formatting or comments. */
  readonly fingerprint: string;
  /** Single-line SQL with every constant replaced by a `$n` placeholder. Safe to persist and to EXPLAIN. */
  readonly normalized: string;
  readonly command: SqlCommand;
  /** Relations referenced by the statement (CTE names excluded), in order of first appearance. */
  readonly tables: readonly string[];
  /** Relations written by the statement, in order of first appearance. */
  readonly writeTables: readonly string[];
  /** Number of placeholders in the original statement. */
  readonly paramCount: number;
  readonly statementCount: number;
  /** True when the statement carries a value list (IN list, ARRAY[...], = ANY(...), multi-row VALUES). */
  readonly batch: boolean;
  /** `querybudget:` comment directives, e.g. `ignore` or `ignore:n-plus-one`. */
  readonly directives: readonly string[];
  /** Literal values found inline in the SQL. In-memory only: never persisted. */
  readonly literals: readonly string[];
}

export interface AnalyzeOptions {
  readonly paramStyle?: ParamStyle;
}

/** Analyse one SQL string. Pure and deterministic; never throws. */
export function analyzeSql(sql: string, options: AnalyzeOptions = {}): SqlAnalysis {
  const all = tokenize(sql, options);
  const significant: Token[] = [];
  const comments: Token[] = [];
  let paramCount = 0;
  for (const t of all) {
    if (t.kind === 'comment') comments.push(t);
    else {
      significant.push(t);
      if (t.kind === 'param') paramCount++;
    }
  }
  const norm = normalizeTokens(significant);
  const cls = classifyTokens(significant);
  return {
    fingerprint: norm.fingerprint,
    normalized: norm.normalized,
    command: cls.command,
    tables: cls.tables,
    writeTables: cls.writeTables,
    paramCount,
    statementCount: cls.statementCount,
    batch: norm.batch,
    directives: extractDirectives(comments),
    literals: norm.literals,
  };
}

/** Convenience: the fingerprint of a statement. */
export function fingerprint(sql: string, options: AnalyzeOptions = {}): string {
  return analyzeSql(sql, options).fingerprint;
}

/**
 * A bounded memo for `analyzeSql`. ORMs reuse identical SQL text for
 * parameterised statements, so instrumentation hits this cache for nearly
 * every query. When full, the oldest half is evicted (insertion order).
 */
export class SqlAnalysisCache {
  readonly #entries = new Map<string, SqlAnalysis>();
  readonly #max: number;
  readonly #options: AnalyzeOptions;

  constructor(maxEntries = 5000, options: AnalyzeOptions = {}) {
    this.#max = Math.max(1, maxEntries);
    this.#options = options;
  }

  get size(): number {
    return this.#entries.size;
  }

  get(sql: string): SqlAnalysis {
    const hit = this.#entries.get(sql);
    if (hit !== undefined) return hit;
    const analysis = analyzeSql(sql, this.#options);
    if (this.#entries.size >= this.#max) {
      let toDrop = Math.ceil(this.#max / 2);
      for (const key of this.#entries.keys()) {
        this.#entries.delete(key);
        if (--toDrop === 0) break;
      }
    }
    this.#entries.set(sql, analysis);
    return analysis;
  }

  clear(): void {
    this.#entries.clear();
  }
}

/**
 * Version of the fingerprint algorithm. Bumped whenever a change alters any
 * fingerprint, because that invalidates committed baselines.
 */
export const FINGERPRINT_VERSION = 1;
