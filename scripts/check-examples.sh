#!/usr/bin/env bash
# Runs every example end to end against PostgreSQL (docker compose or $DATABASE_URL):
#   the fixed code must pass `querybudget analyze`, the N+1 (EXAMPLE_NAIVE=1) must fail it.
# Needs: pnpm install && pnpm build (Node), uv (Python).
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cli=(node "$root/packages/cli/dist/bin.mjs")

expect_analyze() { # <expected exit code> <label>
  local expected=$1 label=$2 code=0
  "${cli[@]}" analyze --no-color >"$tmp/out.txt" 2>&1 || code=$?
  if [[ $code -ne $expected ]]; then
    cat "$tmp/out.txt"
    echo "FAIL: $label: querybudget analyze exited $code, expected $expected" >&2
    exit 1
  fi
  if [[ $expected -eq 1 ]] && ! grep -q "N+1 query on" "$tmp/out.txt"; then
    cat "$tmp/out.txt"
    echo "FAIL: $label: the N+1 was not reported" >&2
    exit 1
  fi
  echo "ok: $label (exit $code)"
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "== examples/node-pg-vitest"
cd "$root/examples/node-pg-vitest"
"${cli[@]}" capture -- pnpm exec vitest run
expect_analyze 0 "node: fixed code passes"
EXAMPLE_NAIVE=1 "${cli[@]}" capture -- pnpm exec vitest run
expect_analyze 1 "node: N+1 regression fails"

echo "== examples/python-sqlalchemy-pytest"
cd "$root/examples/python-sqlalchemy-pytest"
uv run --quiet pytest -q --querybudget
expect_analyze 0 "python: fixed code passes"
EXAMPLE_NAIVE=1 uv run --quiet pytest -q --querybudget
expect_analyze 1 "python: N+1 regression fails"
