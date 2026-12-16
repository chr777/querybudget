"""Django integration.

Add ``"querybudget.django"`` to ``INSTALLED_APPS``: every database connection
then records its queries through Django's documented execute wrappers
(any backend driver: psycopg 3 or psycopg2). Optionally add
``"querybudget.django.middleware.QueryBudgetMiddleware"`` to give each request
its own scope and budget.
"""

from __future__ import annotations

from typing import Any

from ..runtime import begin_query, end_query

__all__ = ["execute_wrapper", "install"]

_MARK = "_querybudget_wrapper"


def _connection_info(connection: Any) -> dict[str, Any]:
    name = connection.settings_dict.get("NAME")
    return {"id": f"django-{connection.alias}", "database": str(name) if name is not None else None}


def make_execute_wrapper(connection: Any) -> Any:
    info = _connection_info(connection)

    def execute_wrapper(execute: Any, sql: str, params: Any, many: bool, context: dict[str, Any]) -> Any:
        handle = begin_query(sql, "pyformat")
        if handle is None:
            return execute(sql, params, many, context)
        try:
            result = execute(sql, params, many, context)
        except BaseException as error:
            end_query(handle, integration="django", params=params, error=error, connection=info)
            raise
        cursor = context.get("cursor")
        rows = getattr(cursor, "rowcount", -1)
        end_query(handle, integration="django", params=params, rows=rows if isinstance(rows, int) and rows >= 0 else None, connection=info)
        return result

    setattr(execute_wrapper, _MARK, True)
    return execute_wrapper


def install(connection: Any, **_: Any) -> None:
    """Attach the QueryBudget execute wrapper to a connection (idempotent)."""
    if any(getattr(w, _MARK, False) for w in connection.execute_wrappers):
        return
    connection.execute_wrappers.append(make_execute_wrapper(connection))


def execute_wrapper(connection: Any) -> Any:
    """For code that manages wrappers itself: ``with connection.execute_wrapper(querybudget.django.execute_wrapper(connection))``."""
    return make_execute_wrapper(connection)
