"""Pure analysis (N+1 detection and budgets), in parity with @querybudget/core."""

from .budget import BUDGET_METRICS, counted_queries, evaluate_budget
from .nplusone import DEFAULT_N_PLUS_ONE, N_PLUS_ONE_KINDS, detect_n_plus_one
from .trace import ScopeRef, ScopeTrace, Statement, TraceQuery, is_utility, make_ref, scope_key

__all__ = [
    "BUDGET_METRICS",
    "DEFAULT_N_PLUS_ONE",
    "N_PLUS_ONE_KINDS",
    "ScopeRef",
    "ScopeTrace",
    "Statement",
    "TraceQuery",
    "counted_queries",
    "detect_n_plus_one",
    "evaluate_budget",
    "is_utility",
    "make_ref",
    "scope_key",
]
