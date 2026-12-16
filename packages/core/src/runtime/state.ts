import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  type CaptureConfig,
  CaptureConfigSchema,
  type NPlusOneConfig,
  NPlusOneConfigSchema,
} from '../model/config.js';
import { SqlAnalysisCache } from '../sql/analyze.js';
import type { ActiveScope } from './scope.js';

export interface ScopeStore {
  readonly scope: ActiveScope | null;
  /** Queries issued while true are not recorded (see `ignoreQueries`). */
  readonly ignored: boolean;
  /**
   * Stack snapshot taken where the application issued the call, for drivers
   * that run the actual query later from an internal callback (connection
   * pools). Formatted lazily, only when a call site is needed.
   */
  readonly hint?: { readonly stack?: string };
}

export interface RuntimeState {
  readonly als: AsyncLocalStorage<ScopeStore>;
  /** Test scopes opened by a test-runner integration (not tied to an async context). */
  readonly ambient: ActiveScope[];
  /** Root scopes that ended and are waiting to be written to a capture file. */
  readonly finished: ActiveScope[];
  readonly sqlCache: SqlAnalysisCache;
  readonly valueKey: Uint8Array;
  readonly processTag: string;
  settings: CaptureConfig;
  /** N+1 settings used by inline budgets and matchers (from the config file when loaded). */
  nPlusOne: NPlusOneConfig;
  captureEnabled: boolean;
  runId: string;
  seq: number;
  scopeCounter: number;
}

/**
 * The runtime lives on `globalThis` under a registry symbol so that every
 * copy of `@querybudget/core` loaded in a process (ESM + CJS builds, or
 * duplicate installs in a monorepo) shares one set of scopes. Without this,
 * a driver patched by one copy would record into scopes no one reads.
 */
const KEY = Symbol.for('querybudget.runtime.v1');

function envCapture(): boolean {
  const v = process.env.QUERYBUDGET_CAPTURE;
  return v === '1' || v === 'true';
}

function create(): RuntimeState {
  const settings = CaptureConfigSchema.parse({});
  if (process.env.QUERYBUDGET_DIR !== undefined && process.env.QUERYBUDGET_DIR !== '') {
    settings.directory = process.env.QUERYBUDGET_DIR;
  }
  return {
    als: new AsyncLocalStorage<ScopeStore>(),
    ambient: [],
    finished: [],
    sqlCache: new SqlAnalysisCache(5000),
    valueKey: randomBytes(32),
    processTag: randomBytes(4).toString('hex'),
    settings,
    nPlusOne: NPlusOneConfigSchema.parse({}),
    captureEnabled: envCapture(),
    runId: process.env.QUERYBUDGET_RUN_ID ?? randomUUID(),
    seq: 0,
    scopeCounter: 0,
  };
}

export function getState(): RuntimeState {
  const g = globalThis as unknown as Record<symbol, RuntimeState | undefined>;
  let state = g[KEY];
  if (state === undefined) {
    state = create();
    Object.defineProperty(g, KEY, { value: state, enumerable: false, configurable: true });
  }
  return state;
}

export interface RuntimeOptions {
  /** Capture settings (from `querybudget.config.*`). */
  capture?: Partial<CaptureConfig>;
  /** N+1 settings for inline budgets and matchers. */
  nPlusOne?: Partial<NPlusOneConfig>;
}

/**
 * Apply configuration to the runtime. Capture is enabled when the config
 * says so or when QUERYBUDGET_CAPTURE=1 is set (the environment wins).
 */
export function configureRuntime(options: RuntimeOptions): void {
  const state = getState();
  const merged = CaptureConfigSchema.parse({ ...state.settings, ...options.capture });
  if (process.env.QUERYBUDGET_DIR !== undefined && process.env.QUERYBUDGET_DIR !== '') {
    merged.directory = process.env.QUERYBUDGET_DIR;
  }
  state.settings = merged;
  state.captureEnabled = envCapture() || merged.enabled;
  if (options.nPlusOne !== undefined)
    state.nPlusOne = NPlusOneConfigSchema.parse({ ...state.nPlusOne, ...options.nPlusOne });
}

export function isCaptureEnabled(): boolean {
  return getState().captureEnabled;
}

/** Test helper: forget all scopes and restore defaults. */
export function resetRuntime(): void {
  const state = getState();
  state.ambient.length = 0;
  state.finished.length = 0;
  state.sqlCache.clear();
  state.settings = CaptureConfigSchema.parse({});
  state.nPlusOne = NPlusOneConfigSchema.parse({});
  state.captureEnabled = envCapture();
}
