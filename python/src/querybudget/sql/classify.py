"""Statement classification. Port of ``packages/core/src/sql/classify.ts``."""

from __future__ import annotations

import re
from collections.abc import Sequence
from typing import Literal, NamedTuple

from .lexer import Token

SqlCommand = Literal["SELECT", "INSERT", "UPDATE", "DELETE", "MERGE", "TRANSACTION", "UTILITY", "DDL", "COPY", "EXPLAIN", "CALL", "OTHER"]

_COMMAND_BY_WORD: dict[str, SqlCommand] = {
    "select": "SELECT", "values": "SELECT", "table": "SELECT",
    "insert": "INSERT", "update": "UPDATE", "delete": "DELETE", "merge": "MERGE",
    "begin": "TRANSACTION", "start": "TRANSACTION", "commit": "TRANSACTION", "end": "TRANSACTION",
    "rollback": "TRANSACTION", "abort": "TRANSACTION", "savepoint": "TRANSACTION", "release": "TRANSACTION",
    "set": "UTILITY", "reset": "UTILITY", "show": "UTILITY", "discard": "UTILITY", "deallocate": "UTILITY",
    "listen": "UTILITY", "unlisten": "UTILITY", "notify": "UTILITY", "load": "UTILITY", "lock": "UTILITY",
    "prepare": "UTILITY", "execute": "UTILITY",
    "create": "DDL", "alter": "DDL", "drop": "DDL", "truncate": "DDL", "comment": "DDL", "grant": "DDL",
    "revoke": "DDL", "reindex": "DDL", "cluster": "DDL", "vacuum": "DDL", "analyze": "DDL", "refresh": "DDL",
    "security": "DDL", "import": "DDL",
    "copy": "COPY", "explain": "EXPLAIN", "call": "CALL", "do": "CALL",
}  # fmt: skip

DATA_COMMANDS: frozenset[str] = frozenset({"SELECT", "INSERT", "UPDATE", "DELETE", "MERGE"})
WRITE_COMMANDS: frozenset[str] = frozenset({"INSERT", "UPDATE", "DELETE", "MERGE"})

# Functions whose argument syntax uses FROM: extract(year FROM ts), substring(s FROM 2).
_FROM_FUNCTIONS = frozenset({"extract", "substring", "trim", "overlay", "position"})
_PSEUDO_RELATIONS = frozenset({"stdin", "stdout"})

# Words that terminate a table reference (and therefore are never aliases).
_CLAUSE_WORDS = frozenset(
    [
        "where",
        "join",
        "inner",
        "left",
        "right",
        "full",
        "cross",
        "natural",
        "on",
        "using",
        "group",
        "order",
        "limit",
        "offset",
        "union",
        "except",
        "intersect",
        "window",
        "having",
        "for",
        "returning",
        "set",
        "values",
        "fetch",
        "select",
        "default",
        "when",
        "then",
        "outer",
        "lateral",
        "tablesample",
        "do",
        "overriding",
        "with",
        "as",
    ]
)


class Classification(NamedTuple):
    command: SqlCommand
    tables: list[str]
    write_tables: list[str]
    statement_count: int


def _tok(tokens: Sequence[Token], i: int) -> Token | None:
    return tokens[i] if 0 <= i < len(tokens) else None


def _lower(tok: Token | None) -> str:
    return tok.text.lower() if tok is not None and tok.kind == "word" else ""


def _text(tok: Token | None) -> str | None:
    return None if tok is None else tok.text


def _relation_part(tok: Token) -> str:
    if tok.kind == "quoted":
        return tok.text[1:-1].replace('""', '"')
    return tok.text.lower()


def _is_name_token(tok: Token | None) -> bool:
    return tok is not None and tok.kind in ("word", "quoted")


def _skip_parens(tokens: Sequence[Token], open_at: int) -> int:
    """Index of the matching ')' for the '(' at open_at, or len(tokens)."""
    depth = 0
    for i in range(open_at, len(tokens)):
        t = tokens[i].text
        if t == "(":
            depth += 1
        elif t == ")":
            depth -= 1
            if depth == 0:
                return i
    return len(tokens)


def _read_relation(tokens: Sequence[Token], at: int, column_list: bool = False) -> tuple[str, int] | None:
    """Read ``[ONLY] name[.name...] [[AS] alias]``. None for subqueries and functions."""
    i = at
    while _lower(_tok(tokens, i)) in ("only", "lateral"):
        i += 1
    first = _tok(tokens, i)
    if first is None or not _is_name_token(first):
        return None
    if first.kind == "word" and first.text.lower() in _CLAUSE_WORDS:
        return None
    parts = [_relation_part(first)]
    i += 1
    while _text(_tok(tokens, i)) == "." and _is_name_token(_tok(tokens, i + 1)):
        parts.append(_relation_part(tokens[i + 1]))
        i += 2
    if _text(_tok(tokens, i)) == "(" and not column_list:
        return None  # function call, e.g. FROM generate_series(...)
    current = _tok(tokens, i)
    if _lower(current) == "as":
        i += 2
    elif (_is_name_token(current) and _lower(current) not in _CLAUSE_WORDS and current is not None and current.kind != "quoted") or (
        current is not None and current.kind == "quoted"
    ):
        i += 1
    if _text(_tok(tokens, i)) == "(" and _lower(_tok(tokens, i - 2)) == "as":
        i = _skip_parens(tokens, i) + 1  # alias column list
    return ".".join(parts), i


def _skip_non_relation(tokens: Sequence[Token], at: int) -> int:
    """Skip a FROM item that is not a plain relation (subquery or function call) and its alias."""
    i = at
    while _lower(_tok(tokens, i)) in ("only", "lateral"):
        i += 1
    if _text(_tok(tokens, i)) != "(":
        if not _is_name_token(_tok(tokens, i)):
            return -1
        i += 1
        while _text(_tok(tokens, i)) == "." and _is_name_token(_tok(tokens, i + 1)):
            i += 2
        if _text(_tok(tokens, i)) != "(":
            return -1
    i = _skip_parens(tokens, i) + 1
    if _lower(_tok(tokens, i)) == "with" and _lower(_tok(tokens, i + 1)) == "ordinality":
        i += 2
    if _lower(_tok(tokens, i)) == "as":
        i += 1
    if _is_name_token(_tok(tokens, i)) and _lower(_tok(tokens, i)) not in _CLAUSE_WORDS:
        i += 1
    if _text(_tok(tokens, i)) == "(":
        i = _skip_parens(tokens, i) + 1
    return i


def _cte_names(tokens: Sequence[Token]) -> set[str]:
    """Names defined by WITH clauses, so they are not reported as tables."""
    names: set[str] = set()
    for i in range(len(tokens)):
        if _lower(tokens[i]) != "with":
            continue
        j = i + 1
        if _lower(_tok(tokens, j)) == "recursive":
            j += 1
        while _is_name_token(_tok(tokens, j)):
            names.add(_relation_part(tokens[j]))
            j += 1
            if _text(_tok(tokens, j)) == "(":
                j = _skip_parens(tokens, j) + 1
            if _lower(_tok(tokens, j)) != "as":
                break
            j += 1
            if _lower(_tok(tokens, j)) == "not":
                j += 1
            if _lower(_tok(tokens, j)) == "materialized":
                j += 1
            if _text(_tok(tokens, j)) != "(":
                break
            j = _skip_parens(tokens, j) + 1
            if _text(_tok(tokens, j)) != ",":
                break
            j += 1
    return names


def _detect_command(tokens: Sequence[Token]) -> SqlCommand:
    """The main command, looking through leading parentheses and WITH clauses."""
    i = 0
    while _text(_tok(tokens, i)) == "(":
        i += 1
    first = _lower(_tok(tokens, i))
    if first != "with":
        return _COMMAND_BY_WORD.get(first, "OTHER")
    depth = 0
    for j in range(i + 1, len(tokens)):
        t = tokens[j].text
        if t == "(":
            depth += 1
        elif t == ")":
            depth -= 1
        elif depth == 0:
            w = _lower(tokens[j])
            if w in ("select", "insert", "update", "delete", "merge", "values"):
                return _COMMAND_BY_WORD.get(w, "OTHER")
    return "SELECT"


def _count_statements(tokens: Sequence[Token]) -> int:
    count = 0
    pending = False
    depth = 0
    for tok in tokens:
        if tok.text == "(":
            depth += 1
        elif tok.text == ")":
            depth -= 1
        if tok.text == ";" and depth <= 0:
            if pending:
                count += 1
            pending = False
        else:
            pending = True
    return count + 1 if pending else count


def classify_tokens(tokens: Sequence[Token]) -> Classification:
    """Classify significant (comment-free) tokens."""
    command = _detect_command(tokens)
    tables: dict[str, None] = {}  # ordered set: first appearance wins
    writes: dict[str, None] = {}
    ctes = _cte_names(tokens)
    paren_owners: list[str] = []

    for i in range(len(tokens)):
        text = tokens[i].text
        if text == "(":
            paren_owners.append(_lower(_tok(tokens, i - 1)))
        elif text == ")" and paren_owners:
            paren_owners.pop()
        w = _lower(tokens[i])
        if w == "":
            continue
        prev_word = _lower(_tok(tokens, i - 1))
        owner = paren_owners[-1] if paren_owners else ""
        if w == "from" and (prev_word == "distinct" or owner in _FROM_FUNCTIONS):
            continue

        if w in ("from", "join", "using") or (w == "into" and prev_word not in ("insert", "merge")):
            at = i + 1
            while True:
                ref = _read_relation(tokens, at)
                if ref is not None:
                    name, nxt = ref
                    if name not in _PSEUDO_RELATIONS:
                        tables.setdefault(name, None)
                else:
                    nxt = _skip_non_relation(tokens, at)
                    if nxt == -1:
                        break
                if w != "from" or _text(_tok(tokens, nxt)) != ",":
                    break
                at = nxt + 1
            if w == "from" and prev_word == "delete":
                target = _read_relation(tokens, i + 1)
                if target is not None:
                    writes.setdefault(target[0], None)
            continue
        if w == "into" and prev_word in ("insert", "merge"):
            ref = _read_relation(tokens, i + 1, True)
            if ref is not None:
                tables.setdefault(ref[0], None)
                writes.setdefault(ref[0], None)
            continue
        if w == "copy" and i == 0:
            ref = _read_relation(tokens, i + 1, True)
            if ref is not None:
                tables.setdefault(ref[0], None)
            continue
        if w == "update" and prev_word not in ("for", "do", "key", "no"):
            ref = _read_relation(tokens, i + 1)
            if ref is not None and ref[0] not in ("set", "of"):
                tables.setdefault(ref[0], None)
                writes.setdefault(ref[0], None)

    for name in ctes:
        tables.pop(name, None)
        writes.pop(name, None)
    return Classification(command, list(tables), list(writes), _count_statements(tokens))


_DIRECTIVE = re.compile(
    r"querybudget:([a-z][a-z-]*)(?:[ \t]+([a-z][a-z-]*(?:[ \t]*,[ \t]*[a-z][a-z-]*)*))?",
    re.IGNORECASE | re.ASCII,  # JS semantics: no Unicode case folding into [a-z]
)


def extract_directives(comments: Sequence[Token]) -> list[str]:
    """``/* querybudget:ignore n-plus-one */`` -> ``["ignore:n-plus-one"]``."""
    out: set[str] = set()
    for c in comments:
        for m in _DIRECTIVE.finditer(c.text):
            name = m.group(1).lower()
            rules = m.group(2)
            if rules is None:
                out.add(name)
            else:
                for r in rules.split(","):
                    out.add(f"{name}:{r.strip().lower()}")
    return sorted(out)
