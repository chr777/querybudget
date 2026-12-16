import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { loadConfig } from '../io/config.js';
import { flushCapture } from '../io/capture.js';
import { beginTestScope, endTestScope } from '../runtime/api.js';
import type { ActiveScope, ScopeOutcome } from '../runtime/scope.js';
import { configureRuntime, isCaptureEnabled } from '../runtime/state.js';

/** The test a hook runs for. `id` must be unique among concurrently running tests. */
export interface TestInfo {
  readonly id: string;
  readonly name: string;
  /** Absolute path of the test file, when the runner exposes it. */
  readonly file: string | null;
  /** Only in afterEach: the test's outcome, when the runner exposes it. */
  readonly outcome?: ScopeOutcome | null;
}

/** What a test runner integration supplies to the shared capture hooks. */
export interface TestRunnerAdapter {
  readonly runner: 'vitest' | 'jest';
  beforeEach(fn: (test: TestInfo) => unknown): void;
  afterEach(fn: (test: TestInfo) => unknown): void;
  afterAll(fn: () => unknown): void;
}

function relativeFile(file: string | null): string | null {
  if (file === null) return null;
  const rel = relative(process.cwd(), file);
  return (rel.startsWith('..') ? file : rel).split(sep).join('/');
}

/**
 * Register hooks that give every test its own scope and write one capture
 * file per test file. Inert unless capture is enabled (QUERYBUDGET_CAPTURE=1
 * or `capture.enabled` in the config). The config file is loaded once.
 */
export function installTestHooks(adapter: TestRunnerAdapter): void {
  const ready = loadConfig()
    .then(({ config }) => configureRuntime({ capture: config.capture, nPlusOne: config.nPlusOne }))
    .catch((error: unknown) => {
      console.error(`[querybudget] ${(error as Error).message}`);
    });

  const open = new Map<string, ActiveScope>();
  let file: string | null = null;

  adapter.beforeEach(async (test) => {
    await ready;
    if (!isCaptureEnabled()) return;
    file = relativeFile(test.file);
    open.set(test.id, beginTestScope({ name: test.name, file, kind: 'test' }));
  });

  adapter.afterEach((test) => {
    const scope = open.get(test.id);
    if (scope === undefined) return;
    open.delete(test.id);
    endTestScope(scope, test.outcome ?? null);
  });

  adapter.afterAll(() => {
    if (!isCaptureEnabled()) return;
    const id =
      file === null
        ? String(process.pid)
        : createHash('sha256').update(file).digest('hex').slice(0, 12);
    flushCapture({ fileName: `${adapter.runner}-${id}` });
  });
}
