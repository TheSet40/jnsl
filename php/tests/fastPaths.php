<?php

// PHP's fast paths against its own reference matcher: the same query with no pattern searched by an expression, and
// typos looked for in the whole decoded value and not around the pieces of the text (Core::typosAt), must give the same matches and scores (to the last bit) on random queries and values: accents, combining marks,
// bytes that are not UTF-8, whitespace, wildcards, exclusions and long values.
// Usage: php php/tests/fastPaths.php [iterations] [seed]

declare(strict_types=1);

use Jnsl\Search\Column;
use Jnsl\Search\Query;
use Jnsl\Search\Score;
use Jnsl\Search\Separators;
use Jnsl\Search\Typos;

spl_autoload_register(function (string $class): void {
    require __DIR__ . "/../src/" . str_replace("\\", "/", substr($class, strlen("Jnsl\\"))) . ".php";
});

$iterations = (int) ($argv[1] ?? 20000);
$seed = (int) ($argv[2] ?? 1);

function random(): float
{
    global $seed;
    $seed = ($seed * 1103515245 + 12345) % 2147483648;
    return $seed / 2147483648;
}

/**
 * @template T
 * @param T[] $list
 * @return T
 */
function pick(array $list): mixed
{
    return $list[(int) floor(random() * count($list))];
}

$atoms = [
    "dhl", "oslo", "göteborg", "goteborg", "Göteborg", "ö", "Göteborg", "ö", "oe", "å", "ä", "ø", "æ", "é", "é", "ß", "ss",
    "a\u{301}", "pa\u{301}ll", "n\u{303}", "x\u{301}", "İ", "ı", "K", "K", " ", "  ", "\t", "\n", " ", "😀", "a😀b", "\xed\xa0\x80", "\xff",
    "x", "pall", "post nord", "PostNord", "orderVikt", "12", "1.8.7", "2026-12-05", "-", "@", "€", "̈", "ͅ", "ŉ", "ǰ", "ﬁ", "ǅ",
    "_", "-", "x-wing", "X_Wing", "star_destroyer", "Ω", "ſ", "kk", "lager", "export", "b12", "Åkeri", "a", "b", "/", ".", "(", "[",
];
$markers = ["*", "**", "%", "*!", "!", "^", "$", "&", "|", "~", "\\*", "a:", "b:", "prio:", "<", ">=", "  "];

function value(): ?string
{
    global $atoms;
    if (random() < 0.05) {
        return null;
    }
    $text = "";
    for ($count = 1 + (int) floor(random() * 6); $count > 0; $count--) {
        $text .= pick($atoms) . (random() < 0.4 ? " " : "");
    }
    // Some values past the expressions' bounds for a wildcard (1 000 bytes).
    return random() < 0.05 ? str_repeat($text, 40 + (int) floor(random() * 40)) : $text;
}

function query(bool $wildcards): string
{
    global $atoms, $markers;
    if (random() < 0.2) {
        $words = fn (): string => pick($atoms) . (random() < 0.5 ? pick(["", " ", "  "]) . pick($atoms) : "");
        return (random() < 0.5 ? $words() : "") . pick(["*!", "%!", "**!"]) . $words() . (random() < 0.2 ? pick(["$", "*", " x"]) : "");
    }
    $text = "";
    for ($count = 1 + (int) floor(random() * 5); $count > 0; $count--) {
        $text .= $wildcards && random() < 0.35 ? pick(["*", "*", "**", "%"]) : (random() < 0.6 ? pick($atoms) : pick($markers));
    }
    return $text;
}

/** Text of the value's letters, some missing, added, replaced or swapped. */
function misspelled(string $value): string
{
    $letters = preg_split("//u", $value, -1, PREG_SPLIT_NO_EMPTY) ?: ["x"];
    $letters = array_slice($letters, (int) floor(random() * count($letters)), 4 + (int) floor(random() * 10));
    for ($count = 1 + (int) floor(random() * 3); $count > 0 && count($letters) > 1; $count--) {
        $at = (int) floor(random() * (count($letters) - 1));
        $kind = random();
        if ($kind < 0.25) {
            array_splice($letters, $at, 1);
        } elseif ($kind < 0.5) {
            array_splice($letters, $at, 0, [pick(["a", "o", "ö", "l", " "])]);
        } elseif ($kind < 0.75) {
            $letters[$at] = pick(["a", "o", "ö", "l", "E"]);
        } else {
            [$letters[$at], $letters[$at + 1]] = [$letters[$at + 1], $letters[$at]];
        }
    }
    return implode("", $letters);
}

/** The query as the reference matcher searches it: no pattern within the bounds of an expression, or with pieces. */
function withoutFast(Query $query): Query
{
    foreach ($query->parts as $part) {
        foreach ($part as $term) {
            foreach ($term->patterns as $pattern) {
                $pattern->fastLongest = -1;
                $pattern->typoPieces = null;
            }
        }
    }
    return $query;
}

function scoreText(?Score $scored): string
{
    return $scored === null ? "null" : $scored->column . ":" . bin2hex(pack("E", $scored->similarity));
}

$columns = [new Column("a", "Alfa"), new Column("b"), new Column("prio", null, true)];
$differences = 0;
$checks = 0;
$fastChecks = 0;

/**
 * @param array<int, array<int, string|null>> $rows
 */
function compare(string $text, array $rows, float $looseWeight, string $typos = Typos::FALLBACK, string $separators = Separators::LITERAL): void
{
    global $columns, $differences, $checks;
    $fast = Query::compile($text, $columns, $looseWeight, $typos, $separators);
    $reference = withoutFast(Query::compile($text, $columns, $looseWeight, $typos, $separators));
    foreach ($rows as $row) {
        $checks += 2;
        if ($fast->matchesValues($row) !== $reference->matchesValues($row)) {
            $differences++;
            echo "differs: matches ", json_encode([$text, $typos, $separators, $row], JSON_INVALID_UTF8_SUBSTITUTE), "\n";
        }
        $fastScore = scoreText($fast->scoreValues($row));
        $referenceScore = scoreText($reference->scoreValues($row));
        if ($fastScore !== $referenceScore) {
            $differences++;
            echo "differs: score ", json_encode([$text, $typos, $separators, $row, $fastScore, $referenceScore], JSON_INVALID_UTF8_SUBSTITUTE), "\n";
        }
    }
}

// Where a value's code points are not its units, next to or inside what an expression finds: a combining mark that
// joins the last letter found, bytes that are not UTF-8; and a value's end, which `$` would also find before a
// final newline.
$boundaries = [
    ["pa", "pa\u{301}ll"], ["pa", "xpa\u{301}"], ["n", "n\u{303}"], ["pall", "pa\u{301}ll pall"], ["p*l", "pa\u{301}l"],
    ["p*a", "pxa\u{301}"], ["x", "\xffx"], ["x", "x\xed\xa0\x80"], ["\u{fffd}", "\xff"], ["x\u{308}", "x\u{308}"],
    ["\u{3b1}\u{3b9}", "\u{3b1}\u{345}"], ["dhl*!e x", "dhl e\u{301} x"], ["a*!b", "a\u{301}b"], ["a*!x", "a \xffx"],
    ["dhl$", "dhl\n"], ["dhl$", "dhl\nx"], ["^dhl$", "dhl\n"], ["\"dhl\"", "dhl\n"], ["dhl*$", "dhl x\n"], ["😀", "a😀b"],
];
foreach ($boundaries as [$text, $marked]) {
    compare($text, [[$marked, null, null], [null, $marked, $marked]], Query::LOOSE_WEIGHT);
}
for ($iteration = 0; $iteration < $iterations && $differences < 10; $iteration++) {
    $text = query($iteration % 2 === 1);
    $looseWeight = random() < 0.5 ? Query::LOOSE_WEIGHT : 1.0;
    $rows = [[value(), value(), value()], [value(), value(), value()], [value(), value(), value()]];
    compare($text, $rows, $looseWeight);
    compare(misspelled($rows[0][0] ?? "göteborg"), $rows, $looseWeight, Typos::ALWAYS);
    compare($text, $rows, $looseWeight, Typos::FALLBACK, Separators::IGNORE);
    compare(misspelled($rows[0][0] ?? "göteborg"), $rows, $looseWeight, Typos::ALWAYS, Separators::IGNORE);
}
echo $differences === 0 ? "The fast paths give the reference's answers: $checks checks.\n" : "$differences differences.\n";
exit($differences === 0 ? 0 : 1);
