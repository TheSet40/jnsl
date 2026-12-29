# Changelog

Versions follow [Semantic Versioning](https://semver.org/). A release that only makes the search faster is a patch;
3.1.0, 3.4.0, 3.5.0 and 3.6.0 were numbered as features by mistake, and keep their published numbers.

## 5.0.0 (2026-12-29)

The search no longer has the habits of the applications it came from: no language, currency or trade is preferred.
Queries can answer differently, so read the changes before upgrading.

### Changed

- **`^` and `$` are the only anchors.** A leading `-` and a trailing `@`, `£` or `€` were anchors too; they are now the
  characters themselves, so `-5` finds -5 and `100€` finds 100€. Write `^tea` for `-tea` and `tea$` for `tea@`.
- **Every accented Latin letter is found by its base letter**, not only those of a few languages: `skoda` finds Škoda, `lodz`
  finds Łódź. The base comes from Unicode, and for letters it does not decompose (ø, ł, đ, ß, æ …) from ICAO Doc 9303.
- **An accented letter in a query is no longer optional.** `ö` finds ö, o and oe, not whitespace or nothing: `malmö` does
  not find `malm`, and a lone `ö` does not find every value.
- **Alphabetical order is by base letter** (`compareText`, `name < c`): å and ä sort with a, ö and ø with o, ü with u. Before, å, ä and
  ö came after z. Sort with your language's own collation (`Intl.Collator`) where its order matters.
- **Only nothing or whitespace is an empty value** in a comparison. `—` was too: give a missing value as null instead.
- **PHP `SearchTerms::split()` keeps every part**; it silently kept the first 20. `SearchTerms::MAX_TERMS` is gone: give the limit as
  the second argument.
- **Rust `Query::required_at`** also gives texts whose letters find accented ones. A value with more than ASCII may have such a
  letter as another character: see its documentation if you call it.
- Go's module path is `github.com/TheSet40/jnsl/go/v5`.
- The syntax tips have the same ids with other examples and, for `starts` and `ends`, other meanings.

### Speed

A letter has more forms, so filtering by words takes 5–40 % longer in PHP, C, C++, Rust and Go (Go the most), and marking about
30 % longer in JavaScript and PHP. JavaScript filters about as fast as before, and WebAssembly up to 30 % faster (`docs/performance.md`).

## 4.1.0 (2026-12-21)

Separators can be ignored, and the syntax is available as data. Nothing changes for a query compiled as before.

### Added

- **`separators: ignore`** (every language; `Options.separators`, C `jnsl_search_options.separators`): whitespace, `_` and
  `-` are optional between any two written characters, so `xwing`, `x wing` and `x-wing` all find `X-wing` and `X_Wing`
  (spec section 14). A match of the separators written differently ranks as a loose one. JavaScript and PHP do not use
  their `RegExp`/PCRE fast paths for such a pattern. Typo search skips a value's separators for free (`xwng` finds `X-wing`, `star destroer` finds `Star_Destroyer`), a little slower
  than before only in the search that runs when nothing matched.
- **Syntax tips** (`spec/syntax.json`, `tools/gen-syntax.mjs`): `syntaxTips` and `syntaxGroups` in JavaScript and
  WebAssembly, `Syntax::TIPS` in PHP, `jnsl_search_syntax_tips` in C, `syntaxTips()` in C++, `SYNTAX_TIPS` in Rust and
  `SyntaxTips` in Go: for each thing the syntax can do, a stable id, an example and what it finds. The README's table is
  generated from it, and every example is checked against the reference, so an application shows them instead of listing the operators by hand.
- Cases `18-separators.json` and the random `93-fuzz-separators.json`; the compiled cases have a line `S` for the option.

## 4.0.0 (2026-12-15)

Finds what is misspelled, and tells what a query searched and what matched. What is found as written, its ranking and its
marks are unchanged.

### Added

- **Typos.** `skelelf` finds Skellefteå: one letter missing, added, wrong or swapped with the next from 4 letters, two from
  8 (`spec/search.md`, section 12). Terms with digits, anchors, wildcards, exclusions and comparisons stay exact. The new
  option `typos` says when: `fallback`, when no row of a list matches; `always`; `off`. Such matches rank below the others
  and are marked.
- **`withTypos` and `forRows`**: the query to use for a list with typos as the fallback, for a loop of one's own and for
  marks that agree with the rows. JavaScript and WebAssembly also have `searchList`, which tells whether only typos matched.
- **`describe`**: what each term of a query does and which columns it searches, and whether it names a column there is not.
- **`explain`**: every column of a row that each term matches, and whether directly, loosely or with typos.

### Changed

- **A list where nothing matches may now give rows**: `fallback` is the default, so `rank` in every language and
  `searchItems`, `searchItemsWithScoring` and `rankItems` in JavaScript and WebAssembly search again with typos. Compile with
  `typos` `off` for the answers of 3.6. `matches` and `score` answer as before.
- **Go**: the module path is `github.com/TheSet40/jnsl/go/v4`.
- **Options have a new field**: a Rust `Options { loose_weight: … }` needs `..Options::default()`; in C, set it by beginning
  with `JNSL_SEARCH_DEFAULT_OPTIONS` (a C program must be recompiled).

## 3.6.0 (2026-12-14)

### Changed

- **PHP tests a value with a PCRE expression.** A pattern within the JavaScript fast path's limits is translated
  into a PCRE expression, which tests a value that passes the required-text shortcuts without decoding it, where the
  value is valid UTF-8 without combining marks; anything else is matched as before. Filtering takes about half the
  time (workload 1: 1 387 → 779 ms, `docs/performance.md`), with the same answers (`php/tests/fastPaths.php` checks
  them against the elements).

## 3.5.0 (2026-12-13)

### Changed

- **C++ checks a row without allocating.** `Query::matches` and `Query::score` converted a row's values into a
  `std::vector` grown value by value for every row; they now convert up to 32 values on the stack (a vector beyond
  that). C++ now searches as fast as the C core it wraps, where it took up to twice as long (`docs/performance.md`).
- **WebAssembly is built for speed.** The module is compiled with `opt-level = 3` instead of `"s"`: 8–18 % faster,
  for a module of 128 KB instead of 100 KB (50 KB gzipped instead of 43). Rebuild it with `node wasm/build.mjs`.

## 3.4.0 (2026-12-13)

JavaScript: exclusions as fast as wildcards. No answer changes. (Released at first as 3.3.1, which is withdrawn: a
faster path is a feature, not a fix.)

### Changed

- **Exclusions are matched by `RegExp`s in JavaScript.** A pattern with an exclusion (`dhl*!export`) and no
  wildcard is translated like one with a single wildcard, the exclusion as a lookahead, on values up to 1 000
  characters; it went through the reference matcher before. Filtering with one is 7× faster on short rows and 20–25×
  on rows of 600 characters (`docs/performance.md`). A pattern with both a wildcard and an exclusion still goes
  through the reference matcher.
- **`tests/fast-paths.mjs` tries exclusions**: random queries with one, and values with a combining mark after the
  match, which an exclusion reads.

## 3.3.0 (2026-12-11)

Ranking a list without sorting it yourself. No answer changes.

### Added

- **Rank a list, best first.** Every version can rank a list of rows in one call: the rows that match, by similarity,
  highest first, rows of equal similarity in their given order, each with its index (or key), column and similarity
  as `score` gives them. JavaScript and WebAssembly: `rank(query, rows)` and `rankItems(items, query, columns)`;
  PHP: `Query::rank()` / `rankValues()`, keyed by the rows' keys; C: `jnsl_search_rank`; C++: `Query::rank`; Rust:
  `Query::rank`; Go: `(*Query).Rank`.

### Changed

- **The bench times each workload beyond a baseline over its own rows.** The marks and long-values workloads read far
  fewer rows than the 20 000-row baseline they were measured against, so their figures were too low, often 0 ms.
- **`node tests/run-all.mjs` builds C and C++ on Windows without a developer prompt**: it uses the CMake that comes
  with Visual Studio, which has a generator for it, ahead of an older one on PATH.

## 3.2.0 (2026-12-11)

JavaScript as fast as the regular-expression search it replaced, with the same answers (`docs/performance.md`).

### Changed

- **Values are read only when a term needs them.** `matches` and `score` take any values (each read as its
  `String()`, as `toText` does) and `createMatcher` no longer copies a row; `searchItemsWithScoring` reads an item's
  values by key as the search reaches them, and a row's decoded and lower-cased values are made on first use.
- **One scan decides most values.** A pattern's `RegExp` is joined with a test for combining marks and surrogates,
  so a value without a match is ruled out, and one with a match found, in the same scan.
- **Wildcards are searched part by part** (a chain of one `RegExp` per part between wildcards): a value without
  the parts in order costs one scan, and where each part covers a fixed number of units the chain gives the match
  itself. Two or more wildcards no longer need the reference matcher, and one wildcard is no longer limited to
  values of 1 000 characters, where the parts have no optional accent or spacing.
- **Marks use `RegExp`s** (one for all patterns without a wildcard, else one per pattern) from a highlight's second
  value on; they decoded every value before.
- **`tests/fast-paths.mjs`** compares JavaScript's fast paths with its reference matcher on random queries and values
  and on the places where a value's units are not its code units; it runs in CI.

## 3.1.0 (2026-12-10)

Faster in JavaScript and a smaller JavaScript bundle, with the same answers (`docs/performance.md`).

### Changed

- **JavaScript matches most patterns with a `RegExp`** translated from them, where V8's backtracking stays bounded
  and a value's units are its UTF-16 code units. On long values, as in lists with a joined text column, ranking is about 10× faster than
  in 3.0.0 and faster than 1.3's regular expressions; filtering is about 13× faster. Other patterns and values go
  through the reference matcher as before.
- **The JavaScript tables are stored compactly** (differences in base 36) and decoded when the module loads:
  `tables.js` is 5 KB gzipped instead of 19 KB.

## 3.0.0 (2026-12-09)

The user decides in the query whether a search filters or only marks.

### Added

- **Terms that mark without filtering.** A term written with a leading `~` is marked and ranked, but never removes a
  row: `prio:8 & ~oslo` keeps the prio 8 rows and marks oslo in them, `~oslo` keeps every row. A query that begins
  with `~~` does this with every term. Filtering stays the default.
- **The rows a marking term found rank first.** A `~` term that finds nothing ranks 0 instead of dropping the row,
  so sorting by similarity puts the rows it found first.
- **`\~`** is the character `~`, like the other escapes.

### Changed (breaking)

- **A `~` at the start of a term is no longer searched for.** `~` alone used to find the rows with a tilde; it now
  asks for nothing and keeps every row. Write `\~` for the character.
- **`\~` inside a term is `~`**, where it used to be the two characters `\~`.
- **Go**: the module path is `github.com/TheSet40/jnsl/go/v3`.

## 2.2.0 (2026-12-08)

Faster, with the same answers (`docs/performance.md`).

### Changed

- **Every version checks the accent-free runs of a pattern before it decodes a value**, as PHP did: `oslo` needs
  `oslo` (or `øslo` …), not just `l`. A value with more than ASCII is checked on its units against the pattern's own
  alternatives. Queries with several wildcards on long values now cost almost nothing beyond reading the rows.
- **A comparison reads its operand once**, when the query is compiled, not for every row.
- **PHP** checks the text a pattern needs once per row (on the values joined) before it looks at any value, and
  lower-cases a value once per row.
- **More checks**: shared cases for values the accent-free runs must not rule out (decomposed accents, another
  column, a version operand with "v").

## 2.1.0 (2026-12-08)

Direct matches rank first, and every version is several times faster. Rows found, marks and comparisons are the same
as in 2.0; only similarities change.

### Changed

- **Ranking: a direct match ranks above a loose one.** Accents and spacing stay optional, but a value that has the
  text exactly as written (whatever its case) now ranks in full, and one found only through an accent alternative or
  optional spacing ranks at its similarity × the loose weight (0.9). `goteborg` ranks Goteborg above Göteborg, and
  `göteborg` the other way around. A plain term is measured on its first direct match when it has one.
- **Faster, with the same answers** (`docs/performance.md`; 20 000 rows):
  - A search remembers where it failed, so wildcards and optional letters no longer take exponential time: a query
    with several wildcards on long values went from over 90 s to about 0.1–0.25 s.
  - A value is checked for the text a match needs before it is decoded, and starts that cannot begin a match are
    skipped. Filtering is 3–7× faster in C, Rust and Go, and 13–20× in PHP.
  - Each version decodes with less work: ASCII fast paths everywhere, pooled or stack memory in C, Rust and Go, and a
    prefilter on the JavaScript side of the WebAssembly wrapper.

### Added

- **The loose weight option**: `{ looseWeight }` in JavaScript and WebAssembly (`compile`, `compileLiteral`,
  `searchItemsWithScoring`), `looseWeight:` in PHP, `jnsl_search_compile_with_options` in C, `Options` in C++,
  `Query::compile_with` in Rust and `CompileWith` in Go. 1 ranks loose matches as direct ones; 0 ranks them last.
- **More checks**: about 5 700 in the shared suite (direct matches with hand-computed similarities, the shortcuts'
  edge cases, 900 random wildcard queries), and `tests/every-letter.mjs`, which runs every version against the
  reference on 1.7 million accent and case variants (in CI).
- **`tests/bench.mjs`**: the same workload through every version and through 1.3's regular expressions, checking that
  they all give the same answers.

## 2.0.0 (2026-12-08)

The search as a library: one definition, seven languages, one test suite.

### Added

- **Seven versions that give the same answers**: JavaScript/TypeScript (`js/`), PHP (`php/`), C (`c/`), C++ (`cpp/`, over the C core), Rust (`rust/`), Go (`go/`) and WebAssembly (`wasm/`, the Rust core with the JavaScript API).
- **`spec/search.md`**: what the search answers, written without anything a language might do differently.
- **A shared test suite** (`tests/`): about 4 500 checks run by every version; similarities are compared bit for bit and marks byte for byte.
- **Comparisons**: `t < 2026-12-05`, `t: <= 5`, `t>1.8` with `<`, `<=`, `>`, `>=` (`=<`, `=>`) compare the column named before the operator. A date is compared at the precision written (`t <= 2026-12-05` includes the whole day), a version part by part (`1.8` is `1.8.0`, before `1.8.7`; a leading `v` is ignored), a number exactly as a decimal of any length, anything else alphabetically. An empty value (missing, blank or `—`) is before everything. A comparison that holds marks the whole value.
- **Plain text by a search type** (`compileLiteral`): contains, equals, not equals, starts with and ends with, without the syntax, for search boxes that offer that choice.
- **`compareText`**: the alphabetical order comparisons use (numbers by value, å ä ö after z).
- **Queries and values of any length**: the matcher does not recurse, so a long query cannot exhaust the call stack.
- **A row is read with its columns**: a row with fewer values than columns has missing values for the rest, and a row that ranks always matches.
- **Text that is not valid Unicode** is searched rather than rejected: an invalid UTF-8 byte or a lone UTF-16 surrogate counts as U+FFFD.
- **A letter and its combining marks are one character**: `café` finds `cafe` + U+0301 and marks both.

### Changed

- **No regular expressions.** Matching is defined by the spec and implemented by a small backtracking matcher, so every language finds, ranks and marks the same. Rows found and marks made are the same as in 1.3 for the same query.
- **Ranking**: the similarity of a plain term is measured on the match that was found, not on a separate substring lookup. A match that covers nothing (a query of only optional letters, such as `ö`) now ranks lowest (0.3) instead of as a match at the start; a value that is empty no longer ranks as not-a-number.
- **Case** is folded by the library's own table (Unicode 17) and **column names** are compared with it, rather than by the JavaScript engine's functions.
- **JavaScript**: the search is `jnsl/search` (`js/src/search`). `createMatcher`, `searchItems`, `searchItemsWithScoring`, `matchHighlight`, `literalHighlight`, `findMarks` and `splitQuery` keep their 1.3 signatures; a highlight is now an opaque value for `findMarks`. `SearchType` is a const object, not an enum.
- **PHP**: `Jnsl\SearchTerms` is `Jnsl\Search\SearchTerms`.

### Removed

- `buildNormalizedRegexStr` and the regular expressions on highlights (`regex`, `wildcardGroups`).

## 1.3.0 (2026-11-27)

- A lone `!` that begins a term, or a column term's value, is short for `*!`: `!test`, `value:!test`.

## 1.2.0 (2026-11-26)

- `*!` excludes what follows it: `bring*!export` is `bring` without `export` anywhere after it; `\!` is the character.
- A term that starts with `*!` is about the whole row: `*!test` finds the rows where no searched column has `test`, `prio:*!8` those where the column has no 8.
- A column name may be any beginning, one letter included, when exactly one column's key or header has it; a beginning several columns share names none.

## 1.1.0 (2026-11-25)

- `**` (or `%%`) is a greedy wildcard: it finds the same rows as `*` but covers as much as possible, so marks reach the last match.

## 1.0.0 (2026-11-25)

The search syntax. Breaking: a query is no longer plain text or a regex as a whole; every part is parsed the same way.

- Every character is literal except the syntax: `*` and `%` stand for any text anywhere in a term, line breaks included.
- `a & b` or `a && b`: both terms, each in any column; `&` binds tighter than `|`.
- `^` and `$` anywhere in a term: the value starts or ends with it.
- Column terms: `prio:8` searches the column whose key or header is `prio` (else those beginning with it) and still the text `prio:8`; `\prio:8` only the column. A `namedOnly` column is searched only by its name.
- `\^ \$ \* \% \&` are the characters themselves.
- `createMatcher(query, columns)` and `searchItemsWithScoring(items, query, columns)` know the columns; ranked results take the weakest `&` term of the best `|` part.
- `matchHighlight(query, columns, columnKey)` and `findMarks(text, highlight)` mark what a search matched, telling the text a wildcard covered from the written text; `literalHighlight(query)` marks the `|` parts literally.
- Removed the search types as arguments, `getSearchRegex`, `determineSearchType` and `searchHighlightRegex`.

## 0.6.0 (2026-11-12)

- `searchHighlightRegex(query)`: the regex that marks what a search matched in a text, accent insensitive as the search itself; `|` parts of one character mark nothing.
- `determineSearchType` is exported.

## 0.5.0 (2026-11-03)

- `createMatcher(query)`: the query as a predicate over a row's values, each `|` part with its own search type.
- `splitQuery(query)`: the query's `|` parts.
- PHP: `Jnsl\SearchTerms::split()` and `likeSql()`, the same `a|b` parts as a SQL LIKE group.
- `searchItemsWithScoring(items, query, columns, searchType?)` takes its arguments directly and returns the scored results.
- Removed `searchItems(items, options)` and `createSearcher`: column visibility is the caller's business.

## 0.4.0 (2026-10-16)

- A column's `weight` multiplies the similarity of a match in it, to rank one column's matches before another's.

## 0.3.0 (2026-06-17)

- `a|b` finds either part; a ranked result takes its best part.
- Accents and spacing are optional: `a` also finds å, ä and æ, `ö` also finds o and oe, a space finds any or no spacing, and camel case counts as words.
- In the regex mode a leading `-` is `^` and a trailing `@`, `£` or `€` is `$`.
- The similarity ranks an exact value first, then a match at the start, at a word's start and in the middle.
- Every search type now matches through one normalized regex (`buildNormalizedRegexStr`, `getSearchRegex`).
- `searchItems` and `searchItemsWithScoring` return `{ results, searchType }`.

## 0.2.0 (2025-12-24)

- `searchItems(items, options)` and `searchItemsWithScoring(items, options)`: the items whose columns match a query, the latter with the matched column and a similarity.
- Search types: contains, equals, not equals, starts with, ends with and regex. A query with `^`, `$`, `%` or `*` searches as a regex, `%` and `*` standing for any text.
- A search covers one column, the visible columns or, on request, the hidden ones too. Numbers and booleans are searched as text.
- Removed `searchColumns`.

## 0.1.0 (2025-12-23)

- `searchColumns(rows, value)`: a row matches when any of its cells contains the text, whatever the case.
