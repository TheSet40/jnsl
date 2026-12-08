# Architecture

jnsl is a library of things used across projects. So far it has one module, the **search**: a query syntax for
finding rows of a list, with ranked results and marked matches. It exists in seven versions that give the same
answers: JavaScript/TypeScript, PHP, C, C++, Rust, Go and WebAssembly.

## 1. Map

```
spec/search.md          what the search answers: the one definition every version follows
spec/tables.json        the data every version uses (case folding, accents, whitespace, collation …)
tools/
  gen-tables.mjs        spec/tables.json -> each language's table file (and, with --unicode, tables.json itself)
  build-cases.mjs       tests/cases/*.json -> tests/compiled/ (and, with --record, fills in "?" expectations)
  gen-fuzz.mjs          tests/cases/90-fuzz.json: random queries, to be recorded
tests/
  cases/*.json          the shared cases (README.md describes them)
  compiled/             the cases as lines for the runners, and the expected answers (generated, committed)
  compare.mjs           a runner's answers against the expected ones
  run-all.mjs           builds and runs every version's runner, fails on any difference
js/                     TypeScript source (src/search), the reference implementation; the npm package is the repository root
php/                    Jnsl\Search (src/Search); the composer package is the repository root
c/                      the C core (include/jnsl/search.h, src/search.c)
cpp/                    a header-only C++17 wrapper over the C core
rust/                   crate jnsl (src/search)
go/                     module github.com/TheSet40/jnsl/go/v2, package search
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
   an answer.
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
  columns. A term may be **negated** (`!x`): no searched value may match.
- A **pattern** is a list of **pieces**: written text, wildcards, exclusions, anchors. Written text is matched
  loosely (case, accents and spacing are optional) by trying each character's alternatives in order; the whole
  pattern is matched by backtracking, with the semantics of a JavaScript regular expression, which the search was
  before version 2.
- A **comparison** (`t < 2026-12-05`) is a pattern that orders the value against an operand: as a date, a version,
  a number or text.
- **Text** is handled as units: code points, with a letter and its combining marks composed. Every unit remembers
  its position in the original string, so marks come back in the caller's own positions (UTF-16 in JavaScript, bytes
  elsewhere).

The public API has the same shape everywhere: compile a query once for a list's columns, then ask it whether a row
matches, how it ranks, and what to mark in a text.

## 4. Contracts that fail silently

- **No recursion in matching.** `run` keeps, per element, what it tries next. A port that recurses per query character works on every test until a long query aborts the process; `tests/cases/12-limits.json` holds queries longer than any default call stack to catch it.
- **The order of alternatives and of backtracking** decides *which* match is found, and so what is marked and how a
  row ranks, even when every order finds the same rows. A port that "matches correctly" in another order is wrong.
- **Floating point**: the similarity is computed operation by operation as section 8 of the spec writes it. A fused
  multiply-add changes the last bit. C is built without contraction, and Go wraps every product in `float64(…)`.
- **Tables** are generated. Editing a language's table file by hand, or `spec/tables.json` without regenerating,
  is caught by `gen-tables.mjs --check`, but only if you run the suite.
- **`spec/tables.json` is frozen data**, built once from Node's Unicode tables (`gen-tables.mjs --unicode`). A newer
  Node does not change it. Rebuilding it is a release decision: every version's answers may change.
- **Compiled cases** are committed. Changing a case without `node tools/build-cases.mjs` is caught by `--check`.
- **Recorded expectations** (`--record`) are whatever the reference answers. They keep the versions the same; they
  do not show the answer is right. Read them.

## 5. How to …

**… change what the search answers.** In this order: `spec/search.md`; the reference `js/src/search/core.ts`; cases in
`tests/cases/` that would have failed before; then PHP, C, Rust and Go, each until its runner passes; the CHANGELOG
(a changed answer is at least a minor version, a changed answer for a query that already worked is a major one).

**… add a case.** See `tests/README.md`.

**… change a table.** Edit the data in `tools/gen-tables.mjs` (or `spec/tables.json`), run `node tools/gen-tables.mjs`,
then the suite.

**… add a language.** A directory with the library, an emitter for its table file in `tools/gen-tables.mjs`, a runner,
an entry in `tests/run-all.mjs` and in the CI workflow. Port from `core.ts`, not from the spec alone.

**… release.** Versions follow semantic versioning and are the same for every language. Tag `vX.Y.Z` and, for Go's
module in a subdirectory, also `go/vX.Y.Z`. A new major version changes the Go module path (`…/go/v3`).

## 6. History

Versions before 2 were not a library: they are the search as it was in the applications it grew up in, kept here so
the history is in one place (see `CHANGELOG.md`). 0.x was a set of search types over plain text and a regex mode;
1.x was the syntax, on JavaScript regular expressions; 2.0 is the syntax without regular expressions, in seven
languages.

## 7. Caveats

Known shortcuts and compromises. 🔴 exploitable or data-losing, 🟠 broken or silently disabled, 🟡 a deliberate
compromise with a real cost, ⚪ hygiene.

| Severity | Caveat | Where | Why it matters |
|---|---|---|---|
| 🟡 | **Matching can take exponential time.** The matcher backtracks like the regular expressions it replaced (without recursion, so it cannot overflow the stack, but it can be slow): a query with several wildcards against a long value that almost matches, or a long query against a long value that repeats; a term with thousands of spaces in a row also compiles slowly (`comparisonFrom` rescans them). Version 2.0 is about every language answering the same; remembering failed positions (which changes no answer) is planned for 2.1. | `run` in every core | A list filter runs on every keystroke; a pathological query on long values can stall it. |
| 🟡 | **A value is decoded into arrays for every query and row.** Simple and identical everywhere; slower than the regular expressions were in JavaScript. Planned for 2.1. | `decode`, `textAt` | Large lists search slower than in 1.x. |
| 🟡 | **Accented letters in a query are optional.** `malmö` also finds `malm`, and a lone `ö` matches every value (ranked lowest). Kept from 1.x so existing searches find what they found. | `accents` in `spec/tables.json` | Surprising for a query that is only accented letters. |
| 🟡 | **Alphabetical order is a small collation, not the Unicode one.** a–z, then å ä ö, other letters by code point; `ß` is not `ss`; symbols outside ASCII by code point. | spec section 7 | Text comparisons (`name < c`) and `compareText` differ from a browser's `Intl.Collator` outside Swedish and English text. |
| 🟡 | **Only combining marks U+0300–U+036F compose**, and only where a single composed code point exists. | `compose` table | Other decomposed text (Hangul jamo, marks of other scripts) is matched as it is stored. |
| 🟡 | **`\|` cannot be escaped**, so a literal `\|` cannot be searched. | spec section 3 | Kept because callers split queries at `\|` before the search sees them. |
| 🟡 | **The random cases are recorded, not reasoned.** `tests/cases/90-fuzz.json` holds whatever the reference answered. | `tools/gen-fuzz.mjs` | They catch a version that differs, not a reference that is wrong. |
| 🟡 | **C++ and WebAssembly are wrappers**, not implementations of their own. | `cpp/`, `wasm/` | A bug in the C or Rust core is in them too; their suites test the wrapper, not a second opinion. |
| ⚪ | **The history before 2.0 is reconstructed.** Commits up to v1.3.0 were made from the applications' histories in December 2026, dated as the originals. The oldest (0.1.0) had no version control and carries an assumed date. | `CHANGELOG.md` | The dates say when the search changed, not when this repository did. |
