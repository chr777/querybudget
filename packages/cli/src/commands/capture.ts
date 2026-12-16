import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { constants } from 'node:os';
import { loadCaptures } from '@querybudget/core';
import { CliError, println, resolvePath, type CliContext } from '../context.js';
import { projectConfig } from '../inputs.js';

export interface CaptureOptions {
  readonly config?: string;
  readonly dir?: string;
  /** Keep capture files from earlier runs instead of starting clean. */
  readonly append?: boolean;
}

function exitCodeOf(code: number | null, signal: NodeJS.Signals | null): number {
  if (code !== null) return code;
  const number =
    signal === null ? undefined : (constants.signals as Record<string, number>)[signal];
  return 128 + (number ?? 1);
}

/**
 * Run a command (usually the test suite) with capture enabled. The child
 * inherits stdio; QueryBudget only adds environment variables. Exits with
 * the command's exit code so CI still fails on failing tests.
 */
export async function captureCommand(
  ctx: CliContext,
  command: readonly string[],
  options: CaptureOptions,
): Promise<number> {
  const [program, ...args] = command;
  if (program === undefined)
    throw new CliError('Missing command. Usage: querybudget capture -- <command> [args...]');
  const { config } = await projectConfig(ctx, options.config);
  const directory = resolvePath(ctx, options.dir ?? config.capture.directory);
  const captures = join(directory, 'captures');
  if (options.append !== true && existsSync(captures))
    rmSync(captures, { recursive: true, force: true });

  const runId = randomUUID();
  const env = {
    ...ctx.env,
    QUERYBUDGET_CAPTURE: '1',
    QUERYBUDGET_DIR: directory,
    QUERYBUDGET_RUN_ID: runId,
  };
  println(ctx.stderr, `querybudget: capturing queries from \`${command.join(' ')}\``);

  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn(program, args, {
      cwd: ctx.cwd,
      env,
      stdio: 'inherit',
      // npm, pnpm, npx and friends are .cmd shims on Windows.
      shell: process.platform === 'win32',
    });
    const forward = (signal: NodeJS.Signals) => () => child.kill(signal);
    const onInt = forward('SIGINT');
    const onTerm = forward('SIGTERM');
    process.on('SIGINT', onInt);
    process.on('SIGTERM', onTerm);
    child.on('error', (error: NodeJS.ErrnoException) => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      reject(
        error.code === 'ENOENT'
          ? new CliError(`Command not found: ${program}`)
          : new CliError(`Could not start ${program}: ${error.message}`),
      );
    });
    child.on('close', (exitCode, signal) => {
      process.off('SIGINT', onInt);
      process.off('SIGTERM', onTerm);
      resolve(exitCodeOf(exitCode, signal));
    });
  });

  const set = existsSync(captures) ? loadCaptures(captures) : { files: [], captures: [] };
  const ours = set.captures.filter((c) => c.runId === runId);
  const scopes = ours.reduce((n, c) => n + c.scopes.length, 0);
  const queries = ours.reduce((n, c) => n + c.queries.length, 0);
  if (ours.length === 0) {
    println(
      ctx.stderr,
      `querybudget: no queries were captured. Check that the instrumentation is installed:`,
    );
    println(
      ctx.stderr,
      `  Node: instrumentPg(pg) and the @querybudget/vitest or @querybudget/jest setup file`,
    );
    println(
      ctx.stderr,
      `  Python: pip install querybudget, then run pytest (the plugin reads QUERYBUDGET_CAPTURE)`,
    );
  } else {
    println(
      ctx.stderr,
      `querybudget: captured ${queries} queries in ${scopes} scopes (${ours.length} files) → ${captures}`,
    );
  }
  return code;
}
