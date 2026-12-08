# Performance

How fast each version searches, measured by `node tests/bench.mjs` (build the versions first with
`node tests/run-all.mjs`). The bench runs the same workloads through every version's runner, plus 1.3's search on
JavaScript regular expressions where its syntax covers them, and checks that every version gave the same answers.

The figures are the best of 5 runs, in milliseconds beyond the baseline (starting the runner, reading the rows and
answering one check), on one Windows 11 laptop on 2026-12-08. The machine was not idle, so runs varied by up to
20 %; compare the orders of magnitude, not the last digit.

## Workloads

20 000 rows of seven columns (id, company and kind, city, priority, date and time, version, a note of a few words),
drawn by a fixed generator (`tools/gen-bench.mjs`).

| Workload | What |
|---|---|
| 1-filter-words | about 20 plain queries (`dhl`, `göteborg`, `goteborg`, `åkeri`, `12`, `x`, …): does each row match |
| 2-filter-syntax | about 20 queries with the syntax: `&`, `\|`, column terms, `*`, `^`, `$`, `!`, `*!` |
| 3-filter-compare | 10 comparisons: dates, numbers, versions, text |
| 4-rank | about 20 queries ranked: the matched column and similarity of every row |
| 5-mark | 4 000 values marked |
| 6-wildcards-on-long-values | 6 queries with several wildcards against 200 values of 2 000 characters |

## 2.0.0 and 2.1.0

| Workload | | js | php | c | rust | go | wasm | regex 1.3 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 1-filter-words | 2.0 | 1 116 | 38 499 | 892 | 1 282 | 1 010 | 1 637 | 96 |
| | 2.1 | 254 | 1 663 | 151 | 135 | 115 | 299 | |
| 2-filter-syntax | 2.0 | 1 165 | 38 320 | 889 | 1 368 | 1 069 | 1 686 | 113 |
| | 2.1 | 407 | 2 006 | 140 | 164 | 144 | 373 | |
| 3-filter-compare | 2.0 | 83 | 1 692 | 74 | 85 | 69 | 210 | – |
| | 2.1 | 128 | 1 216 | 21 | 40 | 43 | 119 | |
| 4-rank | 2.0 | 1 150 | 33 505 | 993 | 1 326 | 1 042 | 1 577 | 943 |
| | 2.1 | 490 | 2 833 | 181 | 175 | 161 | 420 | |
| 5-mark | 2.0 | 38 | 343 | 17 | 35 | 34 | 5 | 0 |
| | 2.1 | 52 | 264 | 0 | 21 | 1 | 29 | |
| 6-wildcards-on-long-values | 2.0 | > 90 s | > 90 s | > 90 s | > 90 s | > 90 s | > 90 s | > 60 s |
| | 2.1 | 210 | 0 | 75 | 84 | 93 | 95 | |

C++ is the C core behind a wrapper and measures like C; its runner starts slower (baseline about 140 ms against
40 ms), which hides its small figures. 0 ms means within the noise of the baseline: PHP's long-value workload is
almost all rejected before decoding, because every query in it needs a text no value has.

## What made the difference

- **Remembering failures.** A search notes each (element, position) that could not lead to a match and does not try
  it again, so one search of a value takes at most elements × length steps. It does this for patterns with a
  wildcard, for patterns with 6 or more elements that may cover different lengths (optional spacing, `ö` as nothing,
  `o` or `oe`), and inside `*!` exclusions. This is what turned workload 6 from over 90 s into a tenth of a second,
  and it is what a long `öööööö…` query needs.
- **The text a match needs.** Each pattern keeps its longest run of plain ASCII letters (PHP keeps every run, and an
  accent-free form), and a value that does not contain it is skipped before it is decoded. Most values in a filter
  never reach the matcher.
- **Skipping starts that cannot begin a match**, and in Go and Rust starts too far from the needed text.
- **Less work per value**: ASCII fast paths in decoding and whitespace, decoding offsets only for marks, and memory
  reused from row to row (stack room in C, pools in Go, per-thread lists in Rust). The WebAssembly wrapper checks the
  needed text in JavaScript and only hands over values that pass.

None of this changes an answer: the shared suite, `tests/every-letter.mjs` (every version on 1.7 million accent and
case variants) and the bench's own answer check hold every version to the reference.

## Where it is still slow

- **PHP** is 5–10× slower than the compiled versions; comparisons decode every value and analyse the operand per row.
- **JavaScript** is behind 1.3's regular expressions on plain filters (250–400 ms against 100–150 ms for 20 queries
  over 20 000 rows: about 1 µs per row and query). It ranks 2.5× faster than 1.3, and 1.3 never finishes workload 6.
- **Comparisons** (workload 3) allocate per row in most versions; precomputing the operand's kind is the next step.
- **A pattern needs only its longest plain run**: `oslo` needs only `l`, because `o` has accent alternatives. PHP's
  accent-free form fixes that and could be ported.
