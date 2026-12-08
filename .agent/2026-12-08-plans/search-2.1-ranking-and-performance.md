# Search 2.1: direct matches rank first, and performance

⚠️ Intermediate: one reference change ported to four languages, held by the shared suite. Measured before and after.

## Why

- **Ranking** (feedback on 2.0.0): accents and spacing should stay optional, but a match of exactly what was written must
  rank high, unless configured otherwise. In 2.0 a value found only through an optional accent ranks the same as one
  that has the text as written, and the match that is ranked is the first one, direct or not (`o` in `Göteborg o` is
  ranked on the `ö`).
- **Performance** was left for 2.1: the matcher can take exponential time, a value is decoded into arrays per row,
  and nothing skips positions that cannot match.

## Ranking

- A match is **direct** when the pattern also matches with every written character standing only for itself, whatever
  its case: no accent alternatives, no optional or implied spacing. Each pattern gets these strict elements beside
  its loose ones.
- The similarity of a `contains` term is measured on the first direct match when there is one, else on the first
  loose match that covers something.
- A similarity that does not come from a direct match is multiplied by the query's **loose weight**, an option of
  compiling a query: default 0.9; 1 ranks loose matches as direct ones (2.0's ranking, apart from which match is measured).
- Rows found and marks made do not change.

## Performance (no answer changes)

- Remember failed (element, position) pairs within one search of a value, so backtracking is at most elements × length.
- Skip start positions whose first character cannot begin the pattern.
- Cheaper whitespace and accent-table lookups; no rescanning in `comparisonFrom`.
- Per language: whatever makes decoding a value cheaper without changing a result.

## Steps

- [x] 1. `tests/bench.mjs` and `tools/gen-bench.mjs`: one workload (filter, rank, mark, hard cases) run through every
  version's runner, plus the 1.3 regex implementation as a baseline; figures for 2.0.0 in `docs/performance.md`.
  - Validation: the bench runs for every version and its answers agree between versions.
- [x] 2. Reference and spec: direct matches and the loose weight; cases with hand-written expectations for the ranking
  rules, the suite's `W` line for the option.
  - Validation: `node tests/run-all.mjs js`; the ranking cases read through.
- [x] 3. Reference: the performance changes; cases that only finish with them (nested wildcards on long values).
  - Validation: no expectation changes from step 3; bench figures before and after.
- [x] 4. PHP, C (C++), Rust (WebAssembly), Go: ported, each with its own decoding improvements.
  - Validation: `node tests/run-all.mjs`; bench figures per version.
- [ ] 5. 2.1.0: CHANGELOG, `docs/performance.md` with the new figures, caveats updated, tags `v2.1.0` and `go/v2.1.0`.
  - Validation: clean clone passes; then push.
