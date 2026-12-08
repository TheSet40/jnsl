package search

import (
	"fmt"
	"math"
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
	// Where each unit starts in the string, in bytes; one more entry for the end.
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

func isWhitespace(codePoint rune) bool {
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
func decode(value string) *decodedText {
	raw := make([]rune, 0, len(value))
	offsets := make([]int, 0, len(value)+1)
	index := 0
	for index < len(value) {
		start := index
		// For a byte outside a well-formed sequence (overlong, surrogate, above U+10FFFF, truncated) this gives
		// U+FFFD with a size of 1: the one unit per byte that the spec asks for.
		codePoint, size := utf8.DecodeRuneInString(value[index:])
		index += size
		if codePoint >= firstMark && codePoint <= lastMark && len(raw) > 0 {
			composed := compose(raw[len(raw)-1], codePoint)
			if composed >= 0 {
				raw[len(raw)-1] = composed
				continue
			}
		}
		raw = append(raw, codePoint)
		offsets = append(offsets, start)
	}
	offsets = append(offsets, len(value))
	return fromUnits(raw, offsets)
}

func fromUnits(raw []rune, offsets []int) *decodedText {
	return &decodedText{raw: raw, folded: foldAll(raw), offsets: offsets}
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

// isEmptyText tells whether the text is nothing, only whitespace, or the dash lists show for a missing value.
func isEmptyText(text *decodedText) bool {
	start, end := trimmedRange(text.raw, 0, len(text.raw))
	return start == end || (end-start == 1 && text.raw[start] == tableEmptyText)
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
)

// In an alternative: one whitespace character.
const anyWhitespace = -1

type element struct {
	kind int
	// kindChar: the alternatives, tried in order; each is folded code points or anyWhitespace, and may be empty.
	alternatives [][]rune
	// kindNotAfter: what must not match anywhere from here on.
	excluded []element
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
	operand  []rune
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
}

// queryTerm matches when any of its patterns matches one of its columns, or, negated, when none does.
type queryTerm struct {
	patterns []*termPattern
	negated  bool
}

// alternativesOf returns the alternatives a written character finds: itself, or what the accents table gives.
func alternativesOf(folded rune) [][]rune {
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
		if key == folded {
			return alternatives
		}
	}
	return [][]rune{{folded}}
}

func isLowerOrDigit(codePoint rune) bool {
	return (codePoint >= 'a' && codePoint <= 'z') || (codePoint >= '0' && codePoint <= '9')
}

func isUpper(codePoint rune) bool {
	return codePoint >= 'A' && codePoint <= 'Z'
}

// literalElements gives written text as elements: camel case counts as words ("orderVikt" is "order Vikt"), any
// whitespace is optional whitespace, and every character finds its accent alternatives.
func literalElements(written []rune) []element {
	elements := []element{}
	spaced := false
	for index := 0; index < len(written); index++ {
		codePoint := written[index]
		if isWhitespace(codePoint) {
			if !spaced {
				elements = append(elements, newElement(kindSpaces))
				spaced = true
			}
			continue
		}
		if index > 0 && isUpper(codePoint) && isLowerOrDigit(written[index-1]) {
			elements = append(elements, newElement(kindSpaces))
		}
		spaced = false
		char := newElement(kindChar)
		char.alternatives = alternativesOf(fold(codePoint))
		elements = append(elements, char)
	}
	return elements
}

// itemMatches tells whether an alternative's item matches a folded unit of the value.
func itemMatches(item rune, unit rune) bool {
	if item == anyWhitespace {
		return isWhitespace(unit)
	}
	return unit == item
}

func zeros(count int) []int {
	return make([]int, count)
}

// run returns the end of the match of elements that starts at start, or -1. positions gets where each element begins
// and, last, where the match ends; tried is the matcher's own memory. Both need a place per element and one more.
//
// The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
// before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
// when it has none left, the one before that does. So the first complete possibility in that order is found.
// There is no recursion: how long a query is does not limit what can be searched.
func run(elements []element, text *decodedText, start int, positions []int, tried []int) int {
	count := len(elements)
	length := len(text.folded)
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
		switch current.kind {
		case kindChar:
			// tried: the next alternative.
			alternative := 0
			if !entering {
				alternative = tried[index]
			}
			for alternative < len(current.alternatives) && end < 0 {
				items := current.alternatives[alternative]
				at := position
				matched := true
				for item := 0; item < len(items); item++ {
					if at >= length || !itemMatches(items[item], text.folded[at]) {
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
		case kindSpaces:
			// tried: the end to try next, from the most whitespace down to none.
			if entering {
				most := position
				for most < length && isWhitespace(text.folded[most]) {
					most++
				}
				tried[index] = most
			}
			if tried[index] >= position {
				end = tried[index]
				tried[index]--
			}
		case kindLazy:
			// tried: the end to try next, from nothing up to the rest of the value.
			if entering {
				tried[index] = position
			}
			if tried[index] <= length {
				end = tried[index]
				tried[index]++
			}
		case kindGreedy:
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
					succeeds = !matchesFrom(current.excluded, text, position)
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
			index--
			entering = false
		}
	}
	return -1
}

// matchesFrom tells whether the elements match at some position from position on.
func matchesFrom(elements []element, text *decodedText, position int) bool {
	positions := zeros(len(elements) + 1)
	tried := zeros(len(elements) + 1)
	for at := position; at <= len(text.folded); at++ {
		if run(elements, text, at, positions, tried) >= 0 {
			return true
		}
	}
	return false
}

// matchAt returns the pattern's match that starts at start: where each piece starts and, last, where the match ends;
// nil without one. positions and tried are run's.
func matchAt(pattern *termPattern, text *decodedText, start int, positions []int, tried []int) []int {
	end := run(pattern.elements, text, start, positions, tried)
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

// find returns the first match of the pattern at or after from (see matchAt); nil without one.
func find(pattern *termPattern, text *decodedText, from int) []int {
	positions := zeros(len(pattern.elements) + 1)
	tried := zeros(len(pattern.elements) + 1)
	for start := from; start <= len(text.folded); start++ {
		bounds := matchAt(pattern, text, start, positions, tried)
		if bounds != nil {
			return bounds
		}
	}
	return nil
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

// orderAgainst tells how the value orders against the operand: -1 before, 0 equal, 1 after; orderNone when they
// cannot be compared.
func orderAgainst(written []rune, text *decodedText) int {
	if isEmptyText(text) {
		return -1
	}
	value := text.raw
	start := skipWhitespace(value, 0)

	// "v1.8" is the version 1.8: a "v" before a dotted number is not part of it.
	operand := written
	if len(written) > 0 && isVersionLetter(written[0]) {
		end, groups := dottedEnd(written, 1)
		if end == len(written) && groups >= 1 {
			operand = written[1:]
		}
	}

	// A date, at the operand's precision.
	if dateEnd(operand, 0) == len(operand) {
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
	operandEnd, operandGroups := dottedEnd(operand, 0)
	if operandEnd == len(operand) && operandGroups >= 2 {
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
	numberEnd := operandNumberEnd(operand)
	if numberEnd == len(operand) {
		plain := true
		for index := 0; index < len(operand); index++ {
			if operand[index] == '-' || operand[index] == ',' {
				plain = false
			}
		}
		if plain {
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
		return compareDecimals(parseDecimal(value[start:end]), parseDecimal(operand))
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
	order := orderAgainst(comparison.operand, text)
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

// letterWeight returns a unit's weight among letters, or -1 when it is no letter. å ä ö follow z; other accents do
// not count.
func letterWeight(codePoint rune) rune {
	folded := fold(codePoint)
	for index := 0; index < len(tableCollation); index += 2 {
		if tableCollation[index] == folded {
			return tableCollation[index+1]
		}
	}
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
// numbers by value, then letters a–z å ä ö whatever their case and accents, then other letters; text that begins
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
func buildPattern(text []rune, startsWith bool, endsWith bool, columns []int) *termPattern {
	pattern := &termPattern{columns: columns}
	addPiece := func(elements []element, wildcard bool) {
		elements[0].piece = len(pattern.wildcards)
		pattern.wildcards = append(pattern.wildcards, wildcard)
		pattern.elements = append(pattern.elements, elements...)
	}
	addWritten := func(written []rune) {
		elements := literalElements(written)
		if len(elements) == 0 {
			elements = emptyPiece()
		}
		addPiece(elements, false)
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
		addPiece([]element{newElement(kindStart), newElement(kindSpaces)}, false)
	} else if len(markers) > 0 && markers[0] == markNotAfter && len(parts[0]) == 0 {
		addPiece([]element{newElement(kindStart)}, false)
	}
	addWritten(parts[0])
	for index := 0; index < len(markers); index++ {
		if markers[index] == markNotAfter {
			// The text up to the next marker must not come after this point; it is not written text.
			excluded := trimUnits(parts[index+1])
			if len(excluded) > 0 {
				notAfter := newElement(kindNotAfter)
				notAfter.excluded = literalElements(excluded)
				addPiece([]element{notAfter}, false)
			}
		} else {
			kind := kindLazy
			if markers[index] == markGreedy {
				kind = kindGreedy
			}
			addPiece([]element{newElement(kind)}, true)
			addWritten(parts[index+1])
		}
	}
	if endsWith {
		addPiece([]element{newElement(kindSpaces), newElement(kindEnd)}, false)
	}
	pattern.searchType = termSearchType(len(markers) > 0, startsWith, endsWith)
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
	for nameEnd := from + 1; nameEnd <= len(body); nameEnd++ {
		last := body[nameEnd-1]
		if last == '<' || last == '>' || last == ':' {
			return nil
		}
		at := skipWhitespace(body, nameEnd)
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

// parseTerm returns nil for a term that asks for nothing (yet), e.g. "^" or "prio:".
func parseTerm(source []rune, columns []parsedColumn) *queryTerm {
	// A leading "-" is "^"; a trailing "@", "£" or "€" is "$".
	startsWith := len(source) > 0 && source[0] == '-'
	lastUnit := rune(0)
	if len(source) > 0 {
		lastUnit = source[len(source)-1]
	}
	endsWith := lastUnit == '@' || lastUnit == '£' || lastUnit == '€'
	from := 0
	if startsWith {
		from = 1
	}
	to := len(source)
	if endsWith {
		to = len(source) - 1
	}
	written := source[from:max(from, to)]

	// The markers. A "!" that begins the term, or the value after its first colon, is short for "*!":
	// nothing but whitespace and "^" may stand between it and the term's start or that colon.
	text := []rune{}
	bangMayExclude := true
	colonSeen := false
	index := 0
	for index < len(written) {
		codePoint := written[index]
		next := rune(-1)
		if index+1 < len(written) {
			next = written[index+1]
		}
		if codePoint == '\\' && (next == '^' || next == '$' || next == '*' || next == '%' || next == '&' || next == '!') {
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
			for end < len(written) && (written[end] == '*' || written[end] == '%') {
				end++
			}
			if end < len(written) && written[end] == '!' {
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
				pattern := &termPattern{searchType: Equals, columns: named, comparison: &valueComparison{operator: comparison.operator, operand: operand}}
				return &queryTerm{patterns: []*termPattern{pattern}, negated: negated}
			}
		}
	}

	anywhere := buildPattern(body, startsWith, endsWith, nil)
	colon := -1
	for unit := 0; unit < len(body) && colon < 0; unit++ {
		if body[unit] == ':' {
			colon = unit
		}
	}
	if colon < 0 {
		return &queryTerm{patterns: []*termPattern{anywhere}, negated: negated}
	}
	columnsOnly := body[0] == '\\'
	nameStart := 0
	if columnsOnly {
		nameStart = 1
	}
	named := namedColumns(body[nameStart:colon], columns)
	if len(named) == 0 {
		return &queryTerm{patterns: []*termPattern{anywhere}, negated: negated}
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
	inColumns := buildPattern(excluded, startsWith, endsWith, named)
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

// splitTerms returns the terms between unescaped "&" (so "&&" too); "\&" is the character.
func splitTerms(part []rune) [][]rune {
	terms := [][]rune{}
	term := []rune{}
	index := 0
	for index < len(part) {
		if part[index] == '\\' && index+1 < len(part) && part[index+1] == '&' {
			term = append(term, '\\', '&')
			index += 2
		} else if part[index] == '&' {
			if len(term) > 0 {
				terms = append(terms, term)
			}
			term = []rune{}
			index++
		} else {
			term = append(term, part[index])
			index++
		}
	}
	if len(term) > 0 {
		terms = append(terms, term)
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
			key:       normalizeName(decode(column.Key).raw),
			name:      normalizeName(decode(column.Name).raw),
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

// Compile compiles a query in the search syntax (see the package documentation). columns describes a row's values
// in order; it may be nil, and is needed for column terms, NamedOnly columns, weights and Score.
//
// Compile once per search, not per row.
func Compile(query string, columns []Column) *Query {
	units := decode(query).raw
	parsedColumns := parseColumns(columns)
	ranges := splitParts(units)
	parts := [][]*queryTerm{}
	for index := 0; index < len(ranges); index++ {
		terms := []*queryTerm{}
		sources := splitTerms(units[ranges[index][0]:ranges[index][1]])
		for source := 0; source < len(sources); source++ {
			term := parseTerm(trimUnits(sources[source]), parsedColumns)
			if term != nil {
				terms = append(terms, term)
			}
		}
		if len(terms) > 0 {
			parts = append(parts, terms)
		}
	}
	return &Query{parts: parts, columns: parsedColumns, columnKeys: columnKeys(columns), blank: len(ranges) == 0}
}

// CompileLiteral compiles a query as plain text, for a search box with its own "contains / equals / …" choice: each
// "|" part is searched as it is written, by one search type, in the columns that are not NamedOnly.
//
// It panics when searchType is not one of the five constants.
func CompileLiteral(query string, searchType SearchType, columns []Column) *Query {
	if searchType < Contains || searchType > EndsWith {
		panic(fmt.Sprintf("search: not a search type for plain text: %d", int(searchType)))
	}
	units := decode(query).raw
	ranges := splitParts(units)
	parts := [][]*queryTerm{}
	for index := 0; index < len(ranges); index++ {
		written := units[ranges[index][0]:ranges[index][1]]
		pattern := &termPattern{wildcards: []bool{false}, text: foldAll(written), searchType: searchType, inverted: searchType == NotEquals}
		if searchType == StartsWith || searchType == Equals || searchType == NotEquals {
			pattern.elements = append(pattern.elements, newElement(kindStart))
		}
		pattern.elements = append(pattern.elements, literalElements(written)...)
		if searchType == EndsWith || searchType == Equals || searchType == NotEquals {
			pattern.elements = append(pattern.elements, newElement(kindEnd))
		}
		pattern.elements[0].piece = 0
		parts = append(parts, []*queryTerm{{patterns: []*termPattern{pattern}}})
	}
	return &Query{parts: parts, columns: parseColumns(columns), columnKeys: columnKeys(columns), blank: len(ranges) == 0}
}

// SplitQuery returns the query's "|" parts as text: trimmed, without empty ones.
func SplitQuery(query string) []string {
	text := decode(query)
	ranges := splitParts(text.raw)
	parts := make([]string, 0, len(ranges))
	for index := 0; index < len(ranges); index++ {
		parts = append(parts, query[text.offsets[ranges[index][0]]:text.offsets[ranges[index][1]]])
	}
	return parts
}

// ---------------------------------------------------------------------------------------------------------------------
// Matching and ranking a row.

// searchedRow is a row's values, each decoded once and only when a term needs it.
type searchedRow struct {
	values  []*string
	texts   []*decodedText
	decoded []bool
}

func newRow(values []*string) *searchedRow {
	return &searchedRow{values: values, texts: make([]*decodedText, len(values)), decoded: make([]bool, len(values))}
}

func textAt(row *searchedRow, index int) *decodedText {
	if index >= len(row.values) {
		return nil
	}
	if !row.decoded[index] {
		row.decoded[index] = true
		if value := row.values[index]; value != nil {
			row.texts[index] = decode(*value)
		}
	}
	return row.texts[index]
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

var emptyText = &decodedText{offsets: []int{0}}

// testPattern tells whether the pattern matches the value. A missing value (nil) is tested by a comparison only, as
// empty.
func testPattern(pattern *termPattern, text *decodedText) bool {
	if pattern.comparison != nil {
		if text == nil {
			text = emptyText
		}
		return holds(pattern.comparison, text)
	}
	if text == nil {
		return false
	}
	return (find(pattern, text, 0) != nil) != pattern.inverted
}

// termMatches tells whether the term matches the row. A row is read with its columns: one that has fewer values than
// there are columns has missing values for the rest.
func termMatches(term *queryTerm, query *Query, row *searchedRow) bool {
	count := max(len(row.values), len(query.columns))
	for index := 0; index < len(term.patterns); index++ {
		pattern := term.patterns[index]
		for column := 0; column < count; column++ {
			if searchesColumn(pattern, query, column) && testPattern(pattern, textAt(row, column)) {
				return !term.negated
			}
		}
	}
	return term.negated
}

// Matches tells whether a row matches: any "|" part whose terms all match. Values are tested one by one, so a term
// never spans two values; a nil value is a missing one, which matches no text, and so is a column without a value.
// A query without terms (an empty one, for instance) matches everything.
func (query *Query) Matches(values []*string) bool {
	if len(query.parts) == 0 {
		return true
	}
	row := newRow(values)
	for part := 0; part < len(query.parts); part++ {
		terms := query.parts[part]
		all := true
		for term := 0; term < len(terms) && all; term++ {
			all = termMatches(terms[term], query, row)
		}
		if all {
			return true
		}
	}
	return false
}

// MatchesStrings is Matches for a row without missing values.
func (query *Query) MatchesStrings(values []string) bool {
	present := make([]*string, len(values))
	for index := range values {
		present[index] = &values[index]
	}
	return query.Matches(present)
}

// Score is a row's match: the column that matched and how alike its value and the query are.
type Score struct {
	// Column is the index of the column that matched.
	Column int
	// Similarity is 1 for the value itself and less the less of it matched, multiplied by the column's weight.
	Similarity float64
}

// similarityOf tells how alike the value and what the pattern found in it are: 1 for the value itself, less the less
// of it matched.
//
// Every product that feeds an addition or a subtraction is written float64(x * y). The Go specification lets a
// compiler fuse x*y + z into one operation that is rounded once (it does so on arm64, ppc64 and s390x), which
// changes the last bit of the result; an explicit conversion rounds the product on its own, as the search's
// specification demands of every operation.
func similarityOf(pattern *termPattern, text *decodedText) float64 {
	if pattern.comparison != nil || pattern.searchType == Equals {
		return 1
	}
	length := len(text.raw)
	ratio := 1.0
	if length != 0 {
		ratio = math.Min(1, float64(len(pattern.text))/float64(length))
	}
	switch pattern.searchType {
	case StartsWith:
		return 0.95 + float64(ratio*0.05)
	case EndsWith:
		return 0.85 + float64(ratio*0.15)
	case searchTypeRegex:
		return 0.5 + float64(ratio*0.5)
	case NotEquals:
		return ratio
	}
	if sameUnits(text.folded, pattern.text) {
		return 1
	}
	// The first match that covers something; a match of nothing (every written character was optional) ranks lowest.
	bounds := find(pattern, text, 0)
	for bounds != nil && bounds[len(bounds)-1] == bounds[0] {
		bounds = find(pattern, text, bounds[0]+1)
	}
	if bounds == nil {
		return 0.3
	}
	start := bounds[0]
	end := bounds[len(bounds)-1]
	matched := float64(end-start) / float64(length)
	if start == 0 {
		return 0.9 + float64(matched*0.1)
	}
	if text.raw[start-1] == ' ' {
		return 0.8 + float64(matched*0.2)
	}
	base := 0.7 + float64(matched*0.3)
	penalty := float64((float64(start) / float64(length)) * 0.5)
	return math.Max(0.3, base*(1-penalty))
}

func scoreTerm(term *queryTerm, query *Query, row *searchedRow) (Score, bool) {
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
			text := textAt(row, column)
			if testPattern(pattern, text) {
				if text == nil {
					text = emptyText
				}
				return Score{Column: column, Similarity: similarityOf(pattern, text) * query.columns[column].weight}, true
			}
		}
	}
	return Score{}, false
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
	row := newRow(values)
	best := Score{}
	hasBest := false
	for part := 0; part < len(query.parts); part++ {
		terms := query.parts[part]
		weakest := Score{}
		hasWeakest := false
		for term := 0; term < len(terms); term++ {
			scored, matched := scoreTerm(terms[term], query, row)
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
	return best, hasBest
}

// ---------------------------------------------------------------------------------------------------------------------
// Marks: what a search matched in a text.

// Highlight is what a search marks in a text: see its method Marks. Like a Query, it is safe for concurrent use.
type Highlight struct {
	patterns    []*termPattern
	comparisons []*valueComparison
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
	marked := &Highlight{}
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
	units := decode(query).raw
	ranges := splitParts(units)
	marked := &Highlight{}
	for index := 0; index < len(ranges); index++ {
		written := units[ranges[index][0]:ranges[index][1]]
		if len(written) < minMarkedLength {
			continue
		}
		pattern := &termPattern{elements: literalElements(written), wildcards: []bool{false}, text: foldAll(written), searchType: Contains}
		pattern.elements[0].piece = 0
		marked.patterns = append(marked.patterns, pattern)
	}
	if len(marked.patterns) == 0 {
		return nil
	}
	return marked
}

// Marks returns the marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise
// every match of the patterns, piece by piece, telling what a wildcard covered from the written text. A nil
// Highlight marks nothing.
func (marked *Highlight) Marks(value string) []Mark {
	if marked == nil {
		return nil
	}
	text := decode(value)
	var found []Mark
	if !isEmptyText(text) {
		for index := 0; index < len(marked.comparisons); index++ {
			if holds(marked.comparisons[index], text) {
				start, end := trimmedRange(text.raw, 0, len(text.raw))
				return append(found, Mark{Start: text.offsets[start], End: text.offsets[end]})
			}
		}
	}
	length := len(text.raw)
	positions := make([][]int, 0, len(marked.patterns))
	tried := make([][]int, 0, len(marked.patterns))
	for index := 0; index < len(marked.patterns); index++ {
		positions = append(positions, zeros(len(marked.patterns[index].elements)+1))
		tried = append(tried, zeros(len(marked.patterns[index].elements)+1))
	}
	from := 0
	for from <= length && len(marked.patterns) > 0 {
		// The leftmost match; at the same place, the first pattern's.
		var bounds []int
		pattern := marked.patterns[0]
		for start := from; start <= length && bounds == nil; start++ {
			for index := 0; index < len(marked.patterns) && bounds == nil; index++ {
				pattern = marked.patterns[index]
				bounds = matchAt(pattern, text, start, positions[index], tried[index])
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
// punctuation and symbols first, then numbers by value, then letters a–z å ä ö whatever their case and accents, then
// other letters; text that begins another comes first.
func CompareText(a string, b string) int {
	return compareUnits(decode(a).raw, decode(b).raw)
}
