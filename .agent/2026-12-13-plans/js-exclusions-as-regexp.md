# JavaScript: exclusions as RegExps

⚠️ Intermediate: a JavaScript-only change to the RegExp fast path that must give the reference's answers exactly. No
answer changes, no other version changes.

## Why

Patterns with an exclusion (`dhl*!export`) are the one leftover of the JavaScript fast path with a large gain: they
always go through the reference matcher (decoding every value), and are as slow as it. A prototype that translates an
exclusion into a negative lookahead filtered 8× faster on 20 000 short rows (69.6 → 8.7 ms) and 26× faster on 2 000
rows of 600 characters (101.9 → 3.9 ms), with the same answers and `tests/fast-paths.mjs` passing.

The other leftovers were measured and left alone: two wildcards with accents (79 ms against the reference's 108),
one wildcard with accents on 2 000-character values (38 against 35) and values with combining marks (31 against 34)
gain little, and a RegExp of two wildcards can backtrack cubically.

## The rule

- An exclusion's elements are written text only (spec section 4), so `(?![^]*?x)` is exact: it succeeds, covering
  nothing, when `x` matches at no position from here to the end.
- A lookahead reads the rest of the value, like a wildcard: an exclusion counts as one toward "at most one wildcard",
  and the RegExp is used on values up to MOST_FAST_WILDCARD_LENGTH.
- An exclusion covers 0 units (coveredUnits), so a chain keeps `fixed`; a chain whose parts hold an exclusion is
  searched only within the same bound, since its lookahead reads the rest of the value too.

## Steps

- [x] 1. Translate exclusions: `fastSource` (the lookahead), `setFast` (an exclusion counts as a wildcard; its own elements count toward MOST_VARYING and MOST_FAST_ELEMENTS).
  - A pattern with an exclusion has no chain (a chain is searched on values of any length), so `coveredUnits` is unchanged.
  - A pattern with an exclusion skips the fused scan of `testPattern` (`fastReadsToEnd`): its lookahead reads past the
    match, where `fitsAround` does not look. `dhl*!e x` on `dhl é x` was wrong without it.
  - Validation: `node tests/run-all.mjs js`; `node tests/fast-paths.mjs 200000` with seeds 1–3; `node tests/every-letter.mjs` (js).
- [x] 2. Worst cases: `a*!b` on 1 000 `a`s, `a*b*!c` on long values, against the reference per value.
  - `a*!b` on 999 `a` and a `b`: 0.31 ms a value (reference 7.0 ms); past the bounds (1 001 characters, `a*b*!c`) the reference, as before.
  - Validation: no worse per value than the one-wildcard bound, and values over the bound go to the reference.
- [x] 3. `tests/fast-paths.mjs` covers exclusions with accents, spacing and anchors; extend its generator if not.
  - It did not: random queries with an exclusion added (a fifth), and the boundary cases of a mark after the match. The
    random ones alone do not find the fused-scan hole (the mark must fall between two parts of the excluded text); the
    boundary cases do.
  - Validation: it passes and reports how many checks had an exclusion.
- [x] 4. Documents and version: ARCHITECTURE (caveat row, fast-path contract), `docs/performance.md`, CHANGELOG 3.3.1,
  version numbers of every package.
  - Validation: `node tests/run-all.mjs --available` passes.
