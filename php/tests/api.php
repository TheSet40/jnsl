<?php

// The PHP API of the search (the shared suite checks the answers themselves): php php/tests/api.php

declare(strict_types=1);

use Jnsl\Search\Column;
use Jnsl\Search\Highlight;
use Jnsl\Search\Mark;
use Jnsl\Search\Query;
use Jnsl\Search\Search;
use Jnsl\Search\SearchType;
use Jnsl\Search\Separators;
use Jnsl\Search\Typos;

spl_autoload_register(function (string $class): void {
    require __DIR__ . "/../src/" . str_replace("\\", "/", substr($class, strlen("Jnsl\\"))) . ".php";
});

$checks = 0;
function check(bool $condition, string $message): void
{
    global $checks;
    if (!$condition) {
        fwrite(STDERR, "FAIL $message\n");
        exit(1);
    }
    $checks++;
}

/**
 * @param Mark[] $marks
 * @return array<int, array{0: int, 1: int, 2: bool}>
 */
function offsets(array $marks): array
{
    return array_map(fn (Mark $mark): array => [$mark->start, $mark->end, $mark->wildcard], $marks);
}

/** The indexes of the rows the query finds. */
function found(Query $query, array $rows): array
{
    return array_keys(array_filter($rows, fn (array $row): bool => $query->matchesValues($row)));
}

function throws(callable $call): bool
{
    try {
        $call();
    } catch (InvalidArgumentException) {
        return true;
    }
    return false;
}

// Values that are not text.
check(Search::toText(null) === null, "null stays missing");
check(Search::toText("") === "", "an empty string is a value");
check(Search::toText("0") === "0", "a string is itself");
check(Search::toText(0) === "0" && Search::toText(-1) === "-1" && Search::toText(PHP_INT_MAX) === "9223372036854775807", "an integer is its decimal digits");
check(Search::toText(false) === "false" && Search::toText(true) === "true", "a boolean is true or false, not PHP's 1 or empty");
check(Search::toText(0.5) === "0.5" && Search::toText(-0.25) === "-0.25" && Search::toText(1.5) === "1.5", "a float is written as JavaScript writes it");
check(Search::toText(1.0) === "1" && Search::toText(-0.0) === "0" && Search::toText(100.0) === "100", "a whole float has no decimals");
check(Search::toText(0.1 + 0.2) === "0.30000000000000004" && Search::toText(1 / 3) === "0.3333333333333333", "a float keeps every digit it needs");
check(Search::toText(1e21) === "1e+21" && Search::toText(1.5e-7) === "1.5e-7" && Search::toText(123456789012345680000.0) === "123456789012345680000" && Search::toText(0.000001) === "0.000001", "a float has an exponent where JavaScript writes one");
check(Search::toText(NAN) === "NaN" && Search::toText(INF) === "Infinity" && Search::toText(-INF) === "-Infinity", "a float that is no number");
$stringable = new class {
    public function __toString(): string
    {
        return "Göteborg";
    }
};
check(Search::toText($stringable) === "Göteborg", "an object is its __toString");
check(Search::toTexts([null, 8, true, "x"]) === [null, "8", "true", "x"], "a row of values as texts");

// Columns as arrays and as Column.
$rows = [
    [1, "PostNord", "Göteborg", 8, "2026-12-01", "1.8.7"],
    [2, "DHL Express", "Oslo", 3, "2026-12-09", "1.10"],
    [3, "DHL Freight", "Malmö", 18, null, "1.8"],
    [4, "Bring", "Oslo hamn", null, "2026-11-30 08:15", "2.0.1"],
];
$arrayColumns = [
    ["key" => "id"],
    ["key" => "carrier", "name" => "Transportör"],
    ["key" => "city", "name" => "Ort", "weight" => 0.5],
    ["key" => "prio", "namedOnly" => true],
    ["key" => "t", "name" => "Tid"],
    ["key" => "version"],
];
$objectColumns = [
    new Column("id"),
    new Column("carrier", "Transportör"),
    new Column("city", "Ort", weight: 0.5),
    new Column("prio", namedOnly: true),
    new Column("t", "Tid"),
    new Column("version"),
];
$search = fn (string $query): array => found(Query::compile($query, $arrayColumns), $rows);
foreach (["prio:8", "transportor:dhl & ort:oslo", "t < 2026-12-05", "!oslo"] as $query) {
    check($search($query) === found(Query::compile($query, $objectColumns), $rows), "arrays and Column objects describe the same columns: $query");
}
check(Column::from(["key" => "prio"])->name === null && Column::from(["key" => "prio"])->namedOnly === false && Column::from(["key" => "prio"])->weight === 1.0, "a column's defaults");
check(Column::from(["key" => "prio", "weight" => 2])->weight === 2.0, "a weight may be an integer");
check(throws(fn () => Column::from(["name" => "Prio"])), "a column needs a key");
check(throws(fn () => Query::compileLiteral("a", "like")) && throws(fn () => Query::compileLiteral("a", SearchType::REGEX)), "plain text is searched by a search type for plain text only");

// The syntax, end to end (spec section 1).
check($search("goteborg") === [0] && $search("post nord") === [0], "accents, case and spacing are optional");
check($search("bring|postnord") === [0, 3], "a|b is either");
check($search("dhl & oslo") === [1] && $search("dhl && oslo") === [1], "a & b is both, each in any column");
check($search("dhl*press") === [1] && $search("dhl%%press") === [1], "* and % are any text between");
check($search("dhl*!express") === [2], "*! excludes what follows");
check($search("!oslo") === [0, 2] && $search("*!oslo") === [0, 2], "a term that starts with ! is about the whole row");
check($search("^dhl") === [1, 2] && $search("-dhl") === [] && $search("oslo$") === [1] && $search("^oslo$") === [1], "^ and $ anchor the value");
check($search("prio:8") === [0, 2] && $search("\\prio:8") === [0, 2] && $search("prio:18") === [2], "a column term reaches a namedOnly column");
check($search("18") === [] && $search("^8$") === [], "a namedOnly column is not searched unless named");
check($search("prio:!8") === [1, 3], "prio:!8 is the rows where the column has no 8");
check($search("t < 2026-12-05") === [0, 2, 3] && $search("t: >= 2026-12") === [0, 1], "a date is compared at the operand's precision; an empty value is before everything");
check($search("version>1.8.0") === [0, 1, 3] && $search("version =< 1.8.0") === [2], "a version is compared part by part");
check($search("prio > 5") === [0, 2] && $search("id<=2") === [0, 1], "a number is compared by value");
check(found(Query::compile("50\\%"), [["50%"], ["500"]]) === [0], "an escaped character is itself");

// Without terms.
foreach (["", "  ", " | ", "^"] as $query) {
    $compiled = Query::compile($query, $arrayColumns);
    check($compiled->matches([]) && $compiled->matches([null]) && $compiled->matches(["a", null]) && count(found($compiled, $rows)) === 4, "a query without terms matches everything: \"$query\"");
}
check(Query::compile(" | ")->blank && !Query::compile("^")->blank && !Query::compile("a")->blank, "a blank query is nothing but whitespace and |");
check(Query::compile("", $arrayColumns)->score(["a"]) === null, "a blank query ranks nothing");

// Values: text or missing, in column order.
check(Query::compile("a")->matches(["b", "a"]) && !Query::compile("a")->matches(["b", null]) && !Query::compile("a")->matches([]), "values are tested one by one");
check(!Query::compile("ab")->matches(["a", "b"]), "a term never spans two values");
check(Query::compile("true")->matchesValues([true]) && Query::compile("0.5")->matchesValues([0.5]) && !Query::compile("1")->matchesValues([true]), "values of any type are searched as their text");

// A row is read with its columns.
$twoColumns = [["key" => "a"], ["key" => "t"]];
check(Query::compile("t < 5", $twoColumns)->matches(["x"]) && Query::compile("t < 5", $twoColumns)->matches([]) && !Query::compile("t > 5", $twoColumns)->matches(["x"]), "a column without a value is missing: a comparison reads it as an empty value");
check(!Query::compile("x", $twoColumns)->matches([]) && Query::compile("!x", $twoColumns)->matches([]), "a column without a value has no text");
check(Query::compile("x", $twoColumns)->matches(["a", "b", "x"]) && Query::compile("x", $twoColumns)->score(["a", "b", "x"]) === null, "a value beyond the columns is searched, not ranked");
$excluded = Query::compile("!x", $twoColumns);
check(!$excluded->matches(["a", "b", "x"]) && $excluded->score(["a", "b", "x"]) === null && $excluded->score(["a", "b", "y"])?->column === 0, "an excluded term looks at every value, so a row that ranks also matches");

// Ranking.
$score = Query::compile("nord", $arrayColumns)->scoreValues($rows[0]);
check($score !== null && $score->column === 1 && $score->similarity === (0.7 + (4 / 8) * 0.3) * (1 - (4 / 8) * 0.5), "a match inside a word, in the first matching column");
check(Query::compile("express", $arrayColumns)->scoreValues($rows[1])?->similarity === 0.8 + (7 / 11) * 0.2, "a match after a space");
check(Query::compile("göteborg", $arrayColumns)->scoreValues($rows[0])?->similarity === 0.5, "a whole value is 1, times the column's weight");
check(Query::compile("gö", $arrayColumns)->scoreValues($rows[0])?->similarity === (0.9 + (2 / 8) * 0.1) * 0.5, "a match at the start");
check(Query::compile("xyz", $arrayColumns)->scoreValues($rows[0]) === null, "a row that does not match has no score");
check(Query::compile("t < 2026-12-05", $arrayColumns)->score([null, null, null, null, null])?->column === 4, "a comparison matches a missing value, as an empty one");

// A direct match (exactly what was written, whatever the case) and the loose weight of the others.
$one = [["key" => "a"]];
check(Query::LOOSE_WEIGHT === 0.9 && Query::compile("a")->looseWeight === 0.9 && Query::compileLiteral("a", SearchType::CONTAINS)->looseWeight === 0.9, "the loose weight is 0.9 unless given");
check(Query::compile("GOTEBORG", $one)->score(["Goteborg"])?->similarity === 1.0 && Query::compile("goteborg", $one)->score(["Göteborg"])?->similarity === 0.9, "a direct match outranks one found through an optional accent");
check(Query::compile("postnord", $one)->score(["PostNord"])?->similarity === 1.0 && Query::compile("post nord", $one)->score(["PostNord"])?->similarity === 0.9, "a direct match outranks one found through optional spacing");
check(Query::compile("go", $one)->score(["Göteborg"])?->similarity === (0.9 + (2 / 8) * 0.1) * 0.9, "the loose weight multiplies what the match is worth");
check(Query::compile("goteborg", $one, looseWeight: 1.0)->score(["Göteborg"])?->similarity === 1.0 && Query::compile("goteborg", $one, 0.5)->score(["Göteborg"])?->similarity === 0.5, "the loose weight is an option of compiling a query");
check(Query::compile("goteborg", $one, looseWeight: 0.5)->score(["Goteborg"])?->similarity === 1.0, "the loose weight leaves a direct match alone");
check(Query::compile("goteborg", [["key" => "a", "weight" => 0.5]], looseWeight: 0.5)->score(["Göteborg"])?->similarity === 0.25, "the column's weight is multiplied in after the loose weight");
check(Query::compileLiteral("goteborg", SearchType::STARTS_WITH, $one)->score(["Göteborg AB"])?->similarity === (0.95 + (8 / 11) * 0.05) * 0.9 && Query::compileLiteral("goteborg", SearchType::STARTS_WITH, $one, looseWeight: 1.0)->score(["Göteborg AB"])?->similarity === 0.95 + (8 / 11) * 0.05, "plain text has the loose weight too");
check(Query::compile("goteborg", $one, looseWeight: 0.0)->matches(["Göteborg"]) && Query::compile("a < b", $one, looseWeight: 0.5)->score(["a"])?->similarity === 1.0, "the loose weight changes no match, and no comparison");

// Plain text by a search type.
$literal = fn (string $query, string $type): array => found(Query::compileLiteral($query, $type, $arrayColumns), $rows);
check($literal("dhl*", SearchType::CONTAINS) === [] && $literal("^dhl", SearchType::CONTAINS) === [], "plain text has no syntax");
check($literal("oslo", SearchType::CONTAINS) === [1, 3] && $literal("oslo", SearchType::EQUALS) === [1] && $literal("oslo", SearchType::STARTS_WITH) === [1, 3], "contains, equals, startsWith");
check($literal("hamn|nord", SearchType::ENDS_WITH) === [0, 3], "endsWith, either part");
check($literal("18", SearchType::CONTAINS) === [], "plain text does not search a namedOnly column");
check(Query::compileLiteral("oslo", "notEquals")->matches(["Oslo hamn"]) && !Query::compileLiteral("oslo", "notEquals")->matches(["OSLO"]), "notEquals");

// Marks: byte offsets into the text as given.
check(Query::compile("")->highlight() === null && Query::compile("a")->highlight() === null && Query::compile("!oslo")->highlight() === null, "nothing to mark");
check(offsets(Query::compile("goteborg")->highlight()->marks("Göteborg hamn")) === [[0, 9, false]], "a two-byte letter");
check(offsets(Query::compile("goteborg")->highlight()->marks("Go\u{308}teborg hamn")) === [[0, 10, false]], "a letter and its combining mark are one unit");
check(offsets(Query::compile("hamn")->highlight()->marks("Malmö hamn €")) === [[7, 11, false]], "offsets after a two-byte letter");
check(offsets(Query::compile("a*c")->highlight()->marks("xaébc")) === [[1, 2, false], [2, 5, true], [5, 6, false]], "what a wildcard covered");
check(offsets(Query::compile("abc")->highlight()->marks("\xFFabc\xC3")) === [[1, 4, false]], "an invalid byte is one unit");
check(offsets(Query::compile("ab")->highlight()->marks("\xE2\x82ab\xE2\x82\xAC")) === [[2, 4, false]], "a truncated sequence is one unit per byte");
check(offsets(Query::compile("\xFF\xFF")->highlight()->marks("a\xC0\x80b")) === [[1, 3, false]], "invalid bytes find invalid bytes: each is U+FFFD");
check(offsets(Query::compile("os|ha")->highlight()->marks("Oslo hamn")) === [[0, 2, false], [5, 7, false]], "every part marks");
$byColumn = Query::compile("prio:8", $arrayColumns);
check(offsets($byColumn->highlight("prio")->marks("18")) === [[1, 2, false]] && $byColumn->highlight("city") !== null && offsets($byColumn->highlight("city")->marks("18")) === [], "a column term marks its column");
check(offsets(Query::compile("t < 2026-12-05", $arrayColumns)->highlight("t")->marks(" 2026-12-01 ")) === [[1, 11, false]], "a comparison that holds marks the value");
check(offsets(Highlight::literal("a*|ö")->marks("xa*ö")) === [[1, 3, false]] && Highlight::literal("a|b") === null, "plain text marks its parts of two characters or more");
check(offsets(Query::compile("abc")->highlight()->marks("\u{FEFF}abc")) === [[3, 6, false]] && Query::compile("^abc")->matches(["\u{FEFF}abc"]) && Search::splitQuery("\u{FEFF}a | b") === ["a", "b"], "a byte-order mark is kept: it is whitespace");

// Queries and values of any length: matching does not recurse. The text does not repeat, so every attempt ends soon.
$long = substr(implode(",", range(0, 21000)), 0, 100000);
$started = microtime(true);
$longQuery = Query::compile($long, [["key" => "text"]]);
check(strlen($long) === 100000 && $longQuery->matches([$long]) && !$longQuery->matches([substr($long, 0, -1) . "x"]), "a query of 100 000 characters finds a value of 100 000 characters");
check($longQuery->score([$long])?->similarity === 1.0 && $longQuery->score(["x" . $long . "x"])?->similarity < 1.0, "a query of 100 000 characters ranks");
check(offsets($longQuery->highlight()->marks("x" . $long)) === [[1, 100001, false]], "a query of 100 000 characters marks");
// A compiled query of this length holds some 20 MB: one at a time stays well inside PHP's default memory limit.
unset($longQuery);
$wildcard = Query::compile(substr($long, 0, 50000) . "*" . substr($long, 50001));
check(offsets($wildcard->highlight()->marks($long)) === [[0, 50000, false], [50000, 50001, true], [50001, 100000, false]], "a wildcard in a query of 100 000 characters");
unset($wildcard);
$exclusion = Query::compile("a*!" . $long);
check($exclusion->matches(["a" . substr($long, 1)]) && !$exclusion->matches(["a" . $long]), "an exclusion of 100 000 characters");
check(microtime(true) - $started < 10, "long queries are searched quickly");

// Ranking a list.
$cities = Query::compile("oslo", [["key" => "name"]]);
$ranked = $cities->rank(["a" => ["Oslo terminal"], "b" => ["Oslo"], "c" => ["Bergen"], "d" => ["Oslo"]]);
check(array_keys($ranked) === ["b", "d", "a"], "rank puts the best first, ties in the rows' order, and keeps the rows' keys");
check($ranked["b"]->column === 0 && $ranked["b"]->similarity === 1.0 && $ranked["a"]->similarity < 1.0, "rank gives each row's score");
check(array_keys($cities->rankValues([[8], ["Oslo"], [null]])) === [1], "rankValues takes values of any type");
check(Query::compile("", [["key" => "name"]])->rank([["Oslo"]]) === [], "a blank query ranks nothing");

// Typos, and telling what a query searched and matched.
$misspelled = Query::compile("skelelf", [["key" => "name"], ["key" => "number"]]);
check(!$misspelled->matches(["Skellefteå", "1"]), "one row is matched as written");
check(array_keys($misspelled->rank(["a" => ["Lund", "1"], "b" => ["Skellefteå", "1"]])) === ["b"], "a list without a match is searched with typos");
check(array_keys($misspelled->rankValues([["Lund", 1], ["Skellefteå", 2]])) === [1], "also with values of any type");
$used = $misspelled->forRowsValues([["Skellefteå", 1]]);
check($used->findsTypos && $used->withTypos() === null && $used->matchesValues(["Skellefteå", 1]), "forRows gives the query that finds them");
check($misspelled->forRows([["skelelf", null]]) === $misspelled, "and the query itself when a row matches");
check(offsets($used->highlight("name")->marks("i Skellefteå")) === [[2, 9, false]], "a typo is marked");
$hits = $used->explainValues(["Skellefteå", 1]);
check(count($hits) === 1 && $hits[0]->column === 0 && $hits[0]->match === "typo" && $hits[0]->typos === 1, "and explained");
check(Query::compile("skelelf", [["key" => "name"]], typos: Typos::OFF)->rank([["Skellefteå"]]) === [], "typos can be off");
check(Query::compile("skelelf", typos: Typos::ALWAYS)->matches(["Skellefteå"]), "or always on");
check(throws(fn () => Query::compile("a", typos: "sometimes")), "and nothing else");
$term = Query::compile("å & cty:oslo", [["key" => "city"]])->describe()[1];
check([$term->start, $term->end, $term->unknownColumn, $term->columns, $term->namedColumns] === [5, 13, true, [0], []], "describe places a term in the bytes of the query");

// Separators: literal by default; ignore makes whitespace, "_" and "-" optional between written characters.
check(!Query::compile("xwing")->matches(["X-wing"]) && Query::compile("x-wing")->matches(["X-wing"]), "separators are literal by default");
check(Query::compile("xwing", separators: Separators::IGNORE)->matches(["x-wing"]), "ignore finds x-wing for xwing");
check(Query::compile("x wing", separators: Separators::IGNORE)->matches(["X_Wing"]) && Query::compile("x_wing", separators: Separators::IGNORE)->matches(["xwing"]), "in both directions");
check(Query::compileLiteral("xwing", SearchType::CONTAINS, separators: Separators::IGNORE)->matches(["x-wing"]), "also as plain text");
$named = [["key" => "name"]];
check(Query::compile("xwing", $named, separators: Separators::IGNORE)->scoreValues(["x-wing"])->similarity < Query::compile("x-wing", $named, separators: Separators::IGNORE)->scoreValues(["x-wing"])->similarity, "a written separator is a direct match");
$ignoring = Query::compile("stardestroer", [["key" => "name"]], separators: Separators::IGNORE);
check(array_keys($ignoring->rank([["Lund"], ["Star_Destroyer"]])) === [1], "the typos fallback keeps it");
check(throws(fn () => Query::compile("a", separators: "sometimes")), "and no other way to treat separators");

// The query's parts and alphabetical order.
check(Search::splitQuery(" a | b || ö ") === ["a", "b", "ö"] && Search::splitQuery(" | ") === [] && Search::splitQuery("") === [], "the parts, trimmed, without empty ones");
check(Search::splitQuery("\u{a0}x\xFF | a&b\u{2003}") === ["x\xFF", "a&b"], "the parts keep their bytes; any whitespace is trimmed");
check(Search::compareText("a", "B") === -1 && Search::compareText("z", "å") === 1 && Search::compareText("ä", "ö") === -1 && Search::compareText("é", "E") === 0, "letters by their base letter, whatever their case and accents");
check(Search::compareText("item 2", "item 10") === -1 && Search::compareText("b", "a") === 1 && Search::compareText("", "") === 0, "numbers by value");

echo "$checks checks passed.\n";
