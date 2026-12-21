# jnsl for Go

The list search of [jnsl](../README.md): one query syntax, ranked results and marked matches. It gives the same
answers as every other language of the library, bit for bit; [`spec/search.md`](../spec/search.md) defines them and
the shared suite in [`tests/`](../tests/README.md) checks them.

```
go get github.com/TheSet40/jnsl/go/v4
```

Go 1.21 or later, standard library only.

## Usage

```go
import "github.com/TheSet40/jnsl/go/v4/search"

columns := []search.Column{
	{Key: "name", Name: "Namn"},
	{Key: "prio", Name: "Prioritet"},
	{Key: "note", Weight: search.Weight(0.5)}, // ranks after the others
	{Key: "id", NamedOnly: true},              // searched only as id:…
}

// Compile once per search, then test every row. A row is its values in the columns' order.
query := search.Compile("dhl*oslo & prio:8", columns)
query.MatchesStrings([]string{"DHL Express Oslo", "8", "", "4711"}) // true

// With missing values: nil is a missing value, an empty string is a value.
name, prio := "DHL Express Oslo", "8"
values := []*string{&name, &prio, nil, nil}
query.Matches(values) // true

// Ranked: the matched column and a similarity (1 is the value itself).
if scored, matched := query.Score(values); matched {
	_ = columns[scored.Column].Key // "name"
	_ = scored.Similarity          // 0.71875
}

// What to mark in a column's text; positions are byte offsets.
key := "name"
for _, mark := range query.Highlight(&key).Marks(name) {
	_ = name[mark.Start:mark.End] // "DHL", " Express " (mark.Wildcard), "Oslo"
}
```

| | |
|---|---|
| `Compile(query, columns) *Query` | a query in the search syntax |
| `CompileWith(query, columns, options) *Query`, `CompileLiteralWith(…, options)` | the same with `Options{LooseWeight, Typos, Separators}` |
| `CompileLiteral(query, searchType, columns) *Query` | a query as plain text: `Contains`, `Equals`, `NotEquals`, `StartsWith`, `EndsWith` |
| `(*Query).Matches(values []*string) bool` | whether a row matches; `MatchesStrings` for a row without missing values |
| `(*Query).Score(values []*string) (Score, bool)` | the row's matched column and similarity; false when it does not match |
| `(*Query).Rank(rows [][]*string) []Ranked` | the rows that match, best first: `Row`, `Column`, `Similarity`; a blank query ranks nothing |
| `(*Query).Highlight(columnKey *string) *Highlight` | what the query marks, in any text (nil) or in a column's; nil when nothing |
| `(*Query).ForRows(rows [][]*string) *Query` | the query to search these rows with: one that also finds typos when none matches and typos are the fallback (`FindsTypos` tells) |
| `(*Query).WithTypos() *Query` | the query as it also finds typos; nil when that finds nothing more |
| `(*Query).Describe() []TermDescription` | what each term searches: its place in the query, `Kind`, `Columns`, `NamedColumns`, `UnknownColumn` |
| `(*Query).Explain(values []*string) []Hit` | which columns of a row each term matched: `Term`, `Column`, `Match` (`Direct`, `Loose`, `Typo`), `Typos` |
| `LiteralHighlight(query) *Highlight` | what a plain text search marks |
| `(*Highlight).Marks(text) []Mark` | the marked pieces: `Start`, `End` (byte offsets), `Wildcard` |
| `SplitQuery(query) []string` | the query's `\|` parts |
| `CompareText(a, b) int` | the search's alphabetical order: numbers by value, å ä ö after z |

The syntax is in the package documentation (`go doc ./search`) and in section 1 of the spec.

- **Strings are bytes**, read as UTF-8. Every byte that is not part of a well-formed sequence counts as U+FFFD, one
  per byte, so any string can be searched and marked.
- **A column's weight** is a `*float64`: nil is the default, 1, and `search.Weight(0)` is the weight 0.
- **A column's `Name`** is its header; an empty one is no header.
- **A direct match ranks in full**: a value that has exactly what was written, whatever its case. A match found only
  through an optional accent or spacing is multiplied by the loose weight, 0.9 unless
  `search.Options{LooseWeight: search.Weight(1)}` says otherwise (a `*float64`, as 0 is a weight too).
- **Typos** (`skelelf` for Skellefteå) are found when no row of a list matches: `Rank` searches again by itself, a loop of
  your own uses the query of `ForRows`. `Options{Typos: search.TyposAlways}` finds them in every search, also of one row,
  and `TyposOff` never.
- **Separators**: by default only whitespace is optional ("post nord" finds PostNord) and `-` or `_` are characters like any
  other. `Options{Separators: search.SeparatorsIgnore}` makes whitespace, `_` and `-` optional between any two written
  characters, so `xwing`, `x wing` and `x-wing` all find `X_Wing` and `X-wing`. A direct match keeps the characters as
  written, so `x-wing` ranks above `xwing` (unless `LooseWeight` is 1). A leading `-` is still `^`. `Options` panics
  for a `Separators` that is not one of the two.
- **Searching rows does not allocate per row**: a value that lacks the text a term requires is rejected by a scan of
  its bytes, and the memory for decoding the others is reused from row to row.
- **A row is read with its columns**: one with fewer values than columns has missing values for the rest, and values
  beyond the columns are searched but not ranked.
- **`CompileLiteral` panics** for a search type that is not one of the five constants, and the functions that take
  `Options` for a `Typos` that is not one of the three.
- **A query may be of any length**: matching does not recurse, so a long query costs memory in proportion to its
  length and no call depth.
- **A compiled `*Query` and a `*Highlight` are never changed**, so any number of goroutines may use one at once.
- **Similarities are bit-identical** on every architecture: the products in `similarityOf` are written
  `float64(x * y)`, which keeps the compiler from fusing a multiplication and an addition into one rounding.

## Layout

```
search/core.go          the search: a port of js/src/search/core.ts, function by function
search/typos.go         matches with typos (in core.ts: the section "Typos")
search/explain.go       what a query searches and what a row matched
search/doc.go           the package documentation
search/tables.go        the data tables, generated by tools/gen-tables.mjs (do not edit)
search/search_test.go   tests and examples of the Go API
cmd/runner/main.go      the runner of the shared suite
```

## Tests

From this directory:

```
go test ./...
go vet ./...
gofmt -l .
```

`go test -race ./...` needs cgo and a C compiler.

The shared suite, which every language of the library must pass:

```
go build -o build/runner ./cmd/runner
./build/runner ../tests/compiled/cases.txt > /tmp/jnsl-go.txt
node ../tests/compare.mjs /tmp/jnsl-go.txt u
```

`node tests/run-all.mjs go`, from the repository's root, does both; `node tests/bench.mjs go js` times the search
on 20 000 rows next to the reference.

The runner prints one answer per check; `u` tells `compare.mjs` that this runner skips the checks whose strings are
UTF-16 that is not Unicode, which a Go string cannot hold.
