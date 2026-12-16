"""A PostgreSQL lexer following the token rules of PostgreSQL's ``scan.l``.

Line-by-line port of ``packages/core/src/sql/lexer.ts``. Both implementations
are verified against the shared vectors in ``conformance/``; change them
together.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Literal

TokenKind = Literal["word", "quoted", "string", "number", "param", "operator", "punct", "comment"]
ParamStyle = Literal["numeric", "pyformat"]

_OPERATOR_CHARS = frozenset("+-*/<>=~!@#%^&|`?")
# Characters that allow an operator to end in '+' or '-' (scan.l rule).
_OPERATOR_SPECIAL = frozenset("~!@#%^&|`?")
_HEX_CHARS = frozenset("0123456789abcdefABCDEF_")
_SPACE = frozenset(" \t\n\r\f\v")
_PUNCT = frozenset("()[],;.:")


@dataclass(frozen=True, slots=True)
class Token:
    kind: TokenKind
    text: str
    start: int
    end: int


def _is_ident_start(c: str) -> bool:
    return ("a" <= c <= "z") or ("A" <= c <= "Z") or c == "_" or ord(c) >= 0x80


def _is_ident_char(c: str) -> bool:
    return _is_ident_start(c) or ("0" <= c <= "9") or c == "$"


def _is_digit(c: str | None) -> bool:
    return c is not None and "0" <= c <= "9"


def _at(sql: str, i: int) -> str | None:
    return sql[i] if 0 <= i < len(sql) else None


def _scan_quoted(sql: str, start: int, quote: str, backslash_escapes: bool) -> int:
    """Scan a quoted run ending at ``quote``, where a doubled quote is an escape."""
    i = start
    n = len(sql)
    while i < n:
        c = sql[i]
        if backslash_escapes and c == "\\":
            i += 2
            continue
        if c == quote:
            if _at(sql, i + 1) == quote:
                i += 2
                continue
            return i + 1
        i += 1
    return n  # unterminated: consume the rest rather than raise


def _scan_block_comment(sql: str, start: int) -> int:
    depth = 1
    i = start + 2
    n = len(sql)
    while i < n and depth > 0:
        if sql[i] == "/" and _at(sql, i + 1) == "*":
            depth += 1
            i += 2
        elif sql[i] == "*" and _at(sql, i + 1) == "/":
            depth -= 1
            i += 2
        else:
            i += 1
    return i


def _dollar_tag_end(sql: str, start: int) -> int:
    """End of a ``$tag$`` opening delimiter starting at ``start``, or -1."""
    i = start + 1
    if _at(sql, i) == "$":
        return i + 1
    first = _at(sql, i)
    if first is None or not _is_ident_start(first):
        return -1
    i += 1
    while i < len(sql):
        c = sql[i]
        if c == "$":
            return i + 1
        if not _is_ident_start(c) and not _is_digit(c):
            return -1
        i += 1
    return -1


def _scan_number(sql: str, start: int) -> int:
    i = start
    nxt = _at(sql, i + 1)
    if sql[i] == "0" and nxt is not None and nxt.lower() in ("x", "o", "b"):
        i += 2
        while i < len(sql) and sql[i] in _HEX_CHARS:
            i += 1
        return i
    while _is_digit(_at(sql, i)) or (_at(sql, i) == "_" and _is_digit(_at(sql, i + 1))):
        i += 1
    if _at(sql, i) == "." and _at(sql, i + 1) != ".":
        i += 1
        while _is_digit(_at(sql, i)) or (_at(sql, i) == "_" and _is_digit(_at(sql, i + 1))):
            i += 1
    e = _at(sql, i)
    if e in ("e", "E"):
        sign = _at(sql, i + 1)
        digit_at = i + 2 if sign in ("+", "-") else i + 1
        if _is_digit(_at(sql, digit_at)):
            i = digit_at
            while _is_digit(_at(sql, i)):
                i += 1
    return i


def _scan_operator(sql: str, start: int, pyformat: bool) -> int:
    """Scan an operator following scan.l: stop at comment starts, trim trailing +/-."""
    i = start
    n = len(sql)
    while i < n and sql[i] in _OPERATOR_CHARS:
        if i > start and ((sql[i] == "-" and _at(sql, i + 1) == "-") or (sql[i] == "/" and _at(sql, i + 1) == "*")):
            break
        # In pyformat SQL every '%' starts a placeholder or a '%%' escape.
        if pyformat and i > start and sql[i] == "%":
            break
        i += 1
    end = i
    if end - start > 1:
        has_special = any(sql[k] in _OPERATOR_SPECIAL for k in range(start, end))
        if not has_special:
            while end - start > 1 and sql[end - 1] in ("+", "-"):
                end -= 1
    return end


def _pyformat_param_end(sql: str, start: int) -> int:
    """Matches %s / %b / %t / %(name)s at ``start``. Returns the end or -1."""
    c = _at(sql, start + 1)
    if c in ("s", "b", "t"):
        return start + 2
    if c == "(":
        close = sql.find(")", start + 2)
        if close == -1:
            return -1
        if _at(sql, close + 1) in ("s", "b", "t"):
            return close + 2
    return -1


def tokenize(sql: str, param_style: ParamStyle = "numeric") -> list[Token]:
    """Tokenise SQL. Never raises: unterminated strings and comments consume the rest."""
    pyformat = param_style == "pyformat"
    tokens: list[Token] = []
    append = tokens.append
    n = len(sql)
    i = 0
    while i < n:
        c = sql[i]
        nxt = _at(sql, i + 1)

        if c in _SPACE:
            i += 1
            continue
        if c == "-" and nxt == "-":
            nl = sql.find("\n", i)
            end = n if nl == -1 else nl
            append(Token("comment", sql[i:end], i, end))
            i = end
            continue
        if c == "/" and nxt == "*":
            end = _scan_block_comment(sql, i)
            append(Token("comment", sql[i:end], i, end))
            i = end
            continue
        if c == "'":
            end = _scan_quoted(sql, i + 1, "'", False)
            append(Token("string", sql[i:end], i, end))
            i = end
            continue
        if c == '"':
            end = _scan_quoted(sql, i + 1, '"', False)
            append(Token("quoted", sql[i:end], i, end))
            i = end
            continue
        if _is_ident_start(c):
            lower = c.lower()
            # Prefixed string constants: E'..', B'..', X'..', N'..', U&'..', U&".."
            if nxt == "'" and lower in ("e", "b", "x", "n"):
                end = _scan_quoted(sql, i + 2, "'", lower == "e")
                append(Token("string", sql[i:end], i, end))
                i = end
                continue
            third = _at(sql, i + 2)
            if lower == "u" and nxt == "&" and third in ("'", '"'):
                end = _scan_quoted(sql, i + 3, third, False)
                append(Token("string" if third == "'" else "quoted", sql[i:end], i, end))
                i = end
                continue
            end = i + 1
            while end < n and _is_ident_char(sql[end]):
                end += 1
            append(Token("word", sql[i:end], i, end))
            i = end
            continue
        if _is_digit(c) or (c == "." and _is_digit(nxt)):
            end = _scan_number(sql, i)
            append(Token("number", sql[i:end], i, end))
            i = end
            continue
        if c == "$":
            if _is_digit(nxt):
                end = i + 1
                while _is_digit(_at(sql, end)):
                    end += 1
                append(Token("param", sql[i:end], i, end))
                i = end
                continue
            tag_end = _dollar_tag_end(sql, i)
            if tag_end != -1:
                tag = sql[i:tag_end]
                close = sql.find(tag, tag_end)
                end = n if close == -1 else close + len(tag)
                append(Token("string", sql[i:end], i, end))
                i = end
                continue
        if pyformat and c == "%":
            if nxt == "%":
                append(Token("operator", sql[i : i + 2], i, i + 2))
                i += 2
                continue
            end = _pyformat_param_end(sql, i)
            if end != -1:
                append(Token("param", sql[i:end], i, end))
                i = end
                continue
        if c == ":" and nxt == ":":
            append(Token("punct", "::", i, i + 2))
            i += 2
            continue
        if c == ":" and nxt == "=":
            append(Token("operator", ":=", i, i + 2))
            i += 2
            continue
        if c in _PUNCT:
            append(Token("punct", c, i, i + 1))
            i += 1
            continue
        if c in _OPERATOR_CHARS:
            end = _scan_operator(sql, i, pyformat)
            append(Token("operator", sql[i:end], i, end))
            i = end
            continue
        # Anything else (e.g. a stray backslash or '$') becomes a single-char operator.
        append(Token("operator", c, i, i + 1))
        i += 1
    return tokens
