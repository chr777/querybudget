"""Per-request scopes and budgets for Django.

    MIDDLEWARE = [..., "querybudget.django.middleware.QueryBudgetMiddleware"]
    QUERYBUDGET = {
        "request_budget": {"max_queries": 20, "max_n_plus_one": 0},
        "on_violation": "log",   # or "raise" (useful in tests), or "ignore"
    }

The scope is named after the resolved URL pattern (``GET books/<int:pk>/``),
never the raw path with its ids or query string.
"""

from __future__ import annotations

import logging
import re
from collections.abc import Callable
from typing import Any

from asgiref.sync import iscoroutinefunction, markcoroutinefunction

from ..budget import QueryBudgetError, check_scope, describe_scope, make_budget
from ..runtime import Scope, close_scope, open_scope

logger = logging.getLogger("querybudget")

_ID_SEGMENT = re.compile(r"/(?:\d+|[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}|[0-9a-fA-F]{24,})(?=/|$)")


def request_name(request: Any) -> str:
    match = getattr(request, "resolver_match", None)
    route = getattr(match, "route", None) if match is not None else None
    if route:
        return f"{request.method} {route}"
    return f"{request.method} {_ID_SEGMENT.sub('/:id', request.path)}"


def _options() -> tuple[dict[str, Any] | None, str]:
    from django.conf import settings

    config = getattr(settings, "QUERYBUDGET", {}) or {}
    raw = config.get("request_budget")
    budget = make_budget(**raw) if raw else None
    mode = config.get("on_violation", "log")
    if mode not in ("log", "raise", "ignore"):
        raise ValueError("QUERYBUDGET['on_violation'] must be 'log', 'raise' or 'ignore'")
    return budget, mode


class QueryBudgetMiddleware:
    sync_capable = True
    async_capable = True

    def __init__(self, get_response: Callable[[Any], Any]) -> None:
        self.get_response = get_response
        self.budget, self.mode = _options()
        if iscoroutinefunction(get_response):
            markcoroutinefunction(self)

    def __call__(self, request: Any) -> Any:
        if iscoroutinefunction(self):
            return self.__acall__(request)
        scope, token = open_scope(request_name(request), "request", budget=self.budget)
        failed = True
        try:
            response = self.get_response(request)
            failed = False
            return response
        finally:
            scope.name = request_name(request)
            close_scope(scope, token, "failed" if failed else "passed")
            if not failed:
                self._report(scope)

    async def __acall__(self, request: Any) -> Any:
        scope, token = open_scope(request_name(request), "request", budget=self.budget)
        failed = True
        try:
            response = await self.get_response(request)
            failed = False
            return response
        finally:
            scope.name = request_name(request)
            close_scope(scope, token, "failed" if failed else "passed")
            if not failed:
                self._report(scope)

    def _report(self, scope: Scope) -> None:
        if self.budget is None or self.mode == "ignore":
            return
        trace, findings = check_scope(scope, self.budget)
        problems = [f for f in findings if f["severity"] != "info"]
        if not problems:
            return
        message = describe_scope(trace, problems, f'Query budget exceeded in "{scope.name}":')
        if self.mode == "raise" and any(f["severity"] in ("error", "critical") for f in problems):
            raise QueryBudgetError(message, problems, len(trace.queries))
        logger.warning(message)
