import type { Token } from './lexer.js';

export const SQL_COMMANDS = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
  'TRANSACTION',
  'UTILITY',
  'DDL',
  'COPY',
  'EXPLAIN',
  'CALL',
  'OTHER',
] as const;

export type SqlCommand = (typeof SQL_COMMANDS)[number];

const COMMAND_BY_WORD: Readonly<Record<string, SqlCommand>> = {
  select: 'SELECT',
  values: 'SELECT',
  table: 'SELECT',
  insert: 'INSERT',
  update: 'UPDATE',
  delete: 'DELETE',
  merge: 'MERGE',
  begin: 'TRANSACTION',
  start: 'TRANSACTION',
  commit: 'TRANSACTION',
  end: 'TRANSACTION',
  rollback: 'TRANSACTION',
  abort: 'TRANSACTION',
  savepoint: 'TRANSACTION',
  release: 'TRANSACTION',
  set: 'UTILITY',
  reset: 'UTILITY',
  show: 'UTILITY',
  discard: 'UTILITY',
  deallocate: 'UTILITY',
  listen: 'UTILITY',
  unlisten: 'UTILITY',
  notify: 'UTILITY',
  load: 'UTILITY',
  lock: 'UTILITY',
  prepare: 'UTILITY',
  execute: 'UTILITY',
  create: 'DDL',
  alter: 'DDL',
  drop: 'DDL',
  truncate: 'DDL',
  comment: 'DDL',
  grant: 'DDL',
  revoke: 'DDL',
  reindex: 'DDL',
  cluster: 'DDL',
  vacuum: 'DDL',
  analyze: 'DDL',
  refresh: 'DDL',
  security: 'DDL',
  import: 'DDL',
  copy: 'COPY',
  explain: 'EXPLAIN',
  call: 'CALL',
  do: 'CALL',
};

/** Commands that read or write table data: the ones N+1 detection and plans care about. */
export const DATA_COMMANDS: ReadonlySet<SqlCommand> = new Set([
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
]);
export const WRITE_COMMANDS: ReadonlySet<SqlCommand> = new Set([
  'INSERT',
  'UPDATE',
  'DELETE',
  'MERGE',
]);

/** Functions whose argument syntax uses FROM: extract(year FROM ts), substring(s FROM 2). */
const FROM_FUNCTIONS = new Set(['extract', 'substring', 'trim', 'overlay', 'position']);
const PSEUDO_RELATIONS = new Set(['stdin', 'stdout']);

/** Words that terminate a table reference (and therefore are never aliases). */
const CLAUSE_WORDS = new Set([
  'where',
  'join',
  'inner',
  'left',
  'right',
  'full',
  'cross',
  'natural',
  'on',
  'using',
  'group',
  'order',
  'limit',
  'offset',
  'union',
  'except',
  'intersect',
  'window',
  'having',
  'for',
  'returning',
  'set',
  'values',
  'fetch',
  'select',
  'default',
  'when',
  'then',
  'outer',
  'lateral',
  'tablesample',
  'do',
  'overriding',
  'with',
  'as',
]);

export interface Classification {
  readonly command: SqlCommand;
  readonly tables: string[];
  readonly writeTables: string[];
  readonly statementCount: number;
}

function lower(tok: Token | undefined): string {
  return tok?.kind === 'word' ? tok.text.toLowerCase() : '';
}

function relationPart(tok: Token): string {
  if (tok.kind === 'quoted') return tok.text.slice(1, -1).replaceAll('""', '"');
  return tok.text.toLowerCase();
}

function isNameToken(tok: Token | undefined): tok is Token {
  return tok !== undefined && (tok.kind === 'word' || tok.kind === 'quoted');
}

/** Index of the matching `)` for the `(` at `open`, or tokens.length. */
function skipParens(tokens: readonly Token[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    const t = tokens[i]?.text;
    if (t === '(') depth++;
    else if (t === ')' && --depth === 0) return i;
  }
  return tokens.length;
}

interface RelationRef {
  readonly name: string;
  /** Index of the first token after the reference (and its alias). */
  readonly next: number;
}

/**
 * Read `[ONLY] name[.name...] [[AS] alias]` at `at`. Returns null for
 * subqueries and set-returning functions. `columnList` allows a following
 * `(` (INSERT INTO t (a, b)).
 */
function readRelation(
  tokens: readonly Token[],
  at: number,
  columnList = false,
): RelationRef | null {
  let i = at;
  while (lower(tokens[i]) === 'only' || lower(tokens[i]) === 'lateral') i++;
  const first = tokens[i];
  if (!isNameToken(first)) return null;
  if (first.kind === 'word' && CLAUSE_WORDS.has(first.text.toLowerCase())) return null;
  const parts = [relationPart(first)];
  i++;
  while (tokens[i]?.text === '.' && isNameToken(tokens[i + 1])) {
    parts.push(relationPart(tokens[i + 1] as Token));
    i += 2;
  }
  if (tokens[i]?.text === '(' && !columnList) return null; // function call, e.g. FROM generate_series(...)
  if (lower(tokens[i]) === 'as') i += 2;
  else if (
    isNameToken(tokens[i]) &&
    !CLAUSE_WORDS.has(lower(tokens[i])) &&
    tokens[i]?.kind !== 'quoted'
  )
    i++;
  else if (tokens[i]?.kind === 'quoted') i++;
  if (tokens[i]?.text === '(' && lower(tokens[i - 2]) === 'as') i = skipParens(tokens, i) + 1; // alias column list
  return { name: parts.join('.'), next: i };
}

/** Skip a FROM item that is not a plain relation (subquery or function call) and its alias. */
function skipNonRelation(tokens: readonly Token[], at: number): number {
  let i = at;
  while (lower(tokens[i]) === 'only' || lower(tokens[i]) === 'lateral') i++;
  if (tokens[i]?.text !== '(') {
    if (!isNameToken(tokens[i])) return -1;
    i++;
    while (tokens[i]?.text === '.' && isNameToken(tokens[i + 1])) i += 2;
    if (tokens[i]?.text !== '(') return -1;
  }
  i = skipParens(tokens, i) + 1;
  if (lower(tokens[i]) === 'with' && lower(tokens[i + 1]) === 'ordinality') i += 2;
  if (lower(tokens[i]) === 'as') i++;
  if (isNameToken(tokens[i]) && !CLAUSE_WORDS.has(lower(tokens[i]))) i++;
  if (tokens[i]?.text === '(') i = skipParens(tokens, i) + 1;
  return i;
}

/** Names defined by a leading WITH clause, so they are not reported as tables. */
function cteNames(tokens: readonly Token[]): Set<string> {
  const names = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    if (lower(tokens[i]) !== 'with') continue;
    let j = i + 1;
    if (lower(tokens[j]) === 'recursive') j++;
    while (isNameToken(tokens[j])) {
      names.add(relationPart(tokens[j] as Token));
      j++;
      if (tokens[j]?.text === '(') j = skipParens(tokens, j) + 1;
      if (lower(tokens[j]) !== 'as') break;
      j++;
      if (lower(tokens[j]) === 'not') j++;
      if (lower(tokens[j]) === 'materialized') j++;
      if (tokens[j]?.text !== '(') break;
      j = skipParens(tokens, j) + 1;
      if (tokens[j]?.text !== ',') break;
      j++;
    }
  }
  return names;
}

/** The main command, looking through leading parentheses and WITH clauses. */
function detectCommand(tokens: readonly Token[]): SqlCommand {
  let i = 0;
  while (tokens[i]?.text === '(') i++;
  const first = lower(tokens[i]);
  if (first !== 'with') return COMMAND_BY_WORD[first] ?? 'OTHER';
  let depth = 0;
  for (let j = i + 1; j < tokens.length; j++) {
    const t = tokens[j]?.text;
    if (t === '(') depth++;
    else if (t === ')') depth--;
    else if (depth === 0) {
      const w = lower(tokens[j]);
      if (
        w === 'select' ||
        w === 'insert' ||
        w === 'update' ||
        w === 'delete' ||
        w === 'merge' ||
        w === 'values'
      ) {
        return COMMAND_BY_WORD[w] ?? 'OTHER';
      }
    }
  }
  return 'SELECT';
}

function countStatements(tokens: readonly Token[]): number {
  let count = 0;
  let pending = false;
  let depth = 0;
  for (const tok of tokens) {
    if (tok.text === '(') depth++;
    else if (tok.text === ')') depth--;
    if (tok.text === ';' && depth <= 0) {
      if (pending) count++;
      pending = false;
    } else {
      pending = true;
    }
  }
  return pending ? count + 1 : count;
}

/** Classify significant (comment-free) tokens. */
export function classifyTokens(tokens: readonly Token[]): Classification {
  const command = detectCommand(tokens);
  const tables = new Set<string>();
  const writes = new Set<string>();
  const ctes = cteNames(tokens);

  const parenOwners: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const text = tokens[i]?.text;
    if (text === '(') parenOwners.push(lower(tokens[i - 1]));
    else if (text === ')') parenOwners.pop();
    const w = lower(tokens[i]);
    if (w === '') continue;
    const prevWord = lower(tokens[i - 1]);
    if (
      w === 'from' &&
      (prevWord === 'distinct' || FROM_FUNCTIONS.has(parenOwners[parenOwners.length - 1] ?? ''))
    )
      continue;

    if (
      w === 'from' ||
      w === 'join' ||
      w === 'using' ||
      (w === 'into' && prevWord !== 'insert' && prevWord !== 'merge')
    ) {
      let at = i + 1;
      for (;;) {
        const ref = readRelation(tokens, at);
        let next: number;
        if (ref !== null) {
          if (!PSEUDO_RELATIONS.has(ref.name)) tables.add(ref.name);
          next = ref.next;
        } else {
          next = skipNonRelation(tokens, at);
          if (next === -1) break;
        }
        if (w !== 'from' || tokens[next]?.text !== ',') break;
        at = next + 1;
      }
      if (w === 'from' && prevWord === 'delete') {
        const target = readRelation(tokens, i + 1);
        if (target !== null) writes.add(target.name);
      }
      continue;
    }
    if (w === 'into' && (prevWord === 'insert' || prevWord === 'merge')) {
      const ref = readRelation(tokens, i + 1, true);
      if (ref !== null) {
        tables.add(ref.name);
        writes.add(ref.name);
      }
      continue;
    }
    if (w === 'copy' && i === 0) {
      const ref = readRelation(tokens, i + 1, true);
      if (ref !== null) tables.add(ref.name);
      continue;
    }
    if (
      w === 'update' &&
      prevWord !== 'for' &&
      prevWord !== 'do' &&
      prevWord !== 'key' &&
      prevWord !== 'no'
    ) {
      const ref = readRelation(tokens, i + 1);
      if (ref !== null && ref.name !== 'set' && ref.name !== 'of') {
        tables.add(ref.name);
        writes.add(ref.name);
      }
    }
  }
  for (const name of ctes) {
    tables.delete(name);
    writes.delete(name);
  }
  // Insertion order: the first table is the primary one (FROM / INSERT INTO / UPDATE target).
  return {
    command,
    tables: [...tables],
    writeTables: [...writes],
    statementCount: countStatements(tokens),
  };
}

const DIRECTIVE =
  /querybudget:([a-z][a-z-]*)(?:[ \t]+([a-z][a-z-]*(?:[ \t]*,[ \t]*[a-z][a-z-]*)*))?/gi;

/**
 * Extract `querybudget:` directives from comments, e.g.
 * `/* querybudget:ignore n-plus-one *\/` → `["ignore:n-plus-one"]`.
 */
export function extractDirectives(comments: readonly Token[]): string[] {
  const out = new Set<string>();
  for (const c of comments) {
    for (const m of c.text.matchAll(DIRECTIVE)) {
      const name = (m[1] as string).toLowerCase();
      const rules = m[2];
      if (rules === undefined) out.add(name);
      else for (const r of rules.split(',')) out.add(`${name}:${r.trim().toLowerCase()}`);
    }
  }
  return [...out].sort();
}
