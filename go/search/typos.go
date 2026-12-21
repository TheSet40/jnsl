package search

// Typos: a value that has almost what was written.

// In termPattern.typoUnits: whitespace the value may have here, or not.
const optionalSpace = -1

// The fewest written characters a match may have one typo in, and two.
const (
	oneTypoFrom  = 4
	twoTyposFrom = 8
)

// plainUnit returns a unit as typos are counted: without case and accent.
func plainUnit(folded rune) rune {
	if folded < 0x80 {
		return folded
	}
	return fold(stripAccents(folded))
}

// letterBit returns a bit for each letter a–z; 0 for any other unit.
func letterBit(unit rune) uint32 {
	if unit >= 'a' && unit <= 'z' {
		return 1 << (unit - 'a')
	}
	return 0
}

// setTypos sets the pattern's typoUnits and mostTypos. Only plain text has typos: an anchor, a wildcard or a search
// type asks for exactly what is written, and one digit more or less is another number.
func (pattern *termPattern) setTypos() {
	if pattern.searchType != Contains {
		return
	}
	// The text's characters, with the optional spaces of the elements between them.
	units := make([]rune, 0, len(pattern.elements))
	written := 0
	at := 0
	for index := range pattern.elements {
		if pattern.elements[index].kind == kindSpaces {
			units = append(units, optionalSpace)
			continue
		}
		if pattern.elements[index].kind == kindSeparators {
			// Between written characters only a value's separators may stand; what was written as one is optional space.
			if at < len(pattern.text) && isSeparator(pattern.text[at]) {
				units = append(units, optionalSpace)
			}
			continue
		}
		for at < len(pattern.text) && (pattern.separators && isSeparator(pattern.text[at]) || !pattern.separators && isWhitespace(pattern.text[at])) {
			at++
		}
		if at == len(pattern.text) || isDigit(pattern.text[at]) {
			return
		}
		units = append(units, plainUnit(pattern.text[at]))
		written++
		at++
	}
	pattern.typoUnits = units
	if written >= twoTyposFrom {
		pattern.mostTypos = 2
	} else if written >= oneTypoFrom {
		pattern.mostTypos = 1
	}
}

type typoMatch struct {
	typos int
	start int
	end   int
}

// typoTable is the lists a search for typos fills, kept from one value to the next.
type typoTable struct {
	value      []rune
	beforeLast []int
	last       []int
	current    []int
}

// findTypos returns the part of the value that is the pattern's text with the fewest typos, at most mostTypos; false
// without one. Of those with as few, the one that starts first, and of those the longest. A typo is a character
// missing, added, replaced by another that is not whitespace, or swapped with the one after it.
//
// A table with a row per written character and a column per position: the fewest typos, then the first start, of the
// text so far ending there. Both are one number, typos * width + start, so the lower number is the better match.
func findTypos(pattern *termPattern, text *decodedText, table *typoTable) (typoMatch, bool) {
	most := pattern.mostTypos
	if most == 0 {
		return typoMatch{}, false
	}
	value := table.value[:0]
	letters := uint32(0)
	for _, folded := range text.folded {
		unit := plainUnit(folded)
		value = append(value, unit)
		letters |= letterBit(unit)
	}
	table.value = value
	// Every written letter that the value does not have anywhere is a typo of its own: this rules most values out.
	missing := 0
	for _, unit := range pattern.typoUnits {
		if letterBit(unit)&^letters != 0 {
			missing++
		}
	}
	if missing > most {
		return typoMatch{}, false
	}
	length := len(value)
	width := length + 1
	tooMany := (most + 1) * width
	if cap(table.last) < width {
		table.beforeLast = make([]int, 2*width)
		table.last = make([]int, 2*width)
		table.current = make([]int, 2*width)
	}
	beforeLast, last, current := table.beforeLast[:width], table.last[:width], table.current[:width]
	for position := range last {
		last[position] = position
	}
	lastFits := true
	before := rune(optionalSpace)
	// Where separators are ignored, a value's cost nothing between the characters matched, and a written one is any run of them.
	skipsSeparators := pattern.separators
	for _, unit := range pattern.typoUnits {
		previous := last[0]
		if unit != optionalSpace {
			previous += width
		}
		current[0] = previous
		fits := previous < tooMany
		for position := 1; position <= length; position++ {
			found := value[position-1]
			best := last[position]
			if unit == optionalSpace {
				if previous < best && (skipsSeparators && isSeparator(found) || !skipsSeparators && isWhitespace(found)) {
					best = previous
				}
			} else {
				// The character missing in the value, or one added there.
				best = min(best, previous) + width
				replaced := last[position-1]
				if found == unit {
					best = min(best, replaced)
				} else if replaced+width < best && !isWhitespace(found) {
					best = replaced + width
				}
				if position > 1 && found == before && value[position-2] == unit {
					best = min(best, beforeLast[position-2]+width)
				}
				if skipsSeparators && previous < best && isSeparator(found) {
					best = previous
				}
			}
			current[position] = best
			previous = best
			fits = fits || best < tooMany
		}
		// A row comes from the two before it, so nothing fits after two that do not.
		if !fits && !lastFits {
			return typoMatch{}, false
		}
		lastFits = fits
		beforeLast, last, current = last, current, beforeLast
		before = unit
	}
	best := tooMany
	end := -1
	for position, found := range last {
		if found < tooMany && found <= best {
			best = found
			end = position
		}
	}
	if end < 0 {
		return typoMatch{}, false
	}
	return typoMatch{typos: best / width, start: best % width, end: end}, true
}

// FindsTypos tells whether the query finds typos: compiled with TyposAlways, or from WithTypos.
func (query *Query) FindsTypos() bool {
	return query.findsTypos
}

// WithTypos returns the query as it also finds typos; nil when that would find nothing more: typos are off, the query
// finds them already, or no term of it can have one. It is for a caller that goes through a list itself: search with
// it when no row matched.
func (query *Query) WithTypos() *Query {
	if query.typos == TyposOff || query.findsTypos {
		return nil
	}
	for _, terms := range query.parts {
		for _, term := range terms {
			if !term.negated && term.mostTypos() > 0 {
				tolerant := *query
				tolerant.findsTypos = true
				return &tolerant
			}
		}
	}
	return nil
}

// ForRows returns the query to search these rows with: the query itself, or WithTypos when typos are the fallback and
// no row matches. Matches, scores, marks and explanations of the rows with it agree; FindsTypos tells which one it is.
func (query *Query) ForRows(rows [][]*string) *Query {
	tolerant := query.WithTypos()
	if tolerant == nil {
		return query
	}
	for _, values := range rows {
		if query.Matches(values) {
			return query
		}
	}
	return tolerant
}

// mostTypos returns the most typos any of the term's patterns may have.
func (term *queryTerm) mostTypos() int {
	most := 0
	for _, pattern := range term.patterns {
		most = max(most, pattern.mostTypos)
	}
	return most
}

// typosAt returns where the row's value at column is the pattern's text with typos; false when it is not, or missing.
func typosAt(pattern *termPattern, row *searchedRow, column int) (typoMatch, bool) {
	if pattern.mostTypos == 0 {
		return typoMatch{}, false
	}
	text := textAt(row, column)
	if text == nil {
		return typoMatch{}, false
	}
	return findTypos(pattern, text, &row.memory.typos)
}

// termTypos returns the first pattern and column, of the first columnCount, where a term that is not negated matches
// with typos; nil without one.
func termTypos(term *queryTerm, query *Query, row *searchedRow, columnCount int) (*termPattern, int, typoMatch) {
	for _, pattern := range term.patterns {
		for column := 0; column < columnCount; column++ {
			if !searchesColumn(pattern, query, column) {
				continue
			}
			if found, matched := typosAt(pattern, row, column); matched {
				return pattern, column, found
			}
		}
	}
	return nil, 0, typoMatch{}
}
