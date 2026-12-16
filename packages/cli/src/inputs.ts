import { existsSync } from 'node:fs';
import {
  BaselineFileSchema,
  FINGERPRINT_VERSION,
  loadCaptures,
  loadConfig,
  PlansFileSchema,
  readJsonFile,
  ReportSchema,
  type BaselineFile,
  type CaptureFile,
  type Config,
  type PlansFile,
  type Report,
} from '@querybudget/core';
import { CliError, resolvePath, type CliContext } from './context.js';

export interface ProjectConfig {
  readonly config: Config;
  readonly path: string | null;
}

export async function projectConfig(
  ctx: CliContext,
  path: string | undefined,
): Promise<ProjectConfig> {
  return loadConfig({ cwd: ctx.cwd, ...(path === undefined ? {} : { path }) });
}

/** Captures from a file or directory (default: the configured capture directory). */
export function captureSet(
  ctx: CliContext,
  config: Config,
  path: string | undefined,
): { files: string[]; captures: CaptureFile[] } {
  const target = resolvePath(ctx, path ?? config.capture.directory);
  if (!existsSync(target)) {
    throw new CliError(`No captures at ${target}.`, [
      'Run your tests through `querybudget capture -- <test command>` (or set QUERYBUDGET_CAPTURE=1) first.',
    ]);
  }
  const set = loadCaptures(target);
  if (set.files.length === 0) {
    throw new CliError(`No capture files in ${target}.`, [
      'Is the instrumentation installed? Node: instrumentPg(pg) plus the vitest/jest setup file; Python: the pytest plugin with --querybudget.',
    ]);
  }
  return set;
}

export function readPlans(ctx: CliContext, path: string): PlansFile {
  return readJsonFile(resolvePath(ctx, path), PlansFileSchema, 'plans file');
}

export function readReport(ctx: CliContext, path: string): Report {
  return readJsonFile(resolvePath(ctx, path), ReportSchema, 'report');
}

export function readBaseline(ctx: CliContext, path: string): BaselineFile {
  const resolved = resolvePath(ctx, path);
  const baseline = readJsonFile(resolved, BaselineFileSchema, 'baseline');
  if (baseline.fingerprintVersion !== FINGERPRINT_VERSION) {
    throw new CliError(
      `The baseline ${resolved} uses fingerprint version ${baseline.fingerprintVersion}; this QueryBudget uses ${FINGERPRINT_VERSION}.`,
      ['Regenerate it with `querybudget baseline` on the target branch.'],
    );
  }
  return baseline;
}

/**
 * An explicit path must exist; the default path is used only when present.
 * `false` (from --no-<option>) disables the input.
 */
export function optionalInput<T>(
  ctx: CliContext,
  explicit: string | false | undefined,
  fallback: string | null,
  read: (ctx: CliContext, path: string) => T,
): T | null {
  if (explicit === false) return null;
  if (explicit !== undefined) return read(ctx, explicit);
  if (fallback === null || !existsSync(resolvePath(ctx, fallback))) return null;
  return read(ctx, fallback);
}
