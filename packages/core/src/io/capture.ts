import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ZodType } from 'zod';
import {
  CAPTURE_FORMAT,
  CAPTURE_VERSION,
  type CaptureFile,
  CaptureFileSchema,
  type QueryRecord,
  type ScopeRecord,
  type Statement,
} from '../model/capture.js';
import { statementOf } from '../analysis/trace.js';
import type { ActiveScope } from '../runtime/scope.js';
import { getState } from '../runtime/state.js';
import { FINGERPRINT_VERSION } from '../sql/analyze.js';
import { VERSION } from '../version.js';
import { formatIssues, QueryBudgetFileError } from './errors.js';
import { stableStringify, writeFileAtomic } from './json.js';

/** Refuse to parse files larger than this; capture files are typically a few MB. */
const MAX_FILE_BYTES = 256 * 1024 * 1024;

/** Build a capture document from root scopes (descendants included). */
export function buildCapture(roots: readonly ActiveScope[]): CaptureFile {
  const state = getState();
  const scopes: ScopeRecord[] = [];
  const queries: QueryRecord[] = [];
  const statements: Record<string, Statement> = {};
  for (const root of roots) {
    for (const scope of root.descendants()) {
      scopes.push(scope.toRecord());
      for (const q of scope.queries) {
        const fp = q.analysis.fingerprint;
        statements[fp] ??= statementOf(q);
        const record: QueryRecord = {
          seq: q.seq,
          scope: q.scopeId,
          fingerprint: fp,
          startMs: q.startMs,
          durationMs: q.durationMs,
          rows: q.rows,
          params: q.params as QueryRecord['params'],
          error: q.error,
          source: q.source,
          connection: q.connection,
          integration: q.integration,
        };
        if (q.analysis.directives.length > 0) record.directives = [...q.analysis.directives];
        if (q.rawSql !== undefined) record.rawSql = q.rawSql;
        queries.push(record);
      }
    }
  }
  queries.sort((a, b) => a.seq - b.seq);
  return {
    format: CAPTURE_FORMAT,
    version: CAPTURE_VERSION,
    runId: state.runId,
    createdAt: new Date().toISOString(),
    tool: {
      name: '@querybudget/core',
      version: VERSION,
      language: 'node',
      runtime: `node ${process.version}`,
    },
    settings: {
      sql: state.settings.sql,
      params: state.settings.params,
      fingerprintVersion: FINGERPRINT_VERSION,
    },
    scopes,
    statements,
    queries,
  };
}

export function serializeCapture(capture: CaptureFile): string {
  return stableStringify(capture, 0);
}

export interface FlushOptions {
  /** File name inside `<directory>/captures/`. Default: `node-<process tag>-<n>.json`. */
  fileName?: string;
  directory?: string;
}

let flushCounter = 0;

/**
 * Write every finished root scope to a capture file and release it from
 * memory. Returns the file path, or null when there was nothing to write.
 */
export function flushCapture(options: FlushOptions = {}): string | null {
  const state = getState();
  if (state.finished.length === 0) return null;
  const roots = state.finished.splice(0, state.finished.length);
  const capture = buildCapture(roots);
  const dir = resolve(options.directory ?? state.settings.directory, 'captures');
  const name = options.fileName ?? `node-${state.processTag}-${++flushCounter}.json`;
  const path = join(dir, name.endsWith('.json') ? name : `${name}.json`);
  writeFileAtomic(path, serializeCapture(capture));
  return path;
}

/** Read and validate any QueryBudget JSON document. */
export function readJsonFile<T>(path: string, schema: ZodType<T>, what: string): T {
  if (!existsSync(path)) throw new QueryBudgetFileError(path, `${what} not found`);
  const size = statSync(path).size;
  if (size > MAX_FILE_BYTES)
    throw new QueryBudgetFileError(path, `${what} is larger than ${MAX_FILE_BYTES} bytes`);
  let json: unknown;
  try {
    json = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    throw new QueryBudgetFileError(path, `${what} is not valid JSON`);
  }
  const parsed = schema.safeParse(json);
  if (!parsed.success)
    throw new QueryBudgetFileError(path, `Invalid ${what}`, formatIssues(parsed.error));
  return parsed.data;
}

export function readCapture(path: string): CaptureFile {
  const capture = readJsonFile(path, CaptureFileSchema, 'capture file');
  const issues: string[] = [];
  for (const q of capture.queries) {
    if (capture.statements[q.fingerprint] === undefined)
      issues.push(`queries[seq=${q.seq}]: unknown fingerprint ${q.fingerprint}`);
  }
  const ids = new Set(capture.scopes.map((s) => s.id));
  for (const q of capture.queries)
    if (!ids.has(q.scope)) issues.push(`queries[seq=${q.seq}]: unknown scope ${q.scope}`);
  if (issues.length > 0) throw new QueryBudgetFileError(path, 'Inconsistent capture file', issues);
  return capture;
}

/**
 * Load capture files from a file path, or from a directory: `<dir>/captures/*.json`
 * when that folder exists, otherwise `<dir>/*.json` capture files.
 */
export function loadCaptures(pathOrDir: string): { files: string[]; captures: CaptureFile[] } {
  const target = resolve(pathOrDir);
  if (!existsSync(target)) throw new QueryBudgetFileError(target, 'Capture path not found');
  if (statSync(target).isFile()) return { files: [target], captures: [readCapture(target)] };
  const sub = join(target, 'captures');
  const dir = existsSync(sub) && statSync(sub).isDirectory() ? sub : target;
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .sort()
    .map((f) => join(dir, f))
    .filter((f) => {
      if (dir !== target) return true;
      try {
        return (
          (JSON.parse(readFileSync(f, 'utf8')) as { format?: unknown }).format === CAPTURE_FORMAT
        );
      } catch {
        return false;
      }
    });
  return { files, captures: files.map(readCapture) };
}
