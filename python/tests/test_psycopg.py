from __future__ import annotations

import asyncio
from collections.abc import Iterator

import pytest

from support import DATABASE_URL, requires_db

psycopg = pytest.importorskip("psycopg")
from psycopg import sql  # noqa: E402

import querybudget.psycopg as qb_psycopg  # noqa: E402
from querybudget import QueryBudgetError, assert_no_n_plus_one, query_budget, track_queries  # noqa: E402

pytestmark = requires_db

SCHEMA = """
DROP TABLE IF EXISTS py_books, py_authors;
CREATE TABLE py_authors (id serial PRIMARY KEY, name text NOT NULL);
CREATE TABLE py_books (id serial PRIMARY KEY, author_id int NOT NULL REFERENCES py_authors(id), title text NOT NULL);
INSERT INTO py_authors (name) SELECT 'author ' || g FROM generate_series(1, 6) g;
INSERT INTO py_books (author_id, title) SELECT a.id, 'book ' || a.id || '-' || g FROM py_authors a, generate_series(1, 2) g;
"""


@pytest.fixture(scope="module")
def _schema() -> Iterator[None]:
    with psycopg.connect(DATABASE_URL, autocommit=True) as conn:
        conn.execute(SCHEMA)
        yield
        conn.execute("DROP TABLE IF EXISTS py_books, py_authors")


@pytest.fixture
def conn(_schema: None) -> Iterator[psycopg.Connection]:
    with psycopg.connect(DATABASE_URL, autocommit=True) as c:
        yield qb_psycopg.instrument(c)


def books_one_by_one(conn: psycopg.Connection) -> list[str]:
    titles = []
    for (author_id,) in conn.execute("SELECT id FROM py_authors ORDER BY id").fetchall():
        titles += [t for (t,) in conn.execute("SELECT title FROM py_books WHERE author_id = %s", (author_id,))]
    return titles


def test_records_statements_rows_and_normalized_sql(conn: psycopg.Connection) -> None:
    with track_queries("loop") as scope:
        titles = books_one_by_one(conn)
    assert len(titles) == 12
    assert scope.count == 7
    lookups = scope.queries[1:]
    assert {q.analysis.normalized for q in lookups} == {"SELECT title FROM py_books WHERE author_id = $1"}
    assert [q.rows for q in scope.queries] == [6, 2, 2, 2, 2, 2, 2]
    assert len({q.params["valuesHash"] for q in lookups}) == 6
    assert scope.queries[0].connection is not None and scope.queries[0].connection["database"] == "querybudget"
    assert scope.queries[0].integration == "psycopg"


def test_detects_the_n_plus_one_and_accepts_the_join(conn: psycopg.Connection) -> None:
    with pytest.raises(QueryBudgetError, match="N\\+1 query on py_books"), assert_no_n_plus_one():
        books_one_by_one(conn)
    with query_budget(max_queries=1, max_n_plus_one=0):
        rows = conn.execute("SELECT a.name, b.title FROM py_authors a JOIN py_books b ON b.author_id = a.id").fetchall()
    assert len(rows) == 12


def test_errors_composed_sql_executemany_and_server_cursors(conn: psycopg.Connection) -> None:
    with track_queries() as scope:
        with pytest.raises(psycopg.errors.UndefinedTable):
            conn.execute("SELECT * FROM py_missing WHERE id = %s", (1,))
        conn.execute(sql.SQL("SELECT count(*) FROM {} WHERE id > %s").format(sql.Identifier("py_authors")), (0,))
        with conn.cursor() as cur:
            cur.executemany("UPDATE py_books SET title = title WHERE id = %s", [(1,), (2,), (3,)])
        with conn.transaction(), conn.cursor(name="qb_named") as named:
            named.execute("SELECT id FROM py_books WHERE author_id = %s", (1,))
            assert len(named.fetchall()) == 2
    statements = [q.analysis.normalized for q in scope.queries]
    assert scope.queries[0].error == {"code": "42P01"}
    assert 'SELECT count(*) FROM "py_authors" WHERE id > $1' in statements
    assert statements.count("UPDATE py_books SET title = title WHERE id = $1") == 1
    assert "SELECT id FROM py_books WHERE author_id = $1" in statements


def test_uninstall_and_idempotence(conn: psycopg.Connection) -> None:
    factory = conn.cursor_factory
    assert qb_psycopg.instrument(conn).cursor_factory is factory
    qb_psycopg.uninstall(conn)
    with track_queries() as scope:
        conn.execute("SELECT 1")
    assert scope.count == 0


def test_async_connections_and_concurrent_scopes(_schema: None) -> None:
    async def scenario() -> list[int]:
        async with await psycopg.AsyncConnection.connect(DATABASE_URL, autocommit=True) as aconn:
            qb_psycopg.instrument(aconn)

            async def lookups(n: int) -> int:
                with track_queries(f"task {n}") as scope:
                    for i in range(n):
                        await aconn.execute("SELECT title FROM py_books WHERE id = %s", (i + 1,))
                return scope.count

            # One connection serialises the queries; each task still sees only its own.
            return list(await asyncio.gather(*(lookups(n) for n in (1, 2, 3))))

    assert asyncio.run(scenario()) == [1, 2, 3]
