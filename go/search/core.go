package search

import (
	"fmt"
	"math"
	"slices"
	"sync"
	"unicode/utf8"
)

// This file is the port of js/src/search/core.ts, function by function and in the same order, so that the two can
// be read side by side. spec/search.md defines what it answers.

// ---------------------------------------------------------------------------------------------------------------------
// Text: a string as units (code points, a letter and its combining marks composed), each with its place in the string.

type decodedText struct {
	// The units as written.
	raw []rune
	// The units folded (case).
	folded []rune
	// Where each unit starts in the string, in bytes; one more entry for the end. Only there when decode was asked
	// for it: matching and ranking do not need it.
	offsets []int
}

const (
	firstMark = 0x300
	lastMark  = 0x36f
)

// lookupPair returns the second value of the sorted pairs' entry for key, or -1.
func lookupPair(table []int32, key rune) rune {
	low := 0
	high := len(table)/2 - 1
	for low <= high {
		middle := (low + high) >> 1
		found := table[middle*2]
		if found == key {
			return table[middle*2+1]
		}
		if found < key {
			low = middle + 1
		} else {
			high = middle - 1
		}
	}
	return -1
}

func fold(codePoint rune) rune {
	if codePoint < 0x80 {
		if codePoint >= 'A' && codePoint <= 'Z' {
			return codePoint + 0x20
		}
		return codePoint
	}
	folded := lookupPair(tableFold[:], codePoint)
	if folded < 0 {
		return codePoint
	}
	return folded
}

// isSeparator: whitespace, "_" or "-". Where separators are ignored (Options.Separators), a value's may be skipped and
// a query's are optional.
func isSeparator(codePoint rune) bool {
	return codePoint == '_' || codePoint == '-' || isWhitespace(codePoint)
}

func isWhitespace(codePoint rune) bool {
	// The table's ASCII entries, without looking them up: most units are ASCII.
	if codePoint < 0x80 {
		return codePoint == ' ' || (codePoint >= 0x09 && codePoint <= 0x0d)
	}
	for index := 0; index < len(tableWhitespace); index++ {
		if tableWhitespace[index] == codePoint {
			return true
		}
	}
	return false
}

// compose returns what base and the combining mark compose to, or -1.
func compose(base rune, mark rune) rune {
	low := 0
	high := len(tableCompose)/3 - 1
	for low <= high {
		middle := (low + high) >> 1
		foundBase := tableCompose[middle*3]
		foundMark := tableCompose[middle*3+1]
		if foundBase == base && foundMark == mark {
			return tableCompose[middle*3+2]
		}
		if foundBase < base || (foundBase == base && foundMark < mark) {
			low = middle + 1
		} else {
			high = middle - 1
		}
	}
	return -1
}

// decode reads a byte string as units. Every byte that is not part of a well-formed UTF-8 sequence is U+FFFD. A
// combining mark (U+0300–U+036F) composes with the unit before it when the two have a composed form, so "o" + U+0308
// is the one unit "ö".
//
// There are never more units than bytes, so the units as written and folded share one allocation of that size;
// the offsets are a second one, made only withOffsets.
func decode(value string, withOffsets bool) decodedText {
	var offsets []int
	if withOffsets {
		offsets = make([]int, len(value)+1)
	}
	return decodeInto(value, make([]rune, 2*len(value)), offsets)
}

// decodeInto is decode into lists the caller has: units for twice as many units as the value has bytes, and
// offsets, unless nil, for one more than it has bytes.
func decodeInto(value string, units []rune, offsets []int) decodedText {
	size := len(value)
	raw := units[:size]
	folded := units[size : 2*size]
	withOffsets := offsets != nil
	count := 0
	index := 0
	for index < size {
		start := index
		codePoint := rune(value[index])
		if codePoint < 0x80 {
			// Most text: one byte, nothing to compose, and the fold is the other case.
			index++
			raw[count] = codePoint
			if codePoint >= 'A' && codePoint <= 'Z' {
				codePoint += 0x20
			}
			folded[count] = codePoint
		} else {
			// For a byte outside a well-formed sequence (overlong, surrogate, above U+10FFFF, truncated) this gives
			// U+FFFD with a width of 1: the one unit per byte that the spec asks for.
			decoded, width := utf8.DecodeRuneInString(value[index:])
			codePoint = decoded
			index += width
			if codePoint >= firstMark && codePoint <= lastMark && count > 0 {
				composed := compose(raw[count-1], codePoint)
				if composed >= 0 {
					raw[count-1] = composed
					folded[count-1] = fold(composed)
					continue
				}
			}
			raw[count] = codePoint
			folded[count] = fold(codePoint)
		}
		if withOffsets {
			offsets[count] = start
		}
		count++
	}
	if withOffsets {
		offsets[count] = size
		offsets = offsets[:count+1]
	}
	// Fewer units than bytes (a sequence of several bytes, a composed mark): the lists end where the units do, and
	// have no room to grow into each other.
	return decodedText{raw: raw[:count:count], folded: folded[:count:count], offsets: offsets}
}

// trimmedRange returns [start, end) of the units without the whitespace around them.
func trimmedRange(units []rune, start int, end int) (int, int) {
	for start < end && isWhitespace(units[start]) {
		start++
	}
	for end > start && isWhitespace(units[end-1]) {
		end--
	}
	return start, end
}

func trimUnits(units []rune) []rune {
	start, end := trimmedRange(units, 0, len(units))
	return units[start:end]
}

// isEmptyText tells whether the text is nothing, or only whitespace.
func isEmptyText(text *decodedText) bool {
	start, end := trimmedRange(text.raw, 0, len(text.raw))
	return start == end
}

// ---------------------------------------------------------------------------------------------------------------------
// Patterns: what a term matches in one value.

const (
	kindChar = iota
	kindSpaces
	kindLazy
	kindGreedy
	kindNotAfter
	kindStart
	kindEnd
	// Like kindSpaces, but any run of separators: made only where separators are ignored.
	kindSeparators
)

type element struct {
	kind int
	// kindChar: the alternatives, tried in order; each is folded code points, and may be empty.
	alternatives [][]rune
	// kindNotAfter: what must not match anywhere from here on, and remembersFailures of it.
	excluded          []element
	excludedRemembers bool
	// The piece this element begins, or -1.
	piece int
}

func newElement(kind int) element {
	return element{kind: kind, piece: -1}
}

// SearchType is how CompileLiteral searches plain text.
type SearchType int

const (
	// Contains finds the text anywhere in a value.
	Contains SearchType = iota
	// Equals finds the values that are the text.
	Equals
	// NotEquals finds the values that are not the text.
	NotEquals
	// StartsWith finds the values that begin with the text.
	StartsWith
	// EndsWith finds the values that end with the text.
	EndsWith
	// A term with a wildcard or an exclusion: only Compile gives it.
	searchTypeRegex
)

type valueComparison struct {
	// "<", "<=", ">" or ">=".
	operator string
	// What the value is compared with: the operand as written, without the "v" of a version.
	operand []rune
	// How the operand compares: operandDate, operandVersion, operandNumber or operandText.
	kind int
	// operandNumber: the operand's value.
	number decimalNumber
	// operandNumber: neither negative nor with a decimal comma, so a value that is a version is compared as one.
	plainNumber bool
}

// termPattern is one way a term can match: in the given columns (nil: every column that is not NamedOnly).
type termPattern struct {
	elements []element
	// Whether each piece is the text a wildcard covers.
	wildcards []bool
	// The written text, folded: what the term says without its markers.
	text       []rune
	searchType SearchType
	// A column list is never empty, so nil alone means "no column list".
	columns []int
	// Tested instead of the elements.
	comparison *valueComparison
	// A value matches when the elements do not (the literal NotEquals).
	inverted bool
	// Separators are ignored (Options.Separators): the elements have kindSeparators between written characters.
	separators bool
	// The elements with every written character standing only for itself, whatever its case: no accent
	// alternatives, no optional or implied spacing. A match of these is a direct match.
	strict []element
	// ASCII text, folded, that every value the elements match must contain: the longest run of written characters
	// that have no alternatives. A value without it is not searched further. "" when there is none.
	required string
	// The runs of elements that are one plain letter whatever their accent (setPlain), longest first, as text and
	// as where they are in the elements (first element, and the one after the last). A value without one of them
	// is not searched further.
	plain     []string
	plainRuns [][2]int
	// Whether a search remembers where it failed: see remembersFailures.
	remembers bool
	// What find knows of the elements, and of the strict ones, before it tries a start.
	plan       searchPlan
	strictPlan searchPlan
	// What a typo match compares (setTypos): the plain form of each written character, and optionalSpace.
	typoUnits []rune
	// The most typos a match may have; 0 for a pattern that is only matched as written.
	mostTypos int
}

// finish works out what a search needs of the pattern's elements, once they are all there.
func (pattern *termPattern) finish() {
	pattern.required = ""
	pattern.plain = nil
	pattern.plainRuns = nil
	if !pattern.inverted {
		// A value without the text matches a NotEquals pattern, so nothing can be required of it.
		pattern.required = requiredText(pattern.elements)
		pattern.setPlain()
	}
	pattern.remembers = remembersFailures(pattern.elements)
	pattern.plan = planOf(pattern.elements)
	pattern.strictPlan = planOf(pattern.strict)
	pattern.setTypos()
}

// queryTerm matches when any of its patterns matches one of its columns, or, negated, when none does.
type queryTerm struct {
	patterns []*termPattern
	negated  bool
	// markOnly is set by a leading "~" (or a query that begins with "~~"): marked and ranked, but never removes a row.
	markOnly bool
	// unknownColumn: written with a name ("tste:mint", "tste < 5") that is not one of the columns, so searched as text.
	unknownColumn bool
	// Where the term is in the query, as byte offsets.
	start int
	end   int
}

// The accents table as a map, read once: nothing writes to it afterwards.
var accents = readAccents()

func readAccents() map[rune][][]rune {
	read := map[rune][][]rune{}
	index := 0
	for index < len(tableAccents) {
		key := tableAccents[index]
		count := int(tableAccents[index+1])
		index += 2
		alternatives := make([][]rune, 0, count)
		for alternative := 0; alternative < count; alternative++ {
			length := int(tableAccents[index])
			alternatives = append(alternatives, tableAccents[index+1:index+1+length])
			index += 1 + length
		}
		read[key] = alternatives
	}
	return read
}

// alternativesOf returns the alternatives a written character finds: itself, or what the accents table gives.
func alternativesOf(folded rune) [][]rune {
	if alternatives, found := accents[folded]; found {
		return alternatives
	}
	return [][]rune{{folded}}
}

// onlyFirstCanFind tells whether a unit can only be the first alternative of a character: both are ASCII, and the
// accents table gives an ASCII character no other ASCII alternative. Most units of most values are settled by this.
func onlyFirstCanFind(first []rune, unit rune) bool {
	return unit < 0x80 && len(first) == 1 && first[0] < 0x80
}

func isLowerOrDigit(codePoint rune) bool {
	return (codePoint >= 'a' && codePoint <= 'z') || (codePoint >= '0' && codePoint <= '9')
}

func isUpper(codePoint rune) bool {
	return codePoint >= 'A' && codePoint <= 'Z'
}

// literalElements gives written text as elements: camel case counts as words ("orderDate" is "order Date"), any
// whitespace is optional whitespace, and every character finds its accent alternatives.
//
// The strict elements have every character as it is written: only its case is free.
func literalElements(written []rune, strict bool, separators bool) []element {
	elements := make([]element, 0, len(written))
	spaced := false
	for index := 0; index < len(written); index++ {
		codePoint := written[index]
		if strict {
			char := newElement(kindChar)
			char.alternatives = [][]rune{{fold(codePoint)}}
			elements = append(elements, char)
			continue
		}
		if (separators && isSeparator(codePoint)) || (!separators && isWhitespace(codePoint)) {
			if !spaced {
				elements = append(elements, newElement(separatorKind(separators)))
				spaced = true
			}
			continue
		}
		if index > 0 && isUpper(codePoint) && isLowerOrDigit(written[index-1]) {
			if !spaced || !separators {
				elements = append(elements, newElement(separatorKind(separators)))
			}
		} else if separators && !spaced && len(elements) > 0 {
			// Where separators are ignored, a value's may stand between any two written characters.
			elements = append(elements, newElement(kindSeparators))
		}
		spaced = false
		char := newElement(kindChar)
		char.alternatives = alternativesOf(fold(codePoint))
		elements = append(elements, char)
	}
	return elements
}

// separatorKind is the element of a gap in written text: optional whitespace, or optional separators.
func separatorKind(separators bool) int {
	if separators {
		return kindSeparators
	}
	return kindSpaces
}

// The most places a search remembers failures in: beyond it, it searches without remembering.
const mostRemembered = 1 << 22

// failures returns where a search of one value has failed: a place per element and position. An element that could
// not be matched from a position cannot be matched from it later either, however the search got there, so it is not
// tried again. This changes no answer; without it, wildcards make a search try the same places over and over.
//
// nil when the search does not remember. The places are taken from reused, which grows to hold them, so that the
// searches of one row share one allocation.
func failures(elements []element, text *decodedText, remembers bool, reused *[]byte) []byte {
	places := len(elements) * (len(text.folded) + 1)
	if !remembers || places > mostRemembered {
		return nil
	}
	if cap(*reused) < places {
		*reused = make([]byte, places)
		return *reused
	}
	failed := (*reused)[:places]
	clear(failed)
	return failed
}

// The elements a search matches without allocating its positions.
const smallPattern = 31

// searchMemory is run's positions and tried for one list of elements: on the stack for a short pattern.
type searchMemory struct {
	small [2 * (smallPattern + 1)]int
}

// failureMemory is the places failures takes, kept from one search to the next: those of the elements that are
// searched, and those of an exclusion among them, which is searched while the first are in use.
type failureMemory struct {
	places   []byte
	excluded []byte
}

// Elements that may cover different lengths from which a search remembers failures, even without a wildcard.
const mostVarying = 6

// remembersFailures tells whether a search of the elements remembers where it failed: when they have a wildcard,
// or so many elements of varying length (optional whitespace, alternatives of different lengths) that the ways to
// match them multiply.
func remembersFailures(elements []element) bool {
	varying := 0
	for index := 0; index < len(elements); index++ {
		current := &elements[index]
		if current.kind == kindLazy || current.kind == kindGreedy {
			return true
		}
		varies := current.kind == kindSpaces || current.kind == kindSeparators
		if current.kind == kindChar {
			for alternative := 1; alternative < len(current.alternatives); alternative++ {
				if len(current.alternatives[alternative]) != len(current.alternatives[0]) {
					varies = true
				}
			}
		}
		if varies {
			varying++
			if varying >= mostVarying {
				return true
			}
		}
	}
	return false
}

// run returns the end of the match of elements that starts at start, or -1. positions gets where each element begins
// and, last, where the match ends; tried is the matcher's own memory. Both need a place per element and one more.
// failed is failures() for this value, or nil; reused is failures' for an exclusion.
//
// The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
// before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
// when it has none left, the one before that does. So the first complete possibility in that order is found.
// There is no recursion: how long a query is does not limit what can be searched.
func run(elements []element, text *decodedText, start int, positions []int, tried []int, failed []byte, reused *failureMemory) int {
	count := len(elements)
	folded := text.folded
	length := len(folded)
	width := length + 1
	index := 0
	entering := true
	positions[0] = start
	for index >= 0 {
		if index == count {
			return positions[count]
		}
		current := &elements[index]
		position := positions[index]
		end := -1
		switch {
		case entering && failed != nil && failed[index*width+position] == 1:
			// Known to fail from here.
		case current.kind == kindChar:
			// tried: the next alternative.
			alternative := 0
			if !entering {
				alternative = tried[index]
			}
			if position < length && len(current.alternatives) > 0 && onlyFirstCanFind(current.alternatives[0], folded[position]) {
				if alternative == 0 && current.alternatives[0][0] == folded[position] {
					end = position + 1
				}
				alternative = len(current.alternatives)
			}
			for alternative < len(current.alternatives) && end < 0 {
				items := current.alternatives[alternative]
				at := position
				matched := true
				for item := 0; item < len(items); item++ {
					if at >= length || folded[at] != items[item] {
						matched = false
						break
					}
					at++
				}
				if matched {
					end = at
				}
				alternative++
			}
			tried[index] = alternative
		case current.kind == kindSpaces || current.kind == kindSeparators:
			// tried: the end to try next, from the most whitespace (or separators) down to none.
			if entering {
				most := position
				for most < length && (current.kind == kindSpaces && isWhitespace(folded[most]) || current.kind == kindSeparators && isSeparator(folded[most])) {
					most++
				}
				tried[index] = most
			}
			if tried[index] >= position {
				end = tried[index]
				tried[index]--
			}
		case current.kind == kindLazy:
			// tried: the end to try next, from nothing up to the rest of the value.
			if entering {
				tried[index] = position
			}
			if tried[index] <= length {
				end = tried[index]
				tried[index]++
			}
		case current.kind == kindGreedy:
			// tried: the end to try next, from the rest of the value down to nothing.
			if entering {
				tried[index] = length
			}
			if tried[index] >= position {
				end = tried[index]
				tried[index]--
			}
		default:
			// One possibility each, covering nothing.
			if entering {
				succeeds := position == length
				if current.kind == kindNotAfter {
					succeeds = !matchesFrom(current.excluded, current.excludedRemembers, text, position, &reused.excluded)
				} else if current.kind == kindStart {
					succeeds = position == 0
				}
				if succeeds {
					end = position
				}
			}
		}
		if end >= 0 {
			index++
			positions[index] = end
			entering = true
		} else {
			if failed != nil {
				failed[index*width+position] = 1
			}
			index--
			entering = false
		}
	}
	return -1
}

// lists returns run's positions and tried for count elements.
func (memory *searchMemory) lists(count int) ([]int, []int) {
	size := count + 1
	if count > smallPattern {
		both := make([]int, 2*size)
		return both[:size], both[size:]
	}
	return memory.small[:size], memory.small[size : 2*size]
}

// matchesFrom tells whether the elements match at some position from position on.
// remembers is remembersFailures of the elements; reused is failures'. The elements have no exclusion of their own.
func matchesFrom(elements []element, remembers bool, text *decodedText, position int, reused *[]byte) bool {
	var memory searchMemory
	positions, tried := memory.lists(len(elements))
	failed := failures(elements, text, remembers, reused)
	for at := position; at <= len(text.folded); at++ {
		if run(elements, text, at, positions, tried, failed, nil) >= 0 {
			return true
		}
	}
	return false
}

// matchAt returns the pattern's match that starts at start: where each piece starts and, last, where the match ends;
// nil without one. positions, tried and failed are run's.
func matchAt(pattern *termPattern, text *decodedText, start int, positions []int, tried []int, failed []byte, reused *failureMemory) []int {
	end := run(pattern.elements, text, start, positions, tried, failed, reused)
	if end < 0 {
		return nil
	}
	bounds := make([]int, 0, len(pattern.wildcards)+1)
	for index := 0; index < len(pattern.elements); index++ {
		if pattern.elements[index].piece >= 0 {
			bounds = append(bounds, positions[index])
		}
	}
	return append(bounds, end)
}

// firstUnits returns the units a match of the elements can begin with, or nil when it can begin with anything (or
// with nothing): a position with another unit need not be tried.
func firstUnits(elements []element) []rune {
	if len(elements) == 0 || elements[0].kind != kindChar {
		return nil
	}
	alternatives := elements[0].alternatives
	units := make([]rune, 0, len(alternatives))
	for index := 0; index < len(alternatives); index++ {
		if len(alternatives[index]) == 0 {
			return nil
		}
		units = append(units, alternatives[index][0])
	}
	return units
}

// canBegin tells whether a match can begin at start, by firstUnits.
func canBegin(first []rune, text *decodedText, start int) bool {
	if first == nil {
		return true
	}
	if start >= len(text.folded) {
		return false
	}
	unit := text.folded[start]
	if unit < 0x80 && len(first) > 0 && first[0] < 0x80 {
		// onlyFirstCanFind
		return first[0] == unit
	}
	for index := 0; index < len(first); index++ {
		if first[index] == unit {
			return true
		}
	}
	return false
}

// searchPlan is what find knows of a list of elements before it tries a start, worked out once per pattern. The
// reference skips the starts that firstUnits rules out; this also skips those from which the text every match
// needs (requiredRun) is out of reach, which rules out most starts of a pattern that begins with an optional or
// accented character. Neither changes which match is the first.
type searchPlan struct {
	// firstUnits of the elements.
	first []rune
	// The units of requiredRun: every match has them, one after another. Empty when there is no such run.
	anchor []rune
	// How many units a match has before the anchor: at least, and at most (-1: any number).
	leastBefore int
	mostBefore  int
}

func planOf(elements []element) searchPlan {
	plan := searchPlan{first: firstUnits(elements)}
	start, length := requiredRun(elements)
	for index := start; index < start+length; index++ {
		plan.anchor = append(plan.anchor, elements[index].alternatives[0][0])
	}
	for index := 0; index < start; index++ {
		switch elements[index].kind {
		case kindChar:
			alternatives := elements[index].alternatives
			least := len(alternatives[0])
			most := least
			for alternative := 1; alternative < len(alternatives); alternative++ {
				least = min(least, len(alternatives[alternative]))
				most = max(most, len(alternatives[alternative]))
			}
			plan.leastBefore += least
			if plan.mostBefore >= 0 {
				plan.mostBefore += most
			}
		case kindSpaces, kindSeparators, kindLazy, kindGreedy:
			plan.mostBefore = -1
		}
	}
	return plan
}

// anchorFrom returns the lowest position at or after from where the plan's anchor is in the text, or -1.
func anchorFrom(plan *searchPlan, text *decodedText, from int) int {
	anchor := plan.anchor
	folded := text.folded
	for at := from; at+len(anchor) <= len(folded); at++ {
		if folded[at] != anchor[0] {
			continue
		}
		index := 1
		for index < len(anchor) && folded[at+index] == anchor[index] {
			index++
		}
		if index == len(anchor) {
			return at
		}
	}
	return -1
}

// find returns the first match of the elements at or after from, as its start and end; false without one. plan is
// planOf the elements; reused is failures'.
func find(elements []element, plan *searchPlan, text *decodedText, from int, remembers bool, reused *failureMemory) (int, int, bool) {
	length := len(text.folded)
	var memory searchMemory
	var positions, tried []int
	var failed []byte
	// Where the anchor is, at or after the lowest place it can have in a match from the current start.
	anchored := -1
	for start := from; start <= length; start++ {
		if len(plan.anchor) > 0 {
			if anchored < start+plan.leastBefore {
				anchored = anchorFrom(plan, text, start+plan.leastBefore)
				if anchored < 0 {
					// No match from here on has the text it needs.
					return 0, 0, false
				}
			}
			if plan.mostBefore >= 0 && anchored > start+plan.mostBefore {
				// The first start that reaches the anchor; the loop steps to it.
				start = anchored - plan.mostBefore - 1
				continue
			}
		}
		if !canBegin(plan.first, text, start) {
			continue
		}
		if positions == nil {
			positions, tried = memory.lists(len(elements))
			failed = failures(elements, text, remembers, &reused.places)
		}
		end := run(elements, text, start, positions, tried, failed, reused)
		if end >= 0 {
			return start, end, true
		}
	}
	return 0, 0, false
}

// hasRequired tells whether the value has the text every match needs (termPattern.required): checked on the bytes of
// the value, before it is decoded, so most values that cannot match cost one scan and no allocation. An ASCII
// character is only ever its own unit or that of its other case, and no other byte of UTF-8 (or of what is not
// UTF-8) is below 0x80, so the units a match needs are in the value as these bytes, next to each other.
func hasRequired(value string, required string) bool {
	if required == "" {
		return true
	}
	// A letter is found in either case by setting the bit that tells them apart; any other character only as it is.
	first := required[0]
	bothCases := byte(0)
	if first >= 'a' && first <= 'z' {
		bothCases = 0x20
	}
	last := len(value) - len(required)
	for start := 0; start <= last; start++ {
		if value[start]|bothCases != first {
			continue
		}
		index := 1
		for index < len(required) && lowerByte(value[start+index]) == required[index] {
			index++
		}
		if index == len(required) {
			return true
		}
	}
	return false
}

func lowerByte(character byte) byte {
	if character >= 'A' && character <= 'Z' {
		return character + 0x20
	}
	return character
}

// requiredRun returns the longest run (the first such) of elements that are one ASCII character without
// alternatives: where it starts in the elements and how many it has.
func requiredRun(elements []element) (int, int) {
	longestStart := 0
	longestLength := 0
	currentStart := 0
	for index := 0; index < len(elements); index++ {
		alternatives := elements[index].alternatives
		if elements[index].kind == kindChar && len(alternatives) == 1 && len(alternatives[0]) == 1 && alternatives[0][0] >= 0 && alternatives[0][0] < 0x80 {
			if index+1-currentStart > longestLength {
				longestStart = currentStart
				longestLength = index + 1 - currentStart
			}
		} else {
			currentStart = index + 1
		}
	}
	return longestStart, longestLength
}

// requiredText returns requiredRun as text.
func requiredText(elements []element) string {
	start, length := requiredRun(elements)
	text := make([]byte, 0, length)
	for index := start; index < start+length; index++ {
		text = append(text, byte(elements[index].alternatives[0][0]))
	}
	return string(text)
}

// plainLetterOf returns the ASCII letter this folded unit is a form of (å, ã and æ are "a"), whose written character so
// finds the unit; the unit itself when it is ASCII; else -1.
func plainLetterOf(unit rune) rune {
	if unit < 0x80 {
		return unit
	}
	base := fold(stripAccents(unit))
	if base >= 'a' && base <= 'z' {
		return base
	}
	return -1
}

// plainLetterOfElement returns the plain letter every alternative of the element is, or -1.
func plainLetterOfElement(written *element) rune {
	if written.kind != kindChar {
		return -1
	}
	letter := rune(-1)
	for place, alternative := range written.alternatives {
		found := rune(-1)
		if len(alternative) == 1 && alternative[0] >= 0 {
			found = plainLetterOf(alternative[0])
		}
		if found < 0 || (place > 0 && found != letter) {
			return -1
		}
		letter = found
	}
	return letter
}

// setPlain sets the pattern's plain runs: each run of elements that are one plain letter, whatever their accent,
// longest first; a run with the same text as one before it, or as required, is left out (that one is checked first).
func (pattern *termPattern) setPlain() {
	letters := make([]byte, 0, len(pattern.elements))
	start := 0
	for index := 0; index <= len(pattern.elements); index++ {
		letter := rune(-1)
		if index < len(pattern.elements) {
			letter = plainLetterOfElement(&pattern.elements[index])
		}
		if letter >= 0 {
			if len(letters) == 0 {
				start = index
			}
			letters = append(letters, byte(letter))
			continue
		}
		if len(letters) == 0 {
			continue
		}
		text := string(letters)
		letters = letters[:0]
		if text == pattern.required || slices.Contains(pattern.plain, text) {
			continue
		}
		// Longest first; a run as long as one before it after that one.
		at := len(pattern.plain)
		for at > 0 && len(pattern.plain[at-1]) < len(text) {
			at--
		}
		pattern.plain = slices.Insert(pattern.plain, at, text)
		pattern.plainRuns = slices.Insert(pattern.plainRuns, at, [2]int{start, index})
	}
}

const (
	requiredMissing = iota
	requiredFound
	// The value has more than ASCII, and a plain run was not in it as written: its units tell (hasPlainUnits).
	requiredInUnits
)

// plainInBytes tells whether the value has the plain runs (requiredIn after the text without alternatives): a run with
// letters that also find accented units is only in an ASCII value as written; in another, it may be written with
// those units.
func plainInBytes(pattern *termPattern, value string) int {
	for _, text := range pattern.plain {
		if !hasRequired(value, text) {
			if isASCII(value) || !mayHaveAccented(value, text) {
				return requiredMissing
			}
			return requiredInUnits
		}
	}
	return requiredFound
}

// mayHaveAccented tells whether the value may have a plain run, some of its letters with accents: somewhere, each letter
// is itself or some character beyond ASCII, with any combining marks after it. Told from the bytes, so that few values
// are decoded in vain.
func mayHaveAccented(value string, letters string) bool {
	for start := 0; start < len(value); start++ {
		at := start
		letter := 0
		for letter < len(letters) && at < len(value) {
			wanted := letters[letter]
			isLetter := wanted >= 'a' && wanted <= 'z'
			unit := value[at]
			if unit < 0x80 {
				if isLetter {
					unit |= 0x20
				}
				if unit != wanted {
					break
				}
				at++
			} else {
				if !isLetter {
					break
				}
				at++
				for at < len(value) && value[at]&0xc0 == 0x80 {
					at++
				}
			}
			for at+1 < len(value) && (value[at] == 0xcc || value[at] == 0xcd) {
				at += 2
			}
			letter++
		}
		if letter == len(letters) {
			return true
		}
	}
	return false
}

func isASCII(value string) bool {
	for index := 0; index < len(value); index++ {
		if value[index] >= 0x80 {
			return false
		}
	}
	return true
}

// hasPlainUnits tells whether the units have every plain run: units that the run's elements find, one each, next to
// each other.
func hasPlainUnits(pattern *termPattern, folded []rune) bool {
	for _, run := range pattern.plainRuns {
		length := run[1] - run[0]
		found := false
		for start := 0; start+length <= len(folded) && !found; start++ {
			at := 0
			for at < length && findsUnit(&pattern.elements[run[0]+at], folded[start+at]) {
				at++
			}
			found = at == length
		}
		if !found {
			return false
		}
	}
	return true
}

// findsUnit tells whether an element of a plain run, whose alternatives are single units, finds this one.
func findsUnit(written *element, unit rune) bool {
	if onlyFirstCanFind(written.alternatives[0], unit) {
		return written.alternatives[0][0] == unit
	}
	for _, alternative := range written.alternatives {
		if alternative[0] == unit {
			return true
		}
	}
	return false
}

// ---------------------------------------------------------------------------------------------------------------------
// Comparisons: `t < 2026-12-05`.

func isDigit(codePoint rune) bool {
	return codePoint >= '0' && codePoint <= '9'
}

// digits returns the position after count digits at at, or -1 when there are fewer.
func digits(units []rune, at int, count int) int {
	for index := 0; index < count; index++ {
		if at+index >= len(units) || !isDigit(units[at+index]) {
			return -1
		}
	}
	return at + count
}

// dateEnd returns the end of a date and time at at, as far as it is written: YYYY-MM, then -DD, then "T" or a space
// and HH, then :MM, then :SS. -1 without at least YYYY-MM.
func dateEnd(units []rune, at int) int {
	end := digits(units, at, 4)
	if end < 0 || end >= len(units) || units[end] != '-' {
		return -1
	}
	end = digits(units, end+1, 2)
	if end < 0 {
		return -1
	}
	separators := [...]rune{'-', -1, ':', ':'}
	for part := 0; part < len(separators); part++ {
		if end >= len(units) {
			break
		}
		separator := units[end]
		fits := separator == separators[part]
		if part == 1 {
			fits = separator == 'T' || separator == ' '
		}
		next := -1
		if fits {
			next = digits(units, end+1, 2)
		}
		if next < 0 {
			break
		}
		end = next
	}
	return end
}

// dottedEnd returns the end of digits and then any ".digits" groups at at, and the number of groups. The end is -1
// without a digit.
func dottedEnd(units []rune, at int) (int, int) {
	end := at
	for end < len(units) && isDigit(units[end]) {
		end++
	}
	if end == at {
		return -1, 0
	}
	groups := 0
	for end+1 < len(units) && units[end] == '.' && isDigit(units[end+1]) {
		end++
		for end < len(units) && isDigit(units[end]) {
			end++
		}
		groups++
	}
	return end, groups
}

func skipWhitespace(units []rune, at int) int {
	for at < len(units) && isWhitespace(units[at]) {
		at++
	}
	return at
}

// compareDigits compares digits as a number: -1, 0 or 1 for a before, equal to or after b, whatever their length or
// leading zeros.
func compareDigits(a []rune, b []rune) int {
	startA := 0
	for startA < len(a)-1 && a[startA] == '0' {
		startA++
	}
	startB := 0
	for startB < len(b)-1 && b[startB] == '0' {
		startB++
	}
	lengthA := len(a) - startA
	lengthB := len(b) - startB
	if lengthA != lengthB {
		if lengthA < lengthB {
			return -1
		}
		return 1
	}
	for index := 0; index < lengthA; index++ {
		difference := a[startA+index] - b[startB+index]
		if difference != 0 {
			if difference < 0 {
				return -1
			}
			return 1
		}
	}
	return 0
}

// compareVersions compares versions part by part, a missing part as 0: 1.8 is 1.8.0, before 1.8.7.
func compareVersions(a []rune, b []rune) int {
	partsA := splitUnits(a, '.')
	partsB := splitUnits(b, '.')
	zero := []rune{'0'}
	for index := 0; index < len(partsA) || index < len(partsB); index++ {
		partA := zero
		if index < len(partsA) {
			partA = partsA[index]
		}
		partB := zero
		if index < len(partsB) {
			partB = partsB[index]
		}
		order := compareDigits(partA, partB)
		if order != 0 {
			return order
		}
	}
	return 0
}

func splitUnits(units []rune, separator rune) [][]rune {
	parts := [][]rune{}
	start := 0
	for index := 0; index <= len(units); index++ {
		if index == len(units) || units[index] == separator {
			parts = append(parts, units[start:index])
			start = index + 1
		}
	}
	return parts
}

type decimalNumber struct {
	negative bool
	whole    []rune
	fraction []rune
}

// parseDecimal reads a number as written: "-", digits (whitespace between them ignored) and "." or "," with decimals.
func parseDecimal(units []rune) decimalNumber {
	decimal := decimalNumber{}
	inFraction := false
	for index := 0; index < len(units); index++ {
		codePoint := units[index]
		if codePoint == '-' {
			decimal.negative = true
		} else if codePoint == '.' || codePoint == ',' {
			inFraction = true
		} else if isDigit(codePoint) {
			if inFraction {
				decimal.fraction = append(decimal.fraction, codePoint)
			} else {
				decimal.whole = append(decimal.whole, codePoint)
			}
		}
	}
	for len(decimal.fraction) > 0 && decimal.fraction[len(decimal.fraction)-1] == '0' {
		decimal.fraction = decimal.fraction[:len(decimal.fraction)-1]
	}
	isZero := len(decimal.fraction) == 0
	for index := 0; index < len(decimal.whole); index++ {
		if decimal.whole[index] != '0' {
			isZero = false
		}
	}
	if isZero {
		decimal.negative = false
	}
	return decimal
}

// compareDecimals returns -1, 0 or 1 for a before, equal to or after b, exactly: no floating point.
func compareDecimals(a decimalNumber, b decimalNumber) int {
	if a.negative != b.negative {
		if a.negative {
			return -1
		}
		return 1
	}
	order := compareDigits(a.whole, b.whole)
	if order == 0 {
		for index := 0; index < len(a.fraction) || index < len(b.fraction); index++ {
			digitA := '0'
			if index < len(a.fraction) {
				digitA = a.fraction[index]
			}
			digitB := '0'
			if index < len(b.fraction) {
				digitB = b.fraction[index]
			}
			if digitA != digitB {
				if digitA < digitB {
					order = -1
				} else {
					order = 1
				}
				break
			}
		}
	}
	if a.negative {
		return -order
	}
	return order
}

const orderNone = 2

// isVersionLetter tells whether a unit is the "v" that may stand before a version.
func isVersionLetter(codePoint rune) bool {
	return codePoint == 'v' || codePoint == 'V'
}

const (
	operandDate = iota
	operandVersion
	operandNumber
	operandText
)

// comparisonOf reads a comparison's operand once: what kind of operand it is decides how every value is compared.
func comparisonOf(operator string, written []rune) *valueComparison {
	// "v1.8" is the version 1.8: a "v" before a dotted number is not part of it.
	operand := written
	if len(written) > 0 && isVersionLetter(written[0]) {
		end, groups := dottedEnd(written, 1)
		if end == len(written) && groups >= 1 {
			operand = written[1:]
		}
	}
	comparison := &valueComparison{operator: operator, operand: operand, kind: operandText}
	operandEnd, operandGroups := dottedEnd(operand, 0)
	if dateEnd(operand, 0) == len(operand) {
		comparison.kind = operandDate
	} else if operandEnd == len(operand) && operandGroups >= 2 {
		comparison.kind = operandVersion
	} else if operandNumberEnd(operand) == len(operand) {
		comparison.kind = operandNumber
		comparison.number = parseDecimal(operand)
		comparison.plainNumber = true
		for index := 0; index < len(operand); index++ {
			if operand[index] == '-' || operand[index] == ',' {
				comparison.plainNumber = false
			}
		}
	}
	return comparison
}

// orderAgainst tells how the value orders against the operand: -1 before, 0 equal, 1 after; orderNone when they
// cannot be compared.
func orderAgainst(comparison *valueComparison, text *decodedText) int {
	if isEmptyText(text) {
		return -1
	}
	value := text.raw
	start := skipWhitespace(value, 0)
	operand := comparison.operand

	// A date, at the operand's precision.
	if comparison.kind == operandDate {
		end := dateEnd(value, start)
		if end < 0 {
			return orderNone
		}
		length := min(end-start, len(operand))
		for index := 0; index < length; index++ {
			a := value[start+index]
			if a == 'T' {
				a = ' '
			}
			b := operand[index]
			if b == 'T' {
				b = ' '
			}
			if a != b {
				if a < b {
					return -1
				}
				return 1
			}
		}
		if end-start < len(operand) {
			return -1
		}
		return 0
	}

	// A version: two dots or more.
	if comparison.kind == operandVersion {
		at := start
		if start < len(value) && isVersionLetter(value[start]) {
			at = start + 1
		}
		end, _ := dottedEnd(value, at)
		if end < 0 {
			return orderNone
		}
		return compareVersions(value[at:end], operand)
	}

	// A number; a value that is a version is compared as one, unless the operand is negative or has a decimal comma.
	if comparison.kind == operandNumber {
		if comparison.plainNumber {
			at := start
			if start < len(value) && isVersionLetter(value[start]) {
				at = start + 1
			}
			end, groups := dottedEnd(value, at)
			if end >= 0 && groups >= 2 {
				return compareVersions(value[at:end], operand)
			}
		}
		end := valueNumberEnd(value, start)
		if end < 0 {
			return orderNone
		}
		return compareDecimals(parseDecimal(value[start:end]), comparison.number)
	}

	// Text, by the collation.
	from, to := trimmedRange(value, 0, len(value))
	return compareUnits(value[from:to], operand)
}

// operandNumberEnd returns the end of an operand that is a number ("-"? digits, then "." or "," and digits), or -1.
func operandNumberEnd(operand []rune) int {
	at := 0
	if len(operand) > 0 && operand[0] == '-' {
		at = 1
	}
	first := at
	for at < len(operand) && isDigit(operand[at]) {
		at++
	}
	if at == first {
		return -1
	}
	if at+1 < len(operand) && (operand[at] == '.' || operand[at] == ',') && isDigit(operand[at+1]) {
		at++
		for at < len(operand) && isDigit(operand[at]) {
			at++
		}
	}
	return at
}

// valueNumberEnd returns the end of the number a value starts with at at: "-"? a digit, digits and whitespace, then
// "." or "," and digits. -1 without one.
func valueNumberEnd(value []rune, at int) int {
	if at < len(value) && value[at] == '-' {
		at++
	}
	if at >= len(value) || !isDigit(value[at]) {
		return -1
	}
	for at < len(value) && (isDigit(value[at]) || isWhitespace(value[at])) {
		at++
	}
	if at+1 < len(value) && (value[at] == '.' || value[at] == ',') && isDigit(value[at+1]) {
		at++
		for at < len(value) && isDigit(value[at]) {
			at++
		}
	}
	return at
}

func holds(comparison *valueComparison, text *decodedText) bool {
	order := orderAgainst(comparison, text)
	if order == orderNone {
		return false
	}
	switch comparison.operator {
	case "<":
		return order < 0
	case "<=":
		return order <= 0
	case ">":
		return order > 0
	}
	return order >= 0
}

// ---------------------------------------------------------------------------------------------------------------------
// Collation: text in alphabetical order.

const (
	classOther = iota
	classNumber
	classLetter
)

// stripAccents returns the base letter of a folded code point: without its accents.
func stripAccents(folded rune) rune {
	base := lookupPair(tableStrip[:], folded)
	if base < 0 {
		return folded
	}
	return base
}

// letterWeight returns a unit's weight among letters, or -1 when it is no letter: that of its base letter, accents do
// not count.
func letterWeight(codePoint rune) rune {
	folded := fold(codePoint)
	base := fold(stripAccents(folded))
	if base >= 'a' && base <= 'z' {
		return base - 0x60
	}
	if base >= 0x80 && isLetter(base) {
		return 1000 + base
	}
	return -1
}

// isLetter tells whether a code point outside ASCII is a letter.
func isLetter(codePoint rune) bool {
	low := 0
	high := len(tableLetters)/2 - 1
	for low <= high {
		middle := (low + high) >> 1
		if codePoint < tableLetters[middle*2] {
			high = middle - 1
		} else if codePoint > tableLetters[middle*2+1] {
			low = middle + 1
		} else {
			return true
		}
	}
	return false
}

// otherWeight returns the weight of a unit that is no letter or digit: whitespace first, then ASCII punctuation in
// its order, then the rest by code point.
func otherWeight(codePoint rune) rune {
	if isWhitespace(codePoint) {
		return 0
	}
	for index := 0; index < len(tablePunctuation); index++ {
		if tablePunctuation[index] == codePoint {
			return rune(1 + index)
		}
	}
	return 1000 + fold(codePoint)
}

// classOf returns the class a unit sorts in and, for a letter, its weight among letters.
func classOf(codePoint rune) (int, rune) {
	if isDigit(codePoint) {
		return classNumber, -1
	}
	weight := letterWeight(codePoint)
	if weight >= 0 {
		return classLetter, weight
	}
	return classOther, -1
}

// compareUnits returns -1, 0 or 1 for a before, equal to or after b: whitespace, punctuation and symbols first, then
// numbers by value, then letters a–z whatever their case and accents, then other letters; text that begins
// another comes first.
func compareUnits(a []rune, b []rune) int {
	indexA := 0
	indexB := 0
	for indexA < len(a) && indexB < len(b) {
		classA, weightA := classOf(a[indexA])
		classB, weightB := classOf(b[indexB])
		if classA != classB {
			if classA < classB {
				return -1
			}
			return 1
		}
		if classA == classNumber {
			endA := indexA
			for endA < len(a) && isDigit(a[endA]) {
				endA++
			}
			endB := indexB
			for endB < len(b) && isDigit(b[endB]) {
				endB++
			}
			order := compareDigits(a[indexA:endA], b[indexB:endB])
			if order != 0 {
				return order
			}
			indexA = endA
			indexB = endB
			continue
		}
		keyA := weightA
		keyB := weightB
		if classA == classOther {
			keyA = otherWeight(a[indexA])
			keyB = otherWeight(b[indexB])
		}
		if keyA != keyB {
			if keyA < keyB {
				return -1
			}
			return 1
		}
		indexA++
		indexB++
	}
	if indexA < len(a) {
		return 1
	}
	if indexB < len(b) {
		return -1
	}
	return 0
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing: a query as the terms that must match.

// Column describes one value of a row: a row's values are in the order of the columns.
type Column struct {
	// Key identifies the column: a column term (`key:`) names it, and Highlight selects it by exactly this key.
	Key string
	// Name is the header shown to the user, which a column term can use as well as the key. Empty: no header.
	Name string
	// NamedOnly columns are searched only by a term that names them, e.g. a hidden column.
	NamedOnly bool
	// Weight multiplies the similarity of a match in this column; lower it to rank the column's matches after
	// others. nil is the default, 1. It is a pointer because 0 is a weight of its own: see the function Weight.
	Weight *float64
}

// Weight returns a column weight, for a Column literal: Column{Key: "note", Weight: search.Weight(0.5)}.
func Weight(weight float64) *float64 {
	return &weight
}

type parsedColumn struct {
	key       []rune
	name      []rune
	namedOnly bool
	weight    float64
}

// The markers in a term's text, among its code points.
const (
	markLazy     = -1
	markGreedy   = -2
	markNotAfter = -3
)

// normalizeName gives a name as it is compared: trimmed, folded, without accents or lone combining marks.
func normalizeName(units []rune) []rune {
	trimmed := trimUnits(units)
	name := []rune{}
	for index := 0; index < len(trimmed); index++ {
		base := stripAccents(fold(trimmed[index]))
		if base < firstMark || base > lastMark {
			name = append(name, base)
		}
	}
	return name
}

func sameUnits(a []rune, b []rune) bool {
	if len(a) != len(b) {
		return false
	}
	for index := 0; index < len(a); index++ {
		if a[index] != b[index] {
			return false
		}
	}
	return true
}

func beginsWith(units []rune, beginning []rune) bool {
	if len(units) < len(beginning) {
		return false
	}
	for index := 0; index < len(beginning); index++ {
		if units[index] != beginning[index] {
			return false
		}
	}
	return true
}

// namedColumns returns the columns with exactly this key or header; without any, the one column whose key or header
// begins with it. A beginning that several columns share names none.
func namedColumns(name []rune, columns []parsedColumn) []int {
	for index := 0; index < len(name); index++ {
		if name[index] < 0 {
			return nil
		}
	}
	wanted := normalizeName(name)
	if len(wanted) == 0 {
		return nil
	}
	var exact []int
	var beginning []int
	for index := 0; index < len(columns); index++ {
		column := &columns[index]
		if sameUnits(column.key, wanted) || sameUnits(column.name, wanted) {
			exact = append(exact, index)
		}
		if beginsWith(column.key, wanted) || beginsWith(column.name, wanted) {
			beginning = append(beginning, index)
		}
	}
	if len(exact) > 0 {
		return exact
	}
	if len(beginning) == 1 {
		return beginning
	}
	return nil
}

func termSearchType(hasMarker bool, startsWith bool, endsWith bool) SearchType {
	if hasMarker {
		return searchTypeRegex
	}
	if startsWith && endsWith {
		return Equals
	}
	if startsWith {
		return StartsWith
	}
	if endsWith {
		return EndsWith
	}
	return Contains
}

func foldAll(units []rune) []rune {
	folded := make([]rune, len(units))
	for index := 0; index < len(units); index++ {
		folded[index] = fold(units[index])
	}
	return folded
}

func emptyPiece() []element {
	// A piece without text still counts: it matches nothing, at its place.
	nothing := newElement(kindChar)
	nothing.alternatives = [][]rune{{}}
	return []element{nothing}
}

// buildPattern gives a term's text (code points and markers) as a pattern in columns.
func buildPattern(text []rune, startsWith bool, endsWith bool, columns []int, separators bool) *termPattern {
	pattern := &termPattern{columns: columns, separators: separators}
	// A piece: its elements as the search matches them, and as a direct match has them.
	addPiece := func(elements []element, strict []element, wildcard bool) {
		elements[0].piece = len(pattern.wildcards)
		pattern.wildcards = append(pattern.wildcards, wildcard)
		pattern.elements = append(pattern.elements, elements...)
		pattern.strict = append(pattern.strict, strict...)
	}
	// A piece of elements that are the same in both.
	addSame := func(wildcard bool, kinds ...int) {
		elements := make([]element, 0, len(kinds))
		strict := make([]element, 0, len(kinds))
		for _, kind := range kinds {
			elements = append(elements, newElement(kind))
			strict = append(strict, newElement(kind))
		}
		addPiece(elements, strict, wildcard)
	}
	addWritten := func(written []rune) {
		elements := literalElements(written, false, separators)
		if len(elements) == 0 {
			elements = emptyPiece()
		}
		addPiece(elements, literalElements(written, true, separators), false)
		pattern.text = append(pattern.text, foldAll(written)...)
	}

	// The text between the markers: parts[0], then one part after each marker.
	parts := [][]rune{{}}
	markers := []rune{}
	for index := 0; index < len(text); index++ {
		if text[index] < 0 {
			markers = append(markers, text[index])
			parts = append(parts, []rune{})
		} else {
			parts[len(parts)-1] = append(parts[len(parts)-1], text[index])
		}
	}

	// An exclusion with nothing before it holds at the end of any value, so it is read from the value's start.
	if startsWith {
		addSame(false, kindStart, kindSpaces)
	} else if len(markers) > 0 && markers[0] == markNotAfter && len(parts[0]) == 0 {
		addSame(false, kindStart)
	}
	addWritten(parts[0])
	for index := 0; index < len(markers); index++ {
		if markers[index] == markNotAfter {
			// The text up to the next marker must not come after this point; it is not written text.
			excluded := trimUnits(parts[index+1])
			if len(excluded) > 0 {
				notAfter := newElement(kindNotAfter)
				notAfter.excluded = literalElements(excluded, false, separators)
				notAfter.excludedRemembers = remembersFailures(notAfter.excluded)
				strict := notAfter
				addPiece([]element{notAfter}, []element{strict}, false)
			}
		} else {
			kind := kindLazy
			if markers[index] == markGreedy {
				kind = kindGreedy
			}
			addSame(true, kind)
			addWritten(parts[index+1])
		}
	}
	if endsWith {
		addSame(false, kindSpaces, kindEnd)
	}
	pattern.searchType = termSearchType(len(markers) > 0, startsWith, endsWith)
	pattern.finish()
	return pattern
}

var operators = [...]string{"<=", ">=", "=<", "=>", "<", ">"}

// operatorAt returns the operator written at at: its index in operators, or -1.
func operatorAt(body []rune, at int) int {
	for index := 0; index < len(operators); index++ {
		operator := operators[index]
		fits := at+len(operator) <= len(body)
		for offset := 0; fits && offset < len(operator); offset++ {
			if body[at+offset] != rune(operator[offset]) {
				fits = false
			}
		}
		if fits {
			return index
		}
	}
	return -1
}

type comparisonTerm struct {
	name     []rune
	operator string
	operand  []rune
}

// comparisonFrom reads `name < value`, with or without a colon after the name, the name starting at from: the
// shortest name that fits. nil when the text is not one.
func comparisonFrom(body []rune, from int) *comparisonTerm {
	// Where the whitespace at or after the name's end stops: found once per run of whitespace, not once per name.
	afterSpace := -1
	for nameEnd := from + 1; nameEnd <= len(body); nameEnd++ {
		last := body[nameEnd-1]
		if last == '<' || last == '>' || last == ':' {
			return nil
		}
		if nameEnd >= afterSpace {
			afterSpace = skipWhitespace(body, nameEnd)
		}
		at := afterSpace
		if at < len(body) && body[at] == ':' {
			at = skipWhitespace(body, at+1)
		}
		operator := operatorAt(body, at)
		if operator >= 0 {
			written := operators[operator]
			operand := body[skipWhitespace(body, at+len(written)):]
			if written == "=<" {
				written = "<="
			} else if written == "=>" {
				written = ">="
			}
			return &comparisonTerm{name: body[from:nameEnd], operator: written, operand: operand}
		}
	}
	return nil
}

// canName tells whether this can be the name of a column: text without markers that is more than whitespace.
func canName(name []rune) bool {
	for index := 0; index < len(name); index++ {
		if name[index] < 0 {
			return false
		}
	}
	return len(normalizeName(name)) > 0
}

// parseTerm returns nil for a term that asks for nothing (yet), e.g. "^" or "size:".
func parseTerm(source []rune, columns []parsedColumn, separators bool) *queryTerm {
	startsWith := false
	endsWith := false

	// The markers. A "!" that begins the term, or the value after its first colon, is short for "*!":
	// nothing but whitespace and "^" may stand between it and the term's start or that colon.
	text := []rune{}
	bangMayExclude := true
	colonSeen := false
	index := 0
	for index < len(source) {
		codePoint := source[index]
		next := rune(-1)
		if index+1 < len(source) {
			next = source[index+1]
		}
		if codePoint == '\\' && (next == '^' || next == '$' || next == '*' || next == '%' || next == '&' || next == '!' || next == '~') {
			text = append(text, next)
			bangMayExclude = false
			index += 2
			continue
		}
		if codePoint == '^' {
			startsWith = true
			index++
			continue
		}
		if codePoint == '$' {
			endsWith = true
			bangMayExclude = false
			index++
			continue
		}
		if codePoint == '*' || codePoint == '%' {
			end := index
			for end < len(source) && (source[end] == '*' || source[end] == '%') {
				end++
			}
			if end < len(source) && source[end] == '!' {
				text = append(text, markNotAfter)
				end++
			} else if end-index > 1 {
				text = append(text, markGreedy)
			} else {
				text = append(text, markLazy)
			}
			bangMayExclude = false
			index = end
			continue
		}
		if codePoint == '!' && bangMayExclude {
			text = append(text, markNotAfter)
			bangMayExclude = false
			index++
			continue
		}
		text = append(text, codePoint)
		if codePoint == ':' && !colonSeen {
			colonSeen = true
			bangMayExclude = true
		} else if !isWhitespace(codePoint) {
			bangMayExclude = false
		}
		index++
	}

	// A row may match a term in one column and not in another, so an exclusion at the start is read for the whole row.
	trimmed := trimMarked(text)
	negated := len(trimmed) > 0 && trimmed[0] == markNotAfter
	body := trimmed
	if negated {
		body = trimMarked(trimmed[1:])
	}
	if len(body) == 0 {
		return nil
	}

	// A comparison: only when the name before the operator is a column.
	unknownColumn := false
	hasMarker := false
	for unit := 0; unit < len(body); unit++ {
		if body[unit] < 0 {
			hasMarker = true
		}
	}
	if !hasMarker {
		var comparison *comparisonTerm
		if body[0] == '\\' {
			comparison = comparisonFrom(body, 1)
		}
		if comparison == nil {
			comparison = comparisonFrom(body, 0)
		}
		if comparison != nil {
			named := namedColumns(comparison.name, columns)
			if len(named) > 0 {
				operand := trimUnits(comparison.operand)
				if len(operand) == 0 {
					return nil
				}
				pattern := &termPattern{searchType: Equals, columns: named, comparison: comparisonOf(comparison.operator, operand)}
				return &queryTerm{patterns: []*termPattern{pattern}, negated: negated}
			}
			unknownColumn = canName(comparison.name)
		}
	}

	anywhere := buildPattern(body, startsWith, endsWith, nil, separators)
	colon := -1
	for unit := 0; unit < len(body) && colon < 0; unit++ {
		if body[unit] == ':' {
			colon = unit
		}
	}
	if colon < 0 {
		return &queryTerm{patterns: []*termPattern{anywhere}, negated: negated, unknownColumn: unknownColumn}
	}
	columnsOnly := body[0] == '\\'
	nameStart := 0
	if columnsOnly {
		nameStart = 1
	}
	name := body[nameStart:colon]
	named := namedColumns(name, columns)
	if len(named) == 0 {
		return &queryTerm{patterns: []*termPattern{anywhere}, negated: negated, unknownColumn: unknownColumn || canName(name)}
	}
	value := trimMarked(body[colon+1:])
	valueNegated := len(value) > 0 && value[0] == markNotAfter
	excluded := value
	if valueNegated {
		excluded = trimMarked(value[1:])
	}
	if len(excluded) == 0 {
		return nil
	}
	inColumns := buildPattern(excluded, startsWith, endsWith, named, separators)
	if valueNegated {
		return &queryTerm{patterns: []*termPattern{inColumns}, negated: !negated}
	}
	if columnsOnly {
		return &queryTerm{patterns: []*termPattern{inColumns}, negated: negated}
	}
	return &queryTerm{patterns: []*termPattern{inColumns, anywhere}, negated: negated}
}

// trimMarked returns the text without the whitespace around it; a marker is not whitespace.
func trimMarked(text []rune) []rune {
	start := 0
	end := len(text)
	for start < end && text[start] >= 0 && isWhitespace(text[start]) {
		start++
	}
	for end > start && text[end-1] >= 0 && isWhitespace(text[end-1]) {
		end--
	}
	return text[start:end]
}

// splitParts returns [start, end) of the query's "|" parts, trimmed, without empty ones.
func splitParts(units []rune) [][2]int {
	parts := [][2]int{}
	start := 0
	for index := 0; index <= len(units); index++ {
		if index == len(units) || units[index] == '|' {
			from, to := trimmedRange(units, start, index)
			if from < to {
				parts = append(parts, [2]int{from, to})
			}
			start = index + 1
		}
	}
	return parts
}

// splitTerms returns [start, end) of the terms between unescaped "&" (so "&&" too) in a part, without empty ones; "\&"
// is the character.
func splitTerms(units []rune, part [2]int) [][2]int {
	terms := [][2]int{}
	start := part[0]
	index := part[0]
	for index <= part[1] {
		if index == part[1] || units[index] == '&' {
			if start < index {
				terms = append(terms, [2]int{start, index})
			}
			start = index + 1
			index++
		} else if units[index] == '\\' && index+1 < part[1] && units[index+1] == '&' {
			index += 2
		} else {
			index++
		}
	}
	return terms
}

// Query is a compiled query: the "|" parts, each as the terms that must all match. Nothing changes it after it is
// compiled, so one Query may be used by any number of goroutines at once.
type Query struct {
	parts      [][]*queryTerm
	columns    []parsedColumn
	columnKeys []string
	// Nothing but whitespace and "|".
	blank bool
	// See Options.
	looseWeight float64
	typos       Typos
	// Whether the query finds typos now: compiled with TyposAlways, or made by WithTypos.
	findsTypos bool
}

// Separators is what a query does with the separators of a value and of what was written: whitespace, "_" and "-".
type Separators int

const (
	// SeparatorsLiteral takes them as written: only whitespace is optional ("ice cream" finds IceCream, "x-wing"
	// needs the hyphen).
	SeparatorsLiteral Separators = iota
	// SeparatorsIgnore makes them optional between any two written characters, so "xwing", "x wing" and "x-wing"
	// all find "X_Wing" and "X-wing".
	SeparatorsIgnore
)

func separatorsOf(options Options) bool {
	if options.Separators < SeparatorsLiteral || options.Separators > SeparatorsIgnore {
		panic(fmt.Sprintf("search: not a way to treat separators: %d", int(options.Separators)))
	}
	return options.Separators == SeparatorsIgnore
}

// Typos is when a search also finds values that are written almost as the query ("avocdao" for Avocado).
type Typos int

const (
	// TyposFallback finds them when no row of a list matches (Rank, ForRows). A search of one row finds none.
	TyposFallback Typos = iota
	// TyposAlways finds them in every search; such matches rank below the others.
	TyposAlways
	// TyposOff never does.
	TyposOff
)

// Options is how a query searches and ranks. The zero value is the defaults.
type Options struct {
	// LooseWeight multiplies the similarity of a match that is not direct: found only through an optional accent,
	// optional spacing or another alternative of what was written. nil is the default, 0.9; 1 ranks such matches
	// as direct ones. It is a pointer because 0 is a weight of its own: Options{LooseWeight: search.Weight(1)}.
	LooseWeight *float64
	// Typos is when typos are found: TyposFallback, the default, TyposAlways or TyposOff.
	Typos Typos
	// Separators is what separators are: SeparatorsLiteral, the default, or SeparatorsIgnore.
	Separators Separators
}

const defaultLooseWeight = 0.9

func looseWeightOf(options Options) float64 {
	if options.LooseWeight == nil {
		return defaultLooseWeight
	}
	return *options.LooseWeight
}

func parseColumns(columns []Column) []parsedColumn {
	parsed := make([]parsedColumn, 0, len(columns))
	for index := 0; index < len(columns); index++ {
		column := &columns[index]
		weight := 1.0
		if column.Weight != nil {
			weight = *column.Weight
		}
		parsed = append(parsed, parsedColumn{
			key:       normalizeName(decode(column.Key, false).raw),
			name:      normalizeName(decode(column.Name, false).raw),
			namedOnly: column.NamedOnly,
			weight:    weight,
		})
	}
	return parsed
}

func columnKeys(columns []Column) []string {
	keys := make([]string, 0, len(columns))
	for index := 0; index < len(columns); index++ {
		keys = append(keys, columns[index].Key)
	}
	return keys
}

// Compile compiles a query in the search syntax (see the package documentation), with the default Options. columns
// describes a row's values in order; it may be nil, and is needed for column terms, NamedOnly columns, weights and
// Score.
//
// Compile once per search, not per row.
func Compile(query string, columns []Column) *Query {
	return CompileWith(query, columns, Options{})
}

// newQuery panics when options.Typos is not one of the three constants.
func newQuery(parts [][]*queryTerm, parsedColumns []parsedColumn, columns []Column, blank bool, options Options) *Query {
	if options.Typos < TyposFallback || options.Typos > TyposOff {
		panic(fmt.Sprintf("search: not a way to find typos: %d", int(options.Typos)))
	}
	return &Query{parts: parts, columns: parsedColumns, columnKeys: columnKeys(columns), blank: blank, looseWeight: looseWeightOf(options), typos: options.Typos, findsTypos: options.Typos == TyposAlways}
}

// CompileWith is Compile with Options. It panics when options.Typos or options.Separators is not one of its constants.
func CompileWith(query string, columns []Column, options Options) *Query {
	separators := separatorsOf(options)
	text := decode(query, true)
	units := text.raw
	parsedColumns := parseColumns(columns)
	ranges := splitParts(units)
	parts := [][]*queryTerm{}
	everyTermMarksOnly := false
	for index := 0; index < len(ranges); index++ {
		terms := []*queryTerm{}
		sources := splitTerms(units, ranges[index])
		for source := 0; source < len(sources); source++ {
			start, end := trimmedRange(units, sources[source][0], sources[source][1])
			trimmed := units[start:end]
			// A leading "~" marks the term without filtering; "~~" at the start of the query does so for every term.
			tildes := 0
			for tildes < len(trimmed) && trimmed[tildes] == '~' {
				tildes++
			}
			if index == 0 && source == 0 && tildes >= 2 {
				everyTermMarksOnly = true
			}
			term := parseTerm(trimUnits(trimmed[tildes:]), parsedColumns, separators)
			if term != nil {
				term.markOnly = everyTermMarksOnly || tildes > 0
				term.start = text.offsets[start]
				term.end = text.offsets[end]
				terms = append(terms, term)
			}
		}
		if len(terms) > 0 {
			parts = append(parts, terms)
		}
	}
	return newQuery(parts, parsedColumns, columns, len(ranges) == 0, options)
}

// CompileLiteral compiles a query as plain text, for a search box with its own "contains / equals / …" choice: each
// "|" part is searched as it is written, by one search type, in the columns that are not NamedOnly. It has the
// default Options.
//
// It panics when searchType is not one of the five constants.
func CompileLiteral(query string, searchType SearchType, columns []Column) *Query {
	return CompileLiteralWith(query, searchType, columns, Options{})
}

// CompileLiteralWith is CompileLiteral with Options; see CompileWith.
func CompileLiteralWith(query string, searchType SearchType, columns []Column, options Options) *Query {
	if searchType < Contains || searchType > EndsWith {
		panic(fmt.Sprintf("search: not a search type for plain text: %d", int(searchType)))
	}
	separators := separatorsOf(options)
	text := decode(query, true)
	units := text.raw
	ranges := splitParts(units)
	parts := [][]*queryTerm{}
	for index := 0; index < len(ranges); index++ {
		written := units[ranges[index][0]:ranges[index][1]]
		pattern := &termPattern{wildcards: []bool{false}, text: foldAll(written), searchType: searchType, inverted: searchType == NotEquals, separators: separators}
		atStart := searchType == StartsWith || searchType == Equals || searchType == NotEquals
		atEnd := searchType == EndsWith || searchType == Equals || searchType == NotEquals
		if atStart {
			pattern.elements = append(pattern.elements, newElement(kindStart))
			pattern.strict = append(pattern.strict, newElement(kindStart))
		}
		pattern.elements = append(pattern.elements, literalElements(written, false, separators)...)
		pattern.strict = append(pattern.strict, literalElements(written, true, separators)...)
		if atEnd {
			pattern.elements = append(pattern.elements, newElement(kindEnd))
			pattern.strict = append(pattern.strict, newElement(kindEnd))
		}
		pattern.elements[0].piece = 0
		pattern.finish()
		parts = append(parts, []*queryTerm{{patterns: []*termPattern{pattern}, start: text.offsets[ranges[index][0]], end: text.offsets[ranges[index][1]]}})
	}
	return newQuery(parts, parseColumns(columns), columns, len(ranges) == 0, options)
}

// SplitQuery returns the query's "|" parts as text: trimmed, without empty ones.
func SplitQuery(query string) []string {
	text := decode(query, true)
	ranges := splitParts(text.raw)
	parts := make([]string, 0, len(ranges))
	for index := 0; index < len(ranges); index++ {
		parts = append(parts, query[text.offsets[ranges[index][0]]:text.offsets[ranges[index][1]]])
	}
	return parts
}

// ---------------------------------------------------------------------------------------------------------------------
// Matching and ranking a row.

// searchedRow is a row's values, each decoded once and only when a term needs it. It lives on the stack of Matches
// or Score, and takes memory only when the first value has to be decoded: a row whose values all lack what the
// query requires allocates nothing.
type searchedRow struct {
	// The values: either with missing ones (nil), or all present.
	values  []*string
	present []string
	count   int
	// nil until a value is decoded.
	memory *rowMemory
	// failures' places, shared by the searches of this row.
	failed failureMemory
}

type rowText struct {
	text    decodedText
	decoded bool
}

// rowMemory is what searching one row needs, kept for the next row to use: with it, searching rows does not
// allocate per row. A Query holds none of it, so a Query stays safe for concurrent use; the pool is.
type rowMemory struct {
	texts []rowText
	// The units of the row's decoded values are taken from the front of free; units is all of it.
	units  []rune
	free   []rune
	failed failureMemory
	typos  typoTable
}

var rowMemories = sync.Pool{New: func() any { return &rowMemory{} }}

// Memory beyond this is not kept for the next row: one very long value should not stay allocated.
const mostKeptUnits = 1 << 20

func takeMemory(row *searchedRow) *rowMemory {
	memory := rowMemories.Get().(*rowMemory)
	if cap(memory.texts) < row.count {
		memory.texts = make([]rowText, row.count)
	} else {
		memory.texts = memory.texts[:row.count]
		clear(memory.texts)
	}
	memory.free = memory.units
	row.failed = memory.failed
	row.memory = memory
	return memory
}

// releaseMemory gives the row's memory, if it took any, to the next row. The row's texts are gone with it.
func releaseMemory(row *searchedRow) {
	memory := row.memory
	if memory == nil {
		return
	}
	row.memory = nil
	memory.failed = row.failed
	if cap(memory.units) > mostKeptUnits || cap(memory.failed.places) > mostRemembered || cap(memory.failed.excluded) > mostRemembered || cap(memory.typos.last) > mostKeptUnits {
		return
	}
	rowMemories.Put(memory)
}

// unitsFor returns room for the units of a value of size bytes, as decodeInto wants it.
func unitsFor(memory *rowMemory, size int) []rune {
	needed := 2 * size
	if len(memory.free) < needed {
		// The texts decoded so far keep the units they have; the larger list is what the next row starts with.
		memory.units = make([]rune, max(needed, 2*len(memory.units), 1024))
		memory.free = memory.units
	}
	units := memory.free[:needed]
	memory.free = memory.free[needed:]
	return units
}

// valueAt returns the row's value at index; false when it is missing or beyond the row.
func valueAt(row *searchedRow, index int) (string, bool) {
	if index >= row.count {
		return "", false
	}
	if row.values == nil {
		return row.present[index], true
	}
	if row.values[index] == nil {
		return "", false
	}
	return *row.values[index], true
}

func textAt(row *searchedRow, index int) *decodedText {
	value, present := valueAt(row, index)
	if !present {
		return nil
	}
	memory := row.memory
	if memory == nil {
		memory = takeMemory(row)
	}
	text := &memory.texts[index]
	if !text.decoded {
		text.decoded = true
		text.text = decodeInto(value, unitsFor(memory, len(value)), nil)
	}
	return &text.text
}

func searchesColumn(pattern *termPattern, query *Query, column int) bool {
	if pattern.columns != nil {
		for index := 0; index < len(pattern.columns); index++ {
			if pattern.columns[index] == column {
				return true
			}
		}
		return false
	}
	return column >= len(query.columns) || !query.columns[column].namedOnly
}

var emptyText = &decodedText{}

// testPattern tells whether the pattern matches the row's value at column. A missing value is tested by a
// comparison only, as empty. A value without the text the pattern requires is not decoded.
func testPattern(pattern *termPattern, row *searchedRow, column int) bool {
	if pattern.comparison != nil {
		text := textAt(row, column)
		if text == nil {
			text = emptyText
		}
		return holds(pattern.comparison, text)
	}
	value, present := valueAt(row, column)
	if !present || !hasRequired(value, pattern.required) {
		return false
	}
	required := plainInBytes(pattern, value)
	if required == requiredMissing {
		return false
	}
	text := textAt(row, column)
	if required == requiredInUnits && !hasPlainUnits(pattern, text.folded) {
		return false
	}
	_, _, found := find(pattern.elements, &pattern.plan, text, 0, pattern.remembers, &row.failed)
	return found != pattern.inverted
}

// termMatches tells whether the term matches the row. A row is read with its columns: one that has fewer values than
// there are columns has missing values for the rest.
func termMatches(term *queryTerm, query *Query, row *searchedRow) bool {
	count := max(row.count, len(query.columns))
	for index := 0; index < len(term.patterns); index++ {
		pattern := term.patterns[index]
		for column := 0; column < count; column++ {
			if searchesColumn(pattern, query, column) && testPattern(pattern, row, column) {
				return !term.negated
			}
		}
	}
	if term.negated || !query.findsTypos {
		return term.negated
	}
	pattern, _, _ := termTypos(term, query, row, count)
	return pattern != nil
}

func rowMatches(query *Query, row *searchedRow) bool {
	for part := 0; part < len(query.parts); part++ {
		terms := query.parts[part]
		all := true
		for term := 0; term < len(terms) && all; term++ {
			all = terms[term].markOnly || termMatches(terms[term], query, row)
		}
		if all {
			return true
		}
	}
	return false
}

// Matches tells whether a row matches: any "|" part whose terms all match, leaving out a term that only marks ("~").
// Values are tested one by one, so a term
// never spans two values; a nil value is a missing one, which matches no text, and so is a column without a value.
// A query without terms (an empty one, for instance) matches everything.
func (query *Query) Matches(values []*string) bool {
	if len(query.parts) == 0 {
		return true
	}
	// A row without values still needs the list to tell it from MatchesStrings' rows.
	if values == nil {
		values = []*string{}
	}
	row := searchedRow{values: values, count: len(values)}
	matches := rowMatches(query, &row)
	releaseMemory(&row)
	return matches
}

// MatchesStrings is Matches for a row without missing values.
func (query *Query) MatchesStrings(values []string) bool {
	if len(query.parts) == 0 {
		return true
	}
	row := searchedRow{present: values, count: len(values)}
	matches := rowMatches(query, &row)
	releaseMemory(&row)
	return matches
}

// Score is a row's match: the column that matched and how alike its value and the query are.
type Score struct {
	// Column is the index of the column that matched.
	Column int
	// Similarity is 1 for the value itself and less the less of it matched, multiplied by the column's weight.
	Similarity float64
}

// similarityOf tells how alike the value and what the pattern found in it are: 1 for the value itself, less the less
// of it matched and the further in the match is. A match of exactly what was written (a direct match) counts in
// full; one found only through an optional accent or spacing is multiplied by looseWeight. reused is failures'.
//
// Every product that feeds an addition or a subtraction is written float64(x * y). The Go specification lets a
// compiler fuse x*y + z into one operation that is rounded once (it does so on arm64, ppc64 and s390x), which
// changes the last bit of the result; an explicit conversion rounds the product on its own, as the search's
// specification demands of every operation.
func similarityOf(pattern *termPattern, text *decodedText, looseWeight float64, reused *failureMemory) float64 {
	if pattern.comparison != nil {
		return 1
	}
	length := len(text.raw)
	ratio := 1.0
	if length != 0 {
		ratio = math.Min(1, float64(len(pattern.text))/float64(length))
	}
	if pattern.searchType == NotEquals {
		return ratio
	}
	directStart, directEnd, direct := find(pattern.strict, &pattern.strictPlan, text, 0, pattern.remembers, reused)
	similarity := 1.0
	switch pattern.searchType {
	case StartsWith:
		similarity = 0.95 + float64(ratio*0.05)
	case EndsWith:
		similarity = 0.85 + float64(ratio*0.15)
	case searchTypeRegex:
		similarity = 0.5 + float64(ratio*0.5)
	case Contains:
		if sameUnits(text.folded, pattern.text) {
			break
		}
		// The direct match when there is one; else the first match that covers something. A match of nothing
		// (every written character was optional) ranks lowest.
		start, end, found := directStart, directEnd, direct
		if !found || end == start {
			start, end, found = find(pattern.elements, &pattern.plan, text, 0, pattern.remembers, reused)
			for found && end == start {
				start, end, found = find(pattern.elements, &pattern.plan, text, start+1, pattern.remembers, reused)
			}
		}
		if !found {
			similarity = 0.3
			break
		}
		similarity = spanSimilarity(text, start, end, pattern.separators)
	}
	if direct {
		return similarity
	}
	return similarity * looseWeight
}

// spanSimilarity tells how alike the value and a match in it, from unit start up to end, are.
func spanSimilarity(text *decodedText, start int, end int, separators bool) float64 {
	length := float64(len(text.raw))
	matched := float64(end-start) / length
	if start == 0 {
		return 0.9 + float64(matched*0.1)
	}
	if before := text.raw[start-1]; before == ' ' || (separators && isSeparator(before)) {
		return 0.8 + float64(matched*0.2)
	}
	base := 0.7 + float64(matched*0.3)
	penalty := float64((float64(start) / length) * 0.5)
	return math.Max(0.3, base*(1-penalty))
}

// Below the lowest similarity of any other match (0.3 times the default loose weight).
const typoWeight = 0.25

func scoreTerm(term *queryTerm, query *Query, row *searchedRow) (Score, bool) {
	scored, matched := scoreFilteringTerm(term, query, row)
	if !matched && term.markOnly && len(query.columns) > 0 {
		// A term that only marks keeps the row, ranked below every row it found.
		return Score{Column: 0, Similarity: 0}, true
	}
	return scored, matched
}

func scoreFilteringTerm(term *queryTerm, query *Query, row *searchedRow) (Score, bool) {
	if term.negated {
		// As in matching: no value of the row may match, also those beyond the columns.
		if termMatches(term, query, row) && len(query.columns) > 0 {
			return Score{Column: 0, Similarity: 1}, true
		}
		return Score{}, false
	}
	for index := 0; index < len(term.patterns); index++ {
		pattern := term.patterns[index]
		for column := 0; column < len(query.columns); column++ {
			if !searchesColumn(pattern, query, column) {
				continue
			}
			if testPattern(pattern, row, column) {
				text := textAt(row, column)
				if text == nil {
					text = emptyText
				}
				similarity := similarityOf(pattern, text, query.looseWeight, &row.failed)
				return Score{Column: column, Similarity: similarity * query.columns[column].weight}, true
			}
		}
	}
	if !query.findsTypos {
		return Score{}, false
	}
	pattern, column, found := termTypos(term, query, row, len(query.columns))
	if pattern == nil {
		return Score{}, false
	}
	// As another match at its place, less the larger a share of the text is typos.
	right := 1 - float64(found.typos)/float64(len(pattern.text))
	similarity := spanSimilarity(textAt(row, column), found.start, found.end, pattern.separators) * right * typoWeight
	return Score{Column: column, Similarity: similarity * query.columns[column].weight}, true
}

// Score returns the row's match with its similarity: of the first matching column, the weakest of a part's "&"
// terms, the best of the "|" parts. Only the values of the query's columns rank (an excluded term still looks at
// every value, as matching does, so a row that ranks also matches). The second result is false when the row does
// not match; a blank query ranks nothing, one without any terms (e.g. "^") everything, as a match of the first
// column.
func (query *Query) Score(values []*string) (Score, bool) {
	if len(query.parts) == 0 {
		if query.blank || len(query.columns) == 0 {
			return Score{}, false
		}
		return Score{Column: 0, Similarity: 1}, true
	}
	if values == nil {
		values = []*string{}
	}
	row := searchedRow{values: values, count: len(values)}
	best := Score{}
	hasBest := false
	for part := 0; part < len(query.parts); part++ {
		terms := query.parts[part]
		weakest := Score{}
		hasWeakest := false
		for term := 0; term < len(terms); term++ {
			scored, matched := scoreTerm(terms[term], query, &row)
			if !matched {
				hasWeakest = false
				break
			}
			if !hasWeakest || scored.Similarity < weakest.Similarity {
				weakest = scored
				hasWeakest = true
			}
		}
		if hasWeakest && (!hasBest || weakest.Similarity > best.Similarity) {
			best = weakest
			hasBest = true
		}
	}
	releaseMemory(&row)
	return best, hasBest
}

// Ranked is a row's match in Rank: its index in the rows given, the column that matched and the similarity.
type Ranked struct {
	Row        int
	Column     int
	Similarity float64
}

// Rank returns the rows that match, best first: by similarity, highest first, rows of equal similarity in their
// given order. Each comes with its index and its score, as Score gives it; a blank query ranks nothing. When no row
// matches and typos are the fallback, the rows are searched again with typos (ForRows gives the query used).
func (query *Query) Rank(rows [][]*string) []Ranked {
	ranked := []Ranked{}
	for index, values := range rows {
		if scored, matched := query.Score(values); matched {
			ranked = append(ranked, Ranked{Row: index, Column: scored.Column, Similarity: scored.Similarity})
		}
	}
	if len(ranked) == 0 {
		if tolerant := query.WithTypos(); tolerant != nil {
			return tolerant.Rank(rows)
		}
	}
	slices.SortStableFunc(ranked, func(a Ranked, b Ranked) int {
		if a.Similarity > b.Similarity {
			return -1
		}
		if a.Similarity < b.Similarity {
			return 1
		}
		return 0
	})
	return ranked
}

// ---------------------------------------------------------------------------------------------------------------------
// Marks: what a search matched in a text.

// Highlight is what a search marks in a text: see its method Marks. Like a Query, it is safe for concurrent use.
type Highlight struct {
	patterns    []*termPattern
	comparisons []*valueComparison
	// Whether a pattern that a text does not have is marked where the text has it with typos.
	findsTypos bool
}

// Mark is one marked piece of a text.
type Mark struct {
	// Start and End are byte offsets in the text, always between two units: text[Start:End] is the piece.
	Start int
	End   int
	// Wildcard tells that the piece was covered by a wildcard, rather than written in the query.
	Wildcard bool
}

const minMarkedLength = 2

// Highlight returns what the query marks in a text, or, with a column key, in the text of the first column with
// exactly that key; nil when there is nothing to mark. Excluded terms mark nothing; a term over every column needs
// two characters of text, a column term one.
func (query *Query) Highlight(columnKey *string) *Highlight {
	column := -1
	for index := 0; columnKey != nil && index < len(query.columnKeys) && column < 0; index++ {
		if query.columnKeys[index] == *columnKey {
			column = index
		}
	}
	marked := &Highlight{findsTypos: query.findsTypos}
	for part := 0; part < len(query.parts); part++ {
		for term := 0; term < len(query.parts[part]); term++ {
			if query.parts[part][term].negated {
				continue
			}
			patterns := query.parts[part][term].patterns
			for index := 0; index < len(patterns); index++ {
				pattern := patterns[index]
				searched := column < 0 || !query.columns[column].namedOnly
				minLength := minMarkedLength
				if pattern.columns != nil {
					searched = column >= 0 && searchesColumn(pattern, query, column)
					minLength = 1
				}
				if !searched {
					continue
				}
				if pattern.comparison != nil {
					marked.comparisons = append(marked.comparisons, pattern.comparison)
				} else if len(pattern.text) >= minLength {
					marked.patterns = append(marked.patterns, pattern)
				}
			}
		}
	}
	if len(marked.patterns) == 0 && len(marked.comparisons) == 0 {
		return nil
	}
	return marked
}

// LiteralHighlight marks the "|" parts of two or more characters as plain text, as a search without the syntax finds
// them; nil when there are none.
func LiteralHighlight(query string) *Highlight {
	units := decode(query, false).raw
	ranges := splitParts(units)
	marked := &Highlight{}
	for index := 0; index < len(ranges); index++ {
		written := units[ranges[index][0]:ranges[index][1]]
		if len(written) < minMarkedLength {
			continue
		}
		pattern := &termPattern{elements: literalElements(written, false, false), strict: literalElements(written, true, false), wildcards: []bool{false}, text: foldAll(written), searchType: Contains}
		pattern.elements[0].piece = 0
		pattern.finish()
		marked.patterns = append(marked.patterns, pattern)
	}
	if len(marked.patterns) == 0 {
		return nil
	}
	return marked
}

// markSearch is one pattern's search of the text that is being marked.
type markSearch struct {
	pattern   *termPattern
	positions []int
	tried     []int
	failed    []byte
}

// Marks returns the marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise
// every match of the patterns, piece by piece, telling what a wildcard covered from the written text. With typos,
// also the place of each pattern that matches nowhere in the text but does with typos, unless something there is
// marked already. A nil Highlight marks nothing.
func (marked *Highlight) Marks(value string) []Mark {
	if marked == nil {
		return nil
	}
	found := marked.exactMarks(value)
	if !marked.findsTypos {
		return found
	}
	text := decode(value, true)
	var reused failureMemory
	var table typoTable
	for _, pattern := range marked.patterns {
		if _, _, written := find(pattern.elements, &pattern.plan, &text, 0, pattern.remembers, &reused); written {
			continue
		}
		place, matched := findTypos(pattern, &text, &table)
		if !matched {
			continue
		}
		start, end := text.offsets[place.start], text.offsets[place.end]
		if !slices.ContainsFunc(found, func(mark Mark) bool { return mark.End > start && mark.Start < end }) {
			found = append(found, Mark{Start: start, End: end})
		}
	}
	slices.SortFunc(found, func(a Mark, b Mark) int { return a.Start - b.Start })
	return found
}

func (marked *Highlight) exactMarks(value string) []Mark {
	// Only the patterns whose required text the value has can match it.
	var searches []markSearch
	for index := 0; index < len(marked.patterns); index++ {
		if hasRequired(value, marked.patterns[index].required) {
			if searches == nil {
				searches = make([]markSearch, 0, len(marked.patterns)-index)
			}
			searches = append(searches, markSearch{pattern: marked.patterns[index]})
		}
	}
	if len(searches) == 0 && len(marked.comparisons) == 0 {
		return nil
	}
	text := decode(value, true)
	var found []Mark
	if !isEmptyText(&text) {
		for index := 0; index < len(marked.comparisons); index++ {
			if holds(marked.comparisons[index], &text) {
				start, end := trimmedRange(text.raw, 0, len(text.raw))
				return append(found, Mark{Start: text.offsets[start], End: text.offsets[end]})
			}
		}
	}
	length := len(text.raw)
	var reused failureMemory
	for index := range searches {
		search := &searches[index]
		both := make([]int, 2*(len(search.pattern.elements)+1))
		search.positions = both[:len(both)/2]
		search.tried = both[len(both)/2:]
		var places []byte
		search.failed = failures(search.pattern.elements, &text, search.pattern.remembers, &places)
	}
	from := 0
	for from <= length && len(searches) > 0 {
		// The leftmost match; at the same place, the first pattern's.
		var bounds []int
		pattern := searches[0].pattern
		for start := from; start <= length && bounds == nil; start++ {
			for index := 0; index < len(searches) && bounds == nil; index++ {
				search := &searches[index]
				pattern = search.pattern
				if canBegin(pattern.plan.first, &text, start) {
					bounds = matchAt(pattern, &text, start, search.positions, search.tried, search.failed, &reused)
				}
			}
		}
		if bounds == nil {
			break
		}
		for piece := 0; piece < len(pattern.wildcards); piece++ {
			if bounds[piece+1] > bounds[piece] {
				found = append(found, Mark{Start: text.offsets[bounds[piece]], End: text.offsets[bounds[piece+1]], Wildcard: pattern.wildcards[piece]})
			}
		}
		end := bounds[len(bounds)-1]
		if end > bounds[0] {
			from = end
		} else {
			from = end + 1
		}
	}
	return found
}

// CompareText returns -1, 0 or 1 for a before, equal to or after b in the search's alphabetical order: whitespace,
// punctuation and symbols first, then numbers by value, then letters a–z whatever their case and accents, then
// other letters; text that begins another comes first.
func CompareText(a string, b string) int {
	return compareUnits(decode(a, false).raw, decode(b, false).raw)
}
