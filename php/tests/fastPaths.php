<?php

// PHP's PCRE fast path against its own reference matcher: the same query with no pattern searched by an expression
// must give the same matches and scores (to the last bit) on random queries and values: accents, combining marks,
// bytes that are not UTF-8, whitespace, wildcards, exclusions and long values.
// Usage: php php/tests/fastPaths.php [iterations] [seed]

declare(strict_types=1);

use Jnsl\Search\Column;
use Jnsl\Search\Query;
use Jnsl\Search\Score;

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
    "Ω", "ſ", "kk", "lager", "export", "b12", "Åkeri", "a", "b", "/", ".", "(", "[",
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

/** The query as the reference matcher searches it: no pattern within the bounds of an expression. */
function withoutFast(Query $query): Query
{
    foreach ($query->parts as $part) {
        foreach ($part as $term) {
            foreach ($term->patterns as $pattern) {
                $pattern->fastLongest = -1;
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
function compare(string $text, array $rows, float $looseWeight): void
{
    global $columns, $differences, $checks;
    $fast = Query::compile($text, $columns, $looseWeight);
    $reference = withoutFast(Query::compile($text, $columns, $looseWeight));
    foreach ($rows as $row) {
        $checks += 2;
        if ($fast->matchesValues($row) !== $reference->matchesValues($row)) {
            $differences++;
            echo "differs: matches ", json_encode([$text, $row], JSON_INVALID_UTF8_SUBSTITUTE), "\n";
        }
        $fastScore = scoreText($fast->scoreValues($row));
        $referenceScore = scoreText($reference->scoreValues($row));
        if ($fastScore !== $referenceScore) {
            $differences++;
            echo "differs: score ", json_encode([$text, $row, $fastScore, $referenceScore], JSON_INVALID_UTF8_SUBSTITUTE), "\n";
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
    compare($text, [[value(), value(), value()], [value(), value(), value()], [value(), value(), value()]], $looseWeight);
}
echo $differences === 0 ? "The PCRE fast path gives the reference's answers: $checks checks.\n" : "$differences differences.\n";
exit($differences === 0 ? 0 : 1);
