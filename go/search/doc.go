// Package search is the list search: one syntax, ranked results and marked matches. Accents, case and spacing are
// optional: "goteborg" finds Göteborg, "post nord" finds PostNord.
//
//   - a|b either, a&b or a&&b both (each in any column); & binds tighter.
//   - * and % stand for any text, as little as possible; doubled (**), as much as possible. Every other character
//     is literal.
//   - ^ and $ anywhere in a term: the value starts or ends with it. A leading - is also ^, a trailing @ £ € also $.
//   - prio:8 searches the column named "prio" (key or header; without one, the only column beginning with it), and
//     still the text "prio:8" everywhere. \prio:8 searches the column alone. A column term reaches NamedOnly
//     columns too.
//   - *! excludes what follows it: bring*!export is "bring" without "export" anywhere after it. A term that starts
//     with it is about the whole row: *!test (or prio:*!8) finds the rows where no searched column matches. There
//     a lone ! is enough: !test, prio:!8.
//   - t < 2026-12-05 (or t: < 2026-12-05; also <=, >, >=, and =< / =>) compares the column named "t": a date at its
//     precision, a version part by part, a number by value, else alphabetically. An empty value is before
//     everything.
//   - ~ before a term marks it without filtering: prio:8 & ~oslo keeps the prio 8 rows and marks oslo in them,
//     ~oslo keeps every row. A query that begins with ~~ marks with every term. A term that only marks and finds
//     nothing ranks 0, so sorting by similarity puts the rows it found first.
//   - \^ \$ \* \% \& \! \~ are the characters themselves.
//
// Compile a query once and test every row with it:
//
//	columns := []search.Column{{Key: "name", Name: "Namn"}, {Key: "prio", Name: "Prioritet"}}
//	query := search.Compile("dhl & prio:8", columns)
//	query.MatchesStrings([]string{"DHL Express", "8"}) // true
//
// A row is a list of values in the order of the columns. Matches takes []*string, where nil is a missing value;
// Score ranks a row; Highlight and Marks tell what to mark in a text.
//
// A match of exactly what was written, whatever its case, is a direct match and ranks in full. One found only
// through an optional accent or spacing ("goteborg" in Göteborg) ranks at 0.9 of that: the loose weight, which
// CompileWith and CompileLiteralWith take in their Options.
//
// A list where no row matches is searched again for what is written almost as the query ("skelelf" finds Skellefteå):
// Rank does that itself, ForRows gives the query for a loop of your own. Options.Typos makes it always or never so.
// Options.Separators set to SeparatorsIgnore also makes whitespace, "_" and "-" optional between any two written
// characters ("xwing" finds X-wing and X_Wing); the default takes them as written.
// Describe tells what a query searches, Explain which columns of a row it matched.
//
// Strings are byte strings, read as UTF-8: every byte that is not part of a well-formed sequence counts as U+FFFD.
// The positions of marks are byte offsets.
//
// spec/search.md in the repository has the details; every other language of this library gives the same answers,
// bit for bit, which the shared suite in tests/ enforces.
package search
