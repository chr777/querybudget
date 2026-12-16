import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCapture,
  recordQuery,
  resetRuntime,
  serializeCapture,
  trackQueries,
  writeFileAtomic,
} from '@querybudget/core';
import { run, type CliContext } from '../src/index.js';

export interface Captured {
  code: number;
  stdout: string;
  stderr: string;
}

export function tempDir(prefix = 'qb-cli-'): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export async function cli(
  args: string[],
  options: { cwd: string; env?: Record<string, string | undefined> },
): Promise<Captured> {
  let stdout = '';
  let stderr = '';
  const ctx: CliContext = {
    cwd: options.cwd,
    env: { NO_COLOR: '1', ...options.env },
    stdout: { write: (s: string) => (stdout += s) },
    stderr: { write: (s: string) => (stderr += s) },
  };
  const code = await run(args, ctx);
  return { code, stdout, stderr };
}

export const exec = (sql: string, params: unknown[] = [], rows = 1) =>
  recordQuery(sql, { integration: 'test', params, rows });

/** Write a capture with one test scope per entry to `<dir>/captures/<name>.json`. */
export async function writeCapture(
  dir: string,
  name: string,
  tests: Record<string, () => void>,
): Promise<string> {
  resetRuntime();
  const scopes = [];
  for (const [testName, body] of Object.entries(tests)) {
    const { scope } = await trackQueries(body, {
      name: testName,
      kind: 'test',
      file: 'test/app.test.ts',
    });
    scopes.push(scope);
  }
  const path = join(dir, 'captures', `${name}.json`);
  writeFileAtomic(path, serializeCapture(buildCapture(scopes)));
  resetRuntime();
  return path;
}

export const nPlusOne = () => {
  exec('SELECT * FROM posts LIMIT $1', [10], 10);
  for (let i = 0; i < 10; i++) exec('SELECT * FROM users WHERE id = $1', [i]);
};
export const batched = () => {
  exec('SELECT * FROM posts LIMIT $1', [10], 10);
  exec('SELECT * FROM users WHERE id = ANY($1)', [[1, 2, 3]], 3);
};
