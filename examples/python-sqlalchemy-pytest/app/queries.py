from __future__ import annotations

import os
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session, selectinload

from .models import Author


def _serialize(authors: list[Author]) -> list[dict[str, Any]]:
    return [{"id": a.id, "name": a.name, "books": [b.title for b in a.books]} for a in authors]


def list_authors_naive(session: Session) -> list[dict[str, Any]]:
    """The N+1: `a.books` lazy-loads, one SELECT per author."""
    authors = list(session.scalars(select(Author).order_by(Author.id)))
    return _serialize(authors)


def list_authors(session: Session) -> list[dict[str, Any]]:
    """The fix: `selectinload` fetches the books of every author in one more query."""
    authors = list(session.scalars(select(Author).options(selectinload(Author.books)).order_by(Author.id)))
    return _serialize(authors)


def authors_page(session: Session) -> list[dict[str, Any]]:
    """What the "page" uses. EXAMPLE_NAIVE=1 switches back to the N+1 (see README.md)."""
    return list_authors_naive(session) if os.environ.get("EXAMPLE_NAIVE") == "1" else list_authors(session)
