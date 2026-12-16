"""Shared test helpers (imported as ``support``)."""

from __future__ import annotations

import os
import re
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
CONFORMANCE = ROOT / "conformance"
DATABASE_URL = os.environ.get("DATABASE_URL", "postgresql://postgres:postgres@localhost:54329/querybudget")
# SQLAlchemy needs the dialect and driver in the scheme; libpq accepts postgres:// and postgresql://.
SQLALCHEMY_URL = re.sub(r"^postgres(?:ql)?://", "postgresql+psycopg://", DATABASE_URL, count=1)


def database_available() -> bool:
    try:
        import psycopg

        with psycopg.connect(DATABASE_URL, connect_timeout=2):
            return True
    except Exception:  # noqa: BLE001
        return False


# Skipped locally without a database; in CI a missing database is a failure.
requires_db = pytest.mark.skipif(
    not os.environ.get("CI") and not database_available(),
    reason="PostgreSQL not reachable (docker compose up -d --wait, or set DATABASE_URL)",
)
