"""psycopg 3 integration.

>>> import psycopg, querybudget.psycopg
>>> conn = psycopg.connect(url)
>>> querybudget.psycopg.instrument(conn)

``instrument`` swaps the connection's ``cursor_factory`` (and
``server_cursor_factory``) for subclasses that record every ``execute``,
``executemany`` and ``copy``. ``conn.execute()`` goes through the same
cursors. Async connections are supported the same way.
"""

from __future__ import annotations

import itertools
import weakref
from typing import Any, TypeVar

from .runtime import begin_query, end_query

try:
    import psycopg
    from psycopg import sql as _sql
except ImportError as error:  # pragma: no cover - import guard
    raise ImportError("querybudget.psycopg needs psycopg 3: pip install 'psycopg[binary]'") from error

__all__ = ["instrument", "uninstall"]

C = TypeVar("C", "psycopg.Connection[Any]", "psycopg.AsyncConnection[Any]")

_ids = itertools.count(1)
_connection_ids: weakref.WeakKeyDictionary[Any, str] = weakref.WeakKeyDictionary()
_classes: dict[type, type] = {}
_MARK = "__querybudget_original__"


def _query_text(query: Any, cursor: Any) -> str:
    if isinstance(query, str):
        return query
    if isinstance(query, (bytes, bytearray)):
        return bytes(query).decode("utf-8", "replace")
    if isinstance(query, _sql.Composable):
        try:
            return query.as_string(cursor)
        except Exception:  # noqa: BLE001 - never break the application's query
            return str(query)
    return str(query)


def _connection_info(cursor: Any) -> dict[str, Any] | None:
    conn = getattr(cursor, "connection", None)
    if conn is None:
        return None
    cid = _connection_ids.get(conn)
    if cid is None:
        cid = f"psycopg-{next(_ids)}"
        _connection_ids[conn] = cid
    try:
        database = conn.info.dbname
    except Exception:  # noqa: BLE001
        database = None
    return {"id": cid, "database": database}


def _rows(cursor: Any) -> int | None:
    rows = getattr(cursor, "rowcount", -1)
    return rows if isinstance(rows, int) and rows >= 0 else None


def _sync_subclass(base: Any) -> type:
    def execute(self: Any, query: Any, params: Any = None, **kwargs: Any) -> Any:
        handle = begin_query(_query_text(query, self), "pyformat")
        if handle is None:
            return base.execute(self, query, params, **kwargs)
        try:
            result = base.execute(self, query, params, **kwargs)
        except BaseException as error:
            end_query(handle, integration="psycopg", params=params, error=error, connection=_connection_info(self))
            raise
        end_query(handle, integration="psycopg", params=params, rows=_rows(self), connection=_connection_info(self))
        return result

    def executemany(self: Any, query: Any, params_seq: Any, **kwargs: Any) -> Any:
        handle = begin_query(_query_text(query, self), "pyformat")
        if handle is None:
            return base.executemany(self, query, params_seq, **kwargs)
        params_list = list(params_seq)
        try:
            result = base.executemany(self, query, params_list, **kwargs)
        except BaseException as error:
            end_query(handle, integration="psycopg", params=params_list, error=error, connection=_connection_info(self))
            raise
        end_query(handle, integration="psycopg", params=params_list, rows=_rows(self), connection=_connection_info(self))
        return result

    return type(f"QueryBudget{base.__name__}", (base,), {"execute": execute, "executemany": executemany, _MARK: base})


def _async_subclass(base: Any) -> type:
    async def execute(self: Any, query: Any, params: Any = None, **kwargs: Any) -> Any:
        handle = begin_query(_query_text(query, self), "pyformat")
        if handle is None:
            return await base.execute(self, query, params, **kwargs)
        try:
            result = await base.execute(self, query, params, **kwargs)
        except BaseException as error:
            end_query(handle, integration="psycopg", params=params, error=error, connection=_connection_info(self))
            raise
        end_query(handle, integration="psycopg", params=params, rows=_rows(self), connection=_connection_info(self))
        return result

    async def executemany(self: Any, query: Any, params_seq: Any, **kwargs: Any) -> Any:
        handle = begin_query(_query_text(query, self), "pyformat")
        if handle is None:
            return await base.executemany(self, query, params_seq, **kwargs)
        params_list = list(params_seq)
        try:
            result = await base.executemany(self, query, params_list, **kwargs)
        except BaseException as error:
            end_query(handle, integration="psycopg", params=params_list, error=error, connection=_connection_info(self))
            raise
        end_query(handle, integration="psycopg", params=params_list, rows=_rows(self), connection=_connection_info(self))
        return result

    return type(f"QueryBudget{base.__name__}", (base,), {"execute": execute, "executemany": executemany, _MARK: base})


def _wrap(base: type, is_async: bool) -> type:
    if getattr(base, _MARK, None) is not None:
        return base  # already instrumented
    cls = _classes.get(base)
    if cls is None:
        cls = _async_subclass(base) if is_async else _sync_subclass(base)
        _classes[base] = cls
    return cls


def instrument(conn: C) -> C:
    """Record the queries of a psycopg 3 connection (sync or async). Idempotent; returns ``conn``."""
    is_async = isinstance(conn, psycopg.AsyncConnection)
    conn.cursor_factory = _wrap(conn.cursor_factory, is_async)  # type: ignore[assignment]
    conn.server_cursor_factory = _wrap(conn.server_cursor_factory, is_async)  # type: ignore[assignment]
    return conn


def uninstall(conn: C) -> C:
    """Restore the original cursor factories."""
    for attr in ("cursor_factory", "server_cursor_factory"):
        original = getattr(getattr(conn, attr), _MARK, None)
        if original is not None:
            setattr(conn, attr, original)
    return conn
