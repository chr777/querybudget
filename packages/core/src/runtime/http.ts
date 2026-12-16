import { evaluateBudget } from '../analysis/budget.js';
import { detectNPlusOne } from '../analysis/nplusone.js';
import { traceFromScope } from '../analysis/trace.js';
import type { Budget } from '../model/budget.js';
import type { Finding } from '../model/findings.js';
import { runInOpenScope } from './api.js';
import { describeScope } from './budget.js';
import { getState } from './state.js';

/** Structural request/response types: works with Express, Connect and node:http. */
export interface RequestLike {
  method?: string;
  url?: string;
  originalUrl?: string;
  baseUrl?: string;
  route?: { path?: unknown };
}
export interface ResponseLike {
  once(event: 'finish' | 'close', listener: () => void): unknown;
}

export interface RequestScopeOptions {
  /** Budget enforced per request; violations are reported via `onViolation`. */
  readonly budget?: Budget;
  /** Custom scope name. Default: method + route pattern (or path with ids collapsed). */
  readonly name?: (req: RequestLike) => string;
  /** Called for N+1 findings and budget violations. Default: `console.warn`. */
  readonly onViolation?: (findings: readonly Finding[], message: string, req: RequestLike) => void;
}

const ID_SEGMENT =
  /\/(\d+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{24,})(?=\/|$)/gi;

/**
 * Default request scope name. Uses the matched route pattern when the
 * framework provides one; otherwise the path with numeric/UUID/hex segments
 * replaced by `:id`. Query strings are never included (they may hold tokens).
 */
export function requestName(req: RequestLike): string {
  const method = (req.method ?? 'GET').toUpperCase();
  const route =
    typeof req.route?.path === 'string' ? `${req.baseUrl ?? ''}${req.route.path}` : null;
  if (route !== null) return `${method} ${route}`;
  const path = (req.originalUrl ?? req.url ?? '/').split('?')[0] ?? '/';
  return `${method} ${path.replace(ID_SEGMENT, '/:id')}`;
}

/**
 * Connect/Express middleware that opens a request scope. Queries made while
 * handling the request are attributed to it; on finish the scope is checked
 * for N+1 patterns and against `budget`, and written to the capture when
 * capture is enabled.
 */
export function queryBudgetMiddleware(options: RequestScopeOptions = {}) {
  return function querybudget(
    req: RequestLike,
    res: ResponseLike,
    next: (err?: unknown) => void,
  ): void {
    runInOpenScope(
      { name: requestName(req), kind: 'request', budget: options.budget ?? null },
      (scope) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          scope.name = options.name?.(req) ?? requestName(req);
          scope.end();
          const trace = traceFromScope(scope);
          const patterns = detectNPlusOne(trace, getState().nPlusOne).filter(
            (f) => f.severity !== 'info',
          );
          const violations =
            options.budget === undefined
              ? []
              : evaluateBudget(trace, options.budget, { nPlusOne: patterns, origin: 'inline' });
          const findings = [...patterns, ...violations];
          if (findings.length === 0) return;
          const message = describeScope(trace, findings, `QueryBudget: ${scope.name}`);
          (options.onViolation ?? ((_f, m) => console.warn(m)))(findings, message, req);
        };
        res.once('finish', finish);
        res.once('close', finish);
        next();
      },
    );
  };
}
