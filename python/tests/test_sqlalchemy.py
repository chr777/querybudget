from __future__ import annotations

import asyncio
from collections.abc import Iterator

import pytest

from support import DATABASE_URL, requires_db

sqlalchemy = pytest.importorskip("sqlalchemy")
from sqlalchemy import ForeignKey, String, create_engine, select, text  # noqa: E402
from sqlalchemy.exc import ProgrammingError  # noqa: E402
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, relationship, selectinload  # noqa: E402

import querybudget.sqlalchemy as qb_sqlalchemy  # noqa: E402
from querybudget import QueryBudgetError, assert_no_n_plus_one, query_budget, track_queries  # noqa: E402

pytestmark = requires_db
URL = DATABASE_URL.replace("postgresql://", "postgresql+psycopg://", 1)


class Base(DeclarativeBase):
    pass


class Author(Base):
    __tablename__ = "sa_authors"
    id: Mapped[int] = mapped_column(primary_key=True)
    name: Mapped[str] = mapped_column(String(100))
    books: Mapped[list[Book]] = relationship(back_populates="author", order_by="Book.id")


class Book(Base):
    __tablename__ = "sa_books"
    id: Mapped[int] = mapped_column(primary_key=True)
    author_id: Mapped[int] = mapped_column(ForeignKey("sa_authors.id"))
    title: Mapped[str] = mapped_column(String(100))
    author: Mapped[Author] = relationship(back_populates="books")


@pytest.fixture(scope="module")
def engine() -> Iterator[sqlalchemy.Engine]:
    engine = create_engine(URL)
    Base.metadata.drop_all(engine)
    Base.metadata.create_all(engine)
    with Session(engine) as session:
        session.add_all(Author(name=f"author {i}", books=[Book(title=f"book {i}-{j}") for j in range(2)]) for i in range(6))
        session.commit()
    uninstall = qb_sqlalchemy.instrument(engine)
    yield engine
    uninstall()
    Base.metadata.drop_all(engine)
    engine.dispose()


def test_lazy_loading_in_a_loop_is_an_n_plus_one(engine: sqlalchemy.Engine) -> None:
    with Session(engine) as session, pytest.raises(QueryBudgetError) as info, assert_no_n_plus_one():
        for author in session.scalars(select(Author).order_by(Author.id)):
            _ = [b.title for b in author.books]
    finding = next(f for f in info.value.findings if f["kind"] == "n-plus-one")
    assert finding["title"] == "N+1 query on sa_books"
    assert finding["executions"] == 6
    assert finding["data"]["parentMatch"] is True
    assert finding["source"]["file"] == "tests/test_sqlalchemy.py"
    assert "WHERE $1::INTEGER = sa_books.author_id" in finding["sql"]


def test_selectinload_fits_a_two_query_budget(engine: sqlalchemy.Engine) -> None:
    with Session(engine) as session, query_budget(max_queries=2, max_n_plus_one=0) as budget:
        authors = session.scalars(select(Author).options(selectinload(Author.books))).all()
        assert sum(len(a.books) for a in authors) == 12
    assert budget.scope is not None
    assert [q.analysis.command for q in budget.scope.queries] == ["SELECT", "SELECT"]
    assert budget.scope.queries[1].analysis.batch is True


def test_errors_are_recorded_with_their_sqlstate(engine: sqlalchemy.Engine) -> None:
    with track_queries() as scope, engine.connect() as conn, pytest.raises(ProgrammingError):
        conn.execute(text("SELECT * FROM sa_missing"))
    assert scope.queries[-1].error == {"code": "42P01"}
    assert scope.queries[-1].analysis.normalized == "SELECT * FROM sa_missing"


def test_instrument_is_idempotent(engine: sqlalchemy.Engine) -> None:
    assert qb_sqlalchemy.instrument(engine) is qb_sqlalchemy.instrument(engine)
    with track_queries() as scope, engine.connect() as conn:
        conn.execute(text("SELECT 1"))
    assert scope.count == 1


def test_async_engine(engine: sqlalchemy.Engine) -> None:
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

    async def scenario() -> list[int]:
        aengine = create_async_engine(URL.replace("+psycopg", "+psycopg_async"))
        uninstall = qb_sqlalchemy.instrument(aengine)

        async def load(n: int) -> int:
            with track_queries(f"task {n}") as scope:
                async with AsyncSession(aengine) as session:
                    for i in range(n):
                        await session.get(Book, i + 1)
            return scope.count

        try:
            return list(await asyncio.gather(*(load(n) for n in (1, 2, 3))))
        finally:
            uninstall()
            await aengine.dispose()

    assert asyncio.run(scenario()) == [1, 2, 3]
