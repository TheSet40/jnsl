# jnsl

A library of things used across projects. So far: the **list search**, a small query syntax for finding rows, with
ranked results and marked matches, that gives the same answers in JavaScript, PHP, C, C++, Rust, Go and WebAssembly.

```
dhl & oslo            both, each in any column
dhl | ups             either
dhl*oslo              any text between
!oslo                 rows without it
prio:8                8 in the column "prio" (or the only column whose name begins so)
prio:8 & ~oslo        prio 8 rows, with oslo marked (~ marks without filtering)
created < 2026-12-05  compare a column: dates, versions, numbers, text
^dhl$                 exactly
```

Accents, case and spacing are optional: `goteborg` finds Göteborg, `post nord` finds PostNord. A value that has the
text exactly as written (whatever its case) ranks above one found only through them: `goteborg` ranks Goteborg above
Göteborg, and `göteborg` the other way around. Compile with a loose weight of 1 to rank them the same.

When nothing in a list matches, the list is searched again for what is written *almost* as the query: `skelelf` finds
Skellefteå (see [Typos](#typos)).

## The syntax

| Syntax | Meaning |
|---|---|
| `a\|b` | either |
| `a & b`, `a && b` | both, each in any column; `&` binds tighter than `\|` |
| `dhl*oslo`, `dhl%oslo` | any text between, as little as possible |
| `dhl**oslo` | any text between, as much as possible: the same rows, marked to the last match |
| `dhl*!oslo` | `dhl` without `oslo` anywhere after it |
| `!oslo`, `*!oslo` | rows where no searched column has `oslo` |
| `^dhl`, `dhl$`, `^dhl$` | the value starts with, ends with, is exactly (anywhere in the term; a leading `-` is `^`, a trailing `@`, `£` or `€` is `$`) |
| `prio:8` | `8` in the column whose key or header is `prio` (else the only column beginning with it), and the text `prio:8` |
| `\prio:8` | only in the column |
| `prio:!8` | rows where that column has no `8` |
| `t < 2026-12-05`, `t: <= 5`, `t>1.8` | compare the column `t` with `<`, `<=`, `>`, `>=`: a date at the precision written, a version part by part, a number by value, else alphabetically; an empty value is before everything |
| `~oslo`, `prio:8 & ~oslo` | marks `oslo` without filtering: the rows the other terms keep stay, and those with `oslo` rank first |
| `~~dhl & oslo` | at the start of the query: every term marks without filtering |
| `\^ \$ \* \% \& \! \~` | the characters themselves |

[`spec/search.md`](spec/search.md) defines every answer exactly.

## Typos

From 4 letters a match may have one typo (a letter missing, added, wrong, or swapped with the next), from 8 two. When
that happens is up to the code that compiles the query, in every language:

| `typos` | |
|---|---|
| `fallback` (the default) | only when no row of the list matches as written |
| `always` | in every search, also of a single row; such matches rank below the others |
| `off` | never |

A term asks for exactly what is written when it has a digit (`12354` never finds 12345), a wildcard, a comparison, `^` or
`$`, or when it excludes (`!oslo`). So `^skelelf` or `skelelf$` is how a user turns typos off.

The fallback needs a list, so what searches one does it by itself (`rank`, and JavaScript's item functions), while
`matches` and `score`, which see one row, do not. For a loop of your own, `forRows(query, rows)` gives the query to use, and
`withTypos(query)` the tolerant one to try when you found nothing. Use that same query for marks, so that they agree with
the rows.

## Showing what was searched

- `describe(query)` tells, for every term, which columns it searches, whether it filters, excludes or only marks, and
  whether it names a column that does not exist (`cty:oslo`, which is searched as plain text).
- `explain(query, row)` tells which columns of a row each term matched, hidden ones included, and how: directly, through an
  accent or spacing, or with how many typos. `score` gives only the first column that matched, which need not be the best.

## Using it

Every version has the same shape: compile a query for a list's columns once, then ask it about rows.

| Language | Where | Read |
|---|---|---|
| JavaScript / TypeScript | `js/` (npm package `jnsl`, import `jnsl/search`) | [js/README.md](js/README.md) |
| PHP | `php/` (composer package `theset40/jnsl`, namespace `Jnsl\Search`) | [php/README.md](php/README.md) |
| C | `c/` (`jnsl/search.h`) | [c/README.md](c/README.md) |
| C++ | `cpp/` (`jnsl/search.hpp`, over the C core) | [cpp/README.md](cpp/README.md) |
| Rust | `rust/` (crate `jnsl`, module `search`) | [rust/README.md](rust/README.md) |
| Go | `go/` (`github.com/TheSet40/jnsl/go/v4/search`) | [go/README.md](go/README.md) |
| WebAssembly | `wasm/` (the Rust core with the JavaScript API) | [wasm/README.md](wasm/README.md) |

In JavaScript:

```ts
import { createMatcher, rankItems, matchHighlight, findMarks } from "jnsl/search";

const columns = [{ key: "name", name: "Namn" }, { key: "created", name: "Skapad" }];

const matches = createMatcher("dhl & created < 2026-12-05", columns);
rows.filter((row) => matches([row.name, row.created]));          // values in the columns' order

rankItems(items, "dhl", columns);                                 // best first, with the matched column and a similarity
rankItems(items, "dhl", columns, { looseWeight: 1 });             // rank accent and spacing matches as direct ones

findMarks(text, matchHighlight("dhl*oslo", columns, "name"));     // [{ start, end, wildcard }] to mark in a column's text
```

## One answer everywhere

The versions are held together by one suite of about 7 000 checks ([tests/](tests/README.md)): each version's runner
answers every check through its public API, and any difference from the expected answer, down to the last bit of a
similarity or the last byte of a mark, fails.

```
npm install
node tests/run-all.mjs               every version (needs php, cmake and a C/C++ compiler, cargo, go; on Windows,
                                     Visual Studio's own CMake is used, so no developer prompt is needed)
node tests/run-all.mjs --available   only the versions whose toolchain is installed
node tests/every-letter.mjs           every version against the reference on 1.7 million accent and case variants
node tests/fast-paths.mjs            JavaScript's RegExp fast paths against its own reference matcher
node tests/bench.mjs                 how fast each version is (docs/performance.md)
node tests/run-all.mjs js php        only these
```

[ARCHITECTURE.md](ARCHITECTURE.md) has the map of the repository, how the versions are kept the same, how to change
the search, and the known caveats. [CHANGELOG.md](CHANGELOG.md) has the history.

## Licence

MIT
