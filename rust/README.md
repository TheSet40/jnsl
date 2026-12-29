# jnsl for Rust

The list search of [jnsl](../README.md): one query syntax, ranked results and marked matches, with the same answers
as every other language of the library ([spec/search.md](../spec/search.md)). No dependencies, no `unsafe`.

## Usage

```rust
use std::cmp::Ordering;

use jnsl::search::{compare_text, split_query, Column, Highlight, Hit, Match, Options, Query, Ranked, SearchType, Separators};

// The columns describe a row's values, in order.
let columns = [
    Column::new("name").name("Name"),
    Column::new("size").name("Dimension").weight(0.5),
    Column::new("note").named_only(true),
];
let rows = [
    [Some("Tea Organic Mint"), Some("8"), None],
    [Some("IceCream Jalapeño"), Some("18"), Some("fragile")],
];

// Compile a query once, then test rows with it. A value is `Some` text (`&str`, `String`, `&[u8]`, …) or `None`.
let query = Query::compile("jalapeno | tea & size:8", &columns);
assert!(query.matches(&rows[0]) && query.matches(&rows[1]));
assert!(!Query::compile("fragile", &columns).matches(&rows[1]), "a named_only column is searched only by name");
assert!(Query::compile("note:fragile", &columns).matches(&rows[1]));

// Rank rows: the column that matched and a similarity (1: the whole value), times the column's weight.
let score = Query::compile("mint", &columns).score(&rows[0]).unwrap();
assert_eq!(score.column, 0);
assert!(score.similarity > 0.8 && score.similarity < 0.9);

// Rank a list: the rows that match, best first, rows of equal similarity in their order. A blank query ranks nothing.
let ranked: Vec<Ranked> = Query::compile("size:8", &columns).rank(&rows);
assert_eq!(ranked.iter().map(|ranked| ranked.row).collect::<Vec<_>>(), [0, 1]);

// A match of exactly what was written (whatever the case) ranks in full; one found through an optional accent or
// optional spacing is multiplied by the loose weight: 0.9 unless the options say otherwise.
let similarity = |query: &Query| query.score(&rows[1]).unwrap().similarity;
assert!(similarity(&Query::compile("jalapeño", &columns)) > similarity(&Query::compile("jalapeno", &columns)));
let same = Options { loose_weight: 1.0, ..Options::default() };
assert_eq!(similarity(&Query::compile_with("jalapeno", &columns, &same)), similarity(&Query::compile("jalapeño", &columns)));

// When no row matches, `rank` searches again for rows written almost as the query. `for_rows` gives the query for it, so
// that scores, marks and explanations agree; `Options::typos` is `Fallback`, `Always` (also for one row) or `Off`.
let misspelled = Query::compile("jalapneo", &columns);
assert!(!misspelled.matches(&rows[1]));
assert_eq!(misspelled.rank(&rows).len(), 1);
let used = misspelled.for_rows(&rows);
assert!(used.finds_typos() && used.matches(&rows[1]));

// `separators`: `Separators::Literal` (the default) takes "-" and "_" as written; `Separators::Ignore` makes whitespace,
// "_" and "-" optional between any two written characters, so "xwing", "x wing" and "x-wing" all find "X-wing" and "X_Wing".
let ignoring = Options { separators: Separators::Ignore, ..Options::default() };
assert!(Query::compile_with("xwing", &[Column::new("name")], &ignoring).matches(&[Some("X-wing")]));
assert!(!Query::compile("xwing", &[Column::new("name")]).matches(&[Some("X-wing")]));

// What matched in a row, and what a query searches: here a column that does not exist, so it is searched as text.
assert_eq!(used.explain(&rows[1]), [Hit { term: 0, column: 0, kind: Match::Typo(1) }]);
assert!(Query::compile("nmae:tea", &columns).describe()[0].unknown_column);

// Mark what a query found in a column's text. Positions are byte offsets.
let text = "Tea Organic Mint";
let highlight = Query::compile("tea*mint", &columns).highlight(Some("name")).unwrap();
let marks: Vec<(&str, bool)> = highlight.marks(text).iter().map(|mark| (&text[mark.start..mark.end], mark.wildcard)).collect();
assert_eq!(marks, [("Tea", false), (" Organic ", true), ("Mint", false)]);

// Plain text, for a search box with its own "contains / equals / …" choice: no syntax.
let plain = Query::compile_literal("tea*", SearchType::StartsWith, &columns);
assert!(!plain.matches(&rows[0]));
assert_eq!(Highlight::literal("organic|mint").unwrap().marks(text).len(), 2);

// The parts of a query, and the search's alphabetical order (numbers by value, letters by their base letter).
let typed = "tea | jam";
assert_eq!(split_query(typed).into_iter().map(|part| &typed[part]).collect::<Vec<_>>(), ["tea", "jam"]);
assert_eq!(compare_text("a9", "a10"), Ordering::Less);
assert_eq!(compare_text("a2", "a10"), Ordering::Less);
```

The syntax is described in the [module's documentation](src/search/mod.rs) and defined in the spec.

Text is bytes: UTF-8, where every byte that is not part of a well-formed sequence counts as one U+FFFD (so a search
never fails on text that is not UTF-8, and its marks still point at the right bytes). The matcher does not recurse:
how long a query or a value is does not limit what can be searched. A compiled `Query` and a `Highlight` are
`Send + Sync`.

## Speed

A search costs little for the values it cannot match: a value that lacks the longest run of plain ASCII
characters of a term (`tea` in `tea*mint`) is turned down by a scan of its bytes, without being decoded. The values
that are decoded go into lists that a thread keeps from one row to the next, so searching rows does not allocate
once the first rows are read. `Query::required_at` tells a caller for whom handing a value over is costly (the
WebAssembly wrapper) which values the query can tell from missing ones at all.

`node tests/bench.mjs rust` (from the repository's root, after `node tests/run-all.mjs rust`) times the workloads
of `tools/gen-bench.mjs`.

## Build and test

Built and tested with Rust 1.100 (stable).

```sh
cargo test                # the API (tests/api.rs) and this example
cargo clippy --all-targets
cargo fmt --check

# The shared suite: the runner prints its answers, compare.mjs checks them ("u": checks only for UTF-16 strings are skipped).
cargo run --release --quiet --example runner -- ../tests/compiled/cases.txt > answers.txt
node ../tests/compare.mjs answers.txt u
```

`src/search/tables.rs` is generated by `tools/gen-tables.mjs` from `spec/tables.json`: do not edit it.
