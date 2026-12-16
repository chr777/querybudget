import { isAbsolute, resolve } from 'node:path';

export interface Output {
  write(chunk: string): unknown;
  readonly isTTY?: boolean;
}

/** Everything a command touches from the outside world, injectable for tests. */
export interface CliContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stdout: Output;
  readonly stderr: Output;
}

export const EXIT = {
  ok: 0,
  /** Analysis ran and found problems at or above `failOn`. */
  failed: 1,
  /** Bad usage, invalid input files or configuration, or an environment problem. */
  error: 2,
} as const;

/** Thrown for user-facing errors: printed without a stack trace, exit code 2. */
export class CliError extends Error {
  constructor(
    message: string,
    readonly details: readonly string[] = [],
  ) {
    super(message);
    this.name = 'CliError';
  }
}

export function resolvePath(ctx: CliContext, path: string): string {
  return isAbsolute(path) ? path : resolve(ctx.cwd, path);
}

export function println(out: Output, text = ''): void {
  out.write(text.endsWith('\n') ? text : `${text}\n`);
}
