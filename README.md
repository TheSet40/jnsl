# jnsl

A library of things used across projects. So far: the list search.

## Search

```ts
import { searchItems, searchItemsWithScoring } from "jnsl/src/searchUtils.ts";

searchItems(items, { query: "dhl", columns, visibleColumns });          // the matching items
searchItemsWithScoring(items, { query: "dhl" });                         // with the matched column and a similarity
```

A query is searched as plain text unless it has `^`, `$`, `%` or `*`, which make it a regex (`%` and `*` are any text). `options.searchType` picks contains, equals, notEquals, startsWith, endsWith or regex instead; `options.column` one column.

```
cd js && npm test
```
