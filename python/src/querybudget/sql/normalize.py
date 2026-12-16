"""Fingerprinting and normalisation. Port of ``packages/core/src/sql/normalize.ts``."""

from __future__ import annotations

import hashlib
import re
from collections.abc import Sequence
from dataclasses import dataclass, replace
from typing import Literal, NamedTuple

from .lexer import Token

ItemKind = Literal["value", "word", "quoted", "symbol"]


@dataclass(frozen=True, slots=True)
class _Item:
    canon: str
    """Feeds the fingerprint (case-folded, literal-free)."""
    out: str | None
    """Output text; None for placeholders, which are numbered at render time."""
    kind: ItemKind
    param_key: str | None = None
    cast: str | None = None
    cast_key: str | None = None


class NormalizeResult(NamedTuple):
    fingerprint: str
    normalized: str
    literals: list[str]
    batch: bool


# Type names that form typed literals: interval '1 day' -> $1::interval
_TYPED_LITERAL_TYPES = frozenset(
    [
        "interval",
        "date",
        "time",
        "timestamp",
        "timestamptz",
        "timetz",
        "numeric",
        "decimal",
        "int",
        "int2",
        "int4",
        "int8",
        "integer",
        "bigint",
        "smallint",
        "real",
        "float",
        "float4",
        "float8",
        "bool",
        "boolean",
        "text",
        "varchar",
        "char",
        "json",
        "jsonb",
        "uuid",
        "bytea",
        "inet",
        "cidr",
        "macaddr",
        "money",
        "xml",
        "point",
        "tsquery",
        "tsvector",
    ]
)

# Keywords after which a '-' starts a negative number rather than a subtraction.
_PREFIX_MINUS_KEYWORDS = frozenset(
    [
        "select",
        "where",
        "and",
        "or",
        "not",
        "then",
        "else",
        "when",
        "limit",
        "offset",
        "between",
        "in",
        "like",
        "having",
        "on",
        "return",
        "by",
        "values",
    ]
)

# Keywords that end an ORDER BY / GROUP BY item.
_ORDER_ITEM_TERMINATORS = frozenset(
    [
        "asc",
        "desc",
        "nulls",
        "order",
        "limit",
        "offset",
        "fetch",
        "for",
        "union",
        "except",
        "intersect",
        "having",
        "window",
        "using",
        "returning",
    ]
)

# Keywords that keep a space before a following '('.
_SPACE_BEFORE_PAREN = frozenset(
    [
        "in",
        "values",
        "as",
        "on",
        "and",
        "or",
        "not",
        "exists",
        "from",
        "join",
        "where",
        "select",
        "using",
        "any",
        "all",
        "some",
        "filter",
        "over",
        "with",
        "then",
        "else",
        "when",
        "case",
        "by",
        "set",
        "into",
        "returning",
        "lateral",
        "between",
        "is",
        "like",
        "ilike",
        "distinct",
        "union",
        "except",
        "intersect",
        "having",
        "limit",
        "offset",
        "do",
        "materialized",
        "recursive",
        "table",
        "conflict",
        "update",
        "delete",
        "insert",
        "return",
        "array",
        "row",
        "within",
        "explain",
        "analyze",
        "copy",
    ]
)

_SIMPLE_IDENT = re.compile(r"[a-z_][a-z0-9_$]*")


def _canon_quoted(text: str) -> str:
    if len(text) >= 2 and text.startswith('"') and text.endswith('"'):
        inner = text[1:-1].replace('""', '"')
        if _SIMPLE_IDENT.fullmatch(inner):
            return inner
    return text


def _is_value(item: _Item | None) -> bool:
    return item is not None and item.kind == "value"


def _is_name(item: _Item | None) -> bool:
    return item is not None and item.kind in ("word", "quoted")


def _get(seq: Sequence[_Item], i: int) -> _Item | None:
    return seq[i] if 0 <= i < len(seq) else None


def _canon(item: _Item | None) -> str | None:
    return None if item is None else item.canon


def _to_items(tokens: Sequence[Token], literals: list[str]) -> list[_Item]:
    """Convert significant tokens to items, folding literals, casts and signs."""
    items: list[_Item] = []
    py_param = 0
    depth = 0
    # Paren depth of the ORDER BY / GROUP BY list being scanned, or -1 outside one.
    order_depth = -1
    n = len(tokens)
    i = 0
    while i < n:
        tok = tokens[i]
        prev = items[-1] if items else None
        nxt = tokens[i + 1] if i + 1 < n else None

        if tok.kind == "word":
            lower = tok.text.lower()
            if lower == "by" and _canon(prev) in ("order", "group"):
                order_depth = depth
            elif order_depth == depth and lower in _ORDER_ITEM_TERMINATORS and lower not in ("asc", "desc", "nulls"):
                order_depth = -1
            # Typed literal: interval '1 day' -> $n::interval
            if lower in _TYPED_LITERAL_TYPES and nxt is not None and nxt.kind == "string" and _canon(prev) != ".":
                literals.append(nxt.text)
                items.append(_Item("?", None, "value", cast=lower, cast_key=lower))
                i += 2
                continue
            if lower in ("true", "false"):
                literals.append(lower)
                items.append(_Item("?", None, "value"))
                i += 1
                continue
            items.append(_Item(lower, tok.text, "word"))
            i += 1
            continue

        if tok.kind == "quoted":
            items.append(_Item(_canon_quoted(tok.text), tok.text, "quoted"))
            i += 1
            continue

        if tok.kind == "string":
            literals.append(tok.text)
            items.append(_Item("?", None, "value"))
            i += 1
            continue

        if tok.kind == "number":
            # Positional ORDER BY / GROUP BY references are not constants.
            after = nxt
            ends_item = (
                after is None or after.text in (",", ")", ";") or (after.kind == "word" and after.text.lower() in _ORDER_ITEM_TERMINATORS)
            )
            if order_depth == depth and _canon(prev) in ("by", ",") and ends_item:
                items.append(_Item(tok.text, tok.text, "symbol"))
                i += 1
                continue
            literals.append(tok.text)
            items.append(_Item("?", None, "value"))
            i += 1
            continue

        if tok.kind == "param":
            if tok.text.startswith("$") or tok.text.startswith("%("):
                key = tok.text
            else:
                key = f"%{py_param}"
                py_param += 1
            items.append(_Item("?", None, "value", param_key=key))
            i += 1
            continue

        # operators and punctuation
        if tok.text == "-" and nxt is not None and nxt.kind == "number":
            prefix = (
                prev is None
                or (prev.kind == "symbol" and prev.canon not in (")", "]"))
                or (prev.kind == "word" and prev.canon in _PREFIX_MINUS_KEYWORDS)
            )
            if prefix:
                literals.append(f"-{nxt.text}")
                items.append(_Item("?", None, "value"))
                i += 2
                continue
        if tok.text == "(":
            depth += 1
        elif tok.text == ")":
            depth -= 1
            if depth < order_depth:
                order_depth = -1
        elif tok.text == ";":
            order_depth = -1
        items.append(_Item(tok.text, tok.text, "symbol"))
        i += 1
    return _merge_casts(items)


def _merge_casts(items: list[_Item]) -> list[_Item]:
    """Attach ::type, ::schema.type and ::type[] casts to the preceding value."""
    out: list[_Item] = []
    i = 0
    n = len(items)
    while i < n:
        item = items[i]
        if not _is_value(item) or item.cast is not None or _canon(_get(items, i + 1)) != "::" or not _is_name(_get(items, i + 2)):
            out.append(item)
            i += 1
            continue
        j = i + 2
        cast = items[j].out or ""
        cast_key = items[j].canon
        while _canon(_get(items, j + 1)) == "." and _is_name(_get(items, j + 2)):
            cast += f".{items[j + 2].out or ''}"
            cast_key += f".{items[j + 2].canon}"
            j += 2
        if _canon(_get(items, j + 1)) == "[" and _canon(_get(items, j + 2)) == "]":
            cast += "[]"
            cast_key += "[]"
            j += 2
        out.append(replace(item, cast=cast, cast_key=cast_key))
        i = j + 1
    return out


def _matching_close(items: Sequence[_Item], open_at: int) -> int:
    opener = _canon(_get(items, open_at))
    closer = "]" if opener == "[" else ")"
    depth = 0
    for i in range(open_at, len(items)):
        c = items[i].canon
        if c == opener:
            depth += 1
        elif c == closer:
            depth -= 1
            if depth == 0:
                return i
    return -1


def _is_value_list(items: Sequence[_Item], open_at: int, close: int) -> bool:
    """True when items strictly between open/close are ``value (, value)*`` with >= 2 values."""
    count = close - open_at - 1
    if count < 3 or count % 2 == 0:
        return False
    for i in range(open_at + 1, close):
        item = items[i]
        offset = i - open_at - 1
        if offset % 2 == 0:
            if not _is_value(item):
                return False
        elif item.canon != ",":
            return False
    return True


def _cast_canon(item: _Item) -> str:
    return item.canon if item.cast_key is None else f"{item.canon}::{item.cast_key}"


def _row_canon(items: Sequence[_Item], open_at: int, close: int) -> str:
    return " ".join(_cast_canon(it) for it in items[open_at : close + 1])


def _collapse_lists(items: Sequence[_Item]) -> tuple[list[_Item], bool]:
    """Collapse IN (...), ARRAY[...] value lists and repeated VALUES rows."""
    out: list[_Item] = []
    batch = False
    n = len(items)
    i = 0
    while i < n:
        item = items[i]
        nxt = _get(items, i + 1)
        out.append(item)

        if item.canon in ("in", "array") and _canon(nxt) in ("(", "["):
            close = _matching_close(items, i + 1)
            if close != -1 and _is_value_list(items, i + 1, close):
                out.extend((items[i + 1], items[i + 2], items[close]))
                i = close
                batch = True
            i += 1
            continue

        if item.canon == "any" and len(out) >= 2 and out[-2].kind == "symbol" and _canon(nxt) == "(":
            batch = True
            i += 1
            continue

        if item.canon == "values" and _canon(nxt) == "(":
            first_close = _matching_close(items, i + 1)
            if first_close == -1:
                i += 1
                continue
            first_row = _row_canon(items, i + 1, first_close)
            end = first_close
            rows = 1
            while _canon(_get(items, end + 1)) == "," and _canon(_get(items, end + 2)) == "(":
                close = _matching_close(items, end + 2)
                if close == -1 or _row_canon(items, end + 2, close) != first_row:
                    break
                end = close
                rows += 1
            out.extend(items[i + 1 : first_close + 1])
            i = end if rows > 1 else first_close
            if rows > 1:
                batch = True
        i += 1
    return out, batch


def _no_space_before(item: _Item, prev: _Item) -> bool:
    c = item.canon
    if c in (",", ")", "]", ";", ".", "::"):
        return True
    if prev.canon in ("(", "[", ".", "::"):
        return True
    if c == "(":
        if prev.kind == "quoted":
            return True
        if prev.kind == "word":
            return prev.canon not in _SPACE_BEFORE_PAREN
        return False
    if c == "[":
        return prev.kind in ("word", "quoted") or prev.canon in (")", "]")
    return False


def _render(items: Sequence[_Item]) -> str:
    numbers: dict[str, int] = {}
    counter = 0
    parts: list[str] = []
    prev: _Item | None = None
    for item in items:
        if item.out is None:
            if item.param_key is not None:
                number = numbers.get(item.param_key)
                if number is None:
                    counter += 1
                    number = counter
                numbers[item.param_key] = number
            else:
                counter += 1
                number = counter
            text = f"${number}" if item.cast is None else f"${number}::{item.cast}"
        else:
            text = item.out
        if prev is not None and not _no_space_before(item, prev):
            parts.append(" ")
        parts.append(text)
        prev = item
    return "".join(parts)


def hash_canonical(canonical: str) -> str:
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()[:16]


def normalize_tokens(tokens: Sequence[Token]) -> NormalizeResult:
    """Normalise significant (comment-free) tokens into a fingerprint and executable SQL."""
    literals: list[str] = []
    items, batch = _collapse_lists(_to_items(tokens, literals))
    # Drop a trailing statement terminator so 'SELECT 1;' and 'SELECT 1' match.
    while items and items[-1].canon == ";":
        items.pop()
    canonical = " ".join(_cast_canon(it) for it in items)
    return NormalizeResult(hash_canonical(canonical), _render(items), literals, batch)
