<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** What the search offers besides a compiled Query: the query's parts, alphabetical order and values as text. */
final class Search
{
    /**
     * The query's "|" parts, trimmed, without empty ones.
     *
     * @return string[]
     */
    public static function splitQuery(string $query): array
    {
        return Core::splitQuery($query);
    }

    /** -1, 0 or 1 for a before, equal to or after b in the search's alphabetical order: numbers by value, letters by their base letter. */
    public static function compareText(string $a, string $b): int
    {
        return Core::compareText($a, $b);
    }

    /**
     * A value as the text that is searched: null is missing; a boolean is "true" or "false"; a number is written as
     * JavaScript writes it, so that every version of the library searches the same text; anything else is its string.
     * An empty string is a value, not a missing one.
     */
    public static function toText(mixed $value): ?string
    {
        if ($value === null) {
            return null;
        }
        if (is_string($value)) {
            return $value;
        }
        if (is_bool($value)) {
            return $value ? "true" : "false";
        }
        if (is_float($value)) {
            return self::floatText($value);
        }
        return (string) $value;
    }

    /**
     * @param array<int, mixed> $values
     * @return array<int, string|null>
     */
    public static function toTexts(array $values): array
    {
        $texts = [];
        foreach ($values as $value) {
            $texts[] = self::toText($value);
        }
        return $texts;
    }

    /** A float as JavaScript's String() writes it: the fewest digits that read back as the same number. */
    private static function floatText(float $value): string
    {
        if (is_nan($value)) {
            return "NaN";
        }
        if (is_infinite($value)) {
            return $value < 0 ? "-Infinity" : "Infinity";
        }
        if ($value === 0.0) {
            return "0";
        }
        $magnitude = abs($value);
        $scientific = "";
        for ($decimals = 0; $decimals < 17; $decimals++) {
            $scientific = sprintf("%.{$decimals}e", $magnitude);
            if ((float) $scientific === $magnitude) {
                break;
            }
        }
        [$mantissa, $exponent] = explode("e", $scientific);
        $digits = rtrim(str_replace(".", "", $mantissa), "0");
        $count = strlen($digits);
        // Where the decimal point stands, counted in digits from the first one.
        $point = (int) $exponent + 1;
        $sign = $value < 0 ? "-" : "";
        if ($count <= $point && $point <= 21) {
            return $sign . $digits . str_repeat("0", $point - $count);
        }
        if ($point > 0 && $point <= 21) {
            return $sign . substr($digits, 0, $point) . "." . substr($digits, $point);
        }
        if ($point > -6 && $point <= 0) {
            return $sign . "0." . str_repeat("0", -$point) . $digits;
        }
        $fraction = $count > 1 ? "." . substr($digits, 1) : "";
        return $sign . $digits[0] . $fraction . "e" . ($point < 1 ? "-" : "+") . abs($point - 1);
    }
}
