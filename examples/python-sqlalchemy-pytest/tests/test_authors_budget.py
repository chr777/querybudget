import pytest
from sqlalchemy.orm import Session

from app.queries import list_authors, list_authors_naive
from querybudget import QueryBudgetError, assert_no_n_plus_one, query_budget


# Explicit assertions: these fail the test run itself, with or without the CLI.
@pytest.mark.query_budget(max_queries=2)
def test_list_authors_needs_two_queries(session):
    assert len(list_authors(session)) == 8


def test_list_authors_has_no_n_plus_one(session):
    with assert_no_n_plus_one():
        list_authors(session)


def test_the_naive_version_is_reported_as_an_n_plus_one(session):
    with pytest.raises(QueryBudgetError, match=r"N\+1"), query_budget(max_n_plus_one=0):
        list_authors_naive(session)


def test_both_versions_return_the_same_data(engine):
    with Session(engine) as a, Session(engine) as b:
        with query_budget(name="naive reference", n_plus_one={"enabled": False}):
            naive = list_authors_naive(a)
        assert list_authors(b) == naive
