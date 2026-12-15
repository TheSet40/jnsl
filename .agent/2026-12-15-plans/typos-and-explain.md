# Typo tolerance, and telling what a search looked at

🔴 Complex: a change to the reference, ported to PHP, C, Rust and Go and wrapped in C++ and WebAssembly. Each port is a
step of its own, held by the shared suite.

## Why

- `skelelf` (for `skelleft`) finds nothing: substrings are found already, misspellings are not.
- A list cannot show which columns a query searched, that `cty:oslo` names no column, or which columns of a row matched.

## Decisions

- **`typos` is an option of compiling a query**: `fallback` (default), `always`, `off`. `matches` and `score` see one row,
  so with `fallback` they stay exact; what searches a whole list (`rank`, JavaScript's item functions) searches again with
  typos when no row matched.
- One typo (a missing, extra, wrong or swapped letter) from 4 letters, two from 8. Only for plain `contains` text: never
  with a digit, an anchor, a wildcard, an exclusion or a comparison, nor in a negated term.
- A typo match ranks below every other match (with the default loose weight and equal column weights).
- `withTypos(query)` and `forRows(query, rows)` for callers with their own loop; `describe(query)`; `explain(query, row)`.
- The first matching column, not the best, stays what `score` reports: changing it would change rankings.

## Steps

- [x] 1. Spec, and the suite's new lines: `T` (mode), `K` (rank a list), `D` (describe), `E` (explain).
  - Validation: `node tools/build-cases.mjs --check`.
- [x] 2. Reference (`js/`), cases written by hand, random cases, own tests.
  - Validation: `node tests/run-all.mjs js`, `npm run typecheck`, `node tests/fast-paths.mjs`; the old cases unchanged.
- [x] 3. PHP.
  - Validation: `node tests/run-all.mjs php`, `php php/tests/fastPaths.php`.
- [x] 4. C and C++.
  - Validation: `node tests/run-all.mjs c cpp`.
- [x] 5. Rust and WebAssembly.
  - Validation: `node tests/run-all.mjs rust wasm`.
- [x] 6. Go.
  - Validation: `node tests/run-all.mjs go`.
- [x] 7. READMEs, ARCHITECTURE (caveats), CHANGELOG; bench before and after.
  - Validation: `node tests/run-all.mjs`; exact searches no slower in `tests/bench.mjs`.
- [x] 8. PHP's typo search 5 times faster (the bench showed 1.7 s per misspelled query on 20 000 rows).
  - Validation: `php php/tests/fastPaths.php` against the whole table.

- [x] 9. 4.0.0: version numbers, Go's module path, the changelog, and what makes a major, minor or patch release.
  - Validation: `node tests/run-all.mjs`.

Not done: merging, pushing, tags (`v4.0.0`, `go/v4.0.0`) and the GitHub release.
