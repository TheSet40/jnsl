# Search performance pass (after 2.1.0)

⚠️ Intermediate: answer-preserving optimisations, reference first, then each port; held by the shared suite,
`tests/every-letter.mjs` and the bench's answer check. No answer, API or file format changes.

## Baseline (2026-12-08, best of 3, ms beyond the baseline)

| Workload | js | php | c | go |
|---|---:|---:|---:|---:|
| 1-filter-words | 330 | 1713 | 136 | 115 |
| 2-filter-syntax | 385 | 2148 | 139 | 148 |
| 3-filter-compare | 115 | 1239 | 22 | 48 |
| 4-rank | 470 | 2944 | 181 | 162 |
| 5-mark | 0 | 271 | 0 | 1 |
| 6-wildcards-on-long-values | 205 | 8 | 81 | 108 |

JS profile (workloads 1 and 4): `hasRequired` (a lower-cased copy per value), `decode` (three holey arrays per
value), `run`, and per-call `zeros`/`failures`/`firstUnits`. Workload 3: `decode` and `orderAgainst` re-analysing
the operand on every row.

## Steps

- [x] 1. Reference (`js/src/search/core.ts`)
  - Done: the plain (accent-free) required texts, ported from PHP, checked on units for non-ASCII values;
    `requiredIn` checks the strict text first; a value lower-cased once per row; the comparison operand analysed
    once (`comparisonOf`). Tried and dropped (slower in V8): an ASCII loop instead of `toLowerCase`, packed arrays in
    `decode`, a row-level joined check. A case-insensitive RegExp prefilter would be faster but breaks "no regular
    expressions" in the reference.
  - Comparison operand analysed once when compiling (its kind: date, version, number or text; the parsed decimal),
    `orderAgainst` reads only the value per row.
  - `firstUnits` kept on the pattern; `run`'s `positions`/`tried` reused instead of allocated per `find`.
  - `hasRequired` without a lower-cased copy for ASCII values (fall back to `toLowerCase` for others).
  - `decode` into packed arrays.
  - Validation: `node tests/run-all.mjs js`, `node tests/every-letter.mjs js`, bench js before/after.
- [x] 2. PHP: the operand analysed once; profile workloads 1–4 and remove what dominates.
  - Done: `comparisonOf`; a value lower-cased once per row; the strict text checked inline in the column loops;
    `hasRequired` on the row's values joined (one native scan per row); ASCII values without capitals decoded with
    one `unpack`. 16–22 % on workloads 1–4.
  - Validation: `node tests/run-all.mjs php`, every-letter php, bench.
- [x] 3. C (and C++ through it), Go: the operand analysed once; profile-driven per-value savings.
  - Done: `comparison_of` / `comparisonOf`; the plain runs as element ranges, checked on bytes and, for non-ASCII
    values, on the units against the elements' own alternatives (the reference does the same).
- [x] 4. Rust (and WebAssembly), if a toolchain is available: the operand analysed once.
  - Done: `Comparison::new` with `OperandKind`; the plain runs as in C. Tried and dropped: skipping the plain check
    for short values (slower). New shared cases in `14-shortcuts.json`, recorded and checked against 2.1.0's reference.
  - Validation: `node tests/run-all.mjs rust wasm`, every-letter, bench.
- [x] 5. `docs/performance.md`: new figures and the "Where it is still slow" list brought up to date.
  - Done: same-day before/after table, CHANGELOG "Unreleased", ARCHITECTURE caveats (shortcuts; the workload-2 cost).
  - Validation: bench answers agree across versions.
