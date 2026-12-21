// What is particular to the C++ API: ownership and moves, optionals, the lifetimes of views, the kinds of values
// a row may be given as. What the search answers is the shared suite's business (runner.cpp).
#include <array>
#include <iostream>
#include <memory>
#include <optional>
#include <string>
#include <string_view>
#include <type_traits>
#include <utility>
#include <vector>

#include "jnsl/search.hpp"

namespace search = jnsl::search;

static_assert(!std::is_copy_constructible_v<search::Query> && !std::is_copy_assignable_v<search::Query>);
static_assert(std::is_nothrow_move_constructible_v<search::Query> && std::is_nothrow_move_assignable_v<search::Query>);
static_assert(!std::is_copy_constructible_v<search::Highlight> && !std::is_copy_assignable_v<search::Highlight>);
static_assert(std::is_nothrow_move_constructible_v<search::Highlight> && std::is_nothrow_move_assignable_v<search::Highlight>);
static_assert(std::is_nothrow_default_constructible_v<search::Highlight>);

namespace {

int checks = 0;
int failures = 0;

void check(bool passed, const char *what, int line) {
  checks++;
  if (!passed) {
    failures++;
    std::cerr << "FAIL line " << line << ": " << what << "\n";
  }
}

#define CHECK(condition) check((condition), #condition, __LINE__)

bool isMark(const search::Mark &mark, std::size_t start, std::size_t end, bool wildcard) {
  return mark.start == start && mark.end == end && mark.wildcard == wildcard;
}

std::vector<search::Column> columns() {
  return {
    {"name", "Namn"},
    {"city", "Ort", false, 0.5},
    {"created", "Skapad"},
    {"hidden", std::nullopt, true},
  };
}

void testExamples() {
  // spec/search.md, section 1.
  CHECK(search::Query("goteborg").matches({"G\xc3\xb6teborg"}));
  CHECK(search::Query("post nord").matches({"PostNord"}));
  CHECK(search::Query("dhl|ups").matches({"UPS"}));
  CHECK(!search::Query("dhl|ups").matches({"Bring"}));
  CHECK(search::Query("dhl & oslo").matches({"DHL", "Oslo"}));
  CHECK(!search::Query("dhl & oslo").matches({"DHL", "Bergen"}));
  CHECK(search::Query("dhl*oslo").matches({"DHL to Oslo"}));
  CHECK(!search::Query("dhl*!oslo").matches({"DHL to Oslo"}));
  CHECK(search::Query("!oslo").matches({"DHL", "Bergen"}));
  CHECK(search::Query("^dhl$").matches({"dhl"}));
  CHECK(!search::Query("^dhl$").matches({"dhl 2"}));
  CHECK(search::Query("a\\*b").matches({"a*b"}));

  const search::Query byColumn("city:oslo", columns());
  CHECK(byColumn.matches({"DHL", "Oslo", "2026-12-01", "x"}));
  CHECK(!byColumn.matches({"Oslo", "Bergen", "2026-12-01", "x"}));
  const search::Query comparing("created < 2026-12-05", columns());
  CHECK(comparing.matches({"DHL", "Oslo", "2026-12-04 23:59", "x"}));
  CHECK(!comparing.matches({"DHL", "Oslo", "2026-12-05 08:00", "x"}));
  const search::Query hidden("hidden:x", columns());
  CHECK(hidden.matches({"DHL", "Oslo", "2026-12-01", "x"}));
  CHECK(!search::Query("x", columns()).matches({"DHL", "Oslo", "2026-12-01", "x"}));
}

void testOwnership() {
  // A query keeps nothing of the strings and columns it was compiled from.
  auto text = std::make_unique<std::string>("city:oslo");
  auto described = std::make_unique<std::vector<search::Column>>(columns());
  search::Query query(*text, *described);
  text.reset();
  described.reset();
  CHECK(query.matches({"DHL", "Oslo"}));

  // Moving hands the query over.
  search::Query moved(std::move(query));
  CHECK(moved.matches({"DHL", "Oslo"}));
  search::Query assigned("bring");
  CHECK(!assigned.matches({"DHL", "Oslo"}));
  assigned = std::move(moved);
  CHECK(assigned.matches({"DHL", "Oslo"}));
  query = search::Query("bergen");
  CHECK(query.matches({"Bergen"}));

  std::vector<search::Query> queries;
  queries.push_back(search::Query("dhl"));
  queries.push_back(search::Query::literal("d*l", search::SearchType::contains));
  CHECK(queries[0].matches({"DHL"}) && !queries[1].matches({"DHL"}) && queries[1].matches({"d*l"}));

  // A highlight does not need the query it came from.
  search::Highlight highlight;
  CHECK(!highlight);
  CHECK(highlight.marks("DHL to Oslo").empty());
  {
    const search::Query marking("dhl*oslo");
    highlight = marking.highlight();
  }
  CHECK(static_cast<bool>(highlight));
  const std::vector<search::Mark> marks = highlight.marks("DHL to Oslo");
  CHECK(marks.size() == 3);
  CHECK(marks.size() == 3 && isMark(marks[0], 0, 3, false) && isMark(marks[1], 3, 7, true) && isMark(marks[2], 7, 11, false));

  search::Highlight movedHighlight(std::move(highlight));
  CHECK(movedHighlight.marks("DHL to Oslo").size() == 3);
  search::Highlight assignedHighlight;
  assignedHighlight = std::move(movedHighlight);
  CHECK(assignedHighlight.marks("DHL to Oslo").size() == 3);
  assignedHighlight = search::Highlight();
  CHECK(!assignedHighlight);
}

void testValues() {
  const search::Query anyText("*");
  const search::Query noDhl("!dhl");

  // No value is a missing one; an empty text is a value, also as a string_view without data.
  CHECK(!anyText.matches({std::nullopt}));
  CHECK(anyText.matches({""}));
  CHECK(anyText.matches({std::string_view()}));
  CHECK(anyText.matches({search::Value(std::string_view())}));
  CHECK(!anyText.matches(std::vector<search::Value>{}));
  CHECK(noDhl.matches({std::nullopt, std::nullopt}));
  CHECK(!noDhl.matches({std::nullopt, "DHL"}));

  // A row may be anything to iterate over, of texts or of optional texts.
  const search::Query dhl("dhl");
  const std::vector<search::Value> views = {std::nullopt, "DHL"};
  const std::vector<std::string> strings = {"Bring", "DHL"};
  const std::vector<std::optional<std::string>> optionalStrings = {std::nullopt, std::string("DHL")};
  const std::array<const char *, 2> literals = {"Bring", "DHL"};
  const std::string_view viewArray[] = {"Bring", "DHL"};
  CHECK(dhl.matches(views));
  CHECK(dhl.matches(strings));
  CHECK(dhl.matches(optionalStrings));
  CHECK(dhl.matches(literals));
  CHECK(dhl.matches(viewArray));
  CHECK(!dhl.matches(std::vector<std::string>{"Bring", "UPS"}));

  // Text is bytes with a length: a NUL is a character, and what follows a view is not read.
  using namespace std::string_view_literals;
  const std::string buffer = "dhlups";
  CHECK(search::Query(std::string_view(buffer).substr(0, 3)).matches({std::string_view(buffer).substr(0, 3)}));
  CHECK(!search::Query(std::string_view(buffer).substr(0, 3)).matches({std::string_view(buffer).substr(3)}));
  CHECK(search::Query("a\0b"sv).matches({"xa\0by"sv}));
  CHECK(!search::Query("a\0b"sv).matches({"xaby"sv}));

  // A row longer than the values kept on the stack: every value is still read, in its place.
  std::vector<search::Column> wideColumns;
  for (int index = 0; index < 40; index++) {
    wideColumns.push_back(search::Column{"c" + std::to_string(index)});
  }
  const search::Query wideDhl("dhl", wideColumns);
  std::vector<std::string> wide(40, "Bring");
  CHECK(!wideDhl.matches(wide));
  wide[31] = "DHL";
  CHECK(wideDhl.matches(wide));
  CHECK(wideDhl.score(wide).has_value() && wideDhl.score(wide)->column == 31);
  wide[31] = "Bring";
  wide[39] = "DHL";
  CHECK(wideDhl.matches(wide));
  CHECK(wideDhl.score(wide).has_value() && wideDhl.score(wide)->column == 39);
}

void testRank() {
  const std::vector<search::Column> name = {search::Column{"name"}};
  const std::vector<std::vector<std::string>> rows = {{"Oslo terminal"}, {"Oslo"}, {"Bergen"}, {"Oslo"}};
  const std::vector<search::Ranked> ranked = search::Query("oslo", name).rank(rows);
  CHECK(ranked.size() == 3 && ranked[0].row == 1 && ranked[1].row == 3 && ranked[2].row == 0);
  CHECK(ranked[0].column == 0 && ranked[0].similarity == 1.0 && ranked[2].similarity < 1.0);
  const std::vector<std::vector<search::Value>> withMissing = {{std::nullopt}, {"oslo"}};
  CHECK(search::Query("oslo", name).rank(withMissing).size() == 1);
  CHECK(search::Query("", name).rank(rows).empty());
}

void testScores() {
  const std::vector<std::string> row = {"DHL Express", "Oslo", "2026-12-01", "x"};
  const std::optional<search::Score> oslo = search::Query("oslo", columns()).score(row);
  CHECK(oslo.has_value() && oslo->column == 1 && oslo->similarity == 0.5);
  const std::optional<search::Score> dhl = search::Query("dhl", columns()).score(row);
  CHECK(dhl.has_value() && dhl->column == 0 && dhl->similarity == 0.9 + (3.0 / 11.0) * 0.1);
  CHECK(!search::Query("bring", columns()).score(row).has_value());
  CHECK(!search::Query("", columns()).score(row).has_value());
  CHECK(!search::Query("dhl").score(row).has_value());

  const std::optional<search::Score> listed = search::Query("!bring", columns()).score({"DHL", std::nullopt});
  CHECK(listed.has_value() && listed->column == 0 && listed->similarity == 1.0);
  const std::optional<search::Score> missing = search::Query("created < 2026", columns()).score({"DHL", "Oslo", std::nullopt});
  CHECK(missing.has_value() && missing->column == 2 && missing->similarity == 1.0);

  // A match of exactly what was written, whatever its case, ranks in full; one found through an accent or spacing
  // is multiplied by the loose weight, an option of compiling that is 0.9 unless given.
  const std::vector<search::Column> one = {{"name"}};
  CHECK(search::Options().looseWeight == 0.9);
  CHECK(search::Query("goteborg", one).score({"Goteborg"})->similarity == 1.0);
  CHECK(search::Query("goteborg", one).score({"G\xc3\xb6teborg"})->similarity == (0.9 + 1.0 * 0.1) * 0.9);
  CHECK(search::Query("goteborg", one, search::Options()).score({"G\xc3\xb6teborg"})->similarity == (0.9 + 1.0 * 0.1) * 0.9);
  CHECK(search::Query("goteborg", one, search::Options{1.0}).score({"G\xc3\xb6teborg"})->similarity == 0.9 + 1.0 * 0.1);
  CHECK(search::Query("goteborg", one, search::Options{0.5}).score({"G\xc3\xb6teborg"})->similarity == (0.9 + 1.0 * 0.1) * 0.5);
  CHECK(search::Query("goteborg", one, search::Options{0.5}).score({"Goteborg"})->similarity == 1.0);
  CHECK(search::Query("goteborg", one, search::Options{0.5}).matches({"G\xc3\xb6teborg"}));
  CHECK(search::Query::literal("goteborg", search::SearchType::equals, one, search::Options{0.5}).score({"G\xc3\xb6teborg"})->similarity == 0.5);
  CHECK(search::Query::literal("goteborg", search::SearchType::equals, one).score({"G\xc3\xb6teborg"})->similarity == 0.9);

  // A row is read with its columns: fewer values are missing ones, and a row that has a score also matches.
  CHECK(search::Query("created < 2026", columns()).matches({"DHL"}));
  CHECK(search::Query("created < 2026", columns()).score({"DHL"}).has_value());
  CHECK(!search::Query("!x", columns()).matches({"DHL", "Oslo", "2026", "y", "x"}));
  CHECK(!search::Query("!x", columns()).score({"DHL", "Oslo", "2026", "y", "x"}).has_value());
}

void testHighlights() {
  const search::Query query("city:oslo", columns());

  // A column term marks in its column; the term as text marks where no column is given.
  const search::Highlight inCity = query.highlight("city");
  const search::Highlight inName = query.highlight("name");
  const search::Highlight anywhere = query.highlight();
  CHECK(inCity.marks("Oslo").size() == 1);
  CHECK(inName.marks("Oslo").empty());
  CHECK(anywhere.marks("Oslo").empty());
  CHECK(anywhere.marks("see city:oslo").size() == 1);
  CHECK(!search::Query("!dhl").highlight());
  CHECK(!search::Query("").highlight());
  CHECK(!search::Query("\\hidden:x", columns()).highlight("name"));
  CHECK(static_cast<bool>(search::Query("\\hidden:x", columns()).highlight("hidden")));

  // No key is no column; an empty key is the column with that key, also as a string_view without data.
  const std::vector<search::Column> unnamed = {{"", std::nullopt, true}};
  const search::Query dhl("dhl", unnamed);
  CHECK(static_cast<bool>(dhl.highlight()));
  CHECK(static_cast<bool>(dhl.highlight(std::nullopt)));
  CHECK(!dhl.highlight(""));
  CHECK(!dhl.highlight(std::string_view()));
  CHECK(!dhl.highlight(std::string()));

  // Plain text, more marks than fit a first guess, and positions in bytes.
  const search::Highlight plain = search::literalHighlight("a*b");
  CHECK(plain.marks("xa*b a b").size() == 1);
  CHECK(!search::literalHighlight("a | "));
  std::string repeated;
  for (int index = 0; index < 40; index++) {
    repeated += "a*b ";
  }
  const std::vector<search::Mark> many = plain.marks(repeated);
  CHECK(many.size() == 40);
  CHECK(many.size() == 40 && isMark(many[39], 156, 159, false));
  const std::vector<search::Mark> accented = search::literalHighlight("goteborg").marks("\xff G\xc3\xb6teborg");
  CHECK(accented.size() == 1 && isMark(accented[0], 2, 11, false));
  CHECK(search::literalHighlight("dhl").marks(std::string_view()).empty());
}

void testPartsAndOrder() {
  // The parts are views into the query that was given.
  const std::string query = " dhl | ups ||x";
  const std::vector<std::string_view> parts = search::splitQuery(query);
  CHECK(parts.size() == 3);
  CHECK(parts.size() == 3 && parts[0] == "dhl" && parts[1] == "ups" && parts[2] == "x");
  CHECK(parts.size() == 3 && parts[0].data() == query.data() + 1 && parts[2].data() == query.data() + 13);
  CHECK(search::splitQuery("").empty());
  CHECK(search::splitQuery(std::string_view()).empty());
  std::string manyParts;
  for (int index = 0; index < 20; index++) {
    manyParts += "part |";
  }
  CHECK(search::splitQuery(manyParts).size() == 20);

  CHECK(search::compareText("a", "b") == -1);
  CHECK(search::compareText("b", "a") == 1);
  CHECK(search::compareText("A", "a") == 0);
  CHECK(search::compareText("item 2", "item 10") == -1);
  CHECK(search::compareText("z", "\xc3\xa5") == -1);
  CHECK(search::compareText(std::string_view(), "") == 0);
}

void testLiteralTypes() {
  const std::vector<std::string> dhl = {"DHL"};
  const std::vector<std::string> express = {"DHL Express"};
  CHECK(search::Query::literal("dhl", search::SearchType::contains).matches(express));
  CHECK(search::Query::literal("dhl", search::SearchType::equals).matches(dhl));
  CHECK(!search::Query::literal("dhl", search::SearchType::equals).matches(express));
  CHECK(search::Query::literal("dhl", search::SearchType::notEquals).matches(express));
  CHECK(!search::Query::literal("dhl", search::SearchType::notEquals).matches(dhl));
  CHECK(search::Query::literal("dhl", search::SearchType::startsWith).matches(express));
  CHECK(!search::Query::literal("dhl", search::SearchType::endsWith).matches(express));
  CHECK(search::Query::literal("express", search::SearchType::endsWith, columns()).matches(express));
  const std::optional<search::Score> scored = search::Query::literal("dhl", search::SearchType::equals, columns()).score(dhl);
  CHECK(scored.has_value() && scored->column == 0 && scored->similarity == 1.0);
}

void testTypos() {
  const std::vector<search::Column> one = {{"name"}};
  const std::vector<std::vector<std::string>> rows = {{"Lund"}, {"Skellefte\xc3\xa5"}};
  std::optional<search::Query> tolerant;
  {
    const search::Query query("skelelf", one);
    CHECK(!query.findsTypos() && !query.matches(rows[1]));
    const std::vector<search::Ranked> ranked = query.rank(rows);
    CHECK(ranked.size() == 1 && ranked[0].row == 1);
    CHECK(query.forRows(rows).findsTypos());
    CHECK(!query.forRows(std::vector<std::vector<std::string>>{{"skelelf"}}).findsTypos());
    tolerant = query.withTypos();
  }
  // It outlives the query it came from.
  CHECK(tolerant.has_value() && tolerant->findsTypos() && !tolerant->withTypos().has_value() && tolerant->matches(rows[1]));
  const std::vector<search::Hit> hits = tolerant->explain(rows[1]);
  CHECK(hits.size() == 1 && hits[0].column == 0 && hits[0].match == search::Match::typo && hits[0].typos == 1);
  const std::vector<search::Mark> marks = tolerant->highlight("name").marks(rows[1][0]);
  CHECK(marks.size() == 1 && marks[0].start == 0 && marks[0].end == 7);
  search::Options options;
  options.typos = search::Typos::off;
  CHECK(search::Query("skelelf", one, options).rank(rows).empty());
  options.typos = search::Typos::always;
  CHECK(search::Query("skelelf", one, options).matches(rows[1]));
  const std::vector<search::TermDescription> terms = search::Query("x & cty:oslo & name:y", one).describe();
  CHECK(terms.size() == 3 && terms[1].unknownColumn && terms[1].start == 4 && terms[1].end == 12 && terms[1].namedColumns.empty());
  CHECK(terms[2].namedColumns == std::vector<std::size_t>{0} && terms[2].kind == search::TermKind::filter);
}

}  // namespace

int main() {
  testExamples();
  testOwnership();
  testValues();
  testScores();
  testRank();
  testHighlights();
  testPartsAndOrder();
  testLiteralTypes();
  testTypos();
  if (failures > 0) {
    std::cerr << failures << " of " << checks << " checks failed.\n";
    return 1;
  }
  // Separators and syntax tips.
  {
    const std::vector<search::Column> name{{"name"}};
    CHECK(!search::Query("xwing", name).matches({"X-wing"}));
    CHECK(search::Query("xwing", name, search::Options{0.9, search::Typos::fallback, search::Separators::ignore}).matches({"X-wing"}));
    CHECK(search::Query("x_wing", name, search::Options{0.9, search::Typos::fallback, search::Separators::ignore}).matches({"X wing"}));
    const std::vector<search::SyntaxTip> tips = search::syntaxTips();
    const std::vector<search::SyntaxGroup> groups = search::syntaxGroups();
    CHECK(tips.size() >= 15 && !groups.empty());
    CHECK(tips.front().id == "loose" && tips.front().group == groups.front().id && !tips.front().example.empty());
  }
  std::cout << checks << " checks passed.\n";
  return 0;
}
