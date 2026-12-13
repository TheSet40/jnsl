# PHP: patterns as PCRE expressions

PHP is 5–10× slower than the compiled versions. Half of workload 1 is decoding and matching the values that pass the
required-text shortcuts (1 508 ms, 842 with them stubbed out). JavaScript got fast by matching such values with a
`RegExp` translated from the pattern; PCRE in UTF-8 mode reads code points, the units of a value that is valid UTF-8
and has no combining mark, and backtracks in the same order, so the same translation is exact in PHP.

Only `testPattern` (matching and choosing a ranked row's column). JavaScript's chains and fused scan are left out:
they work around V8, and patterns past the limits keep the reference matcher.

## Steps

- [x] 1. ⚠️ Port to `php/src/Search/Core.php`: `Pattern::$fastLongest` and `$fast` (PCRE source, made on first use);
  `setFast` (the JavaScript limits: `MOST_FAST_ELEMENTS`, `MOST_VARYING`, one wildcard or exclusion up to 1 000
  units); `fastSource` with PCRE syntax (`\A`, `\z`, `[\s\S]`, `\x{…}` classes from `Tables::FOLD` and
  `Tables::WHITESPACE`); in `testPattern`, after `hasRequired`, `preg_match` on values with no combining mark (no lead
  byte `\xCC` or `\xCD`) within `fastLongest` bytes; `false` (invalid UTF-8, backtrack limit) goes to the elements.
  - Validation: `node tests/run-all.mjs php`; `node tests/every-letter.mjs js php`.
- [x] 2. ✅ A check of the PCRE path against PHP's own elements: random queries (JavaScript's `fast-paths.mjs` mix)
  and the boundary cases (combining marks, invalid UTF-8, `$` before a final newline, long values), as
  `php/tests/fastPaths.php`.
  - Validation: no difference over a few hundred thousand checks; a deliberately wrong translation is caught.
- [x] 3. ✅ Bench, docs (`docs/performance.md`, CHANGELOG "Unreleased", ARCHITECTURE.md's caveat on two matchers).
  - Validation: `node tests/bench.mjs php`; `node tests/run-all.mjs --available`.

## Findings

- Filtering about 1.8× faster (workload 1: 1 387 → 779 ms, 2: 1 656 → 887); ranking 2 440 → 2 103 ms.
- Deliberate mistakes caught by `fastPaths.php`: no fold classes, no combining-mark guard, an exclusion read only at its
  place, bytes instead of code points. Not caught, and equivalent: `$` for `\z` (an end always follows optional
  whitespace, which takes a final newline) and a lazy wildcard as greedy (whether a value matches does not change).
- 3.6 million checks on three seeds without a difference. Worst case 7 ms a value against the elements' 173 ms.
