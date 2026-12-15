package search

import "slices"

// Telling what a query searches, and what it found in a row.

// TermKind is what a term does with the rows.
type TermKind int

const (
	// Filter: rows need the term.
	Filter TermKind = iota
	// Exclude: rows must not have it.
	Exclude
	// MarkOnly: rows are only marked and ranked by it.
	MarkOnly
)

// TermDescription is a term of a query, as the search understood it.
type TermDescription struct {
	// Part is which "|" part it is in, counted without the parts that ask for nothing.
	Part int
	// Start and End are where the term is in the query, as byte offsets.
	Start int
	End   int
	Kind  TermKind
	// Columns is the indexes of every column it searches.
	Columns []int
	// NamedColumns is those of them the term names ("prio:8"); empty when it names none.
	NamedColumns []int
	// UnknownColumn tells that it is written with a name before ":" or a comparison that no column has (or several
	// begin with), so it is searched as text.
	UnknownColumn bool
	// Typos is how many typos a match may have with this query; 0 for none.
	Typos int
}

// Describe returns the query's terms as the search understood them, in order: the columns each searches, what it does
// with the rows, whether it names a column there is not. One that asks for nothing (yet), as "prio:", is left out.
func (query *Query) Describe() []TermDescription {
	described := []TermDescription{}
	for part, terms := range query.parts {
		for _, term := range terms {
			// Only a term's first pattern can be for named columns.
			description := TermDescription{Part: part, Start: term.start, End: term.end, NamedColumns: slices.Clone(term.patterns[0].columns), UnknownColumn: term.unknownColumn}
			if term.markOnly {
				description.Kind = MarkOnly
			} else if term.negated {
				description.Kind = Exclude
			}
			for column := range query.columns {
				if slices.ContainsFunc(term.patterns, func(pattern *termPattern) bool { return searchesColumn(pattern, query, column) }) {
					description.Columns = append(description.Columns, column)
				}
			}
			if query.findsTypos && !term.negated {
				description.Typos = term.mostTypos()
			}
			described = append(described, description)
		}
	}
	return described
}

// MatchKind is how a value matches.
type MatchKind int

const (
	// Direct: as written, whatever the case.
	Direct MatchKind = iota
	// Loose: by an optional accent or spacing.
	Loose
	// Typo: with typos.
	Typo
)

// Hit is a column of a row that a term matches.
type Hit struct {
	// Term is the term's index in what Describe returns.
	Term   int
	Column int
	Match  MatchKind
	// Typos is how many typos: 0 unless Match is Typo.
	Typos int
}

// Explain returns every column of the row that a term matches, by term and then by column; also for a row that does
// not match, and for the terms of a "|" part that does not. An excluded term has no hits. To explain the rows of a
// list that typos may have been needed for, use the query ForRows returns.
func (query *Query) Explain(values []*string) []Hit {
	if values == nil {
		values = []*string{}
	}
	row := searchedRow{values: values, count: len(values)}
	hits := []Hit{}
	index := -1
	for _, terms := range query.parts {
		for _, term := range terms {
			index++
			for column := 0; !term.negated && column < len(query.columns); column++ {
				if hit, matched := hitOf(term, query, &row, column); matched {
					hit.Term = index
					hits = append(hits, hit)
				}
			}
		}
	}
	releaseMemory(&row)
	return hits
}

// hitOf tells how the term matches the row's value in this column, by its first pattern that does; false when none does.
func hitOf(term *queryTerm, query *Query, row *searchedRow, column int) (Hit, bool) {
	for _, pattern := range term.patterns {
		if !searchesColumn(pattern, query, column) || !testPattern(pattern, row, column) {
			continue
		}
		if pattern.comparison == nil && !pattern.inverted {
			if _, _, direct := find(pattern.strict, &pattern.strictPlan, textAt(row, column), 0, pattern.remembers, &row.failed); !direct {
				return Hit{Column: column, Match: Loose}, true
			}
		}
		return Hit{Column: column, Match: Direct}, true
	}
	if !query.findsTypos {
		return Hit{}, false
	}
	for _, pattern := range term.patterns {
		if !searchesColumn(pattern, query, column) {
			continue
		}
		if found, matched := typosAt(pattern, row, column); matched {
			return Hit{Column: column, Match: Typo, Typos: found.typos}, true
		}
	}
	return Hit{}, false
}
