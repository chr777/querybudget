"""Ignore rules and glob matching. Port of ``analysis/ignore.ts``."""

from __future__ import annotations

import re
from collections.abc import Mapping
from functools import lru_cache
from typing import Any

from .trace import ScopeRef


@lru_cache(maxsize=512)
def _glob_regex(pattern: str) -> re.Pattern[str]:
    parts = [".*" if c == "*" else "." if c == "?" else re.escape(c) for c in pattern]
    source = re.sub(r"(\.\*)+", ".*", "".join(parts))
    return re.compile(source, re.DOTALL)


def glob_match(pattern: str, value: str) -> bool:
    """``*`` matches any run of characters, ``?`` one character. Anchored, case-sensitive."""
    return _glob_regex(pattern).fullmatch(value) is not None


def scope_matches(pattern: str, name: str, file: str | None) -> bool:
    """True when a scope matches a glob by name, by "file > name", or by file."""
    if glob_match(pattern, name):
        return True
    if file is None:
        return False
    return glob_match(pattern, f"{file} > {name}") or glob_match(pattern, file)


_REGEX_LITERAL = re.compile(r"^/(.+)/([a-z]*)$", re.DOTALL)
_FLAGS = {"i": re.IGNORECASE, "m": re.MULTILINE, "s": re.DOTALL}


@lru_cache(maxsize=512)
def _sql_regex(source: str, flags: str) -> re.Pattern[str] | None:
    value = 0
    for f in flags:
        value |= _FLAGS.get(f, 0)
    try:
        return re.compile(source, value)
    except re.error:
        return None


def sql_pattern_matches(pattern: str, sql: str) -> bool:
    """``/regex/flags`` patterns are regular expressions; anything else is a case-insensitive substring."""
    m = _REGEX_LITERAL.match(pattern)
    if m is None:
        return pattern.lower() in sql.lower()
    regex = _sql_regex(m.group(1), m.group(2))
    return regex is not None and regex.search(sql) is not None


def is_ignored(rule: Mapping[str, Any], fingerprint: str, sql: str, scope: ScopeRef | None) -> bool:
    """A rule matches when every field it specifies matches."""
    if "fingerprint" in rule and rule["fingerprint"] != fingerprint:
        return False
    if "pattern" in rule and not sql_pattern_matches(str(rule["pattern"]), sql):
        return False
    return not ("scope" in rule and (scope is None or not scope_matches(str(rule["scope"]), scope.name, scope.file)))
