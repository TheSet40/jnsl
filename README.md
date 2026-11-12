# jnsl

A library of things used across projects. So far: the list search.

## Search

```ts
import { createMatcher, searchItemsWithScoring, splitQuery } from "jnsl/src/SearchUtils.ts";

const matches = createMatcher("dhl|ups");                 // a predicate over a row's values
rows.filter((row) => matches([row.name, row.city]));
searchItemsWithScoring(items, "dhl", [{ key: "name" }, { key: "city", weight: 0.5 }]);   // with the matched column and a similarity
```

`a|b` finds either. Accents, case and spacing are optional: `goteborg` finds Göteborg, `post nord` finds PostNord. A part with `^`, `$`, `%` or `*` searches as a regex (`%` and `*` are any text; a leading `-` is `^`, a trailing `@`, `£` or `€` is `$`).

`searchHighlightRegex(query)` (highlight.ts) is the regex that marks what a search matched in a text.

For SQL, PHP's `Jnsl\SearchTerms::split()` gives the same `a|b` parts and `likeSql()` a LIKE group for them.

```
cd js && npm test
php tests/searchTerms.php
```
