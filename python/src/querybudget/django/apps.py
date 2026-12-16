from __future__ import annotations

from django.apps import AppConfig


class QueryBudgetConfig(AppConfig):  # type: ignore[misc]
    name = "querybudget.django"
    label = "querybudget"
    verbose_name = "QueryBudget"

    def ready(self) -> None:
        from django.db import connections
        from django.db.backends.signals import connection_created

        from . import install

        # Wrappers live on connection objects, which Django creates lazily per
        # thread: hook every new one, and any that already exist.
        connection_created.connect(install, dispatch_uid="querybudget.django.install")
        for connection in connections.all(initialized_only=True):
            install(connection)
