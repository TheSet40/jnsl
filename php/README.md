# jnsl for PHP

The list search of [jnsl](../README.md): one query syntax, ranked results and marked matches, with the same answers
as every other version of the library ([spec/search.md](../spec/search.md)). PHP 8.1 or later, no extensions:
strings are bytes (UTF-8), and every position is a byte offset.

## Install

The repository's `composer.json` autoloads `Jnsl\` from `php/src/`, so the classes are in `Jnsl\Search`:

```php
use Jnsl\Search\Column;
use Jnsl\Search\Highlight;
use Jnsl\Search\Query;
use Jnsl\Search\Search;
use Jnsl\Search\SearchType;
use Jnsl\Search\Typos;
```

## Search

Compile a query once per search, then test each row. A row is its values in column order, as a list.

```php
$columns = [
    new Column("carrier", "Transportör"),
    new Column("city", "Ort", weight: 0.5),
    ["key" => "prio", "namedOnly" => true],          // a plain array works too
];
$query = Query::compile("dhl & ort:oslo | prio > 5", $columns);

$query->matches(["DHL Express", "Oslo", "3"]);       // true: text or null (missing), one per column
$query->matchesValues(["Bring", "Malmö", 8]);        // true: values of any type, see Search::toText()
$query->blank;                                       // false; true for nothing but whitespace and "|"
```

`score()` (or `scoreValues()`) also tells which column matched and how well; `rank()` (or `rankValues()`) does that
for a list, best first:

```php
$score = Query::compile("express", $columns)->score(["DHL Express", "Oslo", "3"]);
$score->column;                                      // 0
$score->similarity;                                  // 0.927…; null instead of a Score when the row does not match

foreach (Query::compile("express", $columns)->rank($rows) as $key => $score) {
    // $rows[$key] matched; the best first, rows of equal similarity in their order
}
```

A blank query ranks nothing, while it matches every row: a list that ranks should show its rows unranked while the
search box is empty (`$query->blank`).

A match of exactly what was written (whatever the case) is a direct match and ranks in full. One found only through
an optional accent or optional spacing is multiplied by the query's loose weight, 0.9 unless given, so `goteborg`
ranks Goteborg before Göteborg. Both `compile()` and `compileLiteral()` take it:

```php
Query::compile("goteborg", $columns)->score([null, "Göteborg", null])->similarity;                    // 0.45: 1 × 0.9 × the column's 0.5
Query::compile("goteborg", $columns, looseWeight: 1.0)->score([null, "Göteborg", null])->similarity;  // 0.5: ranked as a direct match
```

A search box with its own "contains / equals / …" choice searches plain text, without the syntax:

```php
Query::compileLiteral("50%", SearchType::STARTS_WITH, $columns)->matches(["50% off", null, null]);   // true
```

## Separators

By default only whitespace is optional in a query (`post nord` finds `PostNord`; `x-wing` needs the hyphen). With
`separators: Separators::IGNORE`, whitespace, `_` and `-` are optional between any two written characters, so `xwing`,
`x wing` and `x-wing` all find `X_Wing` and `X-wing`; what is written exactly (`x-wing`) still ranks as a direct match.
`compile()` and `compileLiteral()` take it after `typos`:

```php
Query::compile("xwing", $columns, separators: Separators::IGNORE)->matches(["X-wing", null, null]);   // true
```

A pattern with ignored separators is not searched by a PCRE expression (more elements to match), so it is slower on long lists.

## Separators

By default only whitespace is optional in a query (`post nord` finds `PostNord`; `x-wing` needs the hyphen). With
`separators: Separators::IGNORE`, whitespace, `_` and `-` are optional between any two written characters, so `xwing`,
`x wing` and `x-wing` all find `X_Wing` and `X-wing`; what is written exactly (`x-wing`) still ranks as a direct match.
`compile()` and `compileLiteral()` take it after `typos`:

```php
Query::compile("xwing", $columns, separators: Separators::IGNORE)->matches(["X-wing", null, null]);   // true
```

A pattern with ignored separators is not searched by a PCRE expression (more elements to match), so it is slower on long lists.

## Typos

When no row matches, `rank()` searches again for rows that are written almost as the query. `compile()` and
`compileLiteral()` take when: `Typos::FALLBACK` (the default), `Typos::ALWAYS` or `Typos::OFF`. `matches()` and `score()`
see one row, so they find typos only with `ALWAYS`, or with the query that `forRows()` gives for the list:

```php
$query = Query::compile("skelelf", $columns, typos: Typos::FALLBACK)->forRows($rows);   // forRowsValues() for values of any type
$query->findsTypos;                                  // true: nothing matched as written, so this query finds similar rows
$found = array_filter($rows, $query->matches(...));
$query->highlight("city");                           // marks that agree with the rows
```

`withTypos()` gives the tolerant query itself (null when it would find nothing more), for rows that come one at a time.

## What was searched

```php
foreach ($query->describe() as $term) {
    // $term->start, ->end (bytes in the query), ->kind ("filter", "exclude", "mark"), ->columns, ->namedColumns (indexes),
    // ->unknownColumn (as "cty:oslo": no such column, searched as text), ->typos (how many a match may have)
}
foreach ($query->explain(["DHL Express", "Oslo", "3"]) as $hit) {      // explainValues() for values of any type
    // $hit->term (index in describe()), ->column, ->match ("direct", "loose", "typo"), ->typos
}
```

## Marks

```php
$highlight = Query::compile("gote*hamn")->highlight();            // or ->highlight("city") for that column's text
foreach ($highlight?->marks("Göteborgs hamn") ?? [] as $mark) {
    // $mark->start and $mark->end are byte offsets: use substr(), not mb_substr()
    // [0, 5) written, [5, 11) wildcard ($mark->wildcard), [11, 15) written
}
Highlight::literal("a*|oslo")?->marks("Oslo");                    // plain text, as compileLiteral() finds it
```

## Other

```php
Search::splitQuery(" a | b || c ");   // ["a", "b", "c"]
Search::compareText("z", "å");        // -1: the search's alphabetical order, numbers by value, å ä ö after z
Search::toText(false);                // "false"; null stays null, 0.5 is "0.5", an object its __toString()
```

`SearchTerms::split()` and `SearchTerms::likeSql()` give the same `a|b` parts as a SQL LIKE group, for searching in
the database.

## Tests

From the repository root:

```
php php/tests/api.php                                             # the PHP API
php php/tests/searchTerms.php                                     # SearchTerms
php php/tests/fastPaths.php                                       # the PCRE fast path against the elements
php php/tests/runner.php tests/compiled/cases.txt > answers.txt   # the shared suite ...
node tests/compare.mjs answers.txt u                              # ... compared with the expected answers
node tests/run-all.mjs php                                        # all of the above
```

The runner skips the checks whose text is UTF-16 that is not Unicode (`u`): a PHP string cannot hold it.
