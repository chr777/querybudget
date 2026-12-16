import { createHmac, type Hmac } from 'node:crypto';
import type { ParamType } from '../model/capture.js';

export function paramType(value: unknown): ParamType {
  if (value === null || value === undefined) return 'null';
  switch (typeof value) {
    case 'string':
      return 'string';
    case 'number':
      return 'number';
    case 'bigint':
      return 'bigint';
    case 'boolean':
      return 'boolean';
    case 'object':
      if (value instanceof Date) return 'date';
      if (value instanceof Uint8Array) return 'buffer';
      if (Array.isArray(value)) return 'array';
      return 'object';
    default:
      return 'other';
  }
}

const MAX_DEPTH = 6;

function feed(h: Hmac, value: unknown, depth: number): void {
  if (depth > MAX_DEPTH) {
    h.update('…');
    return;
  }
  if (value === null || value === undefined) {
    h.update('n;');
    return;
  }
  switch (typeof value) {
    case 'string':
      h.update(`s${value.length}:`);
      h.update(value);
      return;
    case 'number':
    case 'bigint':
    case 'boolean':
      h.update(`${typeof value}:${String(value)};`);
      return;
    case 'object': {
      if (value instanceof Date) {
        h.update(`t${value.getTime()};`);
        return;
      }
      if (value instanceof Uint8Array) {
        h.update(`b${value.byteLength}:`);
        h.update(value);
        return;
      }
      if (Array.isArray(value)) {
        h.update('[');
        for (const item of value) feed(h, item, depth + 1);
        h.update(']');
        return;
      }
      h.update('{');
      const record = value as Record<string, unknown>;
      for (const key of Object.keys(record).sort()) {
        h.update(`${key.length}:${key}=`);
        feed(h, record[key], depth + 1);
      }
      h.update('}');
      return;
    }
    default:
      // Functions and symbols: never stringify (a function's source could hold anything).
      h.update(`o${typeof value};`);
  }
}

/**
 * Keyed, non-reversible digest of bound values and inline literals. The key
 * is random per process and never persisted, so digests cannot be reversed
 * by dictionary attack or correlated across runs; they only answer "were
 * these two executions given the same values?".
 */
export function hashValues(
  key: Uint8Array,
  params: readonly unknown[],
  literals: readonly string[],
): string {
  const h = createHmac('sha256', key);
  for (const p of params) feed(h, p, 0);
  h.update('\u001e');
  for (const l of literals) {
    h.update(l);
    h.update('\u001f');
  }
  return h.digest('hex').slice(0, 16);
}

/** Normalise driver parameter shapes (array or named object) to a list. */
export function paramList(params: unknown): readonly unknown[] {
  if (params === null || params === undefined) return [];
  if (Array.isArray(params)) return params;
  if (typeof params === 'object') {
    const record = params as Record<string, unknown>;
    return Object.keys(record)
      .sort()
      .map((k) => record[k]);
  }
  return [params];
}

const QUOTED = /("([^"\\]|\\.)*"|'([^'\\]|''|\\.)*')/g;
const KEY_DETAIL = /\(([^()]*)\)=\(([^()]*)\)/g;

/**
 * Remove values from a PostgreSQL error message: quoted strings and the
 * `Key (col)=(value)` detail format are replaced with placeholders.
 */
export function sanitizeErrorMessage(message: string): string {
  return message.replace(KEY_DETAIL, '($1)=(?)').replace(QUOTED, '?').slice(0, 300);
}
