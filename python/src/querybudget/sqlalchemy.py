"""SQLAlchemy integration (any PostgreSQL driver: psycopg, psycopg2, asyncpg, pg8000).

>>> from sqlalchemy import create_engine
>>> import querybudget.sqlalchemy
>>> engine = create_engine(url)
>>> querybudget.sqlalchemy.instrument(engine)   # AsyncEngine works too

Uses the documented ``before_cursor_execute`` / ``after_cursor_execute`` /
``handle_error`` engine events, so ORM queries, Core statements and raw
``exec_driver_sql`` calls are all recorded with the SQL actually sent.
"""

from __future__ import annotations

from collections.abc import Callable
from typing import Any

from .runtime import QueryHandle, begin_query, end_query
from .sql.lexer import ParamStyle

try:
    from sqlalchemy import event
    from sqlalchemy.engine import Engine
except ImportError as error:  # pragma: no cover - import guard
    raise ImportError("querybudget.sqlalchemy needs SQLAlchemy 2: pip install sqlalchemy") from error

__all__ = ["instrument"]

_STACK_KEY = "querybudget_handles"
_INSTALLED = "querybudget_uninstall"


def _param_style(engine: Engine) -> ParamStyle:
    # psycopg/psycopg2/pg8000 use %s / %(name)s; asyncpg uses $1.
    return "pyformat" if engine.dialect.paramstyle in ("pyformat", "format") else "numeric"


def instrument(engine: Any) -> Callable[[], None]:
    """Record every statement executed through ``engine``. Returns a function that removes the hooks."""
    sync_engine: Engine = getattr(engine, "sync_engine", engine)
    existing = sync_engine.__dict__.get(_INSTALLED)
    if existing is not None:
        return existing  # type: ignore[no-any-return]
    style = _param_style(sync_engine)
    database = sync_engine.url.database
    connection = {"id": f"sqlalchemy-{id(sync_engine):x}", "database": database}

    def before(conn: Any, cursor: Any, statement: str, parameters: Any, context: Any, executemany: bool) -> None:
        handle = begin_query(statement, style)
        conn.info.setdefault(_STACK_KEY, []).append((handle, parameters))

    def after(conn: Any, cursor: Any, statement: str, parameters: Any, context: Any, executemany: bool) -> None:
        stack = conn.info.get(_STACK_KEY)
        if not stack:
            return
        handle, params = stack.pop()
        if handle is None:
            return
        rows = getattr(cursor, "rowcount", -1)
        end_query(
            handle,
            integration="sqlalchemy",
            params=params,
            rows=rows if isinstance(rows, int) and rows >= 0 else None,
            connection=connection,
        )

    def on_error(context: Any) -> None:
        conn = context.connection
        stack = conn.info.get(_STACK_KEY) if conn is not None else None
        if not stack:
            return
        handle, params = stack.pop()
        if isinstance(handle, QueryHandle):
            end_query(handle, integration="sqlalchemy", params=params, error=context.original_exception, connection=connection)

    event.listen(sync_engine, "before_cursor_execute", before)
    event.listen(sync_engine, "after_cursor_execute", after)
    event.listen(sync_engine, "handle_error", on_error)

    def uninstall() -> None:
        event.remove(sync_engine, "before_cursor_execute", before)
        event.remove(sync_engine, "after_cursor_execute", after)
        event.remove(sync_engine, "handle_error", on_error)
        sync_engine.__dict__.pop(_INSTALLED, None)

    sync_engine.__dict__[_INSTALLED] = uninstall
    return uninstall
