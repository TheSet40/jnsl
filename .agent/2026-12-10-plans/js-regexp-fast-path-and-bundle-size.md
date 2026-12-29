# JavaScript: a RegExp fast path, and a smaller bundle

⚠️ Intermediate: a JavaScript-only layer that must give the reference's answers exactly, held by the shared suite and
`tests/every-letter.mjs`; a new encoding of the JavaScript table file. No answer changes, no other version changes.

## Why

Applications A and B still run 1.3's regex search. On application-like rows (a long joined `searchText`, about 350
characters, Swedish text) 3.0's JavaScript search is 8–20× slower than 1.3: it decodes every value into three arrays
for every query (a third of the time), then scans every start, where V8's compiled regular expression reads the string
as it is and stops at the first match. A prototype that translates a pattern into an equivalent RegExp filtered 24×
faster than the core, and slightly faster than 1.3, with the same answer on every row.

## The rule

- The search's order of alternatives and backtracking is a JavaScript regular expression's (spec, ARCHITECTURE). So a
  pattern's elements translate exactly: a written character to `(?:alt|alt|…)` in order, each folded unit to the class
  of every UTF-16 code unit that folds to it (no `i` flag), optional spacing to `[ws]*` (greedy: most first), `^`, `$`.
- **Only patterns whose backtracking stays bounded** are translated: no exclusion, fewer than 6 varying elements, at
  most 64 elements (V8 compiles a regular expression recursively), and at most one wildcard, used only on values up to
  1 000 characters (at worst length² steps). V8 has no memory of failures; the core keeps the other patterns.
  A pattern with a wildcard still checks the text a match needs first; one without skips that check (it was slower).
  The RegExps are made on first use, so compiling a query (marks compile one per value) costs what it did.
- **Only values whose units are their UTF-16 code units**: no surrogate (paired or lone) and no combining mark
  U+0300–U+036F. Others go through the core. Checked once per value per row.
- Used by `testPattern` (filter) and `similarityOf` (rank); marks stay on the core.
- It lives in a marked section "JavaScript only" of `core.ts` (a file of its own would need `Element` and the kinds
  exported both ways); the other languages do not port it (ARCHITECTURE says so).
- Validated beyond the suite by a differential test against HEAD's core (900 000 matches and scores on random rows
  with Kelvin sign, İ, final sigma, combining marks, lone surrogates and wildcards) and by `every-letter.mjs` with C,
  Rust, Go and PHP compared against the new JavaScript.

## Steps

- [x] 1. A JavaScript-only section of `core.ts` (not a file of its own: it needs `Element` and the kinds, a circular import): inverse fold classes from the FOLD table, the translation of elements, the safe-value check.
  - Pattern gets `fast` and `fastStrict` (RegExp or null), set when a query is compiled (`compile`, `compileLiteral`).
  - Validation: `node tests/run-all.mjs js` passes.
- [x] 2. `testPattern` and `similarityOf` use them on safe values; the row remembers which values are safe.
  - Validation: the suite (`run-all.mjs js`), `tests/every-letter.mjs` for js, and the bench's answer check.
- [x] 3. Measure: `tests/bench.mjs js regex-1.3` and the application-like bench; keep `requiredIn` in front of the RegExp
  only if it is faster.
  - Validation: figures in `docs/performance.md`.
- [x] 4. Bundle: the JavaScript tables as a compact encoding decoded at load into the same arrays (`dist` without comments was dropped: it strips the doc comments from the `.d.ts` files too, and bundlers minify anyway).
  - Validation: `gen-tables.mjs --check`, the suite, gzip sizes before and after.
- [x] 5. Documents: ARCHITECTURE (map, the JS-only fast path, a caveat row), `docs/performance.md`, CHANGELOG (3.0.1… or
  3.1.0), js/README if the API notes change.
  - Validation: `node tests/run-all.mjs --available` passes.
