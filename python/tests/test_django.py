"""Django + pytest-django end to end, in a subprocess with its own settings."""

from __future__ import annotations

import json
import os
from urllib.parse import urlparse

import pytest

from support import DATABASE_URL, requires_db

pytest.importorskip("django")
pytest.importorskip("pytest_django")

pytestmark = requires_db

url = urlparse(DATABASE_URL)

SETTINGS = f"""
SECRET_KEY = "test-only"
DEBUG = False
ALLOWED_HOSTS = ["testserver"]
USE_TZ = True
ROOT_URLCONF = "library.urls"
INSTALLED_APPS = ["django.contrib.contenttypes", "querybudget.django", "library"]
MIDDLEWARE = ["querybudget.django.middleware.QueryBudgetMiddleware"]
QUERYBUDGET = {{"request_budget": {{"max_queries": 3}}, "on_violation": "log"}}
DATABASES = {{
    "default": {{
        "ENGINE": "django.db.backends.postgresql",
        "NAME": {url.path.lstrip("/")!r},
        "USER": {url.username!r},
        "PASSWORD": {url.password!r},
        "HOST": {url.hostname!r},
        "PORT": {str(url.port or 5432)!r},
        "TEST": {{"NAME": "test_querybudget_py_" + str({os.getpid()})}},
    }}
}}
DEFAULT_AUTO_FIELD = "django.db.models.BigAutoField"
"""

MODELS = """
from django.db import models

class Author(models.Model):
    name = models.CharField(max_length=100)

class Book(models.Model):
    author = models.ForeignKey(Author, related_name="books", on_delete=models.CASCADE)
    title = models.CharField(max_length=100)
"""

VIEWS = """
from django.http import JsonResponse
from .models import Author, Book

def books_slow(request):
    return JsonResponse({"books": [[b.title, b.author.name] for b in Book.objects.order_by("id")]})

def books_fast(request):
    return JsonResponse({"books": [[b.title, b.author.name] for b in Book.objects.select_related("author").order_by("id")]})

def author(request, pk):
    a = Author.objects.get(pk=pk)
    return JsonResponse({"name": a.name, "books": [b.title for b in a.books.all()]})
"""

URLS = """
from django.urls import path
from . import views

urlpatterns = [
    path("books/slow/", views.books_slow),
    path("books/fast/", views.books_fast),
    path("authors/<int:pk>/", views.author),
]
"""

TESTS = """
import pytest
from querybudget import assert_no_n_plus_one, query_budget
from library.models import Author, Book

@pytest.fixture
def library(db):
    for i in range(5):
        a = Author.objects.create(name=f"author {i}")
        Book.objects.create(author=a, title=f"book {i}")

@pytest.mark.django_db
@pytest.mark.query_budget(max_queries=1)
def test_fast_list_marker(client, library):
    assert client.get("/books/fast/").status_code == 200

@pytest.mark.django_db
@pytest.mark.query_budget(max_queries=1)
def test_slow_list_marker(client, library):
    assert client.get("/books/slow/").status_code == 200

@pytest.mark.django_db
def test_slow_list_no_n_plus_one(client, library):
    with assert_no_n_plus_one():
        client.get("/books/slow/")

@pytest.mark.django_db
def test_author_page(client, library):
    pk = Author.objects.first().pk
    with query_budget(max_queries=2) as budget:
        assert client.get(f"/authors/{pk}/").status_code == 200
    assert budget.scope.count == 2
"""


def test_django_project(pytester: pytest.Pytester) -> None:
    pytester.makepyfile(settings=SETTINGS)
    pkg = pytester.mkpydir("library")
    (pkg / "models.py").write_text(MODELS)
    (pkg / "views.py").write_text(VIEWS)
    (pkg / "urls.py").write_text(URLS)
    pytester.makepyfile(test_library=TESTS)
    pytester.makeini("[pytest]\nDJANGO_SETTINGS_MODULE = settings\n")

    result = pytester.runpytest_subprocess("-p", "no:cacheprovider", "-p", "no:asyncio", "--querybudget", "--create-db", "-q")
    result.assert_outcomes(passed=2, failed=2)
    out = result.stdout.str()
    assert 'Query budget exceeded in "test_slow_list_marker"' in out
    assert "6 queries executed; the inline budget allows 1 queries." in out
    assert "N+1 query on library_author" in out
    # The request middleware logs its own (log mode) violation of the 3-query request budget.
    assert 'Query budget exceeded in "GET books/slow/"' in out

    capture_file = next((pytester.path / ".querybudget" / "captures").glob("pytest-main-*.json"))
    capture = json.loads(capture_file.read_text())
    scopes = {s["name"]: s for s in capture["scopes"]}
    assert scopes["test_fast_list_marker"]["queryCount"] == 0  # the request scope holds them
    request = next(s for s in capture["scopes"] if s["kind"] == "request" and s["parent"] == scopes["test_fast_list_marker"]["id"])
    assert request["name"] == "GET books/fast/" and request["queryCount"] == 1
    assert {q["integration"] for q in capture["queries"]} == {"django"}
    assert "author 1" not in capture_file.read_text()
    assert any(s["name"] == "GET authors/<int:pk>/" for s in capture["scopes"])
