# jnsl: the search as a library in seven languages

🔴 Complex: broken into the sub-plans (phases) below, each validated before the next. Phases 3a–3e are independent once phase 2 is done.

The search of logex-backend's control-logex (`control-logex/src/helpers/SearchUtils.ts`) and Logex's WebClient
(`WebClient/src/helpers/SearchUtils.ts`) becomes the library `jnsl` (github.com/TheSet40/jnsl), with a JavaScript/TypeScript,
PHP, C, C++, Rust, Go and WebAssembly version that one JSON test suite holds to the same answers.

Decisions (2026-12-08):
- Rust and Go are installed with winget (rustup with the `wasm32-unknown-unknown` target, Go); C and C++ build with the installed MSVC and CMake.
- main is rebuilt: LICENSE in the oldest commit, the history in date order, v2.0.0 last. Force-push, tags and GitHub releases only after review.
- The apps keep their own copies for now; switching them to the library is a later task.
- Releases before v2 hold the search as it really was (TypeScript, plus PHP `SearchTerms` from v0.5.0) and a JSON suite for that version;
  the seven-language library arrives with v2.0.0.

## History (sources)

| Release | Date | Source | What it added |
|---|---|---|---|
| v0.1.0 | 2025-12-23 | opterweb `searchColumns()` (inc/main.inc.php, inc/pages/appDeliveryRules.inc.php; no git, dated the day before WebClient's first search) | case-insensitive substring over a row's cells |
| v0.2.0 | 2025-12-24 | Logex 02557aae (+ 47f59131, e96af6c6, 13bcab26, 80fed91a, 083e380c, 8deff3cd, c82dbc92 as patch commits) | search types, automatic regex mode for `^ $ % *`, ranked results |
| v0.3.0 | 2026-06-17 | Logex 9a09a55d (+ ca9c3897) | `a\|b`, accent folding, similarity |
| v0.4.0 | 2026-10-16 | Logex f60525ed, logex-backend 2328b75 | column weights |
| v0.5.0 | 2026-11-03 | logex-backend 2b4b6df, f99a3f1 | PHP `SearchTerms` (`a\|b` for SQL LIKE) |
| v0.6.0 | 2026-11-12 | logex-backend 6f8dd45 | match highlighting |
| v1.0.0 | 2026-11-25 | logex-backend 352a14f | literal text, `*`/`%` anywhere, `&`, column terms, `^ $` anywhere |
| v1.1.0 | 2026-11-25 | 6122c22 | `**` greedy wildcard |
| v1.2.0 | 2026-11-26 | e112795 | `*!` exclusion, whole-row exclusion, unique column beginnings |
| v1.3.0 | 2026-11-27 | 7a9a3e8 | lone `!` |
| v2.0.0 | 2026-12-08 | uncommitted work in both repos | comparisons, versions, empty values first; the library in seven languages |

Commits keep their original author and date.

## v2 design

The search depends on JavaScript regex features that Go's and Rust's engines lack (lookahead, lazy wildcards) and C has no engine at all;
the alphabetical comparison relies on the browser's Swedish collator. To give identical answers everywhere, v2 matches without regexes:

- `spec/search.md` is normative: the syntax, how a term is matched (pieces: written text, `\s*` spaces, lazy and greedy wildcards,
  exclusions, anchors) with JavaScript regex semantics (leftmost match, backtracking, the accent alternatives in their order), similarity,
  marks and comparisons.
- `spec/tables/*.json` is the data every version uses, generated once (`tools/gen-tables.mjs`) and turned into each language's table file
  by the same tool: case folding (simple lowercase of the uppercase, single code points), whitespace (JavaScript's `\s`), accent
  alternatives, and the collation (letters case- and accent-insensitive, å ä ö after z, æ as ä, ø as ö, ü as y; digit runs by value;
  space and punctuation before digits before letters). The suite fails when a generated file is stale.
- Lengths and positions are code points in the spec. Every API returns positions in its language's own units (UTF-16 in JavaScript,
  UTF-8 bytes elsewhere); the suite compares marks as segments of text, so it does not depend on the unit.
- The core works on a row of values (`string | null`) and its columns (`key`, `name`, `namedOnly`, `weight`): compile a query once, then
  `matches(values)`, `score(values)` (column and similarity), `marks(text, column)` (segments: plain, written, wildcard).
  JavaScript keeps control-logex's names on top (`createMatcher`, `searchItems`, `searchItemsWithScoring`, `matchHighlight`, `findMarks`,
  `literalHighlight`, `splitQuery`) so the apps can switch later without changes.
- C++ is an idiomatic wrapper over the C core (RAII, `std::string_view`, `std::optional`); WebAssembly is the Rust core for
  `wasm32-unknown-unknown` with a JavaScript wrapper exposing the JavaScript API. JavaScript, PHP, C, Rust and Go are independent
  implementations: the suite is what keeps them together.
- Known answers that change from today's JavaScript: exotic scripts fold by the table rather than the browser; similarity measures the
  match the matcher found rather than a plain `indexOf`; text comparison follows the collation table rather than `Intl.Collator`.

## Phase 1: history (v0.1.0 – v1.3.0)

- [x] 1. Rebuild main: LICENSE and a fitting `.gitignore` in the first commit (2025-12-23), then each release's source adapted to a library
  file (`js/src/search.ts`; React's `ReactNode` replaced by `unknown`), its JSON cases and a Node runner, CHANGELOG entries, tags.
  - Validation: `node tests/run.mjs` passes at every tag (checked out in a scratch worktree).

## Phase 2: v2 reference (JavaScript/TypeScript)

- [x] 2. `AGENTS.md` and `CLAUDE.md` from logex-backend, `ARCHITECTURE.md` (with the caveats register), README, this plan.
  - Validation: read through.
- [x] 3. `spec/search.md`, `tools/gen-tables.mjs`, `spec/tables/*.json`.
  - Validation: the generator is deterministic (two runs, same bytes).
- [x] 4. `tests/cases/*.json`: every check of control-logex's `searchSyntax.mjs` and WebClient's `SearchUtils.test.ts`, plus marks as
  segments, similarity values, comparisons, versions, empty values, astral and Nordic text.
  - Validation: the cases pass against today's control-logex `SearchUtils.ts` except the documented changes above.
- [x] 5. `js/`: the regex-free TypeScript core and the control-logex API, ESM build with `.d.ts`, the JSON runner.
  - Validation: `npm test` in `js/`.

## Phase 3: the other versions (independent)

- [x] 6a. `php/` (composer package, PHP 8.1+, mbstring-free), runner. Validation: `php php/tests/runner.php` passes the suite; `php php/tests/api.php`.
- [x] 6b. `c/` (C99, CMake, no dependencies beyond a small JSON reader for the runner) and `cpp/` (C++17 wrapper). Validation: both runners pass with MSVC.
- [x] 6c. `rust/` (crate, no dependencies; serde only for the runner, as a dev dependency). Validation: `cargo test` passes the suite.
- [x] 6d. `go/` (module, standard library only). Validation: `go test ./...` passes the suite.
- [x] 6e. `wasm/`: the Rust crate for `wasm32-unknown-unknown`, a JavaScript wrapper with the JavaScript API. Validation: the JSON runner on Node.

## Phase 4: one suite for all

- [x] 7. `tests/run-all.mjs`: checks the generated tables are current, then runs every version's runner and fails on any difference;
  CI workflow (`.github/workflows/test.yml`) on Windows and Linux.
  - Validation: `node tests/run-all.mjs` passes locally; a deliberately changed answer in one version makes it fail.
- [x] 8. v2.0.0: CHANGELOG, README per language, tag.
  - Validation: the user reviews the rebuilt history before anything is pushed.
- [ ] 9. After the review: force-push main and the tags, GitHub releases per tag (notes from the CHANGELOG).
  - Validation: `gh release list` shows every release.

## Notes while executing

- The npm and composer packages are the repository root (`package.json`, `composer.json`): neither tool installs a
  package from a subdirectory of a git repository. Go's module is `go/` with the path `…/go/v2` and the tag `go/v2.0.0`.
- Node 26 runs TypeScript only by erasing types, so `SearchType` is a const object in every release's library form.
- The reference was checked against the applications before porting: all 117 checks of control-logex's
  `searchSyntax.mjs` pass on it; 12 000 random queries give the same rows and marks as control-logex's regex
  implementation, and 8 000 the same rows as WebClient's literal search types. Ranking differs where intended
  (see the CHANGELOG).
- Added beyond the applications' behaviour: a match that covers nothing ranks lowest; `v1.8` as an operand is the
  version 1.8; ASCII punctuation sorts in the Unicode collation's order and letters are told from symbols by a table.
- The suite's expectations for the 2 400 random checks and most topic checks are recorded from the reference and
  were read through; the 76 taken from control-logex's test keep their hand-written expectations.
- Found while porting and fixed in every version before 2.0.0: the matcher recursed once per query character (a
  query of some thousand characters aborted the native versions), so `run` keeps per element what it tries next
  instead; a row is read with its columns (fewer values than columns are missing values) and an excluded term ranks
  a row only if the row matches. `tests/cases/12-limits.json` holds the long queries.
- A one-bit change of a similarity constant in the Go and in the C version each made `tests/run-all.mjs` fail.
- The Linux build of C and C++ (GCC, Clang) has only been checked with clang-tidy's front end here: CI is the first real run.
