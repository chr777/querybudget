import { ActiveScope, type ScopeInit, type ScopeOutcome } from './scope.js';
import { getState } from './state.js';

/** The scope queries are currently attributed to, or null. */
export function currentScope(): ActiveScope | null {
  const state = getState();
  const store = state.als.getStore();
  if (store !== undefined) {
    if (store.ignored) return null;
    if (store.scope !== null) return store.scope;
  }
  return state.ambient[state.ambient.length - 1] ?? null;
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Call `fn` and, if it returns a thenable, adopt it while still inside the
 * current async context. Lazy query builders (Drizzle, PrismaPromise, Knex)
 * only execute when `.then()` is called; adopting them here makes that call
 * happen inside the scope instead of after it was left.
 */
function adoptInContext<A, T>(fn: (arg: A) => T, arg: A): T {
  const result = fn(arg);
  return (isPromiseLike(result) ? Promise.resolve(result) : result) as T;
}

/**
 * Run `fn` inside a new scope. Every statement issued from `fn`'s async
 * context (including nested awaits, timers and promise chains) is attributed
 * to it, and concurrent scopes never see each other's queries.
 */
export function runInScope<T>(init: ScopeInit, fn: (scope: ActiveScope) => T): T {
  const state = getState();
  const scope = new ActiveScope(state, init, currentScope());
  let result: T;
  try {
    result = state.als.run({ scope, ignored: false }, adoptInContext, fn, scope);
  } catch (error) {
    scope.end('failed');
    throw error;
  }
  if (isPromiseLike(result)) {
    return Promise.resolve(result).then(
      (value) => {
        scope.end('passed');
        return value;
      },
      (error: unknown) => {
        scope.end('failed');
        throw error;
      },
    ) as T;
  }
  scope.end('passed');
  return result;
}

/**
 * Run `fn` inside a new scope that stays open after `fn` returns; the
 * caller must call `scope.end()`. Used for request scopes that end when the
 * response finishes rather than when the handler returns.
 */
export function runInOpenScope(init: ScopeInit, fn: (scope: ActiveScope) => void): ActiveScope {
  const state = getState();
  const scope = new ActiveScope(state, init, currentScope());
  state.als.run({ scope, ignored: false }, fn, scope);
  return scope;
}

export interface Tracked<T> {
  readonly result: T;
  readonly scope: ActiveScope;
}

/** Run `fn` in a new scope and return its result together with the finished scope. */
export async function trackQueries<T>(
  fn: () => T | Promise<T>,
  init: Partial<ScopeInit> = {},
): Promise<Tracked<T>> {
  let captured: ActiveScope | undefined;
  const result = await runInScope(
    { name: init.name ?? 'trackQueries', kind: init.kind ?? 'custom', ...init },
    (s) => {
      captured = s;
      return fn();
    },
  );
  return { result, scope: captured as ActiveScope };
}

/**
 * Run `fn` with a call-site snapshot of the current stack. Driver
 * integrations wrap entry points that defer the real query (e.g. a pool
 * queueing for a free connection) so the application frame is not lost.
 * Free when no scope is active. Pass the statement's SQL when known: with
 * `stackTraces: 'repeated'` (the default) the stack walk is then skipped for
 * executions whose call site is not kept (all but the 2nd and 3rd).
 */
export function withCallSiteHint<T>(fn: () => T, sql?: string): T {
  const scope = currentScope();
  if (scope === null) return fn();
  const state = getState();
  const mode = state.settings.stackTraces;
  if (mode === 'never') return fn();
  if (mode === 'repeated' && sql !== undefined) {
    const execution = scope.peekRepeat(state.sqlCache.get(sql).fingerprint) + 1;
    if (execution < 2 || execution > 3) return fn();
  }
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const hint = new Error('querybudget call site');
  Error.stackTraceLimit = limit;
  const store = state.als.getStore();
  return state.als.run({ scope: store?.scope ?? null, ignored: false, hint }, fn);
}

/** Run `fn` without recording its queries (e.g. seeding inside a measured test). */
export function ignoreQueries<T>(fn: () => T): T {
  const state = getState();
  const scope = state.als.getStore()?.scope ?? null;
  return state.als.run({ scope, ignored: true }, adoptInContext, fn, undefined);
}

/**
 * Open a test scope that is not bound to an async context. Test-runner
 * integrations call this from `beforeEach` because hooks and test bodies do
 * not share an AsyncLocalStorage context. Overlapping test scopes (concurrent
 * tests in one worker) are flagged `concurrent`.
 */
export function beginTestScope(init: ScopeInit): ActiveScope {
  const state = getState();
  const scope = new ActiveScope(state, { kind: 'test', ...init }, null);
  if (state.ambient.length > 0) {
    scope.concurrent = true;
    for (const other of state.ambient) other.concurrent = true;
  }
  state.ambient.push(scope);
  return scope;
}

export function endTestScope(scope: ActiveScope, outcome: ScopeOutcome | null = null): void {
  const state = getState();
  const index = state.ambient.indexOf(scope);
  if (index !== -1) state.ambient.splice(index, 1);
  scope.end(outcome);
}
