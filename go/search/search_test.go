package search_test

import (
	"fmt"
	"reflect"
	"sort"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/TheSet40/jnsl/go/v4/search"
)

func row(values ...string) []*string {
	present := make([]*string, len(values))
	for index := range values {
		present[index] = &values[index]
	}
	return present
}

// matching returns the indexes of the rows that match the query.
func matching(query *search.Query, rows [][]*string) []int {
	found := []int{}
	for index, values := range rows {
		if query.Matches(values) {
			found = append(found, index)
		}
	}
	return found
}

func TestSyntaxOfSpecSection1(t *testing.T) {
	columns := []search.Column{{Key: "name", Name: "Namn"}, {Key: "prio", Name: "Prioritet"}, {Key: "t", Name: "Tid"}}
	bring := "Bring"
	rows := [][]*string{
		row("DHL Express Oslo", "8", "2026-12-01"),
		row("DHL Göteborg", "18", "2026-12-05 10:00"),
		row("PostNord Oslo", "3", "2026-12-24"),
		{&bring, nil, nil},
	}
	cases := []struct {
		query string
		want  []int
	}{
		{"goteborg", []int{1}},
		{"post nord", []int{2}},
		{"dhl|bring", []int{0, 1, 3}},
		{"dhl & oslo", []int{0}},
		{"dhl && oslo", []int{0}},
		{"dhl & oslo | bring", []int{0, 3}},
		{"dhl*oslo", []int{0}},
		{"dhl%oslo", []int{0}},
		{"dhl**oslo", []int{0}},
		{"dhl*!oslo", []int{1}},
		{"*!oslo", []int{1, 3}},
		{"!oslo", []int{1, 3}},
		{"^dhl", []int{0, 1}},
		{"-dhl", []int{0, 1}},
		{"oslo$", []int{0, 2}},
		{"oslo@", []int{0, 2}},
		{"^bring$", []int{3}},
		{"prio:8", []int{0, 1}},
		{"prioritet:8", []int{0, 1}},
		{"p:8", []int{0, 1}},
		{`\prio:^8$`, []int{0}},
		{"prio:!8", []int{2, 3}},
		{"prio:*!8", []int{2, 3}},
		{"t < 2026-12-05", []int{0, 3}},
		{"t: <= 2026-12-05", []int{0, 1, 3}},
		{"t>2026-12", []int{}},
		{"t => 2026-12-05", []int{1, 2}},
		{"prio > 5", []int{0, 1}},
	}
	for _, check := range cases {
		if got := matching(search.Compile(check.query, columns), rows); !reflect.DeepEqual(got, check.want) {
			t.Errorf("%q matches rows %v, want %v", check.query, got, check.want)
		}
	}
}

func TestEscapedSyntaxIsLiteral(t *testing.T) {
	rows := [][]*string{row("5*5"), row("575"), row("50% & more"), row("a^b$c!")}
	cases := []struct {
		query string
		want  []int
	}{
		{"5*5", []int{0, 1}},
		{`5\*5`, []int{0}},
		{`50\% \& more`, []int{2}},
		{`a\^b\$c\!`, []int{3}},
	}
	for _, check := range cases {
		if got := matching(search.Compile(check.query, nil), rows); !reflect.DeepEqual(got, check.want) {
			t.Errorf("%q matches rows %v, want %v", check.query, got, check.want)
		}
	}
}

func TestVersionComparison(t *testing.T) {
	columns := []search.Column{{Key: "version"}}
	rows := [][]*string{row("1.8.7"), row("v1.10"), row("1.8")}
	if got := matching(search.Compile("version > 1.8.0", columns), rows); !reflect.DeepEqual(got, []int{0, 1}) {
		t.Errorf("version > 1.8.0 matches rows %v, want [0 1]", got)
	}
	if got := matching(search.Compile("version >= v1.8.0", columns), rows); !reflect.DeepEqual(got, []int{0, 1, 2}) {
		t.Errorf("version >= v1.8.0 matches rows %v, want [0 1 2]", got)
	}
}

func TestNilValueIsMissing(t *testing.T) {
	columns := []search.Column{{Key: "name"}, {Key: "prio"}}
	eight := "8"
	missingName := []*string{nil, &eight}
	allMissing := []*string{nil, nil}

	if search.Compile("dhl", columns).Matches(missingName) {
		t.Error("a missing value matched text")
	}
	if !search.Compile("prio:8", columns).Matches(missingName) {
		t.Error("the value next to a missing one did not match")
	}
	if !search.Compile("!dhl", columns).Matches(allMissing) {
		t.Error("a row of missing values has no dhl, but !dhl did not match it")
	}

	// A comparison takes a missing value as an empty one, which is before everything.
	if !search.Compile("prio < 5", columns).Matches(allMissing) {
		t.Error("a missing value is not before 5")
	}
	if search.Compile("prio > 5", columns).Matches(allMissing) {
		t.Error("a missing value is after 5")
	}
	scored, matched := search.Compile("prio < 5", columns).Score(allMissing)
	if want := (search.Score{Column: 1, Similarity: 1}); !matched || scored != want {
		t.Errorf("prio < 5 scores a missing value %+v, %v; want %+v, true", scored, matched, want)
	}

	// An empty string is a value, not a missing one.
	notX := search.CompileLiteral("x", search.NotEquals, nil)
	if !notX.Matches(row("")) {
		t.Error("an empty value is not x, but notEquals did not match it")
	}
	if notX.Matches([]*string{nil}) {
		t.Error("notEquals matched a missing value")
	}

	// A row is read with its columns: one with fewer values than columns has missing values for the rest.
	if _, matched := search.Compile("prio:8", columns).Score(row("8")); matched {
		t.Error("a column without a value matched")
	}
	if search.Compile("dhl", columns).Matches(nil) {
		t.Error("a row without values matched text")
	}
	for _, values := range [][]*string{row("DHL"), {}, nil} {
		before := search.Compile("prio < 5", columns)
		if !before.Matches(values) {
			t.Errorf("the column without a value, of a row of %d value(s), is not before 5", len(values))
		}
		scored, matched := before.Score(values)
		if want := (search.Score{Column: 1, Similarity: 1}); !matched || scored != want {
			t.Errorf("prio < 5 scores a row of %d value(s) %+v, %v; want %+v, true", len(values), scored, matched, want)
		}
		if search.Compile("prio > 5", columns).Matches(values) {
			t.Errorf("the column without a value, of a row of %d value(s), is after 5", len(values))
		}
	}
}

func TestRowThatRanksAlsoMatches(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	cases := []struct {
		query  string
		values []*string
		want   bool
	}{
		// An excluded term looks at every value, also those beyond the columns.
		{"!x", row("y", "z"), true},
		{"!x", row("y", "x"), false},
		{"y & !x", row("y", "x"), false},
		{"name:!x", row("y", "x"), true},
		// Any other term ranks by the columns' values alone.
		{"x", row("y", "x"), false},
		{"x", row("x", "y"), true},
	}
	for _, check := range cases {
		query := search.Compile(check.query, columns)
		_, ranks := query.Score(check.values)
		if ranks != check.want {
			t.Errorf("%q ranks the row: %v, want %v", check.query, ranks, check.want)
		}
		if ranks && !query.Matches(check.values) {
			t.Errorf("%q ranks a row that it does not match", check.query)
		}
	}
}

func TestCompileLiteralRejectsOtherSearchTypes(t *testing.T) {
	for _, searchType := range []search.SearchType{-1, search.EndsWith + 1, 99} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("search type %d was accepted", searchType)
				}
			}()
			search.CompileLiteral("dhl", searchType, nil)
		}()
	}
}

// numbersText returns "0,1,2,…", cut at size bytes: text of any length that does not repeat.
func numbersText(size int) string {
	var builder strings.Builder
	for number := 0; builder.Len() < size; number++ {
		builder.WriteString(strconv.Itoa(number))
		builder.WriteByte(',')
	}
	return builder.String()[:size]
}

func TestLongQueryAgainstLongValueIsNotSlow(t *testing.T) {
	const size = 200000
	text := numbersText(size)
	other := text[:size-1] + "x"
	columns := []search.Column{{Key: "numbers"}}
	started := time.Now()

	query := search.Compile(text, columns)
	if !query.Matches(row(text)) {
		t.Error("the value did not match itself as a query")
	}
	if query.Matches(row(other)) {
		t.Error("a value with another last character matched")
	}
	scored, matched := query.Score(row(text))
	if want := (search.Score{Column: 0, Similarity: 1}); !matched || scored != want {
		t.Errorf("score %+v, %v; want %+v, true", scored, matched, want)
	}
	marks := query.Highlight(nil).Marks("x" + text + "x")
	if want := []search.Mark{{Start: 1, End: size + 1}}; !reflect.DeepEqual(marks, want) {
		t.Errorf("marks %+v, want %+v", marks, want)
	}

	// The same text behind a wildcard and an exclusion, and as plain text.
	if !search.Compile("0,1*"+text[4:]+"*!x", columns).Matches(row(text)) {
		t.Error("the value did not match itself behind a wildcard")
	}
	if !search.CompileLiteral(text, search.Equals, columns).Matches(row(text)) {
		t.Error("the value does not equal itself as plain text")
	}
	if search.CompileLiteral(text, search.Equals, columns).Matches(row(other)) {
		t.Error("a value with another last character equals the text")
	}

	// A few seconds would already mean work that grows faster than the texts; this takes well under one.
	if elapsed := time.Since(started); elapsed > 20*time.Second {
		t.Errorf("took %v", elapsed)
	}
}

func TestMatchesStrings(t *testing.T) {
	query := search.Compile("dhl & prio:8", []search.Column{{Key: "name"}, {Key: "prio"}})
	if !query.MatchesStrings([]string{"DHL Express", "8"}) {
		t.Error("the row did not match")
	}
	if query.MatchesStrings([]string{"DHL Express", "7"}) {
		t.Error("a row with another prio matched")
	}
	if query.MatchesStrings(nil) {
		t.Error("a row without values matched")
	}
}

func TestColumnWeight(t *testing.T) {
	values := row("dhl", "dhl", "dhl")
	score := func(columns ...search.Column) search.Score {
		scored, matched := search.Compile("dhl", columns).Score(values)
		if !matched {
			t.Fatal("the row did not match")
		}
		return scored
	}

	if got := score(search.Column{Key: "a"}); got != (search.Score{Column: 0, Similarity: 1}) {
		t.Errorf("without a weight: %+v, want similarity 1", got)
	}
	if got := score(search.Column{Key: "a", Weight: search.Weight(0.5)}); got != (search.Score{Column: 0, Similarity: 0.5}) {
		t.Errorf("weight 0.5: %+v, want similarity 0.5", got)
	}
	// A weight of 0 is a weight, not "no weight": the first matching column still wins, with similarity 0.
	if got := score(search.Column{Key: "a", Weight: search.Weight(0)}, search.Column{Key: "b"}); got != (search.Score{Column: 0, Similarity: 0}) {
		t.Errorf("weight 0: %+v, want column 0 with similarity 0", got)
	}
}

func TestRankPutsTheBestFirstAndTiesInTheRowsOrder(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	rows := [][]*string{row("Oslo terminal"), row("Oslo"), row("Bergen"), row("Oslo")}
	ranked := search.Compile("oslo", columns).Rank(rows)
	order := []int{}
	for _, found := range ranked {
		order = append(order, found.Row)
	}
	if !reflect.DeepEqual(order, []int{1, 3, 0}) {
		t.Fatalf("rows ranked %v, want [1 3 0]", order)
	}
	if ranked[0] != (search.Ranked{Row: 1, Column: 0, Similarity: 1}) || ranked[2].Similarity >= 1 {
		t.Errorf("scores: %+v", ranked)
	}
	if blank := search.Compile("", columns).Rank(rows); len(blank) != 0 {
		t.Errorf("a blank query ranked %+v, want nothing", blank)
	}
}

func TestEmptyQueryMatchesEverything(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	for _, blank := range []string{"", "   ", " | ", "\t|\n|"} {
		query := search.Compile(blank, columns)
		for _, values := range [][]*string{row("DHL"), row(""), {nil}, {}, nil} {
			if !query.Matches(values) {
				t.Errorf("%q did not match %d value(s)", blank, len(values))
			}
		}
		if !query.MatchesStrings(nil) {
			t.Errorf("%q did not match a row of no strings", blank)
		}
		if _, matched := query.Score(row("DHL")); matched {
			t.Errorf("%q, a blank query, ranked a row", blank)
		}
		if query.Highlight(nil) != nil {
			t.Errorf("%q marks something", blank)
		}
		if parts := search.SplitQuery(blank); len(parts) != 0 {
			t.Errorf("%q has the parts %q", blank, parts)
		}
	}

	// Not blank, but without terms: it matches everything too, and ranks every row as a match of the first column.
	query := search.Compile("^", columns)
	if !query.Matches(row("DHL")) {
		t.Error("^ did not match")
	}
	scored, matched := query.Score(row("DHL"))
	if want := (search.Score{Column: 0, Similarity: 1}); !matched || scored != want {
		t.Errorf("^ scores %+v, %v; want %+v, true", scored, matched, want)
	}
	if _, matched := search.Compile("^", nil).Score(row("DHL")); matched {
		t.Error("^ ranked a row without columns")
	}
}

func TestInvalidUTF8IsOneUnitPerByte(t *testing.T) {
	cases := []struct {
		name  string
		bytes string
		units int
	}{
		{"a byte that is never valid", "\xff", 1},
		{"a lone continuation byte", "\x80", 1},
		{"an overlong form", "\xc0\x80", 2},
		{"an overlong form of three bytes", "\xe0\x80\x80", 3},
		{"a surrogate", "\xed\xa0\x80", 3},
		{"above U+10FFFF", "\xf4\x90\x80\x80", 4},
		{"a truncated sequence", "\xe2\x82", 2},
		{"a truncated sequence of four bytes", "\xf0\x9f\x9a", 3},
		{"a well-formed U+FFFD", "\xef\xbf\xbd", 1},
	}
	for _, check := range cases {
		// A value of n invalid bytes is n units U+FFFD: it equals that many U+FFFD and no other number of them.
		for units := 1; units <= 5; units++ {
			replacements := strings.Repeat("\uFFFD", units)
			got := search.CompileLiteral(replacements, search.Equals, nil).Matches(row(check.bytes))
			if want := units == check.units; got != want {
				t.Errorf("%s (% x) equals %d U+FFFD: %v, want %v", check.name, check.bytes, units, got, want)
			}
		}
	}
}

func TestMarksAreByteOffsets(t *testing.T) {
	marksOf := func(highlight *search.Highlight, text string) []search.Mark {
		t.Helper()
		if highlight == nil {
			t.Fatalf("nothing to mark in %q", text)
		}
		return highlight.Marks(text)
	}

	// Two invalid bytes, then "dhl", then a truncated sequence between spaces.
	text := "\xff\xfedhl \xe2\x82 oslo"
	want := []search.Mark{{Start: 2, End: 5}, {Start: 5, End: 9, Wildcard: true}, {Start: 9, End: 13}}
	if got := marksOf(search.Compile("dhl*oslo", nil).Highlight(nil), text); !reflect.DeepEqual(got, want) {
		t.Errorf("marks %+v, want %+v", got, want)
	}

	// An invalid byte in the query is U+FFFD, which finds any invalid byte and U+FFFD itself.
	invalid := search.LiteralHighlight("a\xffb")
	for text, want := range map[string]search.Mark{
		"xa\xffb":     {Start: 1, End: 4},
		"xa\xfeb":     {Start: 1, End: 4},
		"xa\uFFFDb":   {Start: 1, End: 6},
		"\xc3a\xc3b ": {Start: 1, End: 4},
	} {
		if got := marksOf(invalid, text); !reflect.DeepEqual(got, []search.Mark{want}) {
			t.Errorf("marks of %q: %+v, want %+v", text, got, want)
		}
	}

	// Units of several bytes, and a letter composed with its combining mark: "o" + U+0308 is the one unit "ö".
	text = "🚚 Go\u0308teborg"
	want = []search.Mark{{Start: 5, End: 15}}
	if got := marksOf(search.LiteralHighlight("goteborg"), text); !reflect.DeepEqual(got, want) {
		t.Errorf("marks %+v, want %+v", got, want)
	}

	// A comparison that holds marks the value without the whitespace around it.
	columns := []search.Column{{Key: "prio"}}
	key := "prio"
	want = []search.Mark{{Start: 2, End: 4}}
	if got := marksOf(search.Compile("prio > 5", columns).Highlight(&key), "\u00A018 "); !reflect.DeepEqual(got, want) {
		t.Errorf("marks %+v, want %+v", got, want)
	}
}

func TestNothingToMark(t *testing.T) {
	columns := []search.Column{{Key: "name"}, {Key: "hidden", NamedOnly: true}}
	hidden := "hidden"
	other := "other"
	for name, highlight := range map[string]*search.Highlight{
		"an excluded term":               search.Compile("!dhl", columns).Highlight(nil),
		"one character":                  search.Compile("d", columns).Highlight(nil),
		"a namedOnly column":             search.Compile("dhl", columns).Highlight(&hidden),
		"one character as plain text":    search.LiteralHighlight("d"),
		"a column term in another place": search.Compile(`\name:dhl`, columns).Highlight(nil),
	} {
		if highlight != nil {
			t.Errorf("%s marks something", name)
		}
		if marks := highlight.Marks("dhl"); marks != nil {
			t.Errorf("%s: a nil Highlight marks %+v", name, marks)
		}
	}
	// A key that is no column is no column: the query marks as it does in any text.
	if search.Compile("dhl", columns).Highlight(&other) == nil {
		t.Error("nothing to mark for an unknown column key")
	}
}

func TestSplitQueryKeepsBytes(t *testing.T) {
	got := search.SplitQuery(" a\xff | b& c |\u00A0| \\|x ")
	if want := []string{"a\xff", "b& c", "\\", "x"}; !reflect.DeepEqual(got, want) {
		t.Errorf("parts %q, want %q", got, want)
	}
}

func TestCompareText(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"item 9", "item 10", -1},
		{"Zorn", "åre", -1},
		{"ARE", "are", 0},
		{"é", "e", 0},
		{"a", "ab", -1},
		{"1", "a", -1},
		{"-", "1", -1},
		{"\xff", "\uFFFD", 0},
	}
	for _, check := range cases {
		if got := search.CompareText(check.a, check.b); got != check.want {
			t.Errorf("CompareText(%q, %q) = %d, want %d", check.a, check.b, got, check.want)
		}
		if got := search.CompareText(check.b, check.a); got != -check.want {
			t.Errorf("CompareText(%q, %q) = %d, want %d", check.b, check.a, got, -check.want)
		}
	}
}

func TestQueryIsSafeForConcurrentUse(t *testing.T) {
	columns := []search.Column{{Key: "name", Name: "Namn"}, {Key: "prio", Weight: search.Weight(0.5)}}
	query := search.Compile("dhl*oslo & prio:8 | post nord | prio > 10", columns)
	key := "name"
	highlight := query.Highlight(&key)
	rows := [][]*string{
		row("DHL Express Oslo", "8"),
		row("DHL Göteborg", "18"),
		row("PostNord Oslo", "3"),
		row("Bring", "1"),
		{nil, nil},
	}

	type answer struct {
		matches bool
		score   search.Score
		scored  bool
		marks   []search.Mark
	}
	answerOf := func(values []*string) answer {
		found := answer{matches: query.Matches(values)}
		found.score, found.scored = query.Score(values)
		if values[0] != nil {
			found.marks = highlight.Marks(*values[0])
		}
		return found
	}
	want := make([]answer, len(rows))
	for index, values := range rows {
		want[index] = answerOf(values)
	}
	if !want[0].matches || want[3].matches || len(want[0].marks) != 3 {
		t.Fatalf("the rows do not answer as this test assumes: %+v", want)
	}

	var group sync.WaitGroup
	for worker := 0; worker < 8; worker++ {
		group.Add(1)
		go func() {
			defer group.Done()
			for round := 0; round < 200; round++ {
				for index, values := range rows {
					if got := answerOf(values); !reflect.DeepEqual(got, want[index]) {
						t.Errorf("row %d: %+v, want %+v", index, got, want[index])
						return
					}
				}
			}
		}()
	}
	group.Wait()
}

func ExampleCompile() {
	columns := []search.Column{{Key: "name", Name: "Namn"}, {Key: "prio", Name: "Prioritet"}}
	rows := [][]string{
		{"DHL Express Oslo", "8"},
		{"DHL Göteborg", "3"},
		{"PostNord Oslo", "8"},
	}
	for _, text := range []string{"goteborg", "dhl & prio:8", "dhl*!oslo | post nord", "prio < 5"} {
		query := search.Compile(text, columns)
		for _, values := range rows {
			if query.MatchesStrings(values) {
				fmt.Printf("%s: %s\n", text, values[0])
			}
		}
	}
	// Output:
	// goteborg: DHL Göteborg
	// dhl & prio:8: DHL Express Oslo
	// dhl*!oslo | post nord: DHL Göteborg
	// dhl*!oslo | post nord: PostNord Oslo
	// prio < 5: DHL Göteborg
}

func ExampleCompileLiteral() {
	query := search.CompileLiteral("50%", search.StartsWith, nil)
	fmt.Println(query.MatchesStrings([]string{"50% off"}))
	fmt.Println(query.MatchesStrings([]string{"up to 50%"}))
	// Output:
	// true
	// false
}

func ExampleQuery_Matches() {
	columns := []search.Column{{Key: "name"}, {Key: "note"}}
	query := search.Compile("note:fragile", columns)

	name := "DHL Express"
	note := "Fragile, this side up"
	fmt.Println(query.Matches([]*string{&name, &note}))
	// nil is a missing value: it matches no text.
	fmt.Println(query.Matches([]*string{&name, nil}))
	// Output:
	// true
	// false
}

func ExampleQuery_Score() {
	columns := []search.Column{{Key: "name"}, {Key: "note", Weight: search.Weight(0.5)}}
	query := search.Compile("dhl", columns)

	type ranked struct {
		name  string
		score search.Score
	}
	var results []ranked
	for _, values := range [][]string{
		{"Via DHL", ""},
		{"Bring", "was DHL"},
		{"DHL", ""},
		{"PostNord", ""},
		{"DHL Express", ""},
	} {
		if scored, matched := query.Score([]*string{&values[0], &values[1]}); matched {
			results = append(results, ranked{values[0], scored})
		}
	}
	sort.SliceStable(results, func(a int, b int) bool {
		return results[a].score.Similarity > results[b].score.Similarity
	})
	for _, result := range results {
		fmt.Printf("%.2f in %s: %s\n", result.score.Similarity, columns[result.score.Column].Key, result.name)
	}
	// Output:
	// 1.00 in name: DHL
	// 0.93 in name: DHL Express
	// 0.89 in name: Via DHL
	// 0.44 in note: Bring
}

func ExampleQuery_Highlight() {
	columns := []search.Column{{Key: "name"}, {Key: "prio"}}
	query := search.Compile("dhl*oslo | prio:8", columns)

	show := func(key string, text string) {
		at := 0
		for _, mark := range query.Highlight(&key).Marks(text) {
			brackets := "[%s]"
			if mark.Wildcard {
				brackets = "(%s)"
			}
			fmt.Print(text[at:mark.Start])
			fmt.Printf(brackets, text[mark.Start:mark.End])
			at = mark.End
		}
		fmt.Println(text[at:])
	}
	show("name", "To DHL Express Oslo")
	show("prio", "18")
	// Output:
	// To [DHL]( Express )[Oslo]
	// 1[8]
}

func ExampleLiteralHighlight() {
	text := "Göteborg (goteborg*)"
	for _, mark := range search.LiteralHighlight("goteborg*").Marks(text) {
		fmt.Printf("%d-%d %s\n", mark.Start, mark.End, text[mark.Start:mark.End])
	}
	// Output:
	// 11-20 goteborg*
}

func ExampleSplitQuery() {
	fmt.Printf("%q\n", search.SplitQuery(" dhl & oslo | post nord || "))
	// Output:
	// ["dhl & oslo" "post nord"]
}

func ExampleCompareText() {
	names := []string{"item 10", "Åre", "apa", "Zorn", "item 9"}
	sort.Slice(names, func(a int, b int) bool {
		return search.CompareText(names[a], names[b]) < 0
	})
	fmt.Println(names)
	// Output:
	// [apa item 9 item 10 Zorn Åre]
}

func TestDirectMatchOutranksLooseOne(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	similarity := func(query *search.Query, value string) float64 {
		t.Helper()
		scored, matched := query.Score(row(value))
		if !matched {
			t.Fatalf("%q did not match", value)
		}
		return scored.Similarity
	}
	cases := []struct {
		query  string
		direct string
		loose  string
	}{
		{"goteborg", "Goteborg", "Göteborg"},
		{"post nord", "Post Nord", "PostNord"},
		{"orderVikt", "ordervikt", "Order vikt"},
		{"^goteborg", "Goteborg", "Göteborg"},
		{"dhl*oslo", "dhl oslo", "dhl öslo"},
	}
	for _, check := range cases {
		byDefault := search.Compile(check.query, columns)
		direct := similarity(byDefault, check.direct)
		loose := similarity(byDefault, check.loose)
		if loose >= direct {
			t.Errorf("%q: the loose match %q ranks %v, the direct match %q %v", check.query, check.loose, loose, check.direct, direct)
		}

		// The loose weight is all that tells the two apart here: with 1 they rank the same, with 0 the loose one is 0.
		same := search.CompileWith(check.query, columns, search.Options{LooseWeight: search.Weight(1)})
		if got := similarity(same, check.loose); got != direct {
			t.Errorf("%q with loose weight 1: %q ranks %v, want %v", check.query, check.loose, got, direct)
		}
		if got := similarity(same, check.direct); got != direct {
			t.Errorf("%q with loose weight 1: %q ranks %v, want %v", check.query, check.direct, got, direct)
		}
		none := search.CompileWith(check.query, columns, search.Options{LooseWeight: search.Weight(0)})
		if got := similarity(none, check.loose); got != 0 {
			t.Errorf("%q with loose weight 0: %q ranks %v, want 0", check.query, check.loose, got)
		}
		if got := similarity(none, check.direct); got != direct {
			t.Errorf("%q with loose weight 0: %q ranks %v, want %v", check.query, check.direct, got, direct)
		}
	}
}

func TestLooseWeightDefaults(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	value := row("Göteborg")
	want := search.Score{Column: 0, Similarity: 0.9}
	for name, query := range map[string]*search.Query{
		"Compile":                         search.Compile("goteborg", columns),
		"CompileWith, no options":         search.CompileWith("goteborg", columns, search.Options{}),
		"CompileLiteral":                  search.CompileLiteral("goteborg", search.Contains, columns),
		"CompileLiteralWith, no options":  search.CompileLiteralWith("goteborg", search.Contains, columns, search.Options{}),
		"CompileLiteralWith, weight 0.9":  search.CompileLiteralWith("goteborg", search.Contains, columns, search.Options{LooseWeight: search.Weight(0.9)}),
		"the column's weight comes after": search.Compile("goteborg", []search.Column{{Key: "name", Weight: search.Weight(1)}}),
	} {
		if scored, matched := query.Score(value); !matched || scored != want {
			t.Errorf("%s: %+v, %v; want %+v, true", name, scored, matched, want)
		}
	}
	// A comparison and a NotEquals search know no direct match: the loose weight leaves them alone.
	none := search.Options{LooseWeight: search.Weight(0)}
	if scored, _ := search.CompileWith("name > a", columns, none).Score(value); scored.Similarity != 1 {
		t.Errorf("a comparison ranks %v, want 1", scored.Similarity)
	}
	if scored, _ := search.CompileLiteralWith("x", search.NotEquals, columns, none).Score(value); scored.Similarity != 0.125 {
		t.Errorf("notEquals ranks %v, want 0.125", scored.Similarity)
	}
}

func TestValueWithoutRequiredTextIsSkippedSafely(t *testing.T) {
	// What a query requires of a value is looked for in the value's bytes: in either case, and next to any bytes.
	cases := []struct {
		query string
		value string
		want  bool
	}{
		{"dhl", "DHL", true},
		{"DHL", "dhl", true},
		{"dhl", "\xffDhL\xff", true},
		{"dhl", "åDHLå", true},
		{"dhl", "dh l", false},
		{"dhl", "", false},
		{"dhl", "dh", false},
		{"post nord", "POSTNORD", true},
		{"a-1", "A-1", true},
		{"a-1", "a_1", false},
		{"dhl*oslo", "OSLO DHL", false},
		{"dhl*oslo", "DHL OSLO", true},
	}
	for _, check := range cases {
		query := search.Compile(check.query, nil)
		if got := query.MatchesStrings([]string{check.value}); got != check.want {
			t.Errorf("%q matches %q: %v, want %v", check.query, check.value, got, check.want)
		}
		if got := query.Highlight(nil).Marks(check.value) != nil; got != check.want {
			t.Errorf("%q marks %q: %v, want %v", check.query, check.value, got, check.want)
		}
	}
	// A NotEquals search matches the values without the text, so it requires nothing of them.
	if !search.CompileLiteral("dhl", search.NotEquals, nil).MatchesStrings([]string{"ups"}) {
		t.Error("ups is not dhl, but notEquals did not match it")
	}
}

func TestNestedWildcardsAreNotSlow(t *testing.T) {
	value := strings.Repeat("a", 2000)
	started := time.Now()
	if search.Compile("a*a*a*a*a*a*a*b", nil).MatchesStrings([]string{value + "c"}) {
		t.Error("a value without b matched")
	}
	if !search.Compile("a*a*a*a*a*a*a*b", nil).MatchesStrings([]string{value + "b"}) {
		t.Error("the value did not match")
	}
	if !search.Compile("a  * a", nil).MatchesStrings([]string{"a" + strings.Repeat(" ", 20000) + "a"}) {
		t.Error("the value with a long run of spaces did not match")
	}
	search.Compile("a"+strings.Repeat(" ", 200000)+"b", nil)
	if elapsed := time.Since(started); elapsed > 20*time.Second {
		t.Errorf("took %v", elapsed)
	}
}

func TestTypos(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	rows := [][]*string{row("Lund"), row("i Skellefteå")}
	query := search.Compile("skelelf", columns)
	if query.FindsTypos() || query.Matches(rows[1]) {
		t.Error("one row should be matched as written")
	}
	if ranked := query.Rank(rows); len(ranked) != 1 || ranked[0].Row != 1 {
		t.Errorf("a list without a match should be searched with typos: %v", ranked)
	}
	used := query.ForRows(rows)
	if !used.FindsTypos() || used.WithTypos() != nil || !used.MatchesStrings([]string{"Skellefteå"}) {
		t.Error("ForRows should give the query that finds them")
	}
	if query.ForRows([][]*string{row("skelelf")}) != query {
		t.Error("ForRows should give the query itself when a row matches")
	}
	if hits := used.Explain(rows[1]); !reflect.DeepEqual(hits, []search.Hit{{Term: 0, Column: 0, Match: search.Typo, Typos: 1}}) {
		t.Errorf("explained as %v", hits)
	}
	name := "name"
	if marks := used.Highlight(&name).Marks(*rows[1][0]); !reflect.DeepEqual(marks, []search.Mark{{Start: 2, End: 9}}) {
		t.Errorf("marked as %v", marks)
	}
	if ranked := search.CompileWith("skelelf", columns, search.Options{Typos: search.TyposOff}).Rank(rows); len(ranked) != 0 {
		t.Errorf("found %v with typos off", ranked)
	}
	if !search.CompileWith("skelelf", columns, search.Options{Typos: search.TyposAlways}).Matches(rows[1]) {
		t.Error("not found with typos always")
	}
	defer func() {
		if recover() == nil {
			t.Error("Typos that is none should panic")
		}
	}()
	search.CompileWith("a", columns, search.Options{Typos: 3})
}

func TestDescribe(t *testing.T) {
	query := "å & cty:oslo | !name:x"
	terms := search.Compile(query, []search.Column{{Key: "name"}, {Key: "city"}}).Describe()
	if len(terms) != 3 || query[terms[1].Start:terms[1].End] != "cty:oslo" || !terms[1].UnknownColumn || len(terms[1].NamedColumns) != 0 {
		t.Fatalf("described as %v", terms)
	}
	expected := search.TermDescription{Part: 1, Start: terms[2].Start, End: len(query), Kind: search.Exclude, Columns: []int{0, 1}, NamedColumns: []int{0}}
	if !reflect.DeepEqual(terms[2], expected) {
		t.Errorf("described as %v, not %v", terms[2], expected)
	}
}

func ExampleCompileWith() {
	columns := []search.Column{{Key: "city"}}
	rows := [][]string{{"Goteborg"}, {"Göteborg"}}

	// By default, a match found only through an optional accent ranks at 0.9 of a match of what was written.
	byDefault := search.Compile("goteborg", columns)
	// With a loose weight of 1 the two rank alike.
	alike := search.CompileWith("goteborg", columns, search.Options{LooseWeight: search.Weight(1)})

	for _, values := range rows {
		first, _ := byDefault.Score([]*string{&values[0]})
		second, _ := alike.Score([]*string{&values[0]})
		fmt.Printf("%s: %.2f by default, %.2f with loose weight 1\n", values[0], first.Similarity, second.Similarity)
	}
	// Output:
	// Goteborg: 1.00 by default, 1.00 with loose weight 1
	// Göteborg: 0.90 by default, 1.00 with loose weight 1
}

func TestSeparators(t *testing.T) {
	columns := []search.Column{{Key: "name"}}
	rows := [][]*string{row("X-wing Squadron"), row("X_Wing_Squadron"), row("TIE Fighter")}
	ignore := search.Options{Separators: search.SeparatorsIgnore}
	// The default is literal: a hyphen is a character.
	if got := matching(search.Compile("xwing", columns), rows); len(got) != 0 {
		t.Errorf("literal xwing: %v, want none", got)
	}
	if got := matching(search.CompileWith("xwing", columns, search.Options{Separators: search.SeparatorsLiteral}), rows); len(got) != 0 {
		t.Errorf("explicit literal xwing: %v, want none", got)
	}
	if got := matching(search.CompileWith("xwing", columns, ignore), rows); !reflect.DeepEqual(got, []int{0, 1}) {
		t.Errorf("ignore xwing: %v, want [0 1]", got)
	}
	for _, query := range []string{"x wing", "x-wing", "x_wing", "tiefighter"} {
		if got := matching(search.CompileWith(query, columns, ignore), rows); len(got) == 0 {
			t.Errorf("ignore %q found nothing", query)
		}
	}
	if got := matching(search.CompileLiteralWith("xwing", search.Contains, columns, ignore), rows); !reflect.DeepEqual(got, []int{0, 1}) {
		t.Errorf("CompileLiteralWith ignore xwing: %v, want [0 1]", got)
	}
	// A direct match (as written) outranks a loose one.
	query := search.CompileWith("x-wing", columns, ignore)
	direct, _ := query.Score(rows[0])
	loose, _ := search.CompileWith("xwing", columns, ignore).Score(rows[0])
	if !(direct.Similarity > loose.Similarity) {
		t.Errorf("direct %v should outrank loose %v", direct.Similarity, loose.Similarity)
	}
	// Typos still fall back, over the separators.
	ranked := search.CompileWith("star destroer", []search.Column{{Key: "name"}}, ignore).Rank([][]*string{row("Star_Destroyer")})
	if len(ranked) != 1 {
		t.Errorf("typo fallback with separators ignored found %d rows, want 1", len(ranked))
	}
	defer func() {
		if recover() == nil {
			t.Error("Separators that is none should panic")
		}
	}()
	search.CompileWith("a", columns, search.Options{Separators: 2})
}

func TestSyntaxTipsAreInKnownGroups(t *testing.T) {
	if len(search.SyntaxTips) < 15 {
		t.Fatalf("only %d tips", len(search.SyntaxTips))
	}
	for _, tip := range search.SyntaxTips {
		found := false
		for _, group := range search.SyntaxGroups {
			found = found || group.ID == tip.Group
		}
		if !found || tip.Example == "" || tip.Meaning == "" {
			t.Errorf("tip %s is not well formed", tip.ID)
		}
	}
}
