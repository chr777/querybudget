# Conformance vectors

QueryBudget ships two implementations of its SQL fingerprinting, N+1 detection
and budget evaluation: TypeScript (`packages/core`) and Python (`python/`).
Capture files from both languages are analysed by the same CLI, so both
implementations **must** produce identical results.

These JSON files are the contract:

| File                  | Verified by                                                                              |
| --------------------- | ---------------------------------------------------------------------------------------- |
| `sql-cases.json`      | Input SQL statements (hand-written) and equivalence groups                               |
| `sql-expected.json`   | Golden output for every case (generated from the TypeScript reference, reviewed by hand) |
| `analysis-cases.json` | Scope query traces with the expected N+1 findings and budget violations                  |

Both test suites (`packages/core/test/conformance.test.ts` and
`python/tests/test_conformance.py`) load these files and fail on any
difference.

## Changing the fingerprint algorithm

Any change that alters `sql-expected.json` changes fingerprints, which
invalidates committed baselines. Such a change must:

1. bump `FINGERPRINT_VERSION` in both implementations,
2. regenerate the golden file: `QB_UPDATE_CONFORMANCE=1 pnpm test conformance`,
3. review the diff of `sql-expected.json` line by line,
4. be called out in the changelog as a baseline-invalidating change.
