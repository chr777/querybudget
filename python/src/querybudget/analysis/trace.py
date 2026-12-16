"""Scope traces: executions joined with statement metadata. Port of ``analysis/trace.ts``."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

UTILITY_COMMANDS = frozenset({"TRANSACTION", "UTILITY"})


def is_utility(command: str) -> bool:
    """BEGIN/COMMIT/SAVEPOINT/SET/SHOW...: excluded from counts unless ``countUtility`` is set."""
    return command in UTILITY_COMMANDS


@dataclass(frozen=True, slots=True)
class Statement:
    sql: str
    command: str
    tables: tuple[str, ...]
    write_tables: tuple[str, ...]
    batch: bool

    def to_json(self) -> dict[str, Any]:
        return {
            "sql": self.sql,
            "command": self.command,
            "tables": list(self.tables),
            "writeTables": list(self.write_tables),
            "batch": self.batch,
        }


@dataclass(frozen=True, slots=True)
class TraceQuery:
    seq: int
    scope_id: str
    fingerprint: str
    statement: Statement
    start_ms: float
    duration_ms: float | None
    rows: int | None
    values_hash: str | None
    param_count: int
    source: dict[str, Any] | None
    directives: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class ScopeRef:
    key: str
    name: str
    kind: str
    file: str | None

    def to_json(self) -> dict[str, Any]:
        return {"key": self.key, "name": self.name, "kind": self.kind, "file": self.file}


@dataclass(frozen=True, slots=True)
class ScopeTrace:
    """One scope with every query it contains (its own and its descendants'), in execution order."""

    id: str
    kind: str
    name: str
    file: str | None
    concurrent: bool
    ref: ScopeRef
    queries: tuple[TraceQuery, ...]
    child_ids: tuple[str, ...] = field(default=())


def scope_key(kind: str, file: str | None, name: str) -> str:
    return f"{kind}:{file or ''}:{name}"


def make_ref(kind: str, file: str | None, name: str) -> ScopeRef:
    return ScopeRef(scope_key(kind, file, name), name, kind, file)
