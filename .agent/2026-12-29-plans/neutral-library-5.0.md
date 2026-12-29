# 5.0: a library without the habits of the application it came from

🔴 Complex: a change to the reference and the tables, ported to PHP, C, Rust and Go (C++ and WebAssembly wrap them).

Rule for every default: follow a standard (Unicode, ICAO 9303) or do nothing special; prefer no language or trade.

## Decisions

- `-` first and `@` `£` `€` last in a term are characters. `^` and `$` are the only anchors.
- A plain letter finds every letter whose base it is (Unicode decomposition, and ICAO 9303's transliteration for letters
  that do not decompose: ø ł đ ß æ …). An accented letter finds itself, its base and its transliteration, never nothing
  and never whitespace.
- Alphabetical order is by base letter. No letter sorts after z because one language does so.
- Only nothing or whitespace is an empty value; `—` is a character.
- PHP `SearchTerms::split` has no built-in limit; a caller gives one.

## Steps

- [x] 1. Tables: `tools/gen-tables.mjs`, `spec/tables.json`. Validation: `gen-tables.mjs --check`.
- [x] 2. Reference `js/src/search/core.ts` and `spec/search.md`. Validation: new cases in `tests/cases/19-neutral.json`,
  every changed expectation of the hand-written cases read; `tests/fast-paths.mjs`.
- [x] 3. PHP, C, Rust, Go. Validation: each runner on the shared suite; `tests/every-letter.mjs`; `php/tests/fastPaths.php`.
- [x] 4. Speed against 4.1. Validation: `tests/bench.mjs` on both; no workload several times slower.
- [x] 5. Syntax tips, READMEs, API comments and the rule-like test rows: neutral examples, no names of other projects.
  Validation: `gen-syntax.mjs --check`, the Rust README's doctest, a search for the old names.
- [x] 6. `Instructions.md`: release rules instead of deployment rules. ARCHITECTURE, CHANGELOG, versions 5.0.0, Go module `/v5`.
  Validation: `tests/run-all.mjs` for every version.

Not done here: committing, tagging, publishing, and rewriting git history (old names remain in it).
