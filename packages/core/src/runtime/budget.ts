import { evaluateBudget } from '../analysis/budget.js';
import { detectNPlusOne } from '../analysis/nplusone.js';
import { traceFromScope, type ScopeTrace } from '../analysis/trace.js';
import type { Budget } from '../model/budget.js';
import { type NPlusOneConfig, NPlusOneConfigSchema } from '../model/config.js';
import { atLeast, type Finding } from '../model/findings.js';
import { formatFinding } from '../report/text.js';
import { currentScope, trackQueries } from './api.js';
import type { ActiveScope } from './scope.js';
import { getState } from './state.js';

export interface QueryBudgetOptions {
  /** Scope name used in messages and capture files. */
  readonly name?: string;
  /** Override N+1 settings (threshold, ignore rules) for this check. */
  readonly nPlusOne?: Partial<NPlusOneConfig>;
  /** Called with warning-level findings. Default: `console.warn`. */
  readonly onWarning?: (message: string, findings: readonly Finding[]) => void;
}

/** Thrown when an inline budget is exceeded at error level. */
export class QueryBudgetError extends Error {
  override readonly name = 'QueryBudgetError';
  readonly findings: readonly Finding[];
  readonly queryCount: number;

  constructor(message: string, findings: readonly Finding[], queryCount: number) {
    super(message);
    this.findings = findings;
    this.queryCount = queryCount;
  }
}

function nPlusOneSettings(overrides: Partial<NPlusOneConfig> | undefined): NPlusOneConfig {
  return NPlusOneConfigSchema.parse({ ...getState().nPlusOne, ...overrides });
}

/** Evaluate a finished scope against a budget (N+1 detection included). */
export function checkScope(
  scope: ActiveScope,
  budget: Budget,
  nPlusOne?: Partial<NPlusOneConfig>,
): { trace: ScopeTrace; findings: Finding[] } {
  const settings = nPlusOneSettings(nPlusOne);
  const trace = traceFromScope(scope);
  const patterns = detectNPlusOne(trace, settings);
  const violations = evaluateBudget(trace, budget, { nPlusOne: patterns, origin: 'inline' });
  const relevant =
    budget.maxNPlusOne === undefined ? [] : patterns.filter((f) => atLeast(f.severity, 'error'));
  const findings = [...violations, ...relevant];
  // Recorded in the capture so `querybudget analyze` applies the same N+1 settings
  // and can tell a violation the test expected from a real one.
  scope.check = {
    status: findings.some((f) => atLeast(f.severity, 'error')) ? 'failed' : 'passed',
    nPlusOne: nPlusOne === undefined ? null : settings,
  };
  return { trace, findings };
}

/** Multi-line explanation of a scope: its findings and a per-statement breakdown. */
export function describeScope(
  trace: ScopeTrace,
  findings: readonly Finding[],
  heading: string,
): string {
  const counts = new Map<string, { n: number; sql: string; site: string }>();
  for (const q of trace.queries) {
    const entry = counts.get(q.fingerprint);
    const site = q.source === null ? '' : `${q.source.file}:${q.source.line}`;
    if (entry === undefined) counts.set(q.fingerprint, { n: 1, sql: q.statement.sql, site });
    else {
      entry.n++;
      if (entry.site === '') entry.site = site;
    }
  }
  const lines = [heading, ''];
  for (const f of findings) lines.push(formatFinding(f).replace(/^/gm, '  '), '');
  lines.push(`  Statements (${trace.queries.length} executed):`);
  for (const { n, sql, site } of [...counts.values()].sort((a, b) => b.n - a.n).slice(0, 15)) {
    lines.push(
      `    ${String(n).padStart(4)}×  ${sql.length > 140 ? `${sql.slice(0, 137)}...` : sql}${site === '' ? '' : `  (${site})`}`,
    );
  }
  if (counts.size > 15) lines.push(`    … ${counts.size - 15} more statements`);
  return lines.join('\n');
}

/** Default name of an inline budget scope: qualified by the enclosing test or request. */
export function nestedName(label: string): string {
  const parent = currentScope();
  return parent === null ? label : `${parent.name} > ${label}`;
}

/**
 * Run `fn` and enforce a query budget on everything it executes.
 * Throws `QueryBudgetError` for error-level violations; reports warnings.
 *
 * @example
 * await queryBudget({ maxQueries: 5, maxNPlusOne: 0 }, () => getUsers());
 */
export async function queryBudget<T>(
  budget: Budget,
  fn: () => T | Promise<T>,
  options: QueryBudgetOptions = {},
): Promise<T> {
  const name = options.name ?? nestedName('queryBudget');
  const { result, scope } = await trackQueries(fn, { name, kind: 'budget', budget });
  const { trace, findings } = checkScope(scope, budget, options.nPlusOne);
  const errors = findings.filter((f) => atLeast(f.severity, 'error'));
  const warnings = findings.filter((f) => f.severity === 'warning');
  if (errors.length > 0) {
    throw new QueryBudgetError(
      describeScope(trace, errors, `Query budget exceeded in "${name}":`),
      errors,
      trace.queries.length,
    );
  }
  if (warnings.length > 0) {
    const message = describeScope(trace, warnings, `Query budget warning in "${name}":`);
    (options.onWarning ?? ((m: string) => console.warn(m)))(message, warnings);
  }
  return result;
}

/** Run `fn` and fail when it contains an N+1 pattern. */
export function assertNoNPlusOne<T>(
  fn: () => T | Promise<T>,
  options: QueryBudgetOptions & { readonly threshold?: number } = {},
): Promise<T> {
  const { threshold, ...rest } = options;
  const nPlusOne = threshold === undefined ? rest.nPlusOne : { ...rest.nPlusOne, threshold };
  return queryBudget({ maxNPlusOne: 0 }, fn, {
    ...rest,
    name: rest.name ?? nestedName('assertNoNPlusOne'),
    ...(nPlusOne === undefined ? {} : { nPlusOne }),
  });
}
