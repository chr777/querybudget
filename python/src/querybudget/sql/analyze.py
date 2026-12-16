"""SQL analysis entry points. Port of ``packages/core/src/sql/analyze.ts``."""

from __future__ import annotations

from dataclasses import dataclass

from .classify import SqlCommand, classify_tokens, extract_directives
from .lexer import ParamStyle, Token, tokenize
from .normalize import normalize_tokens

FINGERPRINT_VERSION = 1
"""Bumped whenever a change alters any fingerprint (it invalidates baselines). Same as the Node.js package."""


@dataclass(frozen=True, slots=True)
class SqlAnalysis:
    fingerprint: str
    """16 hex chars; equal for statements that differ only in literals, placeholders, formatting or comments."""
    normalized: str
    """Single-line SQL with every constant replaced by a ``$n`` placeholder. Safe to persist."""
    command: SqlCommand
    tables: tuple[str, ...]
    write_tables: tuple[str, ...]
    param_count: int
    statement_count: int
    batch: bool
    directives: tuple[str, ...]
    literals: tuple[str, ...]
    """Inline literal values. In memory only: never persisted."""


def analyze_sql(sql: str, param_style: ParamStyle = "numeric") -> SqlAnalysis:
    """Analyse one SQL string. Pure and deterministic; never raises."""
    significant: list[Token] = []
    comments: list[Token] = []
    param_count = 0
    for t in tokenize(sql, param_style):
        if t.kind == "comment":
            comments.append(t)
        else:
            significant.append(t)
            if t.kind == "param":
                param_count += 1
    norm = normalize_tokens(significant)
    cls = classify_tokens(significant)
    return SqlAnalysis(
        fingerprint=norm.fingerprint,
        normalized=norm.normalized,
        command=cls.command,
        tables=tuple(cls.tables),
        write_tables=tuple(cls.write_tables),
        param_count=param_count,
        statement_count=cls.statement_count,
        batch=norm.batch,
        directives=tuple(extract_directives(comments)),
        literals=tuple(norm.literals),
    )


def fingerprint(sql: str, param_style: ParamStyle = "numeric") -> str:
    return analyze_sql(sql, param_style).fingerprint


class SqlAnalysisCache:
    """Bounded memo for :func:`analyze_sql`; evicts the oldest half when full."""

    def __init__(self, max_entries: int = 5000) -> None:
        self._max = max(1, max_entries)
        self._entries: dict[tuple[str, str], SqlAnalysis] = {}

    def __len__(self) -> int:
        return len(self._entries)

    def get(self, sql: str, param_style: ParamStyle = "numeric") -> SqlAnalysis:
        key = (param_style, sql)
        hit = self._entries.get(key)
        if hit is not None:
            return hit
        analysis = analyze_sql(sql, param_style)
        if len(self._entries) >= self._max:
            for old in list(self._entries)[: -(-self._max // 2)]:
                del self._entries[old]
        self._entries[key] = analysis
        return analysis

    def clear(self) -> None:
        self._entries.clear()
