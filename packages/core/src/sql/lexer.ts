/**
 * A PostgreSQL lexer that follows the token rules of PostgreSQL's `scan.l`.
 *
 * It is intentionally a lexer, not a parser: QueryBudget needs to strip
 * literals, recognise placeholders, collapse value lists and classify
 * statements for *every* query an application runs, so it must be fast
 * (single pass, no allocation-heavy AST) and must never throw on SQL it does
 * not fully understand. The Python package ships a line-by-line port of this
 * file; both are verified against the shared vectors in `conformance/`.
 */

export type TokenKind =
  | 'word' // unquoted identifier or keyword
  | 'quoted' // "quoted identifier"
  | 'string' // any string constant: '...', E'...', B'...', X'...', N'...', U&'...', $$...$$
  | 'number'
  | 'param' // $1, or %s / %(name)s in pyformat mode
  | 'operator'
  | 'punct' // ( ) [ ] , ; . : ::
  | 'comment';

export interface Token {
  readonly kind: TokenKind;
  /** Exact source text of the token. */
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

export type ParamStyle = 'numeric' | 'pyformat';

export interface LexOptions {
  /**
   * `numeric` (default) recognises `$1`-style placeholders only.
   * `pyformat` additionally recognises psycopg/DB-API placeholders
   * (`%s`, `%b`, `%t`, `%(name)s`) and treats `%%` as a literal `%`.
   */
  readonly paramStyle?: ParamStyle;
}

const OPERATOR_CHARS = new Set('+-*/<>=~!@#%^&|`?');
/** Characters that allow an operator to end in `+` or `-` (scan.l rule). */
const OPERATOR_SPECIAL = new Set('~!@#%^&|`?');

function isIdentStart(c: string): boolean {
  return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || c === '_' || c.charCodeAt(0) >= 0x80;
}

function isIdentChar(c: string): boolean {
  return isIdentStart(c) || (c >= '0' && c <= '9') || c === '$';
}

function isDigit(c: string | undefined): boolean {
  return c !== undefined && c >= '0' && c <= '9';
}

function isSpace(c: string): boolean {
  return c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v';
}

/** Scan a quoted run that ends at `quote`, where a doubled quote is an escape. */
function scanQuoted(sql: string, from: number, quote: string, backslashEscapes: boolean): number {
  let i = from;
  while (i < sql.length) {
    const c = sql[i];
    if (backslashEscapes && c === '\\') {
      i += 2;
      continue;
    }
    if (c === quote) {
      if (sql[i + 1] === quote) {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return sql.length; // unterminated: consume the rest rather than throw
}

function scanBlockComment(sql: string, from: number): number {
  let depth = 1;
  let i = from + 2;
  while (i < sql.length && depth > 0) {
    if (sql[i] === '/' && sql[i + 1] === '*') {
      depth++;
      i += 2;
    } else if (sql[i] === '*' && sql[i + 1] === '/') {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

/** Returns the end of a `$tag$` opening delimiter starting at `from`, or -1. */
function dollarTagEnd(sql: string, from: number): number {
  let i = from + 1;
  if (sql[i] === '$') return i + 1;
  const first = sql[i];
  if (first === undefined || !isIdentStart(first)) return -1;
  i++;
  while (i < sql.length) {
    const c = sql[i] as string;
    if (c === '$') return i + 1;
    if (!isIdentStart(c) && !isDigit(c)) return -1;
    i++;
  }
  return -1;
}

function scanNumber(sql: string, from: number): number {
  let i = from;
  const next = sql[i + 1]?.toLowerCase();
  if (sql[i] === '0' && (next === 'x' || next === 'o' || next === 'b')) {
    i += 2;
    while (i < sql.length && /[0-9a-fA-F_]/.test(sql[i] as string)) i++;
    return i;
  }
  while (isDigit(sql[i]) || (sql[i] === '_' && isDigit(sql[i + 1]))) i++;
  if (sql[i] === '.' && sql[i + 1] !== '.') {
    i++;
    while (isDigit(sql[i]) || (sql[i] === '_' && isDigit(sql[i + 1]))) i++;
  }
  const e = sql[i];
  if (e === 'e' || e === 'E') {
    const sign = sql[i + 1];
    const digitAt = sign === '+' || sign === '-' ? i + 2 : i + 1;
    if (isDigit(sql[digitAt])) {
      i = digitAt;
      while (isDigit(sql[i])) i++;
    }
  }
  return i;
}

/** Scan an operator following scan.l: stop at comment starts, trim trailing +/-. */
function scanOperator(sql: string, from: number, pyformat: boolean): number {
  let i = from;
  while (i < sql.length && OPERATOR_CHARS.has(sql[i] as string)) {
    if (
      i > from &&
      ((sql[i] === '-' && sql[i + 1] === '-') || (sql[i] === '/' && sql[i + 1] === '*'))
    ) {
      break;
    }
    // In pyformat SQL every '%' starts a placeholder or a '%%' escape.
    if (pyformat && i > from && sql[i] === '%') break;
    i++;
  }
  let end = i;
  if (end - from > 1) {
    let hasSpecial = false;
    for (let k = from; k < end; k++) {
      if (OPERATOR_SPECIAL.has(sql[k] as string)) {
        hasSpecial = true;
        break;
      }
    }
    if (!hasSpecial) {
      while (end - from > 1 && (sql[end - 1] === '+' || sql[end - 1] === '-')) end--;
    }
  }
  return end;
}

/** Matches %s / %b / %t / %(name)s at `from` (pyformat). Returns end or -1. */
function pyformatParamEnd(sql: string, from: number): number {
  const c = sql[from + 1];
  if (c === 's' || c === 'b' || c === 't') return from + 2;
  if (c === '(') {
    const close = sql.indexOf(')', from + 2);
    if (close === -1) return -1;
    const kind = sql[close + 1];
    if (kind === 's' || kind === 'b' || kind === 't') return close + 2;
  }
  return -1;
}

/**
 * Tokenise SQL. Never throws: unterminated strings and comments consume the
 * remainder of the input, and unknown characters become single-char operators.
 */
export function tokenize(sql: string, options: LexOptions = {}): Token[] {
  const pyformat = options.paramStyle === 'pyformat';
  const tokens: Token[] = [];
  const push = (kind: TokenKind, start: number, end: number): void => {
    tokens.push({ kind, text: sql.slice(start, end), start, end });
  };

  let i = 0;
  while (i < sql.length) {
    const c = sql[i] as string;
    const next = sql[i + 1];

    if (isSpace(c)) {
      i++;
      continue;
    }
    if (c === '-' && next === '-') {
      const nl = sql.indexOf('\n', i);
      const end = nl === -1 ? sql.length : nl;
      push('comment', i, end);
      i = end;
      continue;
    }
    if (c === '/' && next === '*') {
      const end = scanBlockComment(sql, i);
      push('comment', i, end);
      i = end;
      continue;
    }
    if (c === "'") {
      const end = scanQuoted(sql, i + 1, "'", false);
      push('string', i, end);
      i = end;
      continue;
    }
    if (c === '"') {
      const end = scanQuoted(sql, i + 1, '"', false);
      push('quoted', i, end);
      i = end;
      continue;
    }
    if (isIdentStart(c)) {
      const lower = c.toLowerCase();
      // Prefixed string constants: E'..', B'..', X'..', N'..', U&'..', U&".."
      if (next === "'" && (lower === 'e' || lower === 'b' || lower === 'x' || lower === 'n')) {
        const end = scanQuoted(sql, i + 2, "'", lower === 'e');
        push('string', i, end);
        i = end;
        continue;
      }
      if (lower === 'u' && next === '&' && (sql[i + 2] === "'" || sql[i + 2] === '"')) {
        const quote = sql[i + 2] as string;
        const end = scanQuoted(sql, i + 3, quote, false);
        push(quote === "'" ? 'string' : 'quoted', i, end);
        i = end;
        continue;
      }
      let end = i + 1;
      while (end < sql.length && isIdentChar(sql[end] as string)) end++;
      push('word', i, end);
      i = end;
      continue;
    }
    if (isDigit(c) || (c === '.' && isDigit(next))) {
      const end = scanNumber(sql, i);
      push('number', i, end);
      i = end;
      continue;
    }
    if (c === '$') {
      if (isDigit(next)) {
        let end = i + 1;
        while (isDigit(sql[end])) end++;
        push('param', i, end);
        i = end;
        continue;
      }
      const tagEnd = dollarTagEnd(sql, i);
      if (tagEnd !== -1) {
        const tag = sql.slice(i, tagEnd);
        const close = sql.indexOf(tag, tagEnd);
        const end = close === -1 ? sql.length : close + tag.length;
        push('string', i, end);
        i = end;
        continue;
      }
    }
    if (pyformat && c === '%') {
      if (next === '%') {
        push('operator', i, i + 2);
        i += 2;
        continue;
      }
      const end = pyformatParamEnd(sql, i);
      if (end !== -1) {
        push('param', i, end);
        i = end;
        continue;
      }
    }
    if (c === ':' && next === ':') {
      push('punct', i, i + 2);
      i += 2;
      continue;
    }
    if (c === ':' && next === '=') {
      push('operator', i, i + 2);
      i += 2;
      continue;
    }
    if ('()[],;.:'.includes(c)) {
      push('punct', i, i + 1);
      i++;
      continue;
    }
    if (OPERATOR_CHARS.has(c)) {
      const end = scanOperator(sql, i, pyformat);
      push('operator', i, end);
      i = end;
      continue;
    }
    // Anything else (e.g. stray backslash or '$') becomes a single-char operator.
    push('operator', i, i + 1);
    i++;
  }
  return tokens;
}
