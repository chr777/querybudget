import { createHash } from 'node:crypto';
import type { Token } from './lexer.js';

/**
 * One element of the normalised statement. `canon` feeds the fingerprint
 * (case-folded, literal-free); `out` feeds the executable normalised SQL.
 */
interface Item {
  readonly canon: string;
  /** Output text. `null` for placeholders, which are numbered at render time. */
  readonly out: string | null;
  /** Grouping key for `$n` renumbering: placeholders with the same key share a number. */
  readonly paramKey?: string;
  readonly cast?: string;
  /** Case-folded cast used in the fingerprint. */
  readonly castKey?: string;
  readonly kind: 'value' | 'word' | 'quoted' | 'symbol';
}

export interface NormalizeResult {
  readonly fingerprint: string;
  readonly normalized: string;
  readonly literals: string[];
  readonly batch: boolean;
}

/** Type names that form typed literals: `interval '1 day'` → `$1::interval`. */
const TYPED_LITERAL_TYPES = new Set([
  'interval',
  'date',
  'time',
  'timestamp',
  'timestamptz',
  'timetz',
  'numeric',
  'decimal',
  'int',
  'int2',
  'int4',
  'int8',
  'integer',
  'bigint',
  'smallint',
  'real',
  'float',
  'float4',
  'float8',
  'bool',
  'boolean',
  'text',
  'varchar',
  'char',
  'json',
  'jsonb',
  'uuid',
  'bytea',
  'inet',
  'cidr',
  'macaddr',
  'money',
  'xml',
  'point',
  'tsquery',
  'tsvector',
]);

/** Keywords after which a `-` starts a negative number rather than a subtraction. */
const PREFIX_MINUS_KEYWORDS = new Set([
  'select',
  'where',
  'and',
  'or',
  'not',
  'then',
  'else',
  'when',
  'limit',
  'offset',
  'between',
  'in',
  'like',
  'having',
  'on',
  'return',
  'by',
  'values',
]);

/** Keywords that end an ORDER BY / GROUP BY item. */
const ORDER_ITEM_TERMINATORS = new Set([
  'asc',
  'desc',
  'nulls',
  'order',
  'limit',
  'offset',
  'fetch',
  'for',
  'union',
  'except',
  'intersect',
  'having',
  'window',
  'using',
  'returning',
]);

/** Keywords that keep a space before a following `(`. */
const SPACE_BEFORE_PAREN = new Set([
  'in',
  'values',
  'as',
  'on',
  'and',
  'or',
  'not',
  'exists',
  'from',
  'join',
  'where',
  'select',
  'using',
  'any',
  'all',
  'some',
  'filter',
  'over',
  'with',
  'then',
  'else',
  'when',
  'case',
  'by',
  'set',
  'into',
  'returning',
  'lateral',
  'between',
  'is',
  'like',
  'ilike',
  'distinct',
  'union',
  'except',
  'intersect',
  'having',
  'limit',
  'offset',
  'do',
  'materialized',
  'recursive',
  'table',
  'conflict',
  'update',
  'delete',
  'insert',
  'return',
  'array',
  'row',
  'within',
  'explain',
  'analyze',
  'copy',
]);

const SIMPLE_IDENT = /^[a-z_][a-z0-9_$]*$/;

function canonQuoted(text: string): string {
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    const inner = text.slice(1, -1).replaceAll('""', '"');
    if (SIMPLE_IDENT.test(inner)) return inner;
  }
  return text;
}

function isValue(item: Item | undefined): boolean {
  return item?.kind === 'value';
}

/** Convert significant tokens to items, folding literals, casts and signs. */
function toItems(tokens: readonly Token[], literals: string[]): Item[] {
  const items: Item[] = [];
  let pyParam = 0;
  let depth = 0;
  // Paren depth of the ORDER BY / GROUP BY list being scanned, or -1 when outside one.
  let orderDepth = -1;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i] as Token;
    const prev = items[items.length - 1];
    const next = tokens[i + 1];

    if (tok.kind === 'word') {
      const lower = tok.text.toLowerCase();
      if (lower === 'by' && (prev?.canon === 'order' || prev?.canon === 'group'))
        orderDepth = depth;
      else if (
        orderDepth === depth &&
        ORDER_ITEM_TERMINATORS.has(lower) &&
        lower !== 'asc' &&
        lower !== 'desc' &&
        lower !== 'nulls'
      )
        orderDepth = -1;
      // Typed literal: interval '1 day'  →  $n::interval
      if (TYPED_LITERAL_TYPES.has(lower) && next?.kind === 'string' && prev?.canon !== '.') {
        literals.push(next.text);
        items.push({ canon: '?', out: null, cast: lower, castKey: lower, kind: 'value' });
        i++;
        continue;
      }
      if (lower === 'true' || lower === 'false') {
        literals.push(lower);
        items.push({ canon: '?', out: null, kind: 'value' });
        continue;
      }
      items.push({ canon: lower, out: tok.text, kind: 'word' });
      continue;
    }

    if (tok.kind === 'quoted') {
      items.push({ canon: canonQuoted(tok.text), out: tok.text, kind: 'quoted' });
      continue;
    }

    if (tok.kind === 'string') {
      literals.push(tok.text);
      items.push({ canon: '?', out: null, kind: 'value' });
      continue;
    }

    if (tok.kind === 'number') {
      // Positional ORDER BY / GROUP BY references are not constants.
      const after = next;
      const endsItem =
        after === undefined ||
        after.text === ',' ||
        after.text === ')' ||
        after.text === ';' ||
        (after.kind === 'word' && ORDER_ITEM_TERMINATORS.has(after.text.toLowerCase()));
      if (orderDepth === depth && (prev?.canon === 'by' || prev?.canon === ',') && endsItem) {
        items.push({ canon: tok.text, out: tok.text, kind: 'symbol' });
        continue;
      }
      literals.push(tok.text);
      items.push({ canon: '?', out: null, kind: 'value' });
      continue;
    }

    if (tok.kind === 'param') {
      let key: string;
      if (tok.text.startsWith('$')) key = tok.text;
      else if (tok.text.startsWith('%(')) key = tok.text;
      else key = `%${pyParam++}`;
      items.push({ canon: '?', out: null, paramKey: key, kind: 'value' });
      continue;
    }

    // operators and punctuation
    if (tok.text === '-' && next?.kind === 'number') {
      const prefix =
        prev === undefined ||
        (prev.kind === 'symbol' && prev.canon !== ')' && prev.canon !== ']') ||
        (prev.kind === 'word' && PREFIX_MINUS_KEYWORDS.has(prev.canon));
      if (prefix) {
        literals.push(`-${next.text}`);
        items.push({ canon: '?', out: null, kind: 'value' });
        i++;
        continue;
      }
    }
    if (tok.text === '(') depth++;
    else if (tok.text === ')') {
      depth--;
      if (depth < orderDepth) orderDepth = -1;
    } else if (tok.text === ';') orderDepth = -1;
    items.push({ canon: tok.text, out: tok.text, kind: 'symbol' });
  }
  return mergeCasts(items);
}

function isName(item: Item | undefined): boolean {
  return item?.kind === 'word' || item?.kind === 'quoted';
}

/**
 * Attach `::type`, `::schema.type` and `::type[]` casts to the preceding value
 * so that value lists such as `IN ($1::int, $2::int)` collapse cleanly.
 */
function mergeCasts(items: Item[]): Item[] {
  const out: Item[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    if (
      !isValue(item) ||
      item.cast !== undefined ||
      items[i + 1]?.canon !== '::' ||
      !isName(items[i + 2])
    ) {
      out.push(item);
      continue;
    }
    let j = i + 2;
    let cast = (items[j] as Item).out ?? '';
    let castKey = (items[j] as Item).canon;
    while (items[j + 1]?.canon === '.' && isName(items[j + 2])) {
      cast += `.${(items[j + 2] as Item).out ?? ''}`;
      castKey += `.${(items[j + 2] as Item).canon}`;
      j += 2;
    }
    if (items[j + 1]?.canon === '[' && items[j + 2]?.canon === ']') {
      cast += '[]';
      castKey += '[]';
      j += 2;
    }
    out.push({ ...item, cast, castKey });
    i = j;
  }
  return out;
}

function matchingClose(items: readonly Item[], open: number): number {
  const opener = items[open]?.canon;
  const closer = opener === '[' ? ']' : ')';
  let depth = 0;
  for (let i = open; i < items.length; i++) {
    const c = items[i]?.canon;
    if (c === opener) depth++;
    else if (c === closer) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/** True when items (open, close) exclusive are `value (, value)*` with at least two values. */
function isValueList(items: readonly Item[], open: number, close: number): boolean {
  const count = close - open - 1;
  if (count < 3 || count % 2 === 0) return false;
  for (let i = open + 1; i < close; i++) {
    const item = items[i];
    const offset = i - open - 1;
    if (offset % 2 === 0 ? !isValue(item) : item?.canon !== ',') return false;
  }
  return true;
}

function castCanon(item: Item): string {
  return item.castKey === undefined ? item.canon : `${item.canon}::${item.castKey}`;
}

function rowCanon(items: readonly Item[], open: number, close: number): string {
  return items
    .slice(open, close + 1)
    .map(castCanon)
    .join(' ');
}

/** Collapse IN (...), ARRAY[...] value lists and repeated VALUES rows. */
function collapseLists(items: readonly Item[]): { items: Item[]; batch: boolean } {
  const out: Item[] = [];
  let batch = false;
  for (let i = 0; i < items.length; i++) {
    const item = items[i] as Item;
    const next = items[i + 1];
    out.push(item);

    if (
      (item.canon === 'in' || item.canon === 'array') &&
      (next?.canon === '(' || next?.canon === '[')
    ) {
      const close = matchingClose(items, i + 1);
      if (close !== -1 && isValueList(items, i + 1, close)) {
        out.push(next, items[i + 2] as Item, items[close] as Item);
        i = close;
        batch = true;
      }
      continue;
    }

    if (item.canon === 'any' && out[out.length - 2]?.kind === 'symbol' && next?.canon === '(') {
      batch = true;
      continue;
    }

    if (item.canon === 'values' && next?.canon === '(') {
      const firstClose = matchingClose(items, i + 1);
      if (firstClose === -1) continue;
      const firstRow = rowCanon(items, i + 1, firstClose);
      let end = firstClose;
      let rows = 1;
      while (items[end + 1]?.canon === ',' && items[end + 2]?.canon === '(') {
        const close = matchingClose(items, end + 2);
        if (close === -1 || rowCanon(items, end + 2, close) !== firstRow) break;
        end = close;
        rows++;
      }
      out.push(...items.slice(i + 1, firstClose + 1));
      i = rows > 1 ? end : firstClose;
      if (rows > 1) batch = true;
    }
  }
  return { items: out, batch };
}

function noSpaceBefore(item: Item, prev: Item): boolean {
  const c = item.canon;
  if (c === ',' || c === ')' || c === ']' || c === ';' || c === '.' || c === '::') return true;
  if (prev.canon === '(' || prev.canon === '[' || prev.canon === '.' || prev.canon === '::')
    return true;
  if (c === '(') {
    if (prev.kind === 'quoted') return true;
    if (prev.kind === 'word') return !SPACE_BEFORE_PAREN.has(prev.canon);
    return false;
  }
  if (c === '[')
    return (
      prev.kind === 'word' || prev.kind === 'quoted' || prev.canon === ')' || prev.canon === ']'
    );
  return false;
}

function render(items: readonly Item[]): string {
  const numbers = new Map<string, number>();
  let counter = 0;
  let out = '';
  let prev: Item | undefined;
  for (const item of items) {
    let text: string;
    if (item.out === null) {
      let n: number;
      if (item.paramKey !== undefined) {
        n = numbers.get(item.paramKey) ?? ++counter;
        numbers.set(item.paramKey, n);
      } else {
        n = ++counter;
      }
      text = item.cast === undefined ? `$${n}` : `$${n}::${item.cast}`;
    } else {
      text = item.out;
    }
    if (prev !== undefined && !noSpaceBefore(item, prev)) out += ' ';
    out += text;
    prev = item;
  }
  return out;
}

export function hashCanonical(canonical: string): string {
  return createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 16);
}

/** Normalise significant (comment-free) tokens into a fingerprint and executable SQL. */
export function normalizeTokens(tokens: readonly Token[]): NormalizeResult {
  const literals: string[] = [];
  const { items, batch } = collapseLists(toItems(tokens, literals));
  // Drop a trailing statement terminator so `SELECT 1;` and `SELECT 1` match.
  while (items.length > 0 && items[items.length - 1]?.canon === ';') items.pop();
  const canonical = items.map(castCanon).join(' ');
  return {
    fingerprint: hashCanonical(canonical),
    normalized: render(items),
    literals,
    batch,
  };
}
