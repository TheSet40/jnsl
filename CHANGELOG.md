# Changelog

Versions follow [Semantic Versioning](https://semver.org/).

## 0.2.0 (2025-12-24)

- `searchItems(items, options)` and `searchItemsWithScoring(items, options)`: the items whose columns match a query, the latter with the matched column and a similarity.
- Search types: contains, equals, not equals, starts with, ends with and regex. A query with `^`, `$`, `%` or `*` searches as a regex, `%` and `*` standing for any text.
- A search covers one column, the visible columns or, on request, the hidden ones too. Numbers and booleans are searched as text.
- Removed `searchColumns`.

## 0.1.0 (2025-12-23)

- `searchColumns(rows, value)`: a row matches when any of its cells contains the text, whatever the case.
