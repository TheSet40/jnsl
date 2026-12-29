# Architecture

jnsl is a library of things used across projects. So far it has one module, the **search**: a query syntax for
finding rows of a list, with ranked results and marked matches. It exists in seven versions that give the same
answers: JavaScript/TypeScript, PHP, C, C++, Rust, Go and WebAssembly.

## 1. Map

```
spec/search.md          what the search answers: the one definition every version follows
spec/tables.json        the data every version uses (case folding, accents, whitespace, punctuation order …)
spec/syntax.json        the syntax tips applications show (id, example, meaning), each with a demonstration that is checked
tools/
  gen-tables.mjs        spec/tables.json -> each language's table file (and, with --unicode, tables.json itself)
  gen-syntax.mjs        spec/syntax.json -> each language's tips and the README's table; checks every demonstration
  build-cases.mjs       tests/cases/*.json -> tests/compiled/ (and, with --record, fills in "?" expectations)
  gen-fuzz.mjs          tests/cases/90- to 93-fuzz*.json: random queries, to be recorded
  gen-bench.mjs         the benchmark's workloads
tests/
  cases/*.json          the shared cases (README.md describes them)
  compiled/             the cases as lines for the runners, and the expected answers (generated, committed)
  compare.mjs           a runner's answers against the expected ones
  run-all.mjs           builds and runs every version's runner, fails on any difference
  versions.mjs          how to build, test and run each version (used by the scripts here)
  every-letter.mjs      every version against the reference on 1.7 million accent and case variants
  fast-paths.mjs        JavaScript's RegExp fast paths against its own reference matcher, on random queries and values
  bench.mjs             how fast each version is, and that they all answer the same (docs/performance.md)
docs/performance.md     benchmark figures since 2.0 and JavaScript's RegExp, and what made the difference
js/                     TypeScript source (src/search), the reference implementation, with a JavaScript-only RegExp fast path; the npm package is the repository root
php/                    Jnsl\Search (src/Search); the composer package is the repository root
c/                      the C core (include/jnsl/search.h, src/search.c)
cpp/                    a header-only C++17 wrapper over the C core
rust/                   crate jnsl (src/search)
go/                     module github.com/TheSet40/jnsl/go/v5, package search
wasm/                   the Rust crate compiled to WebAssembly, with a JavaScript wrapper that has the JavaScript API
.agent/                 plans of larger changes
```

## 2. How the versions stay the same

Three things, in this order of authority:

1. **`spec/search.md`** says what the answers are. It is written so that it needs nothing a language might do
   differently: no regular expressions, no locale functions, no floating point parsing, no Unicode library.
2. **`js/src/search/core.ts`** is the reference implementation. JavaScript, PHP, C, Rust and Go are *independent*
   implementations ported from it function by function, with the same structure and names, so a change in one can
   be found and repeated in the others. C++ wraps the C core and WebAssembly is the Rust core: they add an API, never
   an answer. JavaScript also matches with a `RegExp` translated from a pattern, where that gives the same answer
   much faster (the section "JavaScript only" of `core.ts`), and PHP tests a value with a PCRE expression the same
   way (the section "PHP and JavaScript only" of `Core.php`); the compiled versions do not need it.
3. **`tests/`** holds every version to the expected answers. Each version has a **runner**: a small program that
   reads `tests/compiled/cases.txt`, runs every check through that version's public API and prints one answer per
   check. The runners know no expected answers; `tests/compare.mjs` compares. Similarities are compared as the bits
   of their IEEE 754 doubles, marks as the bytes they cover, so nothing is "close enough".

`node tests/run-all.mjs` first checks that the generated files are current (`gen-tables.mjs --check`,
`build-cases.mjs --check`), then builds and runs every version. CI (`.github/workflows/test.yml`) does the same on
Linux and Windows.

Each version also has its own small test of what only it has (how values of other types become text, string
positions, memory): `js/test/api.test.mjs`, `php/tests/api.php`, `c/tests/api_test.c`, `cpp/tests/api_test.cpp`,
`rust/tests/api.rs`, `go/search/search_test.go`.

## 3. The search in one page

- A **query** is split at `|` into parts and each part at `&` into terms; a row matches when every term of some part does.
- A **term** is parsed into one or two **patterns**: the text anywhere, and, for `name:value`, the value in the named
  columns. A term may be **negated** (`!x`): no searched value may match. A term written `~x` is **mark-only**: it is
  marked and ranked but never removes a row (a query that begins with `~~` makes every term so); one that finds
  nothing ranks 0, so the rows it found rank first.
- A **pattern** is a list of **pieces**: written text, wildcards, exclusions, anchors. Written text is matched
  loosely (case, accents and spacing are optional) by trying each character's alternatives in order; the whole
  pattern is matched by backtracking, with the semantics of a JavaScript regular expression, which the search was
  before version 2.
- A **comparison** (`t < 2026-12-05`) is a pattern that orders the value against an operand: as a date, a version,
  a number or text.
- **Text** is handled as units: code points, with a letter and its combining marks composed. Every unit remembers
  its position in the original string, so marks come back in the caller's own positions (UTF-16 in JavaScript, bytes
  elsewhere).

- **Typos** are a second, separate matcher ("Typos" in `core.ts`): a table of the fewest edits between a plain pattern's
  text and any part of a value. It runs only for a query that *finds typos*, and only for a term that matched nowhere as
  written, so the matcher above and its fast paths do not know of it.

The public API has the same shape everywhere: compile a query once for a list's columns, then ask it whether a row
matches, how it ranks (or rank a whole list, best first), what to mark in a text, what it searches (`describe`) and what
in a row it matched (`explain`). Ranking a list is `score` and a
stable sort in each version, not a second implementation of ranking.

## 4. Contracts that fail silently

- **No recursion in matching.** `run` keeps, per element, what it tries next. A port that recurses per query character works on every test until a long query aborts the process; `tests/cases/12-limits.json` holds queries longer than any default call stack to catch it.
- **The order of alternatives and of backtracking** decides *which* match is found, and so what is marked and how a
  row ranks, even when every order finds the same rows. A port that "matches correctly" in another order is wrong.
- **The JavaScript `RegExp` fast paths must stay a translation of the elements.** An exclusion is a lookahead that
  reads the value past the match, so a pattern with one must never be decided by the one scan that checks for combining
  marks only up to the match end (`fastReadsToEnd`). A new element kind, a change in
  the order of alternatives or of backtracking, or a change to `decode` must be repeated in `fastSource`, in
  `coveredUnits` (the chains), in `fastFits`/`fitsAround` (where a value's units are its code units) and in the
  marks (`alternationMarks`, `fastMarks`), or JavaScript answers differently from every other version.
  `tests/fast-paths.mjs` compares the fast paths with JavaScript's own reference matcher on random queries and on
  the places where a value's units are not its code units; the shared suite and `tests/every-letter.mjs` (which
  compares every other version with JavaScript) catch it where a case reaches it. PHP's `fastSource` is the same
  translation in PCRE syntax and must follow the same changes; `php/tests/fastPaths.php` checks it against PHP's own
  elements.
- **Floating point**: the similarity is computed operation by operation as section 8 of the spec writes it. A fused
  multiply-add changes the last bit. C is built without contraction, and Go wraps every product in `float64(…)`.
- **Tables** are generated. Editing a language's table file by hand, or `spec/tables.json` without regenerating,
  is caught by `gen-tables.mjs --check`, but only if you run the suite.
- **`spec/tables.json` is frozen data**, built once from Node's Unicode tables (`gen-tables.mjs --unicode`). A newer
  Node does not change it. Rebuilding it is a release decision: every version's answers may change.
- **Compiled cases** are committed. Changing a case without `node tools/build-cases.mjs` is caught by `--check`.
- **Recorded expectations** (`--record`) are whatever the reference answers. They keep the versions the same; they
  do not show the answer is right. Read them.

- **A shortcut that turns a row down must not do so for a query that finds typos.** Those before the exact matcher (the text
  a pattern needs; PHP's whole-row check) only end the exact search; typos are looked for after it. WebAssembly's wrapper
  turns values down before the module sees them, so `Query::required_at` asks for every value there.

## 5. How to …

**… change what the search answers.** In this order: `spec/search.md`; the reference `js/src/search/core.ts`; cases in
`tests/cases/` that would have failed before; then PHP, C, Rust and Go, each until its runner passes; the CHANGELOG
(see "release" below for which version a change makes).

**… add a case.** See `tests/README.md`.

**… change a table.** Edit the data in `tools/gen-tables.mjs` (or `spec/tables.json`), run `node tools/gen-tables.mjs`,
then the suite.

**… add a language.** A directory with the library, an emitter for its table file in `tools/gen-tables.mjs`, a runner,
an entry in `tests/run-all.mjs` and in the CI workflow. Port from `core.ts`, not from the spec alone.

**… release.** Versions follow semantic versioning and are the same for every language. Tag `vX.Y.Z` and, for Go's
module in a subdirectory, also `go/vX.Y.Z`. A new major version changes the Go module path (`…/go/v5`).
What a release is: **major** when a search that worked answers differently by default, or code that uses the library must
change; **minor** when something is added that callers can use; **patch** for everything else, also a search that is
faster with the same answers and the same API.

## 6. History

Versions before 2 were not a library: they are the search as it was in the applications it grew up in, kept here so
the history is in one place (see `CHANGELOG.md`). 0.x was a set of search types over plain text and a regex mode;
1.x was the syntax, on JavaScript regular expressions; 2.0 is the syntax without regular expressions, in seven
languages; 2.1 ranks direct matches first and is several times faster (`docs/performance.md`); 3.0 adds terms that
mark without filtering (`~`); 3.1 matches most patterns with a `RegExp` in JavaScript, and 3.2 makes
JavaScript as fast as the regular-expression search it replaced; 3.3 ranks a whole list in one call; 3.4 matches
exclusions with a `RegExp` in JavaScript; 3.6 matches most patterns with a PCRE expression in PHP.
4.0 searches a list where nothing matches again with typos, and adds `describe` and `explain`. 4.1 adds `separators: ignore` and the syntax tips as data.
5.0 drops the habits of the first applications: what a letter finds and how it sorts follow Unicode and ICAO Doc 9303 instead of
one language, and `-`, `@`, `£`, `€` and `—` are ordinary characters.

## 7. Caveats

Known shortcuts and compromises. 🔴 exploitable or data-losing, 🟠 broken or silently disabled, 🟡 a deliberate
compromise with a real cost, ⚪ hygiene.

| Severity | Caveat | Where | Why it matters |
|---|---|---|---|
| 🟡 | **Matching is bounded, not linear.** Since 2.1 a search remembers the (element, position) pairs that failed, so one search of a value takes at most elements × length steps (it does so when the pattern has a wildcard or at least 6 elements that may cover different lengths, such as optional spacing or `ö`; with fewer the ways through a value stay few); the memory for that is capped at 4 Mi pairs per search, beyond which (a very long query on a very long value) it backtracks without it, as 2.0 did. | `run`/`find` in every core | A long query on long values is still quadratic per value. |
| 🟡 | **Shortcuts must never skip a value the matcher would find.** Each version checks the text a match needs before decoding a value: the longest run without alternatives, then every accent-free run (checked on the units, against the pattern's own alternatives, when the value has more than ASCII); PHP also checks a whole row at once. A wrong shortcut changes answers in one language only. | `requiredIn` and its ports | `tests/every-letter.mjs` (in CI) checks every version on every BMP code point in place of every letter; the suite has a sample. |
| 🟡 | **The accent-free runs cost a little where they rule nothing out.** A value that has the strict text but not an accent-free run is scanned again (and checked for ASCII) instead of being matched; in C, Rust and Go that is about as cheap, so filters of short values with many such near misses (bench workload 2) are 2–5 % slower than in 2.1.0, while long values gain the most. | `plain_in_bytes` / `plainInBytes` | Kept because it is one rule for every version; a cut-off by length was slower. |
| 🟡 | **JavaScript matches with two matchers.** Patterns are matched by `RegExp`s translated from them, on values without combining marks or surrogates: without a wildcard or an exclusion, on any value; with one wildcard or one exclusion (a lookahead) and fewer than 6 optional parts, its excluded text included, on values up to 1 000 characters; with wildcards between parts that each cover a fixed number of units (no optional accent or spacing), by a chain of one `RegExp` per part, on any value. Everything else goes to the reference matcher, as do marks with a highlight's first value (a highlight made for one value is not worth its `RegExp`s). V8 neither remembers failures nor survives a very long regular expression, hence the limits. | `setFast`, `fastFindIn`, `chainSpan`, `testPattern`, `marks` in `js/src/search/core.ts` | A mistake in the translation changes answers in JavaScript only (`tests/fast-paths.mjs` checks them against the reference). Values over 1 000 characters with optional parts and a wildcard, or with two wildcards and optional parts, are still matched by the reference matcher, several times slower, as are patterns with both a wildcard and an exclusion. |
| 🟡 | **PHP matches with two matchers.** After the required-text shortcuts, a pattern tests a value with a PCRE expression translated from it (the JavaScript translation in PCRE syntax), where the value is valid UTF-8 with no lead byte of a combining mark (U+0300–U+037F) and the pattern is within JavaScript's limits: without a wildcard or an exclusion, any value; with one, values up to 1 000 bytes. `preg_match` failing (bytes that are not UTF-8, `pcre.backtrack_limit`) and everything else, ranking's similarity and marks included, go to the elements. | `setFast`, `fastSource`, `testPattern` in `php/src/Search/Core.php` | A mistake in the translation changes answers in PHP only (`php/tests/fastPaths.php` checks them against the elements). JavaScript's chains and single scan are not ported: they work around V8, and the values they would take keep the elements. |
| 🟡 | **Direct matches rank by a factor, not first.** A loose match is the similarity × 0.9 (the loose weight), so a loose match on a short value can still outrank a direct match on a long one. | `similarityOf`, spec section 8 | Set the loose weight lower (or 0) where direct matches must always come first. |
| 🟡 | **A mark-only term ranks 0, not "no match".** A row a `~` term did not find scores 0 in column 0, which a match in a column of weight 0 also gives; and since a part of only `~` terms keeps every row, `tea \| ~jam` keeps every row too ("either"). | `scoreTerm`, spec sections 3 and 8 | Tell "found" from "not found" by similarity > 0 only where no column has weight 0. |
| 🟡 | **The typo fallback is for a whole list and a whole query.** `tea \| avocdao` finds no typos when some row has `tea`; a row-by-row caller (`matches`, `createMatcher`) and a list given in pages get none unless they use `withTypos` or `forRows`. | `withTypos`, `forRows`, spec section 12 | A fallback per part or per term would need the whole list once for each. Use `always` where this matters. |
| 🟡 | **The fallback searches the list again, more slowly.** It costs a second pass, and a typo table of written characters × value length for every value that has the query's letters. | `typoMatch` and its ports (bench workload 7) | Only searches that find nothing pay for it; `always` pays for every row that does not match. |
| 🟡 | **PHP looks for typos in two ways.** Where the query and the value are ASCII in their plain form, it makes the typo table only around pieces of the query found in the value as a string; otherwise in the whole decoded value. | `typoPieces`, `typosAt` in `php/src/Search/Core.php` | A mistake there changes answers in PHP only (`php/tests/fastPaths.php` checks it against the whole table). A change to what a typo is must be thought through there: the pieces hold because one typo touches at most two neighbouring characters. |
| 🟡 | **Typos rank below other matches only by default weights.** They are at most 0.25 × the column's weight; a column weighted several times another, or a loose weight under 0.9, can put a typo above a match. | `TYPO_WEIGHT`, spec section 12 | Matters only with `always`. |
| 🟡 | **One mark per misspelled term and text.** The best place is marked, not every place that is as good. | `marks`, spec section 9 | A text that has the word twice has only the first marked. |
| 🟡 | **`unknownColumn` cannot tell a misspelled column from text with a colon** (`12:30`, `http://…`). | `describe`, spec section 13 | Show it as a hint. |
| 🟡 | **A blank query ranks nothing, but filters to everything.** `score`, `rank` and `rankItems` give no rows for an empty search box, while `matches` and `searchItems` keep every row. Kept from 1.x. | `score`, spec section 8 | A ranked list view goes empty when the search is cleared, unless it shows its rows unranked for a blank query (the READMEs say so). |
| 🟡 | **A base letter does not find a transliteration.** `ö` finds `oe`, but `oe` does not find `ö`; so `strasse` does not find Straße (`strase` and `straße` do). Two written letters would have to be one element. | `accents` in `spec/tables.json`, spec section 2 | Someone without the letter on the keyboard must write the base letter, not the usual spelling. |
| 🟡 | **Separators ignored are more elements.** `separators: ignore` puts an optional-separators element between every two written characters, so JavaScript and PHP match such a pattern with the elements, not a `RegExp`/PCRE (and PHP runs the whole typo table, not its pieces), and `^`/`$` still skip whitespace only. | `KIND_SEPARATORS`, `literalElements`, `typoMatch`, spec section 14 | Slower than a literal search of the same query; a typo match may end after separators it skipped. |
| 🟡 | **Alphabetical order is by base letter, not by a language.** a–z whatever the accents (å with a, ö with o, `ß` as one s), then other letters by code point; symbols outside ASCII by code point. | spec section 7 | Languages that sort some letters after z (or `ß` as ss) get another order than `Intl.Collator` with their locale: sort with that where it matters. |
| 🟡 | **Only combining marks U+0300–U+036F compose**, and only where a single composed code point exists. | `compose` table | Other decomposed text (Hangul jamo, marks of other scripts) is matched as it is stored. |
| 🟡 | **`\|` cannot be escaped**, so a literal `\|` cannot be searched. | spec section 3 | Kept because callers split queries at `\|` before the search sees them. |
| 🟡 | **The random cases are recorded, not reasoned.** `tests/cases/90-` to `93-fuzz*.json` hold whatever the reference answered. | `tools/gen-fuzz.mjs` | They catch a version that differs, not a reference that is wrong. |
| 🟡 | **A comma in a comparison is a decimal sign.** `t > 1,234` is 1.234; there is no thousands separator but whitespace. | spec section 6 | Numbers written with a comma between thousands compare wrongly. The two habits cannot be told apart. |
| 🟡 | **A letter may have up to 37 forms.** The compiled versions check first whether a value has more than ASCII, and take only the written letter where it has not. | `onlyFirstCanFind`, `mayHaveAccented`; `hasAccented` in PHP | A wrong shortcut there changes answers in one language only; `tests/every-letter.mjs` checks it. |
| 🟡 | **C++ and WebAssembly are wrappers**, not implementations of their own. | `cpp/`, `wasm/` | A bug in the C or Rust core is in them too; their suites test the wrapper, not a second opinion. |
| ⚪ | **The history before 2.0 is reconstructed.** Commits up to v1.3.0 were made from the applications' histories in December 2026, dated as the originals. The oldest (0.1.0) had no version control and carries an assumed date. | `CHANGELOG.md` | The dates say when the search changed, not when this repository did. |
