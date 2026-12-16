from app.queries import authors_page


# An ordinary test with no QueryBudget assertions: `pytest --querybudget` records its
# queries and `querybudget analyze` checks them (N+1 detection + the budget rule in
# querybudget.config.json, which gives this test a 2-query budget).
def test_authors_page(session):
    authors = authors_page(session)
    assert len(authors) == 8
    assert all(len(a["books"]) == 5 for a in authors)
