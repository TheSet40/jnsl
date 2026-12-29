# jnsl for JavaScript and TypeScript

The reference implementation of the [search](../spec/search.md): TypeScript without dependencies, in `js/src/search`.
The npm package is the repository root.

```
npm install https://github.com/TheSet40/jnsl/releases/download/v5.0.0/jnsl-5.0.0.tgz
npm install github:TheSet40/jnsl#v5.0.0     (a git dependency, built on install)
```

```ts
import { createMatcher, searchItems, rankItems, searchItemsWithScoring, matchHighlight, literalHighlight, findMarks, splitQuery, compareText,
  searchList, compile, forRows, withTypos, describe, explain } from "jnsl/search";
```

## Filtering rows

```ts
const columns = [{ key: "name", name: "Name" }, { key: "size", name: "Dimension" }, { key: "note", name: "Note", namedOnly: true }];

// A predicate over a row's values, in the columns' order. Compile once per search, not per row.
const matches = createMatcher("tea & size:8", columns);
rows.filter((row) => matches([row.name, row.size, row.note]));

// Or let the search read the values: every item for a blank query.
searchItems(items, query, columns, (item, key) => item[key]);
```

A value may be anything: `null` and `undefined` are missing, everything else is searched as its `String()`.
A `namedOnly` column (a hidden one, say) is searched only by a term that names it: `note:x`, `not < m`.

## Ranking

```ts
rankItems(options, "delta", [{ key: "code" }, { key: "label", weight: 0.5 }])   // best first, ties in the items' order
  .map(({ item, matchedColumn, similarity }) => item);
```

The similarity is 1 for a value that is the search text, less the less of the value matched and the further in it
the match is; a column's `weight` scales it. `searchItemsWithScoring` gives the same results in the items' order.

A blank query ranks nothing, while it filters to every item: a list that ranks should show its items unranked while
the search box is empty (`splitQuery(query).length === 0`).

## Marking matches

```ts
const highlight = matchHighlight(query, columns, "name");   // what the query marks in the text of the column "name"; null: nothing
if (highlight) {
  for (const { start, end, wildcard } of findMarks(cellText, highlight)) {
    // cellText.slice(start, end) matched; wildcard: covered by a * rather than written in the query
  }
}
literalHighlight(query);   // for a search that is done elsewhere as plain text (an API): marks the a|b parts literally
```

Positions are string indexes. Without a column key, column terms mark nothing and the rest marks any text.

## Typos

When no item matches, `searchItems`, `rankItems` and `searchItemsWithScoring` search again for items that are written
almost as the query (`avocdao` finds Avocado). Their last argument decides when: `{ typos: "fallback" }` (the default),
`"always"` or `"off"`. `createMatcher` and `matchHighlight` see one row or text, so they find typos only with `"always"`.

A list that shows its results with marks uses `searchList`, which also gives the query that found them:

```ts
const { results, query, onlyTypos } = searchList(items, "avocdao", columns);   // results in the items' order, as searchItemsWithScoring
if (onlyTypos) {
  // "No exact matches. Showing similar:"
}
const highlight = highlightOf(query, "name");   // import { highlight as highlightOf }: marks that agree with the results
```

With a loop of your own: `const query = forRows(compile(text, columns), rows)`, then `matches`, `score`, `highlight` and
`explain` with that query. Or, when rows come one at a time, search with `withTypos(query)` (null: nothing more to find) if
there were none.

## Showing what was searched

```ts
describe(query);
// for "tste:mint & size:8": [{ part: 0, start: 0, end: 8, kind: "filter", columns: [0, 1], namedColumns: [], unknownColumn: true, typos: 0 },
//                           { part: 0, start: 11, end: 17, kind: "filter", columns: [0, 1], namedColumns: [1], unknownColumn: false, typos: 0 }]
explain(query, [item.name, item.size]);
// [{ term: 1, column: 1, match: "direct", typos: 0 }]; match: "direct", "loose" (an accent or spacing) or "typo"
```

`start` and `end` place the term in the query string, `columns` are indexes in the columns given. `unknownColumn` is also
true for text that merely has a colon, as `12:30`: it is a hint, not an error. Explain only the rows you show: it looks at
every column for every term.

## Marking without filtering

The user decides in the query: a term written with a leading `~` is marked but never removes a row, and a query that
begins with `~~` does that with every term. Filtering stays the default, so a list that filters with `createMatcher`
or `searchItems` and marks with `matchHighlight` needs no change:

```
mint              the rows with mint
~mint             every row, mint marked
size:8 & ~mint    the size 8 rows, mint marked in them
~~tea & mint      every row, tea and mint marked
```

A term that only marks and finds nothing ranks 0, so `rankItems(…)` puts the rows it found first. Marks are made
from the query, not from a row: a row the `~` term did not find has nothing of it to mark. `\~` is the character.

## More

- `splitQuery("a | b")` gives `["a", "b"]`.
- `compareText(a, b)` is the alphabetical order comparisons use: numbers by value, letters by their base letter. Use it to sort.
- `compile(query, columns)` gives the compiled query for `matches(query, values)`, `score(query, values)` and
  `highlight(query, columnKey)`; `rank(query, rows)` gives the rows that match as `{ row, column, similarity }`, best
  first. The functions above are built on these. `compileLiteral(query, type, columns)` searches
  the query as plain text by a search type (`SearchType.contains`, `equals`, `notEquals`, `startsWith`, `endsWith`).

## Development

```
npm install
npm run typecheck
npm test                 the API tests and the shared suite for this version
npm run build            js/dist, what the package exports
```

Node 23.6 or later runs the TypeScript source directly, which is how the tests run it: the source uses only syntax
that can be erased (no enums). `js/src/search/tables.ts` is generated by `tools/gen-tables.mjs`.
