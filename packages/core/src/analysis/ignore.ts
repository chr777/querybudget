import type { IgnoreRule } from '../model/config.js';
import type { ScopeRef } from '../model/findings.js';

const globCache = new Map<string, RegExp>();

/** Glob match: `*` matches any run of characters, `?` one character. Anchored, case-sensitive. */
export function globMatch(pattern: string, value: string): boolean {
  let re = globCache.get(pattern);
  if (re === undefined) {
    const source = pattern
      .split('')
      .map((c) => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&')))
      .join('')
      .replace(/(\.\*)+/g, '.*');
    re = new RegExp(`^${source}$`, 's');
    globCache.set(pattern, re);
  }
  return re.test(value);
}

/** True when a scope matches a glob by name, by "file > name", or by file. */
export function scopeMatches(pattern: string, scope: Pick<ScopeRef, 'name' | 'file'>): boolean {
  if (globMatch(pattern, scope.name)) return true;
  if (scope.file === null) return false;
  return globMatch(pattern, `${scope.file} > ${scope.name}`) || globMatch(pattern, scope.file);
}

const regexCache = new Map<string, RegExp | null>();

/** `/regex/flags` patterns are regular expressions; anything else is a case-insensitive substring. */
export function sqlPatternMatches(pattern: string, sql: string): boolean {
  const m = /^\/(.+)\/([a-z]*)$/s.exec(pattern);
  if (m === null) return sql.toLowerCase().includes(pattern.toLowerCase());
  let re = regexCache.get(pattern);
  if (re === undefined) {
    try {
      re = new RegExp(m[1] as string, m[2]);
    } catch {
      re = null;
    }
    regexCache.set(pattern, re);
  }
  return re !== null && re.test(sql);
}

export interface IgnoreSubject {
  readonly fingerprint: string;
  readonly sql: string;
  readonly scope: Pick<ScopeRef, 'name' | 'file'> | null;
}

/** A rule matches when every field it specifies matches. */
export function isIgnored(rule: IgnoreRule, subject: IgnoreSubject): boolean {
  if (rule.fingerprint !== undefined && rule.fingerprint !== subject.fingerprint) return false;
  if (rule.pattern !== undefined && !sqlPatternMatches(rule.pattern, subject.sql)) return false;
  if (
    rule.scope !== undefined &&
    (subject.scope === null || !scopeMatches(rule.scope, subject.scope))
  )
    return false;
  return true;
}
