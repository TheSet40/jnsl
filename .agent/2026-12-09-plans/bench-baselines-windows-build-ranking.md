# Bench baselines, the Windows C/C++ build and a ranking helper

⚠️ Intermediate: two tooling fixes (no answer changes) and one addition to the public API of every version, which
is score + a sort and so cannot drift between versions, but touches seven APIs. A minor version (3.1.0; 3.3.0 once 3.1.0 and 3.2.0 were released upstream with JavaScript's RegExp paths).

## Why

- **Bench**: every workload's time is taken beyond one baseline that reads the 20 000-row list (5.3 MB). Workloads 5
  (marks, 0.46 MB) and 6 (long values, 0.83 MB) read far less, so their figures are too low, often "0 ms".
- **Windows build**: `tests/run-all.mjs` fails for C and C++ outside a Visual Studio prompt, and inside one it builds
  with NMake: the CMake on PATH (3.31) predates Visual Studio 2026 and has no generator for it. The CMake that comes
  with Visual Studio always knows its own.
- **Ranking**: every caller of `score` sorts the rows by similarity itself, and must remember to keep ties in row
  order. A blank query ranks nothing (while it filters to everything), which empties a ranked list view.

## Steps

- [x] 1. Bench: each workload is timed beyond a baseline over its own rows.
  - `tools/gen-bench.mjs` writes `baselines/<head>.txt` (the workload's group and rows and one trivial check) and
    `workloads.json` (workload -> baseline).
  - `tests/bench.mjs` times each baseline once per version and takes each workload's off its own; the table's
    `0-baseline` row stays the 20 000-row one.
  - Validation: `node tests/bench.mjs c rust` gives non-zero figures for workloads 5 and 6, the same answers check.
- [x] 2. Windows build: `tests/versions.mjs` puts Visual Studio's own CMake (newest first) before PATH on Windows.
  - Validation: with fresh `c/build` and `cpp/build`, `node tests/run-all.mjs c cpp` passes from a plain shell.
- [x] 3. Ranking helper in every version: the rows that match, best first, ties in row order, each with its index,
  column and similarity (exactly `score`'s).
  - JavaScript: `rank(query, rows)` in `core.ts` and `rankItems(items, query, columns, options)` in `index.ts`;
    WebAssembly's wrapper the same two. PHP: `Query::rank($rows)` / `rankValues($rows)`, keyed by the row's key.
    Rust: `Query::rank(rows) -> Vec<Ranked>`. Go: `(*Query).Rank(rows) []Ranked`. C: `jnsl_search_rank` into a
    caller's array. C++: `query::rank(rows)`.
  - Validation: each version's own test checks order, ties and a non-matching row; `node tests/run-all.mjs` passes.
- [x] 4. Docs: the helper in each README and the README's "Using it"; a note that a blank query ranks nothing;
  `docs/performance.md` figures for workloads 5 and 6 from the new bench; CHANGELOG 3.3.0; versions in
  `package.json`, `composer.json` (if versioned), `Cargo.toml` files.
  - Validation: `node tests/run-all.mjs` once more; read the diff.
- [x] 5. Commit (no tag, no push).
  - Validation: clean working tree.
