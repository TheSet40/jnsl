<?php

// The PHP version's runner of the shared suite: php php/tests/runner.php <cases.txt>
// Prints one answer per check, which tests/compare.mjs compares with tests/compiled/expected.txt.

declare(strict_types=1);

use Jnsl\Search\Column;
use Jnsl\Search\Highlight;
use Jnsl\Search\Query;
use Jnsl\Search\Search;
use Jnsl\Search\Separators;
use Jnsl\Search\Typos;

spl_autoload_register(function (string $class): void {
    require __DIR__ . "/../src/" . str_replace("\\", "/", substr($class, strlen("Jnsl\\"))) . ".php";
});

/** A token as a string: "N" is null, "S<hex>" bytes. "W<hex>" (UTF-16 units) is null too: only checks this runner skips use it. */
function value(string $token): ?string
{
    return $token[0] === "S" ? hex2bin(substr($token, 1)) : null;
}

function bits(float $number): string
{
    return bin2hex(pack("E", $number));
}

/** The text as plain (p), written (m) and wildcard (w) segments, each as the hex of its bytes. */
function segments(string $text, ?Highlight $highlight): string
{
    if ($highlight === null) {
        return "-";
    }
    $parts = [];
    $at = 0;
    foreach ($highlight->marks($text) as $mark) {
        if ($mark->start > $at) {
            $parts[] = "p:" . bin2hex(substr($text, $at, $mark->start - $at));
        }
        $parts[] = ($mark->wildcard ? "w:" : "m:") . bin2hex(substr($text, $mark->start, $mark->end - $mark->start));
        $at = $mark->end;
    }
    if ($at < strlen($text)) {
        $parts[] = "p:" . bin2hex(substr($text, $at));
    }
    return count($parts) === 0 ? "=" : implode(",", $parts);
}

/** An answer's items, or "=" for none. */
function joined(array $items): string
{
    return count($items) === 0 ? "=" : implode(",", $items);
}

/** @param int[] $indexes */
function indexes(array $indexes): string
{
    return count($indexes) === 0 ? "-" : implode(".", $indexes);
}

$columns = [];
$rows = [];
$looseWeight = Query::LOOSE_WEIGHT;
$typos = Typos::FALLBACK;
$separators = Separators::LITERAL;
$output = [];
foreach (file($argv[1], FILE_IGNORE_NEW_LINES) as $line) {
    $fields = explode(" ", trim($line));
    $kind = $fields[0];
    if ($kind === "") {
        continue;
    }
    if ($kind === "G") {
        $columns = [];
        $rows = [];
        $looseWeight = Query::LOOSE_WEIGHT;
        $typos = Typos::FALLBACK;
        $separators = Separators::LITERAL;
        continue;
    }
    if ($kind === "T") {
        $typos = $fields[1];
        continue;
    }
    if ($kind === "S") {
        $separators = $fields[1];
        continue;
    }
    if ($kind === "W") {
        $looseWeight = unpack("E", hex2bin($fields[1]))[1];
        continue;
    }
    if ($kind === "C") {
        $columns[] = new Column(value($fields[1]), value($fields[2]), $fields[3] === "1", unpack("E", hex2bin($fields[4]))[1]);
        continue;
    }
    if ($kind === "R") {
        $rows[] = array_map(value(...), array_slice($fields, 2));
        continue;
    }
    // UTF-16 that is not Unicode cannot be a string of bytes.
    if ($fields[1] === "u") {
        $output[] = "SKIP";
        continue;
    }
    $literal = $kind[0] === "L";
    $check = $literal ? $kind[1] : $kind;
    if (str_contains("MXKDE", $check)) {
        $queryText = value($fields[$literal ? 3 : 2]);
        $query = $literal ? Query::compileLiteral($queryText, $fields[2], $columns, $looseWeight, $typos, $separators) : Query::compile($queryText, $columns, $looseWeight, $typos, $separators);
        $found = [];
        if ($check === "K") {
            foreach ($query->rank($rows) as $index => $scored) {
                $found[] = $index . ":" . $scored->column . ":" . bits($scored->similarity);
            }
            $output[] = $kind . " " . ($query->forRows($rows)->findsTypos ? 1 : 0) . " " . joined($found);
            continue;
        }
        if ($check === "D") {
            foreach ($query->describe() as $term) {
                $found[] = implode(":", [$term->part, bin2hex(substr($queryText, $term->start, $term->end - $term->start)), $term->kind,
                    indexes($term->columns), indexes($term->namedColumns), $term->unknownColumn ? 1 : 0, $term->typos]);
            }
            $output[] = $kind . " " . joined($found);
            continue;
        }
        if ($check === "E") {
            $used = $query->forRows($rows);
            foreach ($rows as $index => $row) {
                foreach ($used->explain($row) as $hit) {
                    $found[] = implode(":", [$index, $hit->term, $hit->column, $hit->match, $hit->typos]);
                }
            }
            $output[] = $kind . " " . joined($found);
            continue;
        }
        foreach ($rows as $index => $row) {
            if ($check === "M") {
                if ($query->matches($row)) {
                    $found[] = $index;
                }
            } else {
                $scored = $query->score($row);
                if ($scored !== null) {
                    $found[] = $index . ":" . $scored->column . ":" . bits($scored->similarity);
                }
            }
        }
        $output[] = $kind . " " . joined($found);
    } elseif ($kind === "H") {
        $output[] = "H " . segments(value($fields[4]), Query::compile(value($fields[2]), $columns, $looseWeight, $typos, $separators)->highlight(value($fields[3])));
    } elseif ($kind === "I") {
        $output[] = "I " . segments(value($fields[3]), Highlight::literal(value($fields[2])));
    } elseif ($kind === "P") {
        $parts = Search::splitQuery(value($fields[2]));
        $output[] = "P " . (count($parts) === 0 ? "=" : implode(",", array_map(bin2hex(...), $parts)));
    } elseif ($kind === "O") {
        $output[] = "O " . Search::compareText(value($fields[2]), value($fields[3]));
    } else {
        throw new RuntimeException("Unknown line: " . $line);
    }
}
echo implode("\n", $output) . "\n";
