# Changelog

Versions follow [Semantic Versioning](https://semver.org/).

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
