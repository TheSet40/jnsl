# jnsl

A library of things used across projects. So far: the list search.

## Search

```ts
import { createMatcher, searchItemsWithScoring, matchHighlight, findMarks } from "jnsl/src/SearchUtils.ts";

const columns = [{ key: "name", name: "Namn" }, { key: "prio", name: "Prioritet" }];
const matches = createMatcher("dhl & prio:8", columns);      // a predicate over a row's values, in the columns' order
rows.filter((row) => matches([row.name, row.prio]));
searchItemsWithScoring(items, "dhl", columns);               // with the matched column and a similarity
findMarks(text, matchHighlight("dhl*oslo", columns, "name")); // what to mark in a column's text
```

Accents, case and spacing are optional. Every character is literal except:

| Syntax | Meaning |
|---|---|
| `a\|b` | either |
| `a & b`, `a && b` | both, each in any column; `&` binds tighter than `\|` |
| `dhl*oslo`, `dhl%oslo` | any text between |
| `dhl**oslo` | any text between, as much as possible: the same rows, marked to the last match |
| `dhl*!oslo` | `dhl` without `oslo` anywhere after it |
| `*!oslo`, `prio:*!8` (or `!oslo`, `prio:!8`) | rows where no searched column (or not that column) matches |
| `^dhl`, `dhl$`, `^dhl$` | the value starts with, ends with, is exactly; anywhere in the term (a leading `-` is `^`, a trailing `@`, `£` or `€` is `$`) |
| `prio:8` | `8` in the column whose key or header is `prio` (else those beginning with it), and the text `prio:8` |
| `prio:8` | `8` in the column whose key or header is `prio` (else the only column beginning with it), and the text `prio:8` |
| `\prio:8` | only in the column |
| `\^ \$ \* \% \& \!` | the characters themselves |

For SQL, PHP's `Jnsl\SearchTerms::split()` gives the `a|b` parts and `likeSql()` a LIKE group for them.

```
cd js && npm test
php tests/searchTerms.php
```
