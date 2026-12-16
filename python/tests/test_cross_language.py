"""Captures written by Python must be accepted and analysed by the Node.js CLI.

Needs ``node`` and a built CLI (``pnpm build``). Skipped otherwise, unless
``QB_REQUIRE_NODE=1`` (set in CI), where a missing toolchain is a failure.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
from pathlib import Path

import pytest

from querybudget import QueryBudgetError, configure, flush_capture, query_budget, record_query, track_queries
from querybudget.config import Settings
from support import ROOT

CLI = ROOT / "packages" / "cli" / "dist" / "bin.mjs"
NODE = shutil.which("node")

if os.environ.get("QB_REQUIRE_NODE") == "1":
    assert NODE is not None and CLI.exists(), "node and a built CLI (pnpm build) are required"
pytestmark = pytest.mark.skipif(NODE is None or not CLI.exists(), reason="node or the built CLI is missing (pnpm build)")


def run_cli(*args: str, cwd: Path) -> subprocess.CompletedProcess[str]:
    assert NODE is not None
    env = {k: v for k, v in os.environ.items() if not k.startswith("QUERYBUDGET_")} | {"NO_COLOR": "1"}
    return subprocess.run([NODE, str(CLI), *args], cwd=cwd, env=env, capture_output=True, text=True, timeout=60, check=False)


def test_node_cli_analyzes_a_python_capture(tmp_path: Path) -> None:
    configure(Settings(), capture=True, directory=str(tmp_path / ".querybudget"))

    def q(sql: str, *params: object, rows: int = 1) -> None:
        record_query(sql, integration="psycopg", params=list(params), rows=rows, param_style="pyformat")

    with track_queries("test_book_list", kind="test"):
        q('SELECT "library_book"."id", "library_book"."author_id" FROM "library_book"', rows=6)
        for i in range(6):
            q('SELECT "library_author"."name" FROM "library_author" WHERE "library_author"."id" = %s LIMIT 21', i)
    with track_queries("test_fast", kind="test"):
        q('SELECT * FROM "library_book" INNER JOIN "library_author" ON ("library_book"."author_id" = "library_author"."id")', rows=6)
    assert flush_capture("python") is not None

    result = run_cli("analyze", "--format", "json", "--no-baseline", cwd=tmp_path)
    assert result.returncode == 1, result.stderr
    report = json.loads(result.stdout)
    assert report["summary"]["scopes"] == 2
    finding = report["findings"][0]
    assert finding["kind"] == "n-plus-one"
    assert finding["title"] == "N+1 query on library_author"
    assert finding["scope"]["name"] == "test_book_list"
    assert finding["source"]["file"].endswith("test_cross_language.py")

    baseline = run_cli("baseline", cwd=tmp_path)
    assert baseline.returncode == 0, baseline.stderr
    assert "2 scopes" in baseline.stdout


def test_node_cli_honours_python_inline_checks(tmp_path: Path) -> None:
    configure(Settings(), capture=True, directory=str(tmp_path / ".querybudget"))

    def n_plus_one() -> None:
        record_query("SELECT * FROM posts LIMIT %s", integration="psycopg", params=[8], rows=8, param_style="pyformat")
        for i in range(8):
            record_query("SELECT * FROM users WHERE id = %s", integration="psycopg", params=[i], param_style="pyformat")

    with track_queries("test_expects_the_n_plus_one", kind="test"):
        with pytest.raises(QueryBudgetError), query_budget(max_n_plus_one=0, name="caught"):
            n_plus_one()
        with query_budget(50, name="reference", n_plus_one={"enabled": False}):
            n_plus_one()
    assert flush_capture("python") is not None

    result = run_cli("analyze", "--format", "json", "--no-baseline", cwd=tmp_path)
    assert result.returncode == 0, result.stdout + result.stderr
    report = json.loads(result.stdout)
    assert report["status"] == "passed"
    assert report["findings"], "the caught violation is still reported, as info"
    for finding in report["findings"]:
        assert finding["severity"] == "info"
        assert finding["data"]["expected"] is True
        assert finding["scope"]["name"] == "caught"
