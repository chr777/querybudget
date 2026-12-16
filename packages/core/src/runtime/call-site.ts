import { statSync } from 'node:fs';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SourceLocation } from '../model/capture.js';

const internalRoots = new Set<string>();
const internalFiles = new Set<string>();

const toPath = (pathOrUrl: string): string =>
  pathOrUrl.startsWith('file:') ? fileURLToPath(pathOrUrl) : pathOrUrl;
const asDir = (dir: string): string => (dir.endsWith(sep) || dir.endsWith('/') ? dir : dir + sep);

/**
 * Skip frames from this code when locating the application call site, e.g. a
 * database wrapper or a test helper. A file path or file:// URL skips that
 * file only; a directory skips everything below it.
 *
 * @example registerInternalPath(import.meta.url) // inside your db wrapper module
 */
export function registerInternalPath(pathOrUrl: string): void {
  const path = toPath(pathOrUrl);
  let isDir = path.endsWith(sep) || path.endsWith('/');
  if (!isDir) {
    try {
      isDir = statSync(path).isDirectory();
    } catch {
      isDir = false;
    }
  }
  if (isDir) internalRoots.add(asDir(path));
  else internalFiles.add(path);
}

/**
 * For QueryBudget's own packages and integrations: skip the whole package a
 * module belongs to, both its `src/` and its `dist/` folder (stack frames can
 * point at either when source maps are applied, e.g. in a monorepo).
 */
export function registerInternalPackage(moduleUrl: string): void {
  const path = toPath(moduleUrl);
  const m = /^(.*)[/\\](?:src|dist)(?:[/\\].*)?$/.exec(path);
  if (m === null) {
    internalRoots.add(asDir(path.replace(/[/\\][^/\\]*$/, '')));
    return;
  }
  const root = m[1] as string;
  internalRoots.add(`${root}${sep}src${sep}`);
  internalRoots.add(`${root}${sep}dist${sep}`);
}

registerInternalPackage(import.meta.url);

const FRAME = /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/;

function isInternal(file: string): boolean {
  if (
    file.startsWith('node:') ||
    file.includes(`${sep}node_modules${sep}`) ||
    file.startsWith('internal/')
  ) {
    return true;
  }
  if (internalFiles.has(file)) return true;
  for (const root of internalRoots) if (file.startsWith(root)) return true;
  return false;
}

/** Parse the first application frame from a V8 stack string. */
export function parseCallSite(stack: string, cwd = process.cwd()): SourceLocation | null {
  for (const line of stack.split('\n')) {
    const m = FRAME.exec(line);
    if (m === null) continue;
    let file = m[2] as string;
    if (file.startsWith('async ')) file = file.slice(6);
    if (file.startsWith('file://')) {
      try {
        file = fileURLToPath(file);
      } catch {
        continue;
      }
    }
    if (isInternal(file)) continue;
    const fn = m[1]?.replace(/^async /, '') ?? null;
    // Always relative to cwd (`../shared/db.ts` outside it): capture files and
    // baselines are committed, so they must not contain absolute paths.
    const rel = relative(cwd, file);
    return {
      file: isAbsolute(rel) ? basename(file) : rel.split(sep).join('/'),
      line: Number(m[3]),
      column: Number(m[4]),
      function: fn === null || fn === '<anonymous>' ? null : fn,
    };
  }
  return null;
}

/** Capture the current application call site. Costs a stack walk: call sparingly. */
export function captureCallSite(): SourceLocation | null {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 60;
  const holder: { stack?: string } = {};
  Error.captureStackTrace(holder, captureCallSite);
  Error.stackTraceLimit = limit;
  return holder.stack === undefined ? null : parseCallSite(holder.stack);
}
