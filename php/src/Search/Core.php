<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * The search, as spec/search.md defines it: the reference js/src/search/core.ts ported function by function, with
 * the same names and order. It uses no regular expressions, locale or multi-byte functions, only arrays of code
 * points and the tables of spec/tables.json. The public API is Query, Highlight and Search.
 *
 * @internal
 */
final class Core
{
    // -----------------------------------------------------------------------------------------------------------------
    // Text: a string as units (code points, a letter and its combining marks composed), each with its place in the string.

    private const REPLACEMENT = 0xfffd;
    private const FIRST_MARK = 0x300;
    private const LAST_MARK = 0x36f;

    /** @var array<int, int>|null */
    private static ?array $foldMap = null;

    /** @var array<int, int>|null */
    private static ?array $stripMap = null;

    /** @var array<int, array<int, int>>|null By base, then by combining mark. */
    private static ?array $composeMap = null;

    /** @var array<int, true>|null */
    private static ?array $whitespaceSet = null;

    /** @var array<int, int[][]>|null */
    private static ?array $accentsMap = null;

    /** @var array<int, int>|null */
    private static ?array $collationMap = null;

    /** @var array<int, int>|null A punctuation character's index in Tables::PUNCTUATION. */
    private static ?array $punctuationMap = null;

    private static ?Text $empty = null;

    /**
     * A table of pairs as a map from the first value to the second; the first entry of a key counts.
     *
     * @param int[] $table
     * @return array<int, int>
     */
    private static function pairMap(array $table): array
    {
        $map = [];
        for ($index = 0; $index < count($table); $index += 2) {
            $map[$table[$index]] ??= $table[$index + 1];
        }
        return $map;
    }

    public static function fold(int $codePoint): int
    {
        if ($codePoint < 0x80) {
            return $codePoint >= 0x41 && $codePoint <= 0x5a ? $codePoint + 0x20 : $codePoint;
        }
        self::$foldMap ??= self::pairMap(Tables::FOLD);
        return self::$foldMap[$codePoint] ?? $codePoint;
    }

    private static function isWhitespace(int $codePoint): bool
    {
        self::$whitespaceSet ??= array_fill_keys(Tables::WHITESPACE, true);
        return isset(self::$whitespaceSet[$codePoint]);
    }

    /** What `base` and the combining `mark` compose to, or -1. */
    private static function compose(int $base, int $mark): int
    {
        if (self::$composeMap === null) {
            self::$composeMap = [];
            for ($index = 0; $index < count(Tables::COMPOSE); $index += 3) {
                self::$composeMap[Tables::COMPOSE[$index]][Tables::COMPOSE[$index + 1]] = Tables::COMPOSE[$index + 2];
            }
        }
        return self::$composeMap[$base][$mark] ?? -1;
    }

    /**
     * The code point of the well-formed UTF-8 sequence that starts at `index`, or -1 without one: an overlong form,
     * a surrogate, a code point above U+10FFFF and a truncated sequence are not well-formed.
     */
    private static function sequenceAt(string $text, int $index, int $length): int
    {
        $first = ord($text[$index]);
        if ($first < 0x80) {
            return $first;
        }
        if ($first < 0xc2 || $first > 0xf4) {
            return -1;
        }
        $size = $first < 0xe0 ? 2 : ($first < 0xf0 ? 3 : 4);
        if ($index + $size > $length) {
            return -1;
        }
        $codePoint = $first & (0xff >> ($size + 1));
        for ($offset = 1; $offset < $size; $offset++) {
            $byte = ord($text[$index + $offset]);
            if (($byte & 0xc0) !== 0x80) {
                return -1;
            }
            $codePoint = ($codePoint << 6) | ($byte & 0x3f);
        }
        $smallest = $size === 2 ? 0x80 : ($size === 3 ? 0x800 : 0x10000);
        if ($codePoint < $smallest || $codePoint > 0x10ffff || ($codePoint >= 0xd800 && $codePoint <= 0xdfff)) {
            return -1;
        }
        return $codePoint;
    }

    /**
     * A string of bytes (UTF-8) as units. Every byte that is not part of a well-formed sequence is U+FFFD. A
     * combining mark (U+0300–U+036F) composes with the unit before it when the two have a composed form, so
     * "o" + U+0308 is the one unit "ö".
     */
    public static function decode(string $text): Text
    {
        $raw = [];
        $offsets = [];
        $length = strlen($text);
        $index = 0;
        while ($index < $length) {
            $start = $index;
            $codePoint = self::sequenceAt($text, $index, $length);
            if ($codePoint < 0) {
                $codePoint = self::REPLACEMENT;
                $index++;
            } else {
                $index += $codePoint < 0x80 ? 1 : ($codePoint < 0x800 ? 2 : ($codePoint < 0x10000 ? 3 : 4));
            }
            if ($codePoint >= self::FIRST_MARK && $codePoint <= self::LAST_MARK && count($raw) > 0) {
                $composed = self::compose($raw[count($raw) - 1], $codePoint);
                if ($composed >= 0) {
                    $raw[count($raw) - 1] = $composed;
                    continue;
                }
            }
            $raw[] = $codePoint;
            $offsets[] = $start;
        }
        $offsets[] = $length;
        return self::fromUnits($raw, $offsets);
    }

    /**
     * @param int[] $raw
     * @param int[] $offsets
     */
    private static function fromUnits(array $raw, array $offsets): Text
    {
        $folded = [];
        for ($index = 0; $index < count($raw); $index++) {
            $folded[] = self::fold($raw[$index]);
        }
        return new Text($raw, $folded, $offsets);
    }

    /**
     * [start, end) of the units without the whitespace around them.
     *
     * @param int[] $units
     * @return array{0: int, 1: int}
     */
    private static function trimmedRange(array $units, int $start, int $end): array
    {
        while ($start < $end && self::isWhitespace($units[$start])) {
            $start++;
        }
        while ($end > $start && self::isWhitespace($units[$end - 1])) {
            $end--;
        }
        return [$start, $end];
    }

    /**
     * @param int[] $units
     * @return int[]
     */
    private static function trimUnits(array $units): array
    {
        [$start, $end] = self::trimmedRange($units, 0, count($units));
        return array_slice($units, $start, $end - $start);
    }

    /** Nothing, only whitespace, or the dash lists show for a missing value. */
    private static function isEmptyText(Text $text): bool
    {
        [$start, $end] = self::trimmedRange($text->raw, 0, count($text->raw));
        return $start === $end || ($end - $start === 1 && $text->raw[$start] === Tables::EMPTY_TEXT);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Patterns: what a term matches in one value.

    private const KIND_CHAR = 0;
    private const KIND_SPACES = 1;
    private const KIND_LAZY = 2;
    private const KIND_GREEDY = 3;
    private const KIND_NOT_AFTER = 4;
    private const KIND_START = 5;
    private const KIND_END = 6;

    /** In an alternative: one whitespace character. */
    private const ANY_WHITESPACE = -1;

    /**
     * The alternatives a written character finds: itself, or what the accents table gives.
     *
     * @return int[][]
     */
    private static function alternativesOf(int $folded): array
    {
        if (self::$accentsMap === null) {
            self::$accentsMap = [];
            $index = 0;
            while ($index < count(Tables::ACCENTS)) {
                $key = Tables::ACCENTS[$index];
                $count = Tables::ACCENTS[$index + 1];
                $index += 2;
                $alternatives = [];
                for ($alternative = 0; $alternative < $count; $alternative++) {
                    $length = Tables::ACCENTS[$index];
                    $alternatives[] = array_slice(Tables::ACCENTS, $index + 1, $length);
                    $index += 1 + $length;
                }
                self::$accentsMap[$key] ??= $alternatives;
            }
        }
        // Remembered, so that the elements of one character share one list: a long query would mostly be lists.
        return self::$accentsMap[$folded] ??= [[$folded]];
    }

    private static function isLowerOrDigit(int $codePoint): bool
    {
        return ($codePoint >= 0x61 && $codePoint <= 0x7a) || ($codePoint >= 0x30 && $codePoint <= 0x39);
    }

    private static function isUpper(int $codePoint): bool
    {
        return $codePoint >= 0x41 && $codePoint <= 0x5a;
    }

    /**
     * Written text as elements: camel case counts as words ("orderVikt" is "order Vikt"), any whitespace is optional
     * whitespace, and every character finds its accent alternatives.
     *
     * @param int[] $written
     * @return Element[]
     */
    private static function literalElements(array $written): array
    {
        $elements = [];
        $spaced = false;
        for ($index = 0; $index < count($written); $index++) {
            $codePoint = $written[$index];
            if (self::isWhitespace($codePoint)) {
                if (!$spaced) {
                    $elements[] = new Element(self::KIND_SPACES);
                    $spaced = true;
                }
                continue;
            }
            if ($index > 0 && self::isUpper($codePoint) && self::isLowerOrDigit($written[$index - 1])) {
                $elements[] = new Element(self::KIND_SPACES);
            }
            $spaced = false;
            $char = new Element(self::KIND_CHAR);
            $char->alternatives = self::alternativesOf(self::fold($codePoint));
            $elements[] = $char;
        }
        return $elements;
    }

    /**
     * @return int[]
     */
    private static function zeros(int $count): array
    {
        $list = [];
        for ($index = 0; $index < $count; $index++) {
            $list[] = 0;
        }
        return $list;
    }

    /**
     * The end of the match of `elements` that starts at `start`, or -1. `positions` gets where each element begins and,
     * last, where the match ends; `tried` is the matcher's own memory. Both need a place per element and one more.
     *
     * The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
     * before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
     * when it has none left, the one before that does. So the first complete possibility in that order is found.
     * There is no recursion: how long a query is does not limit what can be searched.
     *
     * @param Element[] $elements
     * @param int[] $positions
     * @param int[] $tried
     */
    private static function run(array $elements, Text $text, int $start, array &$positions, array &$tried): int
    {
        $count = count($elements);
        $length = count($text->folded);
        $index = 0;
        $entering = true;
        $positions[0] = $start;
        while ($index >= 0) {
            if ($index === $count) {
                return $positions[$count];
            }
            $current = $elements[$index];
            $position = $positions[$index];
            $end = -1;
            if ($current->kind === self::KIND_CHAR) {
                // tried: the next alternative.
                $alternative = $entering ? 0 : $tried[$index];
                while ($alternative < count($current->alternatives) && $end < 0) {
                    $items = $current->alternatives[$alternative];
                    $at = $position;
                    $matched = true;
                    for ($item = 0; $item < count($items); $item++) {
                        if ($at >= $length || ($items[$item] === self::ANY_WHITESPACE ? !self::isWhitespace($text->folded[$at]) : $text->folded[$at] !== $items[$item])) {
                            $matched = false;
                            break;
                        }
                        $at++;
                    }
                    if ($matched) {
                        $end = $at;
                    }
                    $alternative++;
                }
                $tried[$index] = $alternative;
            } elseif ($current->kind === self::KIND_SPACES) {
                // tried: the end to try next, from the most whitespace down to none.
                if ($entering) {
                    $most = $position;
                    while ($most < $length && self::isWhitespace($text->folded[$most])) {
                        $most++;
                    }
                    $tried[$index] = $most;
                }
                if ($tried[$index] >= $position) {
                    $end = $tried[$index];
                    $tried[$index]--;
                }
            } elseif ($current->kind === self::KIND_LAZY) {
                // tried: the end to try next, from nothing up to the rest of the value.
                if ($entering) {
                    $tried[$index] = $position;
                }
                if ($tried[$index] <= $length) {
                    $end = $tried[$index];
                    $tried[$index]++;
                }
            } elseif ($current->kind === self::KIND_GREEDY) {
                // tried: the end to try next, from the rest of the value down to nothing.
                if ($entering) {
                    $tried[$index] = $length;
                }
                if ($tried[$index] >= $position) {
                    $end = $tried[$index];
                    $tried[$index]--;
                }
            } elseif ($entering) {
                // One possibility each, covering nothing.
                if ($current->kind === self::KIND_NOT_AFTER) {
                    $end = self::matchesFrom($current->excluded, $text, $position) ? -1 : $position;
                } elseif ($current->kind === self::KIND_START) {
                    $end = $position === 0 ? $position : -1;
                } else {
                    $end = $position === $length ? $position : -1;
                }
            }
            if ($end >= 0) {
                $index++;
                $positions[$index] = $end;
                $entering = true;
            } else {
                $index--;
                $entering = false;
            }
        }
        return -1;
    }

    /**
     * Whether the elements match at some position from `position` on.
     *
     * @param Element[] $elements
     */
    private static function matchesFrom(array $elements, Text $text, int $position): bool
    {
        $positions = self::zeros(count($elements) + 1);
        $tried = self::zeros(count($elements) + 1);
        for ($at = $position; $at <= count($text->folded); $at++) {
            if (self::run($elements, $text, $at, $positions, $tried) >= 0) {
                return true;
            }
        }
        return false;
    }

    /**
     * The pattern's match that starts at `start`: where each piece starts and, last, where the match ends; null without
     * one. `positions` and `tried` are run's.
     *
     * @param int[] $positions
     * @param int[] $tried
     * @return int[]|null
     */
    private static function matchAt(Pattern $pattern, Text $text, int $start, array &$positions, array &$tried): ?array
    {
        $end = self::run($pattern->elements, $text, $start, $positions, $tried);
        if ($end < 0) {
            return null;
        }
        $bounds = [];
        for ($index = 0; $index < count($pattern->elements); $index++) {
            if ($pattern->elements[$index]->piece >= 0) {
                $bounds[] = $positions[$index];
            }
        }
        $bounds[] = $end;
        return $bounds;
    }

    /**
     * The first match of the pattern at or after `from` (see matchAt); null without one.
     *
     * @return int[]|null
     */
    private static function find(Pattern $pattern, Text $text, int $from): ?array
    {
        $positions = self::zeros(count($pattern->elements) + 1);
        $tried = self::zeros(count($pattern->elements) + 1);
        for ($start = $from; $start <= count($text->folded); $start++) {
            $bounds = self::matchAt($pattern, $text, $start, $positions, $tried);
            if ($bounds !== null) {
                return $bounds;
            }
        }
        return null;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Comparisons: `t < 2026-12-05`.

    private const DIGIT_0 = 0x30;
    private const DIGIT_9 = 0x39;

    private static function isDigit(int $codePoint): bool
    {
        return $codePoint >= self::DIGIT_0 && $codePoint <= self::DIGIT_9;
    }

    /**
     * The position after `count` digits at `at`, or -1 when there are fewer.
     *
     * @param int[] $units
     */
    private static function digits(array $units, int $at, int $count): int
    {
        for ($index = 0; $index < $count; $index++) {
            if ($at + $index >= count($units) || !self::isDigit($units[$at + $index])) {
                return -1;
            }
        }
        return $at + $count;
    }

    /**
     * The end of a date and time at `at`, as far as it is written: YYYY-MM, then -DD, then "T" or a space and HH,
     * then :MM, then :SS. -1 without at least YYYY-MM.
     *
     * @param int[] $units
     */
    private static function dateEnd(array $units, int $at): int
    {
        $end = self::digits($units, $at, 4);
        if ($end < 0 || $end >= count($units) || $units[$end] !== 0x2d) {
            return -1;
        }
        $end = self::digits($units, $end + 1, 2);
        if ($end < 0) {
            return -1;
        }
        $separators = [0x2d, -1, 0x3a, 0x3a];
        for ($part = 0; $part < count($separators); $part++) {
            if ($end >= count($units)) {
                break;
            }
            $separator = $units[$end];
            $fits = $part === 1 ? ($separator === 0x54 || $separator === 0x20) : ($separator === $separators[$part]);
            $next = $fits ? self::digits($units, $end + 1, 2) : -1;
            if ($next < 0) {
                break;
            }
            $end = $next;
        }
        return $end;
    }

    /**
     * The end of digits and then any ".digits" groups at `at`; `groups` gets the number of groups. -1 without a digit.
     *
     * @param int[] $units
     */
    private static function dottedEnd(array $units, int $at, int &$groups): int
    {
        $end = $at;
        while ($end < count($units) && self::isDigit($units[$end])) {
            $end++;
        }
        if ($end === $at) {
            return -1;
        }
        $count = 0;
        while ($end + 1 < count($units) && $units[$end] === 0x2e && self::isDigit($units[$end + 1])) {
            $end++;
            while ($end < count($units) && self::isDigit($units[$end])) {
                $end++;
            }
            $count++;
        }
        $groups = $count;
        return $end;
    }

    /**
     * @param int[] $units
     */
    private static function skipWhitespace(array $units, int $at): int
    {
        while ($at < count($units) && self::isWhitespace($units[$at])) {
            $at++;
        }
        return $at;
    }

    /**
     * Digits as a number: -1, 0 or 1 for a before, equal to or after b, whatever their length or leading zeros.
     *
     * @param int[] $a
     * @param int[] $b
     */
    private static function compareDigits(array $a, array $b): int
    {
        $startA = 0;
        while ($startA < count($a) - 1 && $a[$startA] === self::DIGIT_0) {
            $startA++;
        }
        $startB = 0;
        while ($startB < count($b) - 1 && $b[$startB] === self::DIGIT_0) {
            $startB++;
        }
        $lengthA = count($a) - $startA;
        $lengthB = count($b) - $startB;
        if ($lengthA !== $lengthB) {
            return $lengthA < $lengthB ? -1 : 1;
        }
        for ($index = 0; $index < $lengthA; $index++) {
            $difference = $a[$startA + $index] - $b[$startB + $index];
            if ($difference !== 0) {
                return $difference < 0 ? -1 : 1;
            }
        }
        return 0;
    }

    /**
     * Versions part by part, a missing part as 0: 1.8 is 1.8.0, before 1.8.7.
     *
     * @param int[] $a
     * @param int[] $b
     */
    private static function compareVersions(array $a, array $b): int
    {
        $partsA = self::splitUnits($a, 0x2e);
        $partsB = self::splitUnits($b, 0x2e);
        $zero = [self::DIGIT_0];
        for ($index = 0; $index < count($partsA) || $index < count($partsB); $index++) {
            $order = self::compareDigits($index < count($partsA) ? $partsA[$index] : $zero, $index < count($partsB) ? $partsB[$index] : $zero);
            if ($order !== 0) {
                return $order;
            }
        }
        return 0;
    }

    /**
     * @param int[] $units
     * @return int[][]
     */
    private static function splitUnits(array $units, int $separator): array
    {
        $parts = [];
        $start = 0;
        for ($index = 0; $index <= count($units); $index++) {
            if ($index === count($units) || $units[$index] === $separator) {
                $parts[] = array_slice($units, $start, $index - $start);
                $start = $index + 1;
            }
        }
        return $parts;
    }

    /**
     * A number as written: "-", digits (whitespace between them ignored) and "." or "," with decimals.
     *
     * @param int[] $units
     */
    private static function parseDecimal(array $units): Decimal
    {
        $decimal = new Decimal();
        $inFraction = false;
        for ($index = 0; $index < count($units); $index++) {
            $codePoint = $units[$index];
            if ($codePoint === 0x2d) {
                $decimal->negative = true;
            } elseif ($codePoint === 0x2e || $codePoint === 0x2c) {
                $inFraction = true;
            } elseif (self::isDigit($codePoint)) {
                if ($inFraction) {
                    $decimal->fraction[] = $codePoint;
                } else {
                    $decimal->whole[] = $codePoint;
                }
            }
        }
        while (count($decimal->fraction) > 0 && $decimal->fraction[count($decimal->fraction) - 1] === self::DIGIT_0) {
            array_pop($decimal->fraction);
        }
        $isZero = count($decimal->fraction) === 0;
        for ($index = 0; $index < count($decimal->whole); $index++) {
            if ($decimal->whole[$index] !== self::DIGIT_0) {
                $isZero = false;
            }
        }
        if ($isZero) {
            $decimal->negative = false;
        }
        return $decimal;
    }

    /** -1, 0 or 1 for a before, equal to or after b, exactly: no floating point. */
    private static function compareDecimals(Decimal $a, Decimal $b): int
    {
        if ($a->negative !== $b->negative) {
            return $a->negative ? -1 : 1;
        }
        $order = self::compareDigits($a->whole, $b->whole);
        if ($order === 0) {
            for ($index = 0; $index < count($a->fraction) || $index < count($b->fraction); $index++) {
                $digitA = $index < count($a->fraction) ? $a->fraction[$index] : self::DIGIT_0;
                $digitB = $index < count($b->fraction) ? $b->fraction[$index] : self::DIGIT_0;
                if ($digitA !== $digitB) {
                    $order = $digitA < $digitB ? -1 : 1;
                    break;
                }
            }
        }
        return $a->negative ? -$order : $order;
    }

    private const ORDER_NONE = 2;

    /**
     * How the value orders against the operand: -1 before, 0 equal, 1 after; ORDER_NONE when they cannot be compared.
     *
     * @param int[] $written
     */
    private static function orderAgainst(array $written, Text $text): int
    {
        if (self::isEmptyText($text)) {
            return -1;
        }
        $value = $text->raw;
        $start = self::skipWhitespace($value, 0);

        // "v1.8" is the version 1.8: a "v" before a dotted number is not part of it.
        $operand = $written;
        if (count($written) > 0 && ($written[0] === 0x76 || $written[0] === 0x56)) {
            $groups = 0;
            if (self::dottedEnd($written, 1, $groups) === count($written) && $groups >= 1) {
                $operand = array_slice($written, 1);
            }
        }

        // A date, at the operand's precision.
        if (self::dateEnd($operand, 0) === count($operand)) {
            $end = self::dateEnd($value, $start);
            if ($end < 0) {
                return self::ORDER_NONE;
            }
            $length = min($end - $start, count($operand));
            for ($index = 0; $index < $length; $index++) {
                $a = $value[$start + $index] === 0x54 ? 0x20 : $value[$start + $index];
                $b = $operand[$index] === 0x54 ? 0x20 : $operand[$index];
                if ($a !== $b) {
                    return $a < $b ? -1 : 1;
                }
            }
            return $end - $start < count($operand) ? -1 : 0;
        }

        // A version: two dots or more.
        $operandGroups = 0;
        if (self::dottedEnd($operand, 0, $operandGroups) === count($operand) && $operandGroups >= 2) {
            $at = $start < count($value) && ($value[$start] === 0x76 || $value[$start] === 0x56) ? $start + 1 : $start;
            $groups = 0;
            $end = self::dottedEnd($value, $at, $groups);
            return $end < 0 ? self::ORDER_NONE : self::compareVersions(array_slice($value, $at, $end - $at), $operand);
        }

        // A number; a value that is a version is compared as one, unless the operand is negative or has a decimal comma.
        $numberEnd = self::operandNumberEnd($operand);
        if ($numberEnd === count($operand)) {
            $plain = true;
            for ($index = 0; $index < count($operand); $index++) {
                if ($operand[$index] === 0x2d || $operand[$index] === 0x2c) {
                    $plain = false;
                }
            }
            if ($plain) {
                $at = $start < count($value) && ($value[$start] === 0x76 || $value[$start] === 0x56) ? $start + 1 : $start;
                $groups = 0;
                $end = self::dottedEnd($value, $at, $groups);
                if ($end >= 0 && $groups >= 2) {
                    return self::compareVersions(array_slice($value, $at, $end - $at), $operand);
                }
            }
            $end = self::valueNumberEnd($value, $start);
            return $end < 0 ? self::ORDER_NONE : self::compareDecimals(self::parseDecimal(array_slice($value, $start, $end - $start)), self::parseDecimal($operand));
        }

        // Text, by the collation.
        [$from, $to] = self::trimmedRange($value, 0, count($value));
        return self::compareUnits(array_slice($value, $from, $to - $from), $operand);
    }

    /**
     * The end of an operand that is a number ("-"? digits, then "." or "," and digits), or -1.
     *
     * @param int[] $operand
     */
    private static function operandNumberEnd(array $operand): int
    {
        $at = count($operand) > 0 && $operand[0] === 0x2d ? 1 : 0;
        $first = $at;
        while ($at < count($operand) && self::isDigit($operand[$at])) {
            $at++;
        }
        if ($at === $first) {
            return -1;
        }
        if ($at + 1 < count($operand) && ($operand[$at] === 0x2e || $operand[$at] === 0x2c) && self::isDigit($operand[$at + 1])) {
            $at++;
            while ($at < count($operand) && self::isDigit($operand[$at])) {
                $at++;
            }
        }
        return $at;
    }

    /**
     * The end of the number a value starts with at `at`: "-"? a digit, digits and whitespace, then "." or "," and digits. -1 without one.
     *
     * @param int[] $value
     */
    private static function valueNumberEnd(array $value, int $at): int
    {
        if ($at < count($value) && $value[$at] === 0x2d) {
            $at++;
        }
        if ($at >= count($value) || !self::isDigit($value[$at])) {
            return -1;
        }
        while ($at < count($value) && (self::isDigit($value[$at]) || self::isWhitespace($value[$at]))) {
            $at++;
        }
        if ($at + 1 < count($value) && ($value[$at] === 0x2e || $value[$at] === 0x2c) && self::isDigit($value[$at + 1])) {
            $at++;
            while ($at < count($value) && self::isDigit($value[$at])) {
                $at++;
            }
        }
        return $at;
    }

    private static function holds(Comparison $comparison, Text $text): bool
    {
        $order = self::orderAgainst($comparison->operand, $text);
        if ($order === self::ORDER_NONE) {
            return false;
        }
        if ($comparison->operator === "<") {
            return $order < 0;
        }
        if ($comparison->operator === "<=") {
            return $order <= 0;
        }
        if ($comparison->operator === ">") {
            return $order > 0;
        }
        return $order >= 0;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Collation: text in alphabetical order.

    private const CLASS_OTHER = 0;
    private const CLASS_NUMBER = 1;
    private const CLASS_LETTER = 2;

    /** The base letter of a folded code point: without its accents. */
    private static function stripAccents(int $folded): int
    {
        self::$stripMap ??= self::pairMap(Tables::STRIP);
        return self::$stripMap[$folded] ?? $folded;
    }

    /** A unit's weight among letters, or -1 when it is no letter. å ä ö follow z; other accents do not count. */
    private static function letterWeight(int $codePoint): int
    {
        $folded = self::fold($codePoint);
        self::$collationMap ??= self::pairMap(Tables::COLLATION);
        if (isset(self::$collationMap[$folded])) {
            return self::$collationMap[$folded];
        }
        $base = self::fold(self::stripAccents($folded));
        if ($base >= 0x61 && $base <= 0x7a) {
            return $base - 0x60;
        }
        if ($base >= 0x80 && self::isLetter($base)) {
            return 1000 + $base;
        }
        return -1;
    }

    /** Whether a code point outside ASCII is a letter. */
    private static function isLetter(int $codePoint): bool
    {
        $low = 0;
        $high = intdiv(count(Tables::LETTERS), 2) - 1;
        while ($low <= $high) {
            $middle = ($low + $high) >> 1;
            if ($codePoint < Tables::LETTERS[$middle * 2]) {
                $high = $middle - 1;
            } elseif ($codePoint > Tables::LETTERS[$middle * 2 + 1]) {
                $low = $middle + 1;
            } else {
                return true;
            }
        }
        return false;
    }

    /** The weight of a unit that is no letter or digit: whitespace first, then ASCII punctuation in its order, then the rest by code point. */
    private static function otherWeight(int $codePoint): int
    {
        if (self::isWhitespace($codePoint)) {
            return 0;
        }
        if (self::$punctuationMap === null) {
            self::$punctuationMap = [];
            for ($index = 0; $index < count(Tables::PUNCTUATION); $index++) {
                self::$punctuationMap[Tables::PUNCTUATION[$index]] ??= $index;
            }
        }
        if (isset(self::$punctuationMap[$codePoint])) {
            return 1 + self::$punctuationMap[$codePoint];
        }
        return 1000 + self::fold($codePoint);
    }

    /**
     * -1, 0 or 1 for a before, equal to or after b: whitespace, punctuation and symbols first, then numbers by value,
     * then letters a–z å ä ö whatever their case and accents, then other letters; text that begins another comes first.
     *
     * @param int[] $a
     * @param int[] $b
     */
    public static function compareUnits(array $a, array $b): int
    {
        $indexA = 0;
        $indexB = 0;
        while ($indexA < count($a) && $indexB < count($b)) {
            $digitA = self::isDigit($a[$indexA]);
            $digitB = self::isDigit($b[$indexB]);
            $weightA = $digitA ? -1 : self::letterWeight($a[$indexA]);
            $weightB = $digitB ? -1 : self::letterWeight($b[$indexB]);
            $classA = $digitA ? self::CLASS_NUMBER : ($weightA >= 0 ? self::CLASS_LETTER : self::CLASS_OTHER);
            $classB = $digitB ? self::CLASS_NUMBER : ($weightB >= 0 ? self::CLASS_LETTER : self::CLASS_OTHER);
            if ($classA !== $classB) {
                return $classA < $classB ? -1 : 1;
            }
            if ($classA === self::CLASS_NUMBER) {
                $endA = $indexA;
                while ($endA < count($a) && self::isDigit($a[$endA])) {
                    $endA++;
                }
                $endB = $indexB;
                while ($endB < count($b) && self::isDigit($b[$endB])) {
                    $endB++;
                }
                $order = self::compareDigits(array_slice($a, $indexA, $endA - $indexA), array_slice($b, $indexB, $endB - $indexB));
                if ($order !== 0) {
                    return $order;
                }
                $indexA = $endA;
                $indexB = $endB;
                continue;
            }
            $keyA = $classA === self::CLASS_LETTER ? $weightA : self::otherWeight($a[$indexA]);
            $keyB = $classB === self::CLASS_LETTER ? $weightB : self::otherWeight($b[$indexB]);
            if ($keyA !== $keyB) {
                return $keyA < $keyB ? -1 : 1;
            }
            $indexA++;
            $indexB++;
        }
        if ($indexA < count($a)) {
            return 1;
        }
        return $indexB < count($b) ? -1 : 0;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Parsing: a query as the terms that must match.

    private const MARK_LAZY = -1;
    private const MARK_GREEDY = -2;
    private const MARK_NOT_AFTER = -3;

    /**
     * A name as it is compared: trimmed, folded, without accents or lone combining marks.
     *
     * @param int[] $units
     * @return int[]
     */
    private static function normalizeName(array $units): array
    {
        $trimmed = self::trimUnits($units);
        $name = [];
        for ($index = 0; $index < count($trimmed); $index++) {
            $base = self::stripAccents(self::fold($trimmed[$index]));
            if ($base < self::FIRST_MARK || $base > self::LAST_MARK) {
                $name[] = $base;
            }
        }
        return $name;
    }

    /**
     * @param int[] $a
     * @param int[] $b
     */
    private static function sameUnits(array $a, array $b): bool
    {
        return $a === $b;
    }

    /**
     * @param int[] $units
     * @param int[] $beginning
     */
    private static function beginsWith(array $units, array $beginning): bool
    {
        if (count($units) < count($beginning)) {
            return false;
        }
        for ($index = 0; $index < count($beginning); $index++) {
            if ($units[$index] !== $beginning[$index]) {
                return false;
            }
        }
        return true;
    }

    /**
     * The columns with exactly this key or header; without any, the one column whose key or header begins with it.
     * A beginning that several columns share names none.
     *
     * @param int[] $name
     * @param ParsedColumn[] $columns
     * @return int[]
     */
    private static function namedColumns(array $name, array $columns): array
    {
        for ($index = 0; $index < count($name); $index++) {
            if ($name[$index] < 0) {
                return [];
            }
        }
        $wanted = self::normalizeName($name);
        if (count($wanted) === 0) {
            return [];
        }
        $exact = [];
        $beginning = [];
        for ($index = 0; $index < count($columns); $index++) {
            $column = $columns[$index];
            if (self::sameUnits($column->key, $wanted) || self::sameUnits($column->name, $wanted)) {
                $exact[] = $index;
            }
            if (self::beginsWith($column->key, $wanted) || self::beginsWith($column->name, $wanted)) {
                $beginning[] = $index;
            }
        }
        if (count($exact) > 0) {
            return $exact;
        }
        return count($beginning) === 1 ? $beginning : [];
    }

    private static function termSearchType(bool $hasMarker, bool $startsWith, bool $endsWith): string
    {
        if ($hasMarker) {
            return SearchType::REGEX;
        }
        if ($startsWith && $endsWith) {
            return SearchType::EQUALS;
        }
        if ($startsWith) {
            return SearchType::STARTS_WITH;
        }
        return $endsWith ? SearchType::ENDS_WITH : SearchType::CONTAINS;
    }

    /**
     * @param int[] $units
     * @return int[]
     */
    private static function foldAll(array $units): array
    {
        $folded = [];
        for ($index = 0; $index < count($units); $index++) {
            $folded[] = self::fold($units[$index]);
        }
        return $folded;
    }

    /**
     * @return Element[]
     */
    private static function emptyPiece(): array
    {
        // A piece without text still counts: it matches nothing, at its place.
        $nothing = new Element(self::KIND_CHAR);
        $nothing->alternatives = [[]];
        return [$nothing];
    }

    /**
     * @param Element[] $elements
     */
    private static function addPiece(Pattern $pattern, array $elements, bool $wildcard): void
    {
        $elements[0]->piece = count($pattern->wildcards);
        $pattern->wildcards[] = $wildcard;
        for ($index = 0; $index < count($elements); $index++) {
            $pattern->elements[] = $elements[$index];
        }
    }

    /**
     * @param int[] $written
     */
    private static function addWritten(Pattern $pattern, array $written): void
    {
        $elements = self::literalElements($written);
        self::addPiece($pattern, count($elements) > 0 ? $elements : self::emptyPiece(), false);
        for ($index = 0; $index < count($written); $index++) {
            $pattern->text[] = self::fold($written[$index]);
        }
    }

    /**
     * A term's text (code points and markers) as a pattern in `columns`.
     *
     * @param int[] $text
     * @param int[]|null $columns
     */
    private static function buildPattern(array $text, bool $startsWith, bool $endsWith, ?array $columns): Pattern
    {
        $pattern = new Pattern(SearchType::CONTAINS, $columns);

        // The text between the markers: parts[0], then one part after each marker.
        $parts = [[]];
        $markers = [];
        for ($index = 0; $index < count($text); $index++) {
            if ($text[$index] < 0) {
                $markers[] = $text[$index];
                $parts[] = [];
            } else {
                $parts[count($parts) - 1][] = $text[$index];
            }
        }

        // An exclusion with nothing before it holds at the end of any value, so it is read from the value's start.
        if ($startsWith) {
            self::addPiece($pattern, [new Element(self::KIND_START), new Element(self::KIND_SPACES)], false);
        } elseif (count($markers) > 0 && $markers[0] === self::MARK_NOT_AFTER && count($parts[0]) === 0) {
            self::addPiece($pattern, [new Element(self::KIND_START)], false);
        }
        self::addWritten($pattern, $parts[0]);
        for ($index = 0; $index < count($markers); $index++) {
            if ($markers[$index] === self::MARK_NOT_AFTER) {
                // The text up to the next marker must not come after this point; it is not written text.
                $excluded = self::trimUnits($parts[$index + 1]);
                if (count($excluded) > 0) {
                    $notAfter = new Element(self::KIND_NOT_AFTER);
                    $notAfter->excluded = self::literalElements($excluded);
                    self::addPiece($pattern, [$notAfter], false);
                }
            } else {
                self::addPiece($pattern, [new Element($markers[$index] === self::MARK_GREEDY ? self::KIND_GREEDY : self::KIND_LAZY)], true);
                self::addWritten($pattern, $parts[$index + 1]);
            }
        }
        if ($endsWith) {
            self::addPiece($pattern, [new Element(self::KIND_SPACES), new Element(self::KIND_END)], false);
        }
        $pattern->searchType = self::termSearchType(count($markers) > 0, $startsWith, $endsWith);
        return $pattern;
    }

    private const OPERATORS = ["<=", ">=", "=<", "=>", "<", ">"];

    /**
     * The operator written at `at`: its index in OPERATORS, or -1.
     *
     * @param int[] $body
     */
    private static function operatorAt(array $body, int $at): int
    {
        for ($index = 0; $index < count(self::OPERATORS); $index++) {
            $operator = self::OPERATORS[$index];
            $fits = $at + strlen($operator) <= count($body);
            for ($offset = 0; $fits && $offset < strlen($operator); $offset++) {
                if ($body[$at + $offset] !== ord($operator[$offset])) {
                    $fits = false;
                }
            }
            if ($fits) {
                return $index;
            }
        }
        return -1;
    }

    /**
     * `name < value`, with or without a colon after the name, the name starting at `from`: the shortest name that fits.
     *
     * @param int[] $body
     */
    private static function comparisonFrom(array $body, int $from): ?ComparisonTerm
    {
        for ($nameEnd = $from + 1; $nameEnd <= count($body); $nameEnd++) {
            $last = $body[$nameEnd - 1];
            if ($last === 0x3c || $last === 0x3e || $last === 0x3a) {
                return null;
            }
            $at = self::skipWhitespace($body, $nameEnd);
            if ($at < count($body) && $body[$at] === 0x3a) {
                $at = self::skipWhitespace($body, $at + 1);
            }
            $operator = self::operatorAt($body, $at);
            if ($operator >= 0) {
                $written = self::OPERATORS[$operator];
                $operand = array_slice($body, self::skipWhitespace($body, $at + strlen($written)));
                return new ComparisonTerm(array_slice($body, $from, $nameEnd - $from), $written === "=<" ? "<=" : ($written === "=>" ? ">=" : $written), $operand);
            }
        }
        return null;
    }

    /**
     * null for a term that asks for nothing (yet), e.g. "^" or "prio:".
     *
     * @param int[] $source
     * @param ParsedColumn[] $columns
     */
    private static function parseTerm(array $source, array $columns): ?Term
    {
        // A leading "-" is "^"; a trailing "@", "£" or "€" is "$".
        $startsWith = count($source) > 0 && $source[0] === 0x2d;
        $lastUnit = count($source) > 0 ? $source[count($source) - 1] : 0;
        $endsWith = $lastUnit === 0x40 || $lastUnit === 0xa3 || $lastUnit === 0x20ac;
        $from = $startsWith ? 1 : 0;
        $to = max($from, $endsWith ? count($source) - 1 : count($source));
        $written = array_slice($source, $from, $to - $from);

        // The markers. A "!" that begins the term, or the value after its first colon, is short for "*!":
        // nothing but whitespace and "^" may stand between it and the term's start or that colon.
        $text = [];
        $bangMayExclude = true;
        $colonSeen = false;
        $index = 0;
        while ($index < count($written)) {
            $codePoint = $written[$index];
            $next = $index + 1 < count($written) ? $written[$index + 1] : -1;
            if ($codePoint === 0x5c && ($next === 0x5e || $next === 0x24 || $next === 0x2a || $next === 0x25 || $next === 0x26 || $next === 0x21)) {
                $text[] = $next;
                $bangMayExclude = false;
                $index += 2;
                continue;
            }
            if ($codePoint === 0x5e) {
                $startsWith = true;
                $index++;
                continue;
            }
            if ($codePoint === 0x24) {
                $endsWith = true;
                $bangMayExclude = false;
                $index++;
                continue;
            }
            if ($codePoint === 0x2a || $codePoint === 0x25) {
                $end = $index;
                while ($end < count($written) && ($written[$end] === 0x2a || $written[$end] === 0x25)) {
                    $end++;
                }
                if ($end < count($written) && $written[$end] === 0x21) {
                    $text[] = self::MARK_NOT_AFTER;
                    $end++;
                } else {
                    $text[] = $end - $index > 1 ? self::MARK_GREEDY : self::MARK_LAZY;
                }
                $bangMayExclude = false;
                $index = $end;
                continue;
            }
            if ($codePoint === 0x21 && $bangMayExclude) {
                $text[] = self::MARK_NOT_AFTER;
                $bangMayExclude = false;
                $index++;
                continue;
            }
            $text[] = $codePoint;
            if ($codePoint === 0x3a && !$colonSeen) {
                $colonSeen = true;
                $bangMayExclude = true;
            } elseif (!self::isWhitespace($codePoint)) {
                $bangMayExclude = false;
            }
            $index++;
        }

        // A row may match a term in one column and not in another, so an exclusion at the start is read for the whole row.
        $trimmed = self::trimMarked($text);
        $negated = count($trimmed) > 0 && $trimmed[0] === self::MARK_NOT_AFTER;
        $body = self::trimMarked($negated ? array_slice($trimmed, 1) : $trimmed);
        if (count($body) === 0) {
            return null;
        }

        // A comparison: only when the name before the operator is a column.
        $hasMarker = false;
        for ($unit = 0; $unit < count($body); $unit++) {
            if ($body[$unit] < 0) {
                $hasMarker = true;
            }
        }
        if (!$hasMarker) {
            $comparison = $body[0] === 0x5c ? self::comparisonFrom($body, 1) : null;
            if ($comparison === null) {
                $comparison = self::comparisonFrom($body, 0);
            }
            if ($comparison !== null) {
                $named = self::namedColumns($comparison->name, $columns);
                if (count($named) > 0) {
                    $operand = self::trimUnits($comparison->operand);
                    if (count($operand) === 0) {
                        return null;
                    }
                    $pattern = new Pattern(SearchType::EQUALS, $named);
                    $pattern->comparison = new Comparison($comparison->operator, $operand);
                    return new Term([$pattern], $negated);
                }
            }
        }

        $anywhere = self::buildPattern($body, $startsWith, $endsWith, null);
        $colon = -1;
        for ($unit = 0; $unit < count($body) && $colon < 0; $unit++) {
            if ($body[$unit] === 0x3a) {
                $colon = $unit;
            }
        }
        if ($colon < 0) {
            return new Term([$anywhere], $negated);
        }
        $columnsOnly = $body[0] === 0x5c;
        $nameStart = $columnsOnly ? 1 : 0;
        $named = self::namedColumns(array_slice($body, $nameStart, $colon - $nameStart), $columns);
        if (count($named) === 0) {
            return new Term([$anywhere], $negated);
        }
        $value = self::trimMarked(array_slice($body, $colon + 1));
        $valueNegated = count($value) > 0 && $value[0] === self::MARK_NOT_AFTER;
        $excluded = self::trimMarked($valueNegated ? array_slice($value, 1) : $value);
        if (count($excluded) === 0) {
            return null;
        }
        $inColumns = self::buildPattern($excluded, $startsWith, $endsWith, $named);
        if ($valueNegated) {
            return new Term([$inColumns], !$negated);
        }
        return new Term($columnsOnly ? [$inColumns] : [$inColumns, $anywhere], $negated);
    }

    /**
     * Without the whitespace around it; a marker is not whitespace.
     *
     * @param int[] $text
     * @return int[]
     */
    private static function trimMarked(array $text): array
    {
        $start = 0;
        $end = count($text);
        while ($start < $end && $text[$start] >= 0 && self::isWhitespace($text[$start])) {
            $start++;
        }
        while ($end > $start && $text[$end - 1] >= 0 && self::isWhitespace($text[$end - 1])) {
            $end--;
        }
        return array_slice($text, $start, $end - $start);
    }

    /**
     * [start, end) of the query's "|" parts, trimmed, without empty ones.
     *
     * @param int[] $units
     * @return array<int, array{0: int, 1: int}>
     */
    private static function splitParts(array $units): array
    {
        $parts = [];
        $start = 0;
        for ($index = 0; $index <= count($units); $index++) {
            if ($index === count($units) || $units[$index] === 0x7c) {
                $range = self::trimmedRange($units, $start, $index);
                if ($range[0] < $range[1]) {
                    $parts[] = $range;
                }
                $start = $index + 1;
            }
        }
        return $parts;
    }

    /**
     * The terms between unescaped "&" (so "&&" too); "\&" is the character.
     *
     * @param int[] $part
     * @return int[][]
     */
    private static function splitTerms(array $part): array
    {
        $terms = [];
        $term = [];
        $index = 0;
        while ($index < count($part)) {
            if ($part[$index] === 0x5c && $index + 1 < count($part) && $part[$index + 1] === 0x26) {
                $term[] = 0x5c;
                $term[] = 0x26;
                $index += 2;
            } elseif ($part[$index] === 0x26) {
                if (count($term) > 0) {
                    $terms[] = $term;
                }
                $term = [];
                $index++;
            } else {
                $term[] = $part[$index];
                $index++;
            }
        }
        if (count($term) > 0) {
            $terms[] = $term;
        }
        return $terms;
    }

    /**
     * @param Column[] $columns
     * @return ParsedColumn[]
     */
    private static function parseColumns(array $columns): array
    {
        $parsed = [];
        for ($index = 0; $index < count($columns); $index++) {
            $column = $columns[$index];
            $parsed[] = new ParsedColumn(
                self::normalizeName(self::decode($column->key)->raw),
                self::normalizeName(self::decode($column->name ?? "")->raw),
                $column->namedOnly,
                $column->weight,
            );
        }
        return $parsed;
    }

    /**
     * @param Column[] $columns
     * @return string[]
     */
    private static function columnKeys(array $columns): array
    {
        $keys = [];
        for ($index = 0; $index < count($columns); $index++) {
            $keys[] = $columns[$index]->key;
        }
        return $keys;
    }

    /**
     * The query in the search syntax. `columns` describes a row's values in order.
     *
     * @param Column[] $columns
     */
    public static function compile(string $query, array $columns): Query
    {
        $units = self::decode($query)->raw;
        $parsedColumns = self::parseColumns($columns);
        $ranges = self::splitParts($units);
        $parts = [];
        for ($index = 0; $index < count($ranges); $index++) {
            $terms = [];
            $sources = self::splitTerms(array_slice($units, $ranges[$index][0], $ranges[$index][1] - $ranges[$index][0]));
            for ($source = 0; $source < count($sources); $source++) {
                $term = self::parseTerm(self::trimUnits($sources[$source]), $parsedColumns);
                if ($term !== null) {
                    $terms[] = $term;
                }
            }
            if (count($terms) > 0) {
                $parts[] = $terms;
            }
        }
        return new Query($parts, $parsedColumns, self::columnKeys($columns), count($ranges) === 0);
    }

    /**
     * The query as plain text: each "|" part is searched as it is written, by one search type (contains, equals,
     * notEquals, startsWith or endsWith) in the columns that are not `namedOnly`.
     *
     * @param Column[] $columns
     */
    public static function compileLiteral(string $query, string $searchType, array $columns): Query
    {
        $units = self::decode($query)->raw;
        $ranges = self::splitParts($units);
        $parts = [];
        for ($index = 0; $index < count($ranges); $index++) {
            $written = array_slice($units, $ranges[$index][0], $ranges[$index][1] - $ranges[$index][0]);
            $pattern = new Pattern($searchType, null);
            $pattern->wildcards = [false];
            $pattern->text = self::foldAll($written);
            $pattern->inverted = $searchType === SearchType::NOT_EQUALS;
            if ($searchType === SearchType::STARTS_WITH || $searchType === SearchType::EQUALS || $searchType === SearchType::NOT_EQUALS) {
                $pattern->elements[] = new Element(self::KIND_START);
            }
            $elements = self::literalElements($written);
            for ($unit = 0; $unit < count($elements); $unit++) {
                $pattern->elements[] = $elements[$unit];
            }
            if ($searchType === SearchType::ENDS_WITH || $searchType === SearchType::EQUALS || $searchType === SearchType::NOT_EQUALS) {
                $pattern->elements[] = new Element(self::KIND_END);
            }
            $pattern->elements[0]->piece = 0;
            $parts[] = [new Term([$pattern], false)];
        }
        return new Query($parts, self::parseColumns($columns), self::columnKeys($columns), count($ranges) === 0);
    }

    /**
     * The query's "|" parts as text: trimmed, without empty ones.
     *
     * @return string[]
     */
    public static function splitQuery(string $query): array
    {
        $text = self::decode($query);
        $ranges = self::splitParts($text->raw);
        $parts = [];
        for ($index = 0; $index < count($ranges); $index++) {
            $start = $text->offsets[$ranges[$index][0]];
            $parts[] = substr($query, $start, $text->offsets[$ranges[$index][1]] - $start);
        }
        return $parts;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Matching and ranking a row.

    private static function textAt(Row $row, int $index): ?Text
    {
        if ($index >= count($row->values)) {
            return null;
        }
        if (!array_key_exists($index, $row->texts)) {
            $value = $row->values[$index];
            $row->texts[$index] = $value === null ? null : self::decode($value);
        }
        return $row->texts[$index];
    }

    private static function searchesColumn(Pattern $pattern, Query $query, int $column): bool
    {
        if ($pattern->columns !== null) {
            for ($index = 0; $index < count($pattern->columns); $index++) {
                if ($pattern->columns[$index] === $column) {
                    return true;
                }
            }
            return false;
        }
        return $column >= count($query->columns) || !$query->columns[$column]->namedOnly;
    }

    private static function emptyText(): Text
    {
        return self::$empty ??= new Text([], [], [0]);
    }

    /** Whether the pattern matches the value. A missing value (null) is tested by a comparison only, as empty. */
    private static function testPattern(Pattern $pattern, ?Text $text): bool
    {
        if ($pattern->comparison !== null) {
            return self::holds($pattern->comparison, $text === null ? self::emptyText() : $text);
        }
        if ($text === null) {
            return false;
        }
        return (self::find($pattern, $text, 0) !== null) !== $pattern->inverted;
    }

    /**
     * Whether the term matches the row. A row is read with its columns: one that has fewer values than there are columns
     * has missing values for the rest.
     */
    private static function termMatches(Term $term, Query $query, Row $row): bool
    {
        $count = max(count($row->values), count($query->columns));
        for ($index = 0; $index < count($term->patterns); $index++) {
            $pattern = $term->patterns[$index];
            for ($column = 0; $column < $count; $column++) {
                if (self::searchesColumn($pattern, $query, $column) && self::testPattern($pattern, self::textAt($row, $column))) {
                    return !$term->negated;
                }
            }
        }
        return $term->negated;
    }

    /**
     * Whether a row matches: any "|" part whose terms all match. Values are tested one by one, so a term never spans two
     * values; a column without a value is missing. A query without terms matches everything.
     *
     * @param array<int, string|null> $values
     */
    public static function matches(Query $query, array $values): bool
    {
        if (count($query->parts) === 0) {
            return true;
        }
        $row = new Row($values);
        for ($part = 0; $part < count($query->parts); $part++) {
            $terms = $query->parts[$part];
            $all = true;
            for ($term = 0; $term < count($terms) && $all; $term++) {
                $all = self::termMatches($terms[$term], $query, $row);
            }
            if ($all) {
                return true;
            }
        }
        return false;
    }

    /** How alike the value and what the pattern found in it are: 1 for the value itself, less the less of it matched. */
    private static function similarityOf(Pattern $pattern, Text $text): float
    {
        if ($pattern->comparison !== null || $pattern->searchType === SearchType::EQUALS) {
            return 1.0;
        }
        $length = count($text->raw);
        $ratio = $length === 0 ? 1.0 : min(1.0, (float) (count($pattern->text) / $length));
        if ($pattern->searchType === SearchType::STARTS_WITH) {
            return 0.95 + $ratio * 0.05;
        }
        if ($pattern->searchType === SearchType::ENDS_WITH) {
            return 0.85 + $ratio * 0.15;
        }
        if ($pattern->searchType === SearchType::REGEX) {
            return 0.5 + $ratio * 0.5;
        }
        if ($pattern->searchType === SearchType::NOT_EQUALS) {
            return $ratio;
        }
        if (self::sameUnits($text->folded, $pattern->text)) {
            return 1.0;
        }
        // The first match that covers something; a match of nothing (every written character was optional) ranks lowest.
        $bounds = self::find($pattern, $text, 0);
        while ($bounds !== null && $bounds[count($bounds) - 1] === $bounds[0]) {
            $bounds = self::find($pattern, $text, $bounds[0] + 1);
        }
        if ($bounds === null) {
            return 0.3;
        }
        $start = $bounds[0];
        $end = $bounds[count($bounds) - 1];
        $matched = (float) (($end - $start) / $length);
        if ($start === 0) {
            return 0.9 + $matched * 0.1;
        }
        if ($text->raw[$start - 1] === 0x20) {
            return 0.8 + $matched * 0.2;
        }
        $base = 0.7 + $matched * 0.3;
        $penalty = (float) ($start / $length) * 0.5;
        return max(0.3, $base * (1 - $penalty));
    }

    private static function scoreTerm(Term $term, Query $query, Row $row): ?Score
    {
        if ($term->negated) {
            // As in matching: no value of the row may match, also those beyond the columns.
            return self::termMatches($term, $query, $row) && count($query->columns) > 0 ? new Score(0, 1.0) : null;
        }
        for ($index = 0; $index < count($term->patterns); $index++) {
            $pattern = $term->patterns[$index];
            for ($column = 0; $column < count($query->columns); $column++) {
                if (!self::searchesColumn($pattern, $query, $column)) {
                    continue;
                }
                $text = self::textAt($row, $column);
                if (self::testPattern($pattern, $text)) {
                    return new Score($column, self::similarityOf($pattern, $text === null ? self::emptyText() : $text) * $query->columns[$column]->weight);
                }
            }
        }
        return null;
    }

    /**
     * The row's match with its similarity: of the first matching column, the weakest of a part's "&" terms, the best
     * of the "|" parts. Only the values of the query's columns rank (an excluded term still looks at every value, as
     * matching does, so a row that ranks also matches). null when the row does not match; a blank
     * query ranks nothing, one without any terms (e.g. "^") everything, as a match of the first column.
     *
     * @param array<int, string|null> $values
     */
    public static function score(Query $query, array $values): ?Score
    {
        if (count($query->parts) === 0) {
            return $query->blank || count($query->columns) === 0 ? null : new Score(0, 1.0);
        }
        $row = new Row($values);
        $best = null;
        for ($part = 0; $part < count($query->parts); $part++) {
            $terms = $query->parts[$part];
            $weakest = null;
            for ($term = 0; $term < count($terms); $term++) {
                $scored = self::scoreTerm($terms[$term], $query, $row);
                if ($scored === null) {
                    $weakest = null;
                    break;
                }
                if ($weakest === null || $scored->similarity < $weakest->similarity) {
                    $weakest = $scored;
                }
            }
            if ($weakest !== null && ($best === null || $weakest->similarity > $best->similarity)) {
                $best = $weakest;
            }
        }
        return $best;
    }

    // -----------------------------------------------------------------------------------------------------------------
    // Marks: what a search matched in a text.

    private const MIN_MARKED_LENGTH = 2;

    /**
     * What the query marks in a text, or in the text of the column with this key; null when there is nothing to mark.
     * Excluded terms mark nothing; a term over every column needs two characters of text, a column term one.
     */
    public static function highlight(Query $query, ?string $columnKey): ?Highlight
    {
        $column = -1;
        for ($index = 0; $index < count($query->columnKeys) && $column < 0; $index++) {
            if ($query->columnKeys[$index] === $columnKey) {
                $column = $index;
            }
        }
        $markedPatterns = [];
        $markedComparisons = [];
        for ($part = 0; $part < count($query->parts); $part++) {
            for ($term = 0; $term < count($query->parts[$part]); $term++) {
                if ($query->parts[$part][$term]->negated) {
                    continue;
                }
                $patterns = $query->parts[$part][$term]->patterns;
                for ($index = 0; $index < count($patterns); $index++) {
                    $pattern = $patterns[$index];
                    $searched = $pattern->columns !== null
                        ? ($column >= 0 && self::searchesColumn($pattern, $query, $column))
                        : ($column < 0 || !$query->columns[$column]->namedOnly);
                    if (!$searched) {
                        continue;
                    }
                    if ($pattern->comparison !== null) {
                        $markedComparisons[] = $pattern->comparison;
                    } elseif (count($pattern->text) >= ($pattern->columns !== null ? 1 : self::MIN_MARKED_LENGTH)) {
                        $markedPatterns[] = $pattern;
                    }
                }
            }
        }
        return count($markedPatterns) === 0 && count($markedComparisons) === 0 ? null : new Highlight($markedPatterns, $markedComparisons);
    }

    /** Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them; null when there are none. */
    public static function literalHighlight(string $query): ?Highlight
    {
        $units = self::decode($query)->raw;
        $ranges = self::splitParts($units);
        $markedPatterns = [];
        for ($index = 0; $index < count($ranges); $index++) {
            $written = array_slice($units, $ranges[$index][0], $ranges[$index][1] - $ranges[$index][0]);
            if (count($written) < self::MIN_MARKED_LENGTH) {
                continue;
            }
            $pattern = new Pattern(SearchType::CONTAINS, null);
            $pattern->elements = self::literalElements($written);
            $pattern->wildcards = [false];
            $pattern->text = self::foldAll($written);
            $pattern->elements[0]->piece = 0;
            $markedPatterns[] = $pattern;
        }
        return count($markedPatterns) === 0 ? null : new Highlight($markedPatterns, []);
    }

    /**
     * The marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise every match of
     * the patterns, piece by piece, telling what a wildcard covered from the written text.
     *
     * @return Mark[]
     */
    public static function marks(Highlight $marked, string $value): array
    {
        $text = self::decode($value);
        $found = [];
        if (!self::isEmptyText($text)) {
            for ($index = 0; $index < count($marked->comparisons); $index++) {
                if (self::holds($marked->comparisons[$index], $text)) {
                    [$start, $end] = self::trimmedRange($text->raw, 0, count($text->raw));
                    $found[] = new Mark($text->offsets[$start], $text->offsets[$end], false);
                    return $found;
                }
            }
        }
        $length = count($text->raw);
        $positions = [];
        $tried = [];
        for ($index = 0; $index < count($marked->patterns); $index++) {
            $positions[] = self::zeros(count($marked->patterns[$index]->elements) + 1);
            $tried[] = self::zeros(count($marked->patterns[$index]->elements) + 1);
        }
        $from = 0;
        while ($from <= $length && count($marked->patterns) > 0) {
            // The leftmost match; at the same place, the first pattern's.
            $bounds = null;
            $pattern = $marked->patterns[0];
            for ($start = $from; $start <= $length && $bounds === null; $start++) {
                for ($index = 0; $index < count($marked->patterns) && $bounds === null; $index++) {
                    $pattern = $marked->patterns[$index];
                    $bounds = self::matchAt($pattern, $text, $start, $positions[$index], $tried[$index]);
                }
            }
            if ($bounds === null) {
                break;
            }
            for ($piece = 0; $piece < count($pattern->wildcards); $piece++) {
                if ($bounds[$piece + 1] > $bounds[$piece]) {
                    $found[] = new Mark($text->offsets[$bounds[$piece]], $text->offsets[$bounds[$piece + 1]], $pattern->wildcards[$piece]);
                }
            }
            $end = $bounds[count($bounds) - 1];
            $from = $end > $bounds[0] ? $end : $end + 1;
        }
        return $found;
    }

    /** -1, 0 or 1 for a before, equal to or after b in alphabetical order (see compareUnits). */
    public static function compareText(string $a, string $b): int
    {
        return self::compareUnits(self::decode($a)->raw, self::decode($b)->raw);
    }
}
