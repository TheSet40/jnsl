# Performance

How fast each version searches, measured by `node tests/bench.mjs` (build the versions first with
`node tests/run-all.mjs`). The bench runs the same workloads through every version's runner, plus 1.3's search on
JavaScript regular expressions where its syntax covers them, and checks that every version gave the same answers.

The figures are the best of 5 runs, in milliseconds beyond the baseline (starting the runner, reading the rows and
answering one check), on one Windows 11 laptop on 2026-12-08 and 2026-12-09. The machine was not idle, so runs varied
by up to 20 %; compare the orders of magnitude, not the last digit.

Since 3.3 each workload is timed beyond a baseline over its own rows. Before, every workload was timed beyond the
baseline of the 20 000-row list, which workloads 5 and 6 do not read (they read 4 000 short values and 200 long
ones), so their figures up to 2.2 below are too low: most of their "0 ms" was the time not spent reading the list.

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
| 7-typos | 10 misspelled queries ranked over the whole list: two searches as written, then one with typos |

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

## 2.2.0

The same bench on the same machine the same day: 2.1.0 (best of 3) and the current code (best of 5), in
milliseconds beyond the baseline. Each version was also timed against a build of 2.1.0, alternating runs, which is
steadier than these figures: there, workloads 1, 3 and 4 are 3–20 % faster in every version, and workload 2 is
2–5 % slower in C, Rust and Go (see below).

| Workload | | js | php | c | rust | go | wasm |
|---|---|---:|---:|---:|---:|---:|---:|
| 1-filter-words | 2.1.0 | 330 | 1 713 | 136 | 121 | 115 | 318 |
| | now | 268 | 1 426 | 116 | 115 | 120 | 266 |
| 2-filter-syntax | 2.1.0 | 385 | 2 148 | 139 | 158 | 148 | 414 |
| | now | 367 | 1 692 | 151 | 151 | 156 | 342 |
| 3-filter-compare | 2.1.0 | 115 | 1 239 | 22 | 26 | 48 | 115 |
| | now | 92 | 954 | 22 | 41 | 38 | 113 |
| 4-rank | 2.1.0 | 470 | 2 944 | 181 | 158 | 162 | 451 |
| | now | 426 | 2 444 | 160 | 162 | 158 | 375 |
| 6-wildcards-on-long-values | 2.1.0 | 205 | 8 | 81 | 73 | 108 | 92 |
| | now | 0 | 9 | 0 | 0 | 0 | 0 |

Rust's baseline was 48 ms in the first run and 31 ms in the second, so its figures above are the noisiest; against
its own 2.1.0 build, workload 3 is 12 % faster and workload 4 5 %.

## What made the difference

- **Remembering failures.** A search notes each (element, position) that could not lead to a match and does not try
  it again, so one search of a value takes at most elements × length steps. It does this for patterns with a
  wildcard, for patterns with 6 or more elements that may cover different lengths (optional spacing, `ö` as nothing,
  `o` or `oe`), and inside `*!` exclusions. This is what turned workload 6 from over 90 s into a tenth of a second,
  and it is what a long `öööööö…` query needs.
- **The text a match needs.** Each pattern keeps its longest run of plain ASCII letters, and every accent-free run
  (`oslo`, whose `o` also finds `ö` and `ø`), and a value that does not contain them is skipped before it is decoded.
  An ASCII value is decided on its bytes; one with more is decoded and checked on its units against the pattern's own
  alternatives. Most values in a filter never reach the matcher, and in workload 6 almost none do.
- **Skipping starts that cannot begin a match**, and in Go and Rust starts too far from the needed text.
- **A comparison reads its operand once**: whether it is a date, a version, a number or text, and its value, are
  worked out when the query is compiled.
- **Less work per value**: ASCII fast paths in decoding and whitespace, decoding offsets only for marks, and memory
  reused from row to row (stack room in C, pools in Go, per-thread lists in Rust). The WebAssembly wrapper checks the
  needed text in JavaScript and only hands over values that pass. JavaScript and PHP lower-case a value once per row;
  PHP checks the text a pattern needs on the whole row (its values joined) before it looks at any one value, since
  every call costs more there than the scan.

None of this changes an answer: the shared suite, `tests/every-letter.mjs` (every version on 1.7 million accent and
case variants) and the bench's own answer check hold every version to the reference.

## JavaScript and RegExp (3.1.0)

On rows with a short title and a long joined text of about 350 characters, 3.0's
JavaScript search was 8–20× slower than 1.3's regular expressions. A third of the time was decoding every value into
arrays of units, for every query; the rest was trying each start in a value V8's regular expressions read where it is,
stopping at the first match. A faster `decode` (reused typed arrays, a flat fold table) gained only 5–10 %.

The search's order of alternatives and of backtracking is a JavaScript regular expression's, so the JavaScript version
now translates a pattern into an equivalent `RegExp` (case through classes built from the FOLD table, not the `i`
flag) and uses it where V8's backtracking stays bounded and a value's units are its UTF-16 code units: patterns
without an exclusion and with fewer than 6 optional parts, with at most one wildcard (on values up to 1 000
characters). Everything else goes through the reference matcher, unchanged. The other versions do not need it.

5 000 such rows, 14 queries, in one process (`searchItemsWithScoring` and a matcher per query), best
of 7, on the same laptop on 2026-12-10:

| | 3.0.0 | now | regex 1.3 |
|---|---:|---:|---:|
| ranked, every query | 252 ms | 26 ms | 29 ms |
| filtered, every query | 197 ms | 15 ms | 9 ms |
| `bring*export` (one wildcard), ranked | 32 ms | 3 ms | 1 ms |

The bench, in milliseconds beyond the baseline (best of 5–7; the baseline itself varied between 130 and 160 ms):

| Workload | 3.0.0 | now | regex 1.3 |
|---|---:|---:|---:|
| 1-filter-words | 220 | 123 | 106 |
| 2-filter-syntax | 304 | 153 | 122 |
| 3-filter-compare | 76 | 78 | – |
| 4-rank | 343 | 206 | 1 110 |
| 5-mark | 0 | 0 | 0 |
| 6-wildcards-on-long-values | 0 | 0 | > 120 s |

(Workloads 5 and 6 here are against the 20 000-row baseline; see 3.3.0 below for their real cost.)

Compiling a query builds no `RegExp`: a pattern's is made the first time a value needs it, so marking (which compiles
a query per value in the bench) costs what it did. The worst case of one wildcard, `a*b` in `b` and 999 `a`, costs
0.14 ms a value through the `RegExp`, where the reference matcher with its memory of failures takes 3 ms.

## JavaScript against the regular-expression search it replaced

Two applications used the search as regular expressions (grown from 1.3) until they moved to this library. Measured in
one process on rows like theirs, best of 7 after 2 warm-ups, on one Windows 11
laptop on 2026-12-11 that was not idle (runs varied by up to 30 %; compare the ratios): 20 000 rows of ten short
columns (order number, customer, address, city, vehicle, status, priority, date, a hidden note) and 2 000 rows of a
~600-character log message. `old` is the applications' own search; the queries are words, the syntax, comparisons, a
query typed letter by letter, and on the long rows words, `&`, `|`, one and two wildcards and an exclusion.

| Workload (ms) | old | 3.1.0 | now | now / old |
|---|---:|---:|---:|---:|
| filter, 15 words | 68.8 | 103.6 | 57.8 | 0.84 |
| filter, 12 queries with syntax | 76.8 | 122.3 | 66.7 | 0.87 |
| filter, 4 comparisons | 27.4 | 30.9 | 21.8 | 0.80 |
| filter, typing `göteborg & dhl` | 74.0 | 121.0 | 67.3 | 0.91 |
| rank, 15 words | 87.4 | 146.2 | 96.0 | 1.10 |
| rank, 12 queries with syntax | 104.2 | 144.2 | 96.0 | 0.92 |
| mark 4 000 values, 27 queries | 14.6 | 28.0 | 5.7 | 0.39 |
| long rows: filter, 9 queries | 7.0 | 42.6 | 9.5 | 1.35 |
| long rows: rank | 27.1 | 80.2 | 20.6 | 0.76 |
| long rows: mark | 17.9 | 258.0 | 16.7 | 0.93 |

Through the applications' own lists, one of them with an adapter, the same workloads take 0.6–0.95 of the old time.

What made the difference, in order of effect:

- **Marks by `RegExp`** instead of decoding every value and matching unit by unit (10–20× on long values).
- **Chains for wildcards**: `kolli*b12*pall` went through the reference matcher (23× the old time on long rows); a
  chain of three `RegExp`s decides it, and gives the match where the parts have no optional accent or spacing.
- **No copy of a row** (`toTexts` was a quarter of a filter's time on short rows) and values read by key only when
  a term reaches them in ranking; a row's lists made on first use.
- **One scan per value** for a pattern and for what keeps its `RegExp` from deciding (combining marks, surrogates),
  where 3.1 tested each value for those first, then matched (a fifth of a filter's time).
- **Columns a pattern searches** worked out when compiling, not per value.

What is left: a value with a wildcard over 256 characters is still tested for combining marks before its `RegExp`
runs (the long-row filter's 1.35), and a highlight's first value is decoded.

## 3.3.0

The same bench with a baseline per workload, best of 5, 2026-12-09 and (JavaScript) 2026-12-11. Outside JavaScript
the searching code is that of 2.2 (3.0 added mark-only terms, which these workloads do not use), so workloads 1–4
measure as in 2.2; JavaScript's are those of 3.2. Workloads 5 and 6 are now measured correctly for the first time.

| Workload | js | php | c | cpp | rust | go | wasm | regex 1.3 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 0-baseline (20 000 rows) | 153 | 84 | 36 | 142 | 31 | 32 | 100 | 128 |
| 1-filter-words | 99 | 1 387 | 116 | 205 | 111 | 116 | 253 | 127 |
| 2-filter-syntax | 141 | 1 653 | 147 | 239 | 147 | 152 | 330 | 153 |
| 3-filter-compare | 87 | 959 | 24 | 70 | 36 | 38 | 107 | – |
| 4-rank | 205 | 2 428 | 158 | 243 | 153 | 160 | 367 | 1 232 |
| 5-mark | 47 | 308 | 35 | 31 | 52 | 29 | 84 | 34 |
| 6-wildcards-on-long-values | 1 | 46 | 10 | 9 | 7 | 10 | 17 | > 120 s |

Workload 5 compiles a query for each of its 4 000 values, so it measures compiling (3–4 µs a query in Rust and Go)
as much as marking; Rust is the slowest compiled version there.

## 3.4.0: exclusions in JavaScript

A pattern with an exclusion (`dhl*!export`) went through the reference matcher in JavaScript, decoding every value.
It is now a `RegExp` with the exclusion as a lookahead, `(?![^]*?export)`, bounded like one wildcard (values up to
1 000 characters). Filtering in one process, two columns (a title of 20 characters and a text of Swedish words), four
exclusion queries, best of 7, on the same laptop on 2026-12-13, against the same code with the `RegExp`s turned off:

| Rows | before (reference matcher) | now |
|---|---:|---:|
| 20 000, text of 60 characters | 68 ms | 10 ms |
| 2 000, text of 600 characters | 101 ms | 4 ms |

The worst case of the bound, `a*!b` on 999 `a` and a `b`, costs 0.3 ms a value, where the reference matcher takes
7 ms. The bench does not move: one of workload 2's 20 queries has an exclusion (143 ms, against 141 ms in 3.3.0).

The other leftovers were measured the same way and left as they are: `göteborg*dhl*pall` (two wildcards, an optional
accent) on 600 characters takes 74 ms against the reference matcher's 106, through the chain that rules values out;
one wildcard with accents on 2 000 characters 43 against 33; values with combining marks 32 against 32. A `RegExp` of
two wildcards could backtrack the length cubed, and values with combining marks need decoding.

## After 3.4.0: the wrappers

The bench on 2026-12-13 (best of 5): C++ took up to twice C's time in workloads 1–4 (209 ms against 114 in
workload 1), though it is the C core behind a header. The header converted a row's values into a `std::vector` for
every check, growing it value by value; it now converts them on the stack (up to 32 values, a vector beyond that):

| Workload | c | cpp before | cpp now |
|---|---:|---:|---:|
| 1-filter-words | 117 | 209 | 110 |
| 2-filter-syntax | 145 | 236 | 142 |
| 3-filter-compare | 21 | 67 | 22 |
| 4-rank | 156 | 237 | 146 |

WebAssembly is now built for speed (`opt-level = 3`, it was `"s"`), in 3.5.0. Best of 10 runs, with the module's
size and its size gzipped:

| Build | bytes | gzip | 1-filter-words | 2-filter-syntax | 3-filter-compare | 4-rank | 5-mark |
|---|---:|---:|---:|---:|---:|---:|---:|
| `"s"` (until 3.4) | 99 754 | 43 421 | 256 | 335 | 103 | 369 | 85 |
| `"s"`, the `jnsl` crate `3` | 114 191 | 45 613 | 244 | 316 | 90 | 350 | 79 |
| `3` (3.5.0) | 127 913 | 49 757 | 236 | 306 | 84 | 340 | 77 |
| `"s"`, both crates `3` | 137 194 | 52 447 | 233 | 301 | 80 | 333 | 77 |
| `2` | 122 985 | 48 483 | 245 | 320 | 91 | 355 | 75 |

`3` for the whole module is about as fast as the largest build and the simplest setting: 6 KB more gzipped for
8–18 % less time. Only the search crate at `3` keeps half the gain for 2 KB. `wasm-opt` (Binaryen) was not tried: it
would add a tool to the build.

Looked at the same day and left as they are:

- **The WebAssembly wrapper** already hands over only the values that have the text a query needs; what is left is
  copying them in as UTF-8 (about 80 of workload 1's 252 ms) and the module itself.
- **JavaScript comparisons** (workload 3: 99 ms against C's 21) read only a value's code points, but `decode` also
  makes its folded units and offsets. Reading the code units of an ASCII value instead saved about 12 %; the rest is
  spread over the comparison and the row.
- **PHP**: decoding and matching the values that pass the shortcuts is half of workload 1 (1 508 ms, or 842 with it
  stubbed out); the other half is calls per row. Taken up next (below).

## After 3.5.0: PHP with PCRE

PHP now tests a value that passes the shortcuts with the pattern as a PCRE expression (JavaScript's translation, in
PCRE syntax), where the value is valid UTF-8 without combining marks and the pattern within the JavaScript limits.
The bench on 2026-12-13 (best of 5; this PHP has no PCRE JIT):

| Workload | php before | php now |
|---|---:|---:|
| 1-filter-words | 1 387 | 779 |
| 2-filter-syntax | 1 656 | 887 |
| 3-filter-compare | 934 | 956 |
| 4-rank | 2 440 | 2 103 |
| 5-mark | 306 | 321 |

Comparisons and marks do not use it, and ranking still decodes a matching value for its similarity. The worst case
of the bound, `a*!b` on 999 `a` and a `b`, costs 7 ms a value, where the elements take 173 ms.
`php/tests/fastPaths.php` gave the elements' answers on 3.6 million checks (three seeds of 200 000 queries).

## Typos

A list in which nothing matches is searched again with typos, so workload 7 is what a misspelled query costs. Per query
over 20 000 rows of seven values, on 2026-12-15 (best of 3–5): C, C++, Rust and Go 50–75 ms, WebAssembly 110, JavaScript
150, PHP 370–530. The bench asks twice whether anything matches as written; a caller does so once. A value that lacks more of the
query's letters than it may have typos is ruled out before the table of typos is made.

PHP took 1 700 ms at first, decoding every value and filling the table unit by unit. It now looks for pieces of the query of
which any match has at least one unchanged, natively in the value's plain form, and makes the table only around them
(`Core::typosAt`; `php/tests/fastPaths.php` checks it against the whole table).

Searches that find something as written are as fast as in 3.6: in alternating runs of JavaScript and PHP against 3.6
(workloads 1, 2, 4 and 5, 9 runs each), the medians differed by −7 to +6 %, in both directions.

## 5.0.0: every accented letter

A letter finds every accented form of it (`a` has 37 forms, it had 4). Best of 3 runs of 4.1.0 and then 5.0.0 on 2026-12-29, in
milliseconds, 4.1.0 → 5.0.0:

| Workload | js | php | c | rust | go | wasm |
|---|---:|---:|---:|---:|---:|---:|
| 1-filter-words | 110 → 110 | 750 → 927 | 103 → 128 | 113 → 132 | 109 → 153 | 236 → 196 |
| 2-filter-syntax | 140 → 151 | 866 → 1 138 | 132 → 152 | 146 → 156 | 143 → 181 | 307 → 218 |
| 3-filter-compare | 95 → 94 | 928 → 913 | 24 → 23 | 37 → 36 | 40 → 37 | 97 → 94 |
| 4-rank | 210 → 207 | 2 036 → 2 218 | 145 → 174 | 166 → 178 | 153 → 196 | 344 → 304 |
| 5-mark | 49 → 62 | 334 → 449 | 33 → 35 | 52 → 53 | 30 → 34 | 81 → 87 |
| 6-wildcards-on-long-values | 0 → 2 | 6 → 11 | 8 → 7 | 7 → 3 | 10 → 8 | 15 → 14 |
| 7-typos | 1 294 → 1 281 | 4 075 → 4 331 | 544 → 590 | 653 → 679 | 695 → 761 | 1 002 → 953 |

Trying the forms one by one made the compiled versions about 3× slower. They now look first for a byte that can begin an
accented form, and compare only the written letter where there is none; JavaScript and PHP match the forms as one class. WebAssembly
is faster because its wrapper now asks for the longest text of a query, accented forms included, before it hands a value over.

## Where it is still slow

- **PHP** is 6–14× slower than the compiled versions: about 1 µs per row and query is calls, before any work;
  comparisons, ranking's similarity and marks still decode a value.
- **JavaScript** patterns with optional parts and a wildcard (or an exclusion) on values over 1 000 characters, with
  two wildcards and optional parts, or with both a wildcard and an exclusion, still go through the reference matcher,
  as do values with combining marks or surrogates.
- **Workload 2 in C, Rust and Go** is 2–5 % slower than in 2.1.0: a value with the strict text but not an accent-free
  run (`oslo` and a value with an `l`) costs a scan and an ASCII check where deciding it by matching was about as
  cheap, and the larger pattern costs a little everywhere. Skipping the check for short values was slower still.
- **Marks compile a query per value in the bench**, and compiling now reads the accents table for every alternative
  (`plainLetterOf`): about 1 µs per query.
