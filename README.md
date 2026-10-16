# jnsl

A library of things used across projects. So far: the list search.

## Search

```ts
import { searchItems, searchItemsWithScoring } from "jnsl/src/SearchUtils.ts";

searchItems(items, { query: "dhl", columns, visibleColumns });          // the matching items
searchItemsWithScoring(items, { query: "dhl" });                         // with the matched column and a similarity
```

`a|b` finds either. Accents, case and spacing are optional: `goteborg` finds Göteborg, `post nord` finds PostNord. A query with `^`, `$`, `%` or `*` searches as a regex (`%` and `*` are any text; a leading `-` is `^`, a trailing `@`, `£` or `€` is `$`). `options.searchType` picks contains, equals, notEquals, startsWith, endsWith or regex instead; `options.column` one column. A column's `weight` scales the similarity of its matches.

```
cd js && npm test
```
