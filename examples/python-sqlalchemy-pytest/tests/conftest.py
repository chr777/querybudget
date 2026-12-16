from __future__ import annotations

import os
from collections.abc import Iterator

import pytest
from sqlalchemy import Engine, create_engine, insert
from sqlalchemy.orm import Session

import querybudget.sqlalchemy
from app.models import Author, Base, Book

URL = os.environ.get("DATABASE_URL", "postgresql://postgres:postgres@localhost:54329/querybudget")


@pytest.fixture(scope="session")
def engine() -> Iterator[Engine]:
    engine = create_engine(URL.replace("postgresql://", "postgresql+psycopg://", 1).replace("postgres://", "postgresql+psycopg://", 1))
    # Fixture setup runs outside test scopes, so creating and seeding the tables is not recorded.
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        conn.execute(insert(Author), [{"id": i, "name": f"Author {i}"} for i in range(1, 9)])
        conn.execute(insert(Book), [{"id": i, "author_id": 1 + i % 8, "title": f"Book {i}"} for i in range(1, 41)])
    # Record every statement executed through this engine into the current test's scope.
    uninstall = querybudget.sqlalchemy.instrument(engine)
    yield engine
    uninstall()
    engine.dispose()


@pytest.fixture
def session(engine: Engine) -> Iterator[Session]:
    with Session(engine) as session:
        yield session
