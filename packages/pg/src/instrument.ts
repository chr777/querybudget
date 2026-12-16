import { AsyncResource } from 'node:async_hooks';
import {
  beginQuery,
  endQuery,
  registerInternalPackage,
  withCallSiteHint,
  type QueryHandle,
} from '@querybudget/core';

registerInternalPackage(import.meta.url);

type Callback = (err: Error | null, res: unknown) => void;
type QueryFn = (
  this: PgClientLike,
  config: unknown,
  values?: unknown,
  callback?: unknown,
) => unknown;

/** The subset of `pg.Client` used by the instrumentation. */
export interface PgClientLike {
  database?: string;
  query: QueryFn;
}

interface ClientClass {
  prototype: PgClientLike;
}

type PoolMethod = (this: unknown, ...args: unknown[]) => unknown;

/** The subset of `pg.Pool` patched for context propagation. */
interface PoolPrototype {
  connect: PoolMethod;
  query: PoolMethod;
}

interface PoolClass {
  prototype: PoolPrototype;
}

export interface InstrumentOptions {
  /**
   * Instrumentation is a no-op when NODE_ENV=production unless this is set.
   * Recording is cheap, but QueryBudget is designed for tests and CI.
   */
  readonly allowInProduction?: boolean;
}

export interface Instrumentation {
  /** False when instrumentation was skipped (production guard) or already installed. */
  readonly active: boolean;
  /** Restore the original `query` method. Safe to call more than once. */
  uninstall(): void;
}

const ORIGINAL = Symbol.for('querybudget.pg.original');
const NOOP: Instrumentation = { active: false, uninstall: () => undefined };

const connectionIds = new WeakMap<object, string>();
let nextConnection = 0;

function connectionOf(client: PgClientLike): { id: string; database: string | null } {
  let id = connectionIds.get(client);
  if (id === undefined) connectionIds.set(client, (id = `pg-${++nextConnection}`));
  return { id, database: typeof client.database === 'string' ? client.database : null };
}

function rowsOf(res: unknown): number | null {
  const one = (r: unknown): number | null => {
    if (r === null || typeof r !== 'object') return null;
    const { rowCount, rows } = r as { rowCount?: unknown; rows?: unknown };
    if (typeof rowCount === 'number') return rowCount;
    return Array.isArray(rows) ? rows.length : null;
  };
  if (Array.isArray(res)) {
    const counts = res.map(one).filter((n): n is number => n !== null);
    return counts.length === 0 ? null : counts.reduce((a, b) => a + b, 0);
  }
  return one(res);
}

function sqlOf(config: unknown): string | null {
  if (typeof config === 'string') return config;
  if (config !== null && typeof config === 'object') {
    const text = (config as { text?: unknown }).text;
    if (typeof text === 'string') return text;
  }
  return null;
}

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    v !== null && typeof v === 'object' && typeof (v as { then?: unknown }).then === 'function'
  );
}

function wrapQuery(original: QueryFn): QueryFn {
  const wrapped: QueryFn = function query(
    this: PgClientLike,
    config: unknown,
    values?: unknown,
    callback?: unknown,
  ) {
    const sql = sqlOf(config);
    // Fast path: no active scope → zero bookkeeping beyond one AsyncLocalStorage lookup.
    const handle: QueryHandle | null = sql === null ? null : beginQuery(sql);
    if (handle === null) return original.call(this, config, values, callback);

    const params = Array.isArray(values) ? values : (config as { values?: unknown } | null)?.values;
    const connection = connectionOf(this);
    let recorded = false;
    const done = (err: unknown, res: unknown): void => {
      if (recorded) return;
      recorded = true;
      endQuery(handle, {
        integration: 'pg',
        params,
        rows: err === null ? rowsOf(res) : null,
        error: err,
        connection,
      });
    };
    const withDone =
      (cb: Callback): Callback =>
      (err, res) => {
        done(err, res);
        cb(err, res);
      };

    const cfg = config as { submit?: unknown; callback?: unknown; once?: unknown } | null;
    // Submittables (pg-cursor, pg-query-stream): record when the stream ends.
    if (cfg !== null && typeof cfg === 'object' && typeof cfg.submit === 'function') {
      if (typeof cfg.once === 'function') {
        const emitter = cfg as { once: (event: string, fn: (arg?: unknown) => void) => void };
        // pg.Query passes its result to 'end'; cursors and streams pass nothing (rows unknown).
        emitter.once('end', (res) => done(null, res ?? null));
        emitter.once('error', (e) => done(e, null));
      } else {
        done(null, null);
      }
      return original.call(this, config, values, callback);
    }
    if (typeof values === 'function')
      return original.call(this, config, withDone(values as Callback));
    if (typeof callback === 'function')
      return original.call(this, config, values, withDone(callback as Callback));
    if (cfg !== null && typeof cfg === 'object' && typeof cfg.callback === 'function') {
      return original.call(this, { ...cfg, callback: withDone(cfg.callback as Callback) }, values);
    }
    const result = original.call(this, config, values);
    if (isThenable(result)) {
      return (result as Promise<unknown>).then(
        (res) => {
          done(null, res);
          return res;
        },
        (err: unknown) => {
          done(err, null);
          throw err;
        },
      );
    }
    done(null, null);
    return result;
  };
  Object.defineProperty(wrapped, ORIGINAL, { value: original });
  return wrapped;
}

function guarded(options: InstrumentOptions): boolean {
  return process.env.NODE_ENV === 'production' && options.allowInProduction !== true;
}

function isPatched(fn: unknown): boolean {
  return (
    typeof fn === 'function' && (fn as unknown as Record<symbol, unknown>)[ORIGINAL] !== undefined
  );
}

function patchClient(proto: PgClientLike | undefined): () => void {
  if (proto === undefined || typeof proto.query !== 'function') {
    throw new TypeError('QueryBudget: expected a node-postgres Client (or the pg module / a Pool)');
  }
  if (isPatched(proto.query)) return () => undefined;
  const original = proto.query;
  const wrapped = wrapQuery(original);
  proto.query = wrapped;
  return () => {
    if (proto.query === wrapped) proto.query = original;
  };
}

/**
 * pg-pool queues callers when every connection is busy and later runs the
 * queued callback from whichever request released a connection, which loses
 * the caller's AsyncLocalStorage context (and therefore its scope). Binding
 * `connect` callbacks restores it; wrapping `query` keeps the caller's stack
 * so the reported call site is the application line, not pool internals.
 */
function patchPool(proto: PoolPrototype | undefined): () => void {
  if (proto === undefined || typeof proto.connect !== 'function' || isPatched(proto.connect))
    return () => undefined;
  const originalConnect = proto.connect;
  const originalQuery = proto.query;
  const connect: PoolMethod = function connect(this: unknown, ...args: unknown[]) {
    const [cb] = args;
    if (typeof cb === 'function') args[0] = AsyncResource.bind(cb as (...a: unknown[]) => unknown);
    return originalConnect.apply(this, args);
  };
  const query: PoolMethod = function query(this: unknown, ...args: unknown[]) {
    return withCallSiteHint(() => originalQuery.apply(this, args), sqlOf(args[0]) ?? undefined);
  };
  Object.defineProperty(connect, ORIGINAL, { value: originalConnect });
  Object.defineProperty(query, ORIGINAL, { value: originalQuery });
  proto.connect = connect;
  if (typeof originalQuery === 'function') proto.query = query;
  return () => {
    if (proto.connect === connect) proto.connect = originalConnect;
    if (proto.query === query) proto.query = originalQuery;
  };
}

function install(
  client: PgClientLike | undefined,
  pool: PoolPrototype | undefined,
  options: InstrumentOptions,
): Instrumentation {
  if (guarded(options)) return NOOP;
  if (client !== undefined && isPatched(client.query)) return NOOP;
  const undoClient = patchClient(client);
  const undoPool = patchPool(pool);
  let installed = true;
  return {
    active: true,
    uninstall() {
      if (!installed) return;
      installed = false;
      undoClient();
      undoPool();
    },
  };
}

/**
 * Instrument every client created by a `pg` module (and therefore every Pool,
 * ORM or query builder using it). Pass the module your application imports,
 * so the patched copy is the one actually used:
 *
 * ```ts
 * import pg from 'pg';
 * instrumentPg(pg);
 * ```
 */
export function instrumentPg(
  pgModule: { Client: ClientClass; Pool?: PoolClass },
  options: InstrumentOptions = {},
): Instrumentation {
  return install(pgModule?.Client?.prototype, pgModule?.Pool?.prototype, options);
}

/**
 * Instrument an existing `pg.Pool` instance: its client class and its pool class
 * (useful when the `pg` module itself is not reachable, e.g. it is bundled inside an ORM).
 * pg-pool stores the client class on the instance as `pool.Client`; @types/pg does not declare it.
 */
export function instrumentPool(pool: object, options: InstrumentOptions = {}): Instrumentation {
  const clientClass = (pool as { Client?: ClientClass } | null)?.Client;
  return install(
    clientClass?.prototype,
    typeof pool === 'object' && pool !== null
      ? (Object.getPrototypeOf(pool) as PoolPrototype | undefined)
      : undefined,
    options,
  );
}

/** Instrument the class of an existing client instance. */
export function instrumentClient(
  client: PgClientLike,
  options: InstrumentOptions = {},
): Instrumentation {
  return install(Object.getPrototypeOf(client) as PgClientLike | undefined, undefined, options);
}
