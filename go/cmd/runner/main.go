// The Go version's runner of the shared suite: go run ./cmd/runner <cases.txt>
// Prints one answer per check, which tests/compare.mjs compares with tests/compiled/expected.txt.
// The format of the cases and the answers is in tests/README.md.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"log"
	"math"
	"os"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/TheSet40/jnsl/go/v2/search"
)

var searchTypes = map[string]search.SearchType{
	"contains":   search.Contains,
	"equals":     search.Equals,
	"notEquals":  search.NotEquals,
	"startsWith": search.StartsWith,
	"endsWith":   search.EndsWith,
}

// value reads a token as a string: "N" is nil, "S<hex>" bytes, "W<hex>" UTF-16LE units.
func value(token string) *string {
	if token == "N" {
		return nil
	}
	bytes, err := hex.DecodeString(token[1:])
	if err != nil {
		log.Fatalf("token %s: %v", token, err)
	}
	decoded := string(bytes)
	if token[0] == 'W' {
		// UTF-16 that is not Unicode cannot be a Go string; it is only used by the checks this runner skips.
		units := make([]uint16, len(bytes)/2)
		for index := range units {
			units[index] = binary.LittleEndian.Uint16(bytes[index*2:])
		}
		decoded = string(utf16.Decode(units))
	}
	return &decoded
}

// textOf reads a token that is never missing: a query, a key, a text.
func textOf(token string) string {
	return *value(token)
}

func searchType(token string) search.SearchType {
	found, known := searchTypes[token]
	if !known {
		log.Fatalf("unknown search type: %s", token)
	}
	return found
}

func weight(token string) *float64 {
	bits, err := strconv.ParseUint(token, 16, 64)
	if err != nil {
		log.Fatalf("weight %s: %v", token, err)
	}
	return search.Weight(math.Float64frombits(bits))
}

// joined gives an answer's items, or "=" for none.
func joined(items []string) string {
	if len(items) == 0 {
		return "="
	}
	return strings.Join(items, ",")
}

// segments gives the text as plain (p), written (m) and wildcard (w) segments, each as the hex of its bytes.
func segments(text string, highlight *search.Highlight) string {
	if highlight == nil {
		return "-"
	}
	piece := func(start int, end int) string {
		return hex.EncodeToString([]byte(text[start:end]))
	}
	parts := []string{}
	at := 0
	for _, mark := range highlight.Marks(text) {
		if mark.Start > at {
			parts = append(parts, "p:"+piece(at, mark.Start))
		}
		kind := "m:"
		if mark.Wildcard {
			kind = "w:"
		}
		parts = append(parts, kind+piece(mark.Start, mark.End))
		at = mark.End
	}
	if at < len(text) {
		parts = append(parts, "p:"+piece(at, len(text)))
	}
	return joined(parts)
}

// matching gives the indexes of the rows that match.
func matching(query *search.Query, rows [][]*string) string {
	found := []string{}
	for index, row := range rows {
		if query.Matches(row) {
			found = append(found, strconv.Itoa(index))
		}
	}
	return joined(found)
}

// ranking gives every matching row as row:column:bits, bits being the similarity's IEEE 754 double.
func ranking(query *search.Query, rows [][]*string) string {
	scores := []string{}
	for index, row := range rows {
		if scored, matched := query.Score(row); matched {
			scores = append(scores, fmt.Sprintf("%d:%d:%016x", index, scored.Column, math.Float64bits(scored.Similarity)))
		}
	}
	return joined(scores)
}

func main() {
	log.SetFlags(0)
	if len(os.Args) != 2 {
		log.Fatal("usage: runner <cases.txt>")
	}
	cases, err := os.ReadFile(os.Args[1])
	if err != nil {
		log.Fatal(err)
	}
	output := bufio.NewWriter(os.Stdout)
	var columns []search.Column
	var rows [][]*string
	var options search.Options
	for _, line := range strings.Split(string(cases), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Split(line, " ")
		kind := fields[0]
		switch kind {
		case "G":
			columns = nil
			rows = nil
			options = search.Options{}
			continue
		case "W":
			options = search.Options{LooseWeight: weight(fields[1])}
			continue
		case "C":
			column := search.Column{Key: textOf(fields[1]), NamedOnly: fields[3] == "1", Weight: weight(fields[4])}
			if name := value(fields[2]); name != nil {
				column.Name = *name
			}
			columns = append(columns, column)
			continue
		case "R":
			row := []*string{}
			for _, token := range fields[2:] {
				row = append(row, value(token))
			}
			rows = append(rows, row)
			continue
		}
		answer := "SKIP"
		// UTF-16 that is not Unicode cannot be a Go string.
		if fields[1] != "u" {
			switch kind {
			case "M":
				answer = "M " + matching(search.CompileWith(textOf(fields[2]), columns, options), rows)
			case "X":
				answer = "X " + ranking(search.CompileWith(textOf(fields[2]), columns, options), rows)
			case "LM":
				answer = "LM " + matching(search.CompileLiteralWith(textOf(fields[3]), searchType(fields[2]), columns, options), rows)
			case "LX":
				answer = "LX " + ranking(search.CompileLiteralWith(textOf(fields[3]), searchType(fields[2]), columns, options), rows)
			case "H":
				answer = "H " + segments(textOf(fields[4]), search.Compile(textOf(fields[2]), columns).Highlight(value(fields[3])))
			case "I":
				answer = "I " + segments(textOf(fields[3]), search.LiteralHighlight(textOf(fields[2])))
			case "P":
				parts := []string{}
				for _, part := range search.SplitQuery(textOf(fields[2])) {
					parts = append(parts, hex.EncodeToString([]byte(part)))
				}
				answer = "P " + joined(parts)
			case "O":
				answer = "O " + strconv.Itoa(search.CompareText(textOf(fields[2]), textOf(fields[3])))
			default:
				log.Fatalf("unknown line: %s", line)
			}
		}
		output.WriteString(answer)
		output.WriteByte('\n')
	}
	if err := output.Flush(); err != nil {
		log.Fatal(err)
	}
}
