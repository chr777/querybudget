"""QueryBudget for Python: catch N+1 queries and enforce query budgets on PostgreSQL.

Integrations (import the one you use):

* ``querybudget.psycopg``    psycopg 3 connections
* ``querybudget.sqlalchemy`` SQLAlchemy engines (any PostgreSQL driver)
* ``querybudget.django``     Django (add ``"querybudget.django"`` to INSTALLED_APPS)
* pytest plugin              registered automatically; ``--querybudget`` enables capture
"""

from ._version import __version__
from .budget import (
    QueryBudgetError,
    QueryBudgetWarning,
    assert_no_n_plus_one,
    check_scope,
    describe_scope,
    make_budget,
    query_budget,
    track_queries,
)
from .config import ConfigError, Settings, load_settings
from .runtime import (
    Scope,
    begin_query,
    build_capture,
    configure,
    current_scope,
    end_query,
    flush_capture,
    ignore_queries,
    is_capture_enabled,
    record_query,
    register_internal_path,
    serialize_capture,
)
from .sql import FINGERPRINT_VERSION, analyze_sql, fingerprint

__all__ = [
    "FINGERPRINT_VERSION",
    "ConfigError",
    "QueryBudgetError",
    "QueryBudgetWarning",
    "Scope",
    "Settings",
    "__version__",
    "analyze_sql",
    "assert_no_n_plus_one",
    "begin_query",
    "build_capture",
    "check_scope",
    "configure",
    "current_scope",
    "describe_scope",
    "end_query",
    "fingerprint",
    "flush_capture",
    "ignore_queries",
    "is_capture_enabled",
    "load_settings",
    "make_budget",
    "query_budget",
    "record_query",
    "register_internal_path",
    "serialize_capture",
    "track_queries",
]
