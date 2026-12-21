<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * The search, as spec/search.md defines it: the reference js/src/search/core.ts ported function by function, with
 * the same names and order. It uses no locale or multi-byte functions, only arrays of code points and the tables of
 * spec/tables.json; as the reference does, it searches a value with a pattern as a regular expression where that is
 * exact and bounded. The public API is Query, Highlight and Search.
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

    private const ASCII_UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
    private const ASCII_LOWER = "abcdefghijklmnopqrstuvwxyz";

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

    /** @var array<int, int[][]> A character as the only alternative of itself, by its folded code point. */
    private static array $strictAlternatives = [];

    /** @var array<int, string>|null See plainLetters(). */
    private static ?array $plainLetters = null;

    /** @var array<string, string>|null See plainMap(). */
    private static ?array $plainMap = null;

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
        // The table's ASCII entries, without looking them up: most units are ASCII.
        if ($codePoint < 0x80) {
            return $codePoint === 0x20 || ($codePoint >= 0x09 && $codePoint <= 0x0d);
        }
        self::$whitespaceSet ??= array_fill_keys(Tables::WHITESPACE, true);
        return isset(self::$whitespaceSet[$codePoint]);
    }

    /** A separator: whitespace, "_" or "-". Where separators are ignored, a value's may be skipped and a query's are optional. */
    private static function isSeparator(int $codePoint): bool
    {
        return $codePoint === 0x5f || $codePoint === 0x2d || self::isWhitespace($codePoint);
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
     * "o" + U+0308 is the one unit "ö". Only marks and the query's parts need to know where a unit is in the
     * string: without `withOffsets` the text has none.
     */
    public static function decode(string $text, bool $withOffsets = true): Text
    {
        $length = strlen($text);
        if ($length === 0) {
            return new Text([], [], [0]);
        }
        // The bytes as numbers (from 1 on), as they are and with ASCII letters in lower case: read natively, so that
        // an ASCII byte, which is its own unit and folds to its other case, costs no arithmetic here.
        $bytes = unpack("C*", $text);
        if (max($bytes) < 0x80) {
            // Most text is ASCII: every byte is a unit and nothing composes. Without capitals, it is its own fold.
            $raw = array_values($bytes);
            $folded = strpbrk($text, self::ASCII_UPPER) === false ? $raw : array_values(unpack("C*", strtr($text, self::ASCII_UPPER, self::ASCII_LOWER)));
            return new Text($raw, $folded, $withOffsets ? range(0, $length) : []);
        }
        $lower = unpack("C*", strtr($text, self::ASCII_UPPER, self::ASCII_LOWER));
        $raw = [];
        $folded = [];
        $offsets = [];
        // Where the next sequence can begin: the bytes before it belong to the sequence that was read last.
        $next = 1;
        foreach ($bytes as $place => $byte) {
            if ($byte < 0x80) {
                $raw[] = $byte;
                $folded[] = $lower[$place];
                if ($withOffsets) {
                    $offsets[] = $place - 1;
                }
                continue;
            }
            if ($place < $next) {
                continue;
            }
            $codePoint = self::sequenceAt($text, $place - 1, $length);
            if ($codePoint < 0) {
                $codePoint = self::REPLACEMENT;
            } else {
                $next = $place + ($codePoint < 0x800 ? 2 : ($codePoint < 0x10000 ? 3 : 4));
            }
            $count = count($raw);
            if ($codePoint >= self::FIRST_MARK && $codePoint <= self::LAST_MARK && $count > 0) {
                $composed = self::compose($raw[$count - 1], $codePoint);
                if ($composed >= 0) {
                    $raw[$count - 1] = $composed;
                    $folded[$count - 1] = self::fold($composed);
                    continue;
                }
            }
            $raw[] = $codePoint;
            $folded[] = self::fold($codePoint);
            if ($withOffsets) {
                $offsets[] = $place - 1;
            }
        }
        if ($withOffsets) {
            $offsets[] = $length;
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
    /** Like KIND_SPACES, but any run of separators: made only where separators are ignored. */
    private const KIND_SEPARATORS = 7;

    /** In an alternative: one whitespace character. */
    private const ANY_WHITESPACE = -1;

    /**
     * The alternatives a written character finds: itself, or what the accents table gives.
     *
     * @return int[][]
     */
    private static function alternativesOf(int $folded): array
    {
        // The table as a map, read once.
        self::$accentsMap ??= self::accentsTable();
        // Remembered, so that the elements of one character share one list: a long query would mostly be lists.
        return self::$accentsMap[$folded] ??= [[$folded]];
    }

    /**
     * The accents table: the alternatives by the folded code point of the written character.
     *
     * @return array<int, int[][]>
     */
    private static function accentsTable(): array
    {
        $accents = [];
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
            $accents[$key] ??= $alternatives;
        }
        return $accents;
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
     * whitespace, and every character finds its accent alternatives. `strict`: every character only as it is written.
     *
     * @param int[] $written
     * @return Element[]
     */
    private static function literalElements(array $written, bool $strict, bool $separators): array
    {
        $elements = [];
        $spaced = false;
        for ($index = 0; $index < count($written); $index++) {
            $codePoint = $written[$index];
            if ($strict) {
                // Every character as it is written: only its case is free.
                $char = new Element(self::KIND_CHAR);
                $folded = self::fold($codePoint);
                // Remembered, as in alternativesOf.
                $char->alternatives = self::$strictAlternatives[$folded] ??= [[$folded]];
                $elements[] = $char;
                continue;
            }
            if ($separators ? self::isSeparator($codePoint) : self::isWhitespace($codePoint)) {
                if (!$spaced) {
                    $elements[] = new Element($separators ? self::KIND_SEPARATORS : self::KIND_SPACES);
                    $spaced = true;
                }
                continue;
            }
            if ($index > 0 && self::isUpper($codePoint) && self::isLowerOrDigit($written[$index - 1])) {
                if (!$spaced || !$separators) {
                    $elements[] = new Element($separators ? self::KIND_SEPARATORS : self::KIND_SPACES);
                }
            } elseif ($separators && !$spaced && count($elements) > 0) {
                // Where separators are ignored, a value's may stand between any two written characters.
                $elements[] = new Element(self::KIND_SEPARATORS);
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
        return array_fill(0, $count, 0);
    }

    /** The most places a search remembers failures in: beyond it, it searches without remembering. */
    private const MOST_REMEMBERED = 1 << 22;

    /**
     * Where a search of one value has failed: a place per element and position, as the bytes of a string. An element
     * that could not be matched from a position cannot be matched from it later either, however the search got there,
     * so it is not tried again. This changes no answer; without it, wildcards make a search try the same places over
     * and over.
     *
     * @param Element[] $elements
     */
    private static function failures(array $elements, Text $text, bool $remembers): ?string
    {
        $places = count($elements) * (count($text->folded) + 1);
        return $remembers && $places <= self::MOST_REMEMBERED ? str_repeat("\0", $places) : null;
    }

    /**
     * The end of the match of `elements` that starts at `start`, or -1. `positions` gets where each element begins and,
     * last, where the match ends; `tried` is the matcher's own memory. Both need a place per element and one more.
     * `failed` is failures() for this value, or null.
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
    private static function run(array $elements, Text $text, int $start, array &$positions, array &$tried, ?string &$failed): int
    {
        $count = count($elements);
        $folded = $text->folded;
        $length = count($folded);
        $width = $length + 1;
        $index = 0;
        $entering = true;
        $positions[0] = $start;
        while ($index >= 0) {
            if ($index === $count) {
                return $positions[$count];
            }
            $current = $elements[$index];
            $kind = $current->kind;
            $position = $positions[$index];
            $end = -1;
            if ($entering && $failed !== null && $failed[$index * $width + $position] === "\1") {
                // Known to fail from here.
            } elseif ($kind === self::KIND_CHAR) {
                // tried: the next alternative.
                $alternatives = $current->alternatives;
                $alternative = $entering ? 0 : $tried[$index];
                while ($alternative < count($alternatives) && $end < 0) {
                    $at = $position;
                    $matched = true;
                    foreach ($alternatives[$alternative] as $item) {
                        if ($at >= $length || ($item === self::ANY_WHITESPACE ? !self::isWhitespace($folded[$at]) : $folded[$at] !== $item)) {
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
            } elseif ($kind === self::KIND_SPACES || $kind === self::KIND_SEPARATORS) {
                // tried: the end to try next, from the most whitespace (or separators) down to none.
                if ($entering) {
                    $most = $position;
                    while ($most < $length && ($kind === self::KIND_SPACES ? self::isWhitespace($folded[$most]) : self::isSeparator($folded[$most]))) {
                        $most++;
                    }
                    $tried[$index] = $most;
                }
                if ($tried[$index] >= $position) {
                    $end = $tried[$index];
                    $tried[$index]--;
                }
            } elseif ($kind === self::KIND_LAZY) {
                // tried: the end to try next, from nothing up to the rest of the value.
                if ($entering) {
                    $tried[$index] = $position;
                }
                if ($tried[$index] <= $length) {
                    $end = $tried[$index];
                    $tried[$index]++;
                }
            } elseif ($kind === self::KIND_GREEDY) {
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
                if ($kind === self::KIND_NOT_AFTER) {
                    $end = self::matchesFrom($current->excluded, $text, $position) ? -1 : $position;
                } elseif ($kind === self::KIND_START) {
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
                if ($failed !== null) {
                    $failed[$index * $width + $position] = "\1";
                }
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
        $failed = self::failures($elements, $text, self::remembersFailures($elements));
        for ($at = $position; $at <= count($text->folded); $at++) {
            if (self::run($elements, $text, $at, $positions, $tried, $failed) >= 0) {
                return true;
            }
        }
        return false;
    }

    /**
     * The pattern's match that starts at `start`: where each piece starts and, last, where the match ends; null without
     * one. `positions`, `tried` and `failed` are run's.
     *
     * @param int[] $positions
     * @param int[] $tried
     * @return int[]|null
     */
    private static function matchAt(Pattern $pattern, Text $text, int $start, array &$positions, array &$tried, ?string &$failed): ?array
    {
        $end = self::run($pattern->elements, $text, $start, $positions, $tried, $failed);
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
     * The units a match of the elements can begin with (as the keys of the list), or null when it can begin with
     * anything (or with nothing): a position with another unit need not be tried.
     *
     * @param Element[] $elements
     * @return array<int, true>|null
     */
    private static function firstUnits(array $elements): ?array
    {
        if (count($elements) === 0 || $elements[0]->kind !== self::KIND_CHAR) {
            return null;
        }
        $units = [];
        $alternatives = $elements[0]->alternatives;
        for ($index = 0; $index < count($alternatives); $index++) {
            if (count($alternatives[$index]) === 0 || $alternatives[$index][0] === self::ANY_WHITESPACE) {
                return null;
            }
            $units[$alternatives[$index][0]] = true;
        }
        return $units;
    }

    /**
     * Whether a match can begin at `start`, by firstUnits.
     *
     * @param array<int, true>|null $first
     */
    private static function canBegin(?array $first, Text $text, int $start): bool
    {
        if ($first === null) {
            return true;
        }
        return $start < count($text->folded) && isset($first[$text->folded[$start]]);
    }

    /**
     * The first match of the elements at or after `from`, as its start and end; null without one.
     *
     * @param Element[] $elements
     * @return array{0: int, 1: int}|null
     */
    private static function find(array $elements, Text $text, int $from, bool $remembers): ?array
    {
        $first = self::firstUnits($elements);
        $folded = $text->folded;
        $length = count($folded);
        $start = $from;
        if ($first !== null) {
            // canBegin, without a call per position.
            while ($start < $length && !isset($first[$folded[$start]])) {
                $start++;
            }
            if ($start >= $length) {
                return null;
            }
        } elseif ($start > $length) {
            return null;
        }
        $positions = self::zeros(count($elements) + 1);
        $tried = self::zeros(count($elements) + 1);
        $failed = self::failures($elements, $text, $remembers);
        for (; $start <= $length; $start++) {
            if ($first !== null && ($start === $length || !isset($first[$folded[$start]]))) {
                continue;
            }
            $end = self::run($elements, $text, $start, $positions, $tried, $failed);
            if ($end >= 0) {
                return [$start, $end];
            }
        }
        return null;
    }

    /**
     * Whether the value has the texts every match of the pattern needs (Pattern::$required and $requiredPlain):
     * checked on the value as it is, before it is decoded, so most values that cannot match cost a few native scans.
     *
     * An ASCII character is only ever its own unit or that of its other case, so the units that a run of characters
     * without alternatives matches are in the value as these bytes, next to each other. A run with letters that also
     * find accented units (å, ä and æ for a) is in the value's plain form: there those units are written as the letter.
     */
    private static function hasRequired(Pattern $pattern, string $value, string $lower): bool
    {
        if (count($pattern->requiredPlain) === 0) {
            return true;
        }
        foreach ($pattern->required as $text) {
            if (!str_contains($lower, $text)) {
                return false;
            }
        }
        // The plain form costs more to make, and only differs where the value has more than ASCII.
        $plain = $lower;
        foreach ($pattern->requiredPlain as $text) {
            if (!str_contains($plain, $text)) {
                if ($plain !== $lower || ltrim($value, "\x00..\x7f") === "") {
                    return false;
                }
                $plain = strtr($value, self::plainMap());
                if (!str_contains($plain, $text)) {
                    return false;
                }
            }
        }
        return true;
    }

    /**
     * The units that the element of an ASCII character also finds, each as that character: å, ä and æ as "a".
     *
     * @return array<int, string>
     */
    private static function plainLetters(): array
    {
        if (self::$plainLetters === null) {
            self::$plainLetters = [];
            foreach (self::accentsTable() as $key => $alternatives) {
                $units = [];
                foreach ($alternatives as $alternative) {
                    if (count($alternative) === 1 && $alternative[0] >= 0) {
                        $units[] = $alternative[0];
                    }
                }
                if ($key >= 0x80 || count($units) !== count($alternatives)) {
                    continue;
                }
                foreach ($units as $unit) {
                    if ($unit >= 0x80) {
                        self::$plainLetters[$unit] ??= chr($key);
                    }
                }
            }
        }
        return self::$plainLetters;
    }

    /**
     * What a value's plain form (hasRequired) replaces: an upper case ASCII letter by its lower case, and every way the bytes of a value can give
     * a unit of plainLetters (the unit, a code point that folds to it, or a base and the marks that compose to one
     * of these) by its letter. A sequence too many only lets a value through that is then searched in vain.
     *
     * @return array<string, string>
     */
    private static function plainMap(): array
    {
        if (self::$plainMap === null) {
            $map = [];
            for ($index = 0; $index < strlen(self::ASCII_UPPER); $index++) {
                $map[self::ASCII_UPPER[$index]] = self::ASCII_LOWER[$index];
            }
            $decompositions = [];
            for ($index = 0; $index < count(Tables::COMPOSE); $index += 3) {
                $decompositions[Tables::COMPOSE[$index + 2]][] = [Tables::COMPOSE[$index], Tables::COMPOSE[$index + 1]];
            }
            $letters = self::plainLetters();
            foreach ($letters as $unit => $letter) {
                foreach (self::writtenForms($unit, $decompositions) as $form) {
                    $map[$form] = $letter;
                }
            }
            for ($index = 0; $index < count(Tables::FOLD); $index += 2) {
                if (isset($letters[Tables::FOLD[$index + 1]])) {
                    foreach (self::writtenForms(Tables::FOLD[$index], $decompositions) as $form) {
                        $map[$form] = $letters[Tables::FOLD[$index + 1]];
                    }
                }
            }
            self::$plainMap = $map;
        }
        return self::$plainMap;
    }

    /**
     * The byte sequences that decode to the code point: itself, and each base it composes from, followed by the mark.
     *
     * @param array<int, array<int, array{0: int, 1: int}>> $decompositions By composed code point: base and mark.
     * @return string[]
     */
    private static function writtenForms(int $codePoint, array $decompositions): array
    {
        $forms = [self::encode($codePoint)];
        foreach ($decompositions[$codePoint] ?? [] as [$base, $mark]) {
            foreach (self::writtenForms($base, $decompositions) as $form) {
                $forms[] = $form . self::encode($mark);
            }
        }
        return $forms;
    }

    /** The code point as UTF-8. */
    private static function encode(int $codePoint): string
    {
        if ($codePoint < 0x80) {
            return chr($codePoint);
        }
        if ($codePoint < 0x800) {
            return chr(0xc0 | ($codePoint >> 6)) . chr(0x80 | ($codePoint & 0x3f));
        }
        if ($codePoint < 0x10000) {
            return chr(0xe0 | ($codePoint >> 12)) . chr(0x80 | (($codePoint >> 6) & 0x3f)) . chr(0x80 | ($codePoint & 0x3f));
        }
        return chr(0xf0 | ($codePoint >> 18)) . chr(0x80 | (($codePoint >> 12) & 0x3f)) . chr(0x80 | (($codePoint >> 6) & 0x3f)) . chr(0x80 | ($codePoint & 0x3f));
    }

    /**
     * The texts every value the elements match has, longest first: each run of elements that are one ASCII character
     * without alternatives or, `plain`, one character whatever its accent (these are in the value's plain form).
     * The reference requires only the longest run of characters without alternatives; here reading a value costs
     * more, and most letters would end a run (a, e, i, o, u, s and c have alternatives).
     *
     * @param Element[] $elements
     * @return string[]
     */
    private static function requiredTexts(array $elements, bool $plain): array
    {
        $letters = self::plainLetters();
        $texts = [];
        $current = "";
        for ($index = 0; $index <= count($elements); $index++) {
            $letter = null;
            if ($index < count($elements) && $elements[$index]->kind === self::KIND_CHAR && ($plain || count($elements[$index]->alternatives) === 1)) {
                foreach ($elements[$index]->alternatives as $place => $alternative) {
                    $unit = count($alternative) === 1 ? $alternative[0] : -1;
                    $found = $unit < 0 ? null : ($unit < 0x80 ? chr($unit) : ($letters[$unit] ?? null));
                    if ($found === null || ($place > 0 && $found !== $letter)) {
                        $letter = null;
                        break;
                    }
                    $letter = $found;
                }
            }
            if ($letter !== null) {
                $current .= $letter;
            } elseif ($current !== "") {
                $texts[$current] = strlen($current);
                $current = "";
            }
        }
        arsort($texts);
        return array_map(strval(...), array_keys($texts));
    }

    /** Elements that may cover different lengths from which a search remembers failures, even without a wildcard. */
    private const MOST_VARYING = 6;

    /**
     * Whether a search of the elements remembers where it failed: with a wildcard, or with so many elements that
     * can cover different lengths (optional whitespace, alternatives of different lengths) that it would otherwise
     * try the same places over and over.
     *
     * @param Element[] $elements
     */
    private static function remembersFailures(array $elements): bool
    {
        $varying = 0;
        for ($index = 0; $index < count($elements); $index++) {
            $current = $elements[$index];
            if ($current->kind === self::KIND_LAZY || $current->kind === self::KIND_GREEDY) {
                return true;
            }
            if (self::varies($current)) {
                $varying++;
                if ($varying >= self::MOST_VARYING) {
                    return true;
                }
            }
        }
        return false;
    }

    /** Whether the element may cover different lengths: optional whitespace, or alternatives of different lengths. */
    private static function varies(Element $current): bool
    {
        if ($current->kind === self::KIND_SPACES || $current->kind === self::KIND_SEPARATORS) {
            return true;
        }
        if ($current->kind === self::KIND_CHAR) {
            foreach ($current->alternatives as $alternative) {
                if (count($alternative) !== count($current->alternatives[0])) {
                    return true;
                }
            }
        }
        return false;
    }

    private static function setRequired(Pattern $pattern): void
    {
        $pattern->required = self::requiredTexts($pattern->elements, false);
        $pattern->requiredPlain = self::requiredTexts($pattern->elements, true);
    }

    // -----------------------------------------------------------------------------------------------------------------
    // PHP and JavaScript only, not in the compiled versions: a pattern as a regular expression. PCRE matches a string
    // where it is, without decoding it into arrays, many times faster than the elements.
    //
    // The search's order of alternatives and of backtracking is a PCRE expression's, so the translation is exact: a
    // written character is its alternatives in order, `(?:a|b|)`; a folded unit is the class of every code point that
    // folds to it (Tables::FOLD); optional spacing is greedy whitespace; an exclusion is the lookahead `(?!.*?x)`. In
    // UTF-8 mode PCRE reads code points, which are a value's units when it is valid UTF-8 (preg_match fails on any
    // other) and has no combining mark to compose: testPattern tries no other value.
    //
    // PCRE does not remember where it failed, so an expression is used only where its backtracking stays bounded: a
    // pattern without a wildcard or an exclusion and with fewer than MOST_VARYING varying elements, on any value; one
    // with a single wildcard or a single exclusion, on values up to MOST_FAST_WILDCARD_LENGTH bytes. Past
    // pcre.backtrack_limit preg_match fails too, and the elements search the value.

    /** The most elements an expression is made of, as in JavaScript. */
    private const MOST_FAST_ELEMENTS = 64;

    /** The longest value, in bytes, a pattern with a wildcard or an exclusion is searched by its expression. */
    private const MOST_FAST_WILDCARD_LENGTH = 1000;

    /** @var array<int, string> unitSource of each unit asked for. */
    private static array $unitSources = [];

    /** @var array<int, int[]>|null The code points that fold to another, by what they fold to. */
    private static ?array $foldClasses = null;

    /** Pattern::$fastLongest: which values, if any, the pattern's expression searches. */
    private static function setFast(Pattern $pattern): void
    {
        if ($pattern->separators) {
            return;
        }
        $elements = $pattern->elements;
        $wildcards = 0;
        $exclusions = 0;
        // The elements, an exclusion's included: its lookahead backtracks through them from every place.
        for ($index = 0; $index < count($elements) && count($elements) <= self::MOST_FAST_ELEMENTS; $index++) {
            $current = $elements[$index];
            if ($current->kind === self::KIND_NOT_AFTER) {
                $exclusions++;
                array_push($elements, ...$current->excluded);
            } elseif ($current->kind === self::KIND_LAZY || $current->kind === self::KIND_GREEDY) {
                $wildcards++;
            }
        }
        if (count($elements) > self::MOST_FAST_ELEMENTS || $wildcards + $exclusions > 1) {
            return;
        }
        $varying = 0;
        foreach ($elements as $current) {
            if (self::varies($current)) {
                $varying++;
            }
        }
        if ($varying < self::MOST_VARYING) {
            $pattern->fastLongest = $wildcards + $exclusions === 0 ? PHP_INT_MAX : self::MOST_FAST_WILDCARD_LENGTH;
        }
    }

    /** The pattern's expression, made on first use: compiling a query stays cheap. */
    private static function fastOf(Pattern $pattern): string
    {
        return $pattern->fast ??= "/" . self::fastSource($pattern->elements) . "/su";
    }

    /**
     * The PCRE source of the elements.
     *
     * @param Element[] $elements
     */
    private static function fastSource(array $elements): string
    {
        $source = "";
        foreach ($elements as $current) {
            if ($current->kind === self::KIND_CHAR) {
                $alternatives = [];
                foreach ($current->alternatives as $alternative) {
                    $items = "";
                    foreach ($alternative as $item) {
                        $items .= self::unitSource($item);
                    }
                    $alternatives[] = $items;
                }
                $source .= count($alternatives) === 1 && count($current->alternatives[0]) === 1 ? $alternatives[0] : "(?:" . implode("|", $alternatives) . ")";
            } elseif ($current->kind === self::KIND_SPACES) {
                $source .= self::unitSource(self::ANY_WHITESPACE) . "*";
            } elseif ($current->kind === self::KIND_LAZY) {
                $source .= ".*?";
            } elseif ($current->kind === self::KIND_GREEDY) {
                $source .= ".*";
            } elseif ($current->kind === self::KIND_NOT_AFTER) {
                $source .= "(?!.*?" . self::fastSource($current->excluded) . ")";
            } elseif ($current->kind === self::KIND_START) {
                $source .= "\\A";
            } else {
                // Not `$`, which also matches before a final newline.
                $source .= "\\z";
            }
        }
        return $source;
    }

    /** The source matching one code point whose fold is `unit` (ANY_WHITESPACE: whitespace). */
    private static function unitSource(int $unit): string
    {
        if (isset(self::$unitSources[$unit])) {
            return self::$unitSources[$unit];
        }
        if (self::$foldClasses === null) {
            self::$foldMap ??= self::pairMap(Tables::FOLD);
            self::$foldClasses = [];
            foreach (self::$foldMap as $codePoint => $folded) {
                if ($codePoint !== $folded) {
                    self::$foldClasses[$folded][] = $codePoint;
                }
            }
        }
        if ($unit === self::ANY_WHITESPACE) {
            $members = Tables::WHITESPACE;
        } else {
            // A code point that folds to another is not found by itself.
            $members = self::fold($unit) === $unit ? [$unit] : [];
            array_push($members, ...(self::$foldClasses[$unit] ?? []));
        }
        $source = "";
        foreach ($members as $member) {
            $source .= sprintf("\\x{%x}", $member);
        }
        return self::$unitSources[$unit] = count($members) === 1 ? $source : "[" . $source . "]";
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

    public const OPERAND_DATE = 0;
    public const OPERAND_VERSION = 1;
    public const OPERAND_NUMBER = 2;
    public const OPERAND_TEXT = 3;

    /**
     * A comparison with its operand read once: what kind of operand it is decides how every value is compared.
     *
     * @param int[] $written
     */
    private static function comparisonOf(string $operator, array $written): Comparison
    {
        // "v1.8" is the version 1.8: a "v" before a dotted number is not part of it.
        $operand = $written;
        if (count($written) > 0 && ($written[0] === 0x76 || $written[0] === 0x56)) {
            $groups = 0;
            if (self::dottedEnd($written, 1, $groups) === count($written) && $groups >= 1) {
                $operand = array_slice($written, 1);
            }
        }
        $operandGroups = 0;
        if (self::dateEnd($operand, 0) === count($operand)) {
            return new Comparison($operator, $operand, self::OPERAND_DATE, null, false);
        }
        if (self::dottedEnd($operand, 0, $operandGroups) === count($operand) && $operandGroups >= 2) {
            return new Comparison($operator, $operand, self::OPERAND_VERSION, null, false);
        }
        if (self::operandNumberEnd($operand) === count($operand)) {
            $plain = true;
            for ($index = 0; $index < count($operand); $index++) {
                if ($operand[$index] === 0x2d || $operand[$index] === 0x2c) {
                    $plain = false;
                }
            }
            return new Comparison($operator, $operand, self::OPERAND_NUMBER, self::parseDecimal($operand), $plain);
        }
        return new Comparison($operator, $operand, self::OPERAND_TEXT, null, false);
    }

    /** How the value orders against the operand: -1 before, 0 equal, 1 after; ORDER_NONE when they cannot be compared. */
    private static function orderAgainst(Comparison $comparison, Text $text): int
    {
        if (self::isEmptyText($text)) {
            return -1;
        }
        $value = $text->raw;
        $start = self::skipWhitespace($value, 0);
        $operand = $comparison->operand;

        // A date, at the operand's precision.
        if ($comparison->kind === self::OPERAND_DATE) {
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
        if ($comparison->kind === self::OPERAND_VERSION) {
            $at = $start < count($value) && ($value[$start] === 0x76 || $value[$start] === 0x56) ? $start + 1 : $start;
            $groups = 0;
            $end = self::dottedEnd($value, $at, $groups);
            return $end < 0 ? self::ORDER_NONE : self::compareVersions(array_slice($value, $at, $end - $at), $operand);
        }

        // A number; a value that is a version is compared as one, unless the operand is negative or has a decimal comma.
        if ($comparison->kind === self::OPERAND_NUMBER) {
            if ($comparison->plainNumber) {
                $at = $start < count($value) && ($value[$start] === 0x76 || $value[$start] === 0x56) ? $start + 1 : $start;
                $groups = 0;
                $end = self::dottedEnd($value, $at, $groups);
                if ($end >= 0 && $groups >= 2) {
                    return self::compareVersions(array_slice($value, $at, $end - $at), $operand);
                }
            }
            $end = self::valueNumberEnd($value, $start);
            return $end < 0 ? self::ORDER_NONE : self::compareDecimals(self::parseDecimal(array_slice($value, $start, $end - $start)), $comparison->decimal);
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
        $order = self::orderAgainst($comparison, $text);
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
     * A piece: its elements as the search matches them, and as a direct match has them.
     *
     * @param Element[] $elements
     * @param Element[] $strict
     */
    private static function addPiece(Pattern $pattern, array $elements, array $strict, bool $wildcard): void
    {
        $elements[0]->piece = count($pattern->wildcards);
        $pattern->wildcards[] = $wildcard;
        for ($index = 0; $index < count($elements); $index++) {
            $pattern->elements[] = $elements[$index];
        }
        for ($index = 0; $index < count($strict); $index++) {
            $pattern->strict[] = $strict[$index];
        }
    }

    /**
     * @param int[] $written
     */
    private static function addWritten(Pattern $pattern, array $written): void
    {
        $elements = self::literalElements($written, false, $pattern->separators);
        self::addPiece($pattern, count($elements) > 0 ? $elements : self::emptyPiece(), self::literalElements($written, true, $pattern->separators), false);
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
    private static function buildPattern(array $text, bool $startsWith, bool $endsWith, ?array $columns, bool $separators): Pattern
    {
        $pattern = new Pattern(SearchType::CONTAINS, $columns, $separators);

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
            self::addPiece($pattern, [new Element(self::KIND_START), new Element(self::KIND_SPACES)], [new Element(self::KIND_START), new Element(self::KIND_SPACES)], false);
        } elseif (count($markers) > 0 && $markers[0] === self::MARK_NOT_AFTER && count($parts[0]) === 0) {
            self::addPiece($pattern, [new Element(self::KIND_START)], [new Element(self::KIND_START)], false);
        }
        self::addWritten($pattern, $parts[0]);
        for ($index = 0; $index < count($markers); $index++) {
            if ($markers[$index] === self::MARK_NOT_AFTER) {
                // The text up to the next marker must not come after this point; it is not written text.
                $excluded = self::trimUnits($parts[$index + 1]);
                if (count($excluded) > 0) {
                    $notAfter = new Element(self::KIND_NOT_AFTER);
                    $notAfter->excluded = self::literalElements($excluded, false, $separators);
                    $strict = new Element(self::KIND_NOT_AFTER);
                    $strict->excluded = $notAfter->excluded;
                    self::addPiece($pattern, [$notAfter], [$strict], false);
                }
            } else {
                $kind = $markers[$index] === self::MARK_GREEDY ? self::KIND_GREEDY : self::KIND_LAZY;
                self::addPiece($pattern, [new Element($kind)], [new Element($kind)], true);
                self::addWritten($pattern, $parts[$index + 1]);
            }
        }
        if ($endsWith) {
            self::addPiece($pattern, [new Element(self::KIND_SPACES), new Element(self::KIND_END)], [new Element(self::KIND_SPACES), new Element(self::KIND_END)], false);
        }
        $pattern->searchType = self::termSearchType(count($markers) > 0, $startsWith, $endsWith);
        self::setRequired($pattern);
        $pattern->remembers = self::remembersFailures($pattern->elements);
        self::setTypos($pattern);
        self::setFast($pattern);
        return $pattern;
    }

    /**
     * Whether this can be the name of a column: text without markers that is more than whitespace.
     *
     * @param int[] $name
     */
    private static function canName(array $name): bool
    {
        return count($name) > 0 && min($name) >= 0 && count(self::normalizeName($name)) > 0;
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
        // Where the whitespace at or after the name's end stops: found once per run of whitespace, not once per name.
        $afterSpace = -1;
        for ($nameEnd = $from + 1; $nameEnd <= count($body); $nameEnd++) {
            $last = $body[$nameEnd - 1];
            if ($last === 0x3c || $last === 0x3e || $last === 0x3a) {
                return null;
            }
            if ($nameEnd >= $afterSpace) {
                $afterSpace = self::skipWhitespace($body, $nameEnd);
            }
            $at = $afterSpace;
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
    private static function parseTerm(array $source, array $columns, bool $separators): ?Term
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
            if ($codePoint === 0x5c && ($next === 0x5e || $next === 0x24 || $next === 0x2a || $next === 0x25 || $next === 0x26 || $next === 0x21 || $next === 0x7e)) {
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
        $unknownColumn = false;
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
                    $pattern->comparison = self::comparisonOf($comparison->operator, $operand);
                    return new Term([$pattern], $negated);
                }
                $unknownColumn = self::canName($comparison->name);
            }
        }

        $anywhere = self::buildPattern($body, $startsWith, $endsWith, null, $separators);
        $colon = -1;
        for ($unit = 0; $unit < count($body) && $colon < 0; $unit++) {
            if ($body[$unit] === 0x3a) {
                $colon = $unit;
            }
        }
        if ($colon < 0) {
            return new Term([$anywhere], $negated, $unknownColumn);
        }
        $columnsOnly = $body[0] === 0x5c;
        $nameStart = $columnsOnly ? 1 : 0;
        $name = array_slice($body, $nameStart, $colon - $nameStart);
        $named = self::namedColumns($name, $columns);
        if (count($named) === 0) {
            return new Term([$anywhere], $negated, $unknownColumn || self::canName($name));
        }
        $value = self::trimMarked(array_slice($body, $colon + 1));
        $valueNegated = count($value) > 0 && $value[0] === self::MARK_NOT_AFTER;
        $excluded = self::trimMarked($valueNegated ? array_slice($value, 1) : $value);
        if (count($excluded) === 0) {
            return null;
        }
        $inColumns = self::buildPattern($excluded, $startsWith, $endsWith, $named, $separators);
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
     * [start, end) of the terms between unescaped "&" (so "&&" too) in a part, without empty ones; "\&" is the character.
     *
     * @param int[] $units
     * @param array{0: int, 1: int} $part
     * @return array<int, array{0: int, 1: int}>
     */
    private static function splitTerms(array $units, array $part): array
    {
        $terms = [];
        $start = $part[0];
        $index = $part[0];
        while ($index <= $part[1]) {
            if ($index === $part[1] || $units[$index] === 0x26) {
                if ($start < $index) {
                    $terms[] = [$start, $index];
                }
                $start = $index + 1;
                $index++;
            } else {
                $index += $units[$index] === 0x5c && $index + 1 < $part[1] && $units[$index + 1] === 0x26 ? 2 : 1;
            }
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
    public static function compile(string $query, array $columns, float $looseWeight, string $typos, bool $separators = false): Query
    {
        $text = self::decode($query);
        $units = $text->raw;
        $parsedColumns = self::parseColumns($columns);
        $ranges = self::splitParts($units);
        $parts = [];
        $everyTermMarksOnly = false;
        for ($index = 0; $index < count($ranges); $index++) {
            $terms = [];
            $sources = self::splitTerms($units, $ranges[$index]);
            for ($source = 0; $source < count($sources); $source++) {
                [$start, $end] = self::trimmedRange($units, $sources[$source][0], $sources[$source][1]);
                $trimmed = array_slice($units, $start, $end - $start);
                // A leading "~" marks the term without filtering; "~~" at the start of the query does so for every term.
                $tildes = 0;
                while ($tildes < count($trimmed) && $trimmed[$tildes] === 0x7e) {
                    $tildes++;
                }
                if ($index === 0 && $source === 0 && $tildes >= 2) {
                    $everyTermMarksOnly = true;
                }
                $term = self::parseTerm(self::trimUnits(array_slice($trimmed, $tildes)), $parsedColumns, $separators);
                if ($term !== null) {
                    $term->markOnly = $everyTermMarksOnly || $tildes > 0;
                    $term->start = $text->offsets[$start];
                    $term->end = $text->offsets[$end];
                    $terms[] = $term;
                }
            }
            if (count($terms) > 0) {
                $parts[] = $terms;
            }
        }
        return new Query($parts, $parsedColumns, self::columnKeys($columns), count($ranges) === 0, $looseWeight, $typos, $typos === Typos::ALWAYS);
    }

    /**
     * The query as plain text: each "|" part is searched as it is written, by one search type (contains, equals,
     * notEquals, startsWith or endsWith) in the columns that are not `namedOnly`.
     *
     * @param Column[] $columns
     */
    public static function compileLiteral(string $query, string $searchType, array $columns, float $looseWeight, string $typos, bool $separators = false): Query
    {
        $text = self::decode($query);
        $units = $text->raw;
        $ranges = self::splitParts($units);
        $parts = [];
        for ($index = 0; $index < count($ranges); $index++) {
            $written = array_slice($units, $ranges[$index][0], $ranges[$index][1] - $ranges[$index][0]);
            $pattern = new Pattern($searchType, null, $separators);
            $pattern->wildcards = [false];
            $pattern->text = self::foldAll($written);
            $pattern->inverted = $searchType === SearchType::NOT_EQUALS;
            $atStart = $searchType === SearchType::STARTS_WITH || $searchType === SearchType::EQUALS || $searchType === SearchType::NOT_EQUALS;
            $atEnd = $searchType === SearchType::ENDS_WITH || $searchType === SearchType::EQUALS || $searchType === SearchType::NOT_EQUALS;
            if ($atStart) {
                $pattern->elements[] = new Element(self::KIND_START);
                $pattern->strict[] = new Element(self::KIND_START);
            }
            $elements = self::literalElements($written, false, $separators);
            for ($unit = 0; $unit < count($elements); $unit++) {
                $pattern->elements[] = $elements[$unit];
            }
            $strict = self::literalElements($written, true, $separators);
            for ($unit = 0; $unit < count($strict); $unit++) {
                $pattern->strict[] = $strict[$unit];
            }
            if ($atEnd) {
                $pattern->elements[] = new Element(self::KIND_END);
                $pattern->strict[] = new Element(self::KIND_END);
            }
            $pattern->elements[0]->piece = 0;
            // A value without the text matches a notEquals pattern, so nothing can be required of it.
            if (!$pattern->inverted) {
                self::setRequired($pattern);
            }
            $pattern->remembers = self::remembersFailures($pattern->elements);
            self::setTypos($pattern);
            self::setFast($pattern);
            $term = new Term([$pattern], false);
            $term->start = $text->offsets[$ranges[$index][0]];
            $term->end = $text->offsets[$ranges[$index][1]];
            $parts[] = [$term];
        }
        return new Query($parts, self::parseColumns($columns), self::columnKeys($columns), count($ranges) === 0, $looseWeight, $typos, $typos === Typos::ALWAYS);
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
    // Typos: a value that has almost what was written.

    /** In Pattern::$typoUnits: whitespace the value may have here, or not. */
    private const OPTIONAL_SPACE = -1;
    /** The fewest written characters a match may have one typo in, and two. */
    private const ONE_TYPO_FROM = 4;
    private const TWO_TYPOS_FROM = 8;

    /** A unit as typos are counted: without case and accent. */
    private static function plainUnit(int $folded): int
    {
        return $folded < 0x80 ? $folded : self::fold(self::stripAccents($folded));
    }

    /**
     * Pattern::$typoUnits and Pattern::$mostTypos. Only plain text has typos: an anchor, a wildcard or a search type
     * asks for exactly what is written, and one digit more or less is another number.
     */
    private static function setTypos(Pattern $pattern): void
    {
        if ($pattern->searchType !== SearchType::CONTAINS) {
            return;
        }
        // The text's characters, with the optional spaces of the elements between them.
        $units = [];
        $written = 0;
        $at = 0;
        $length = count($pattern->text);
        foreach ($pattern->elements as $element) {
            if ($element->kind === self::KIND_SPACES) {
                $units[] = self::OPTIONAL_SPACE;
                continue;
            }
            if ($element->kind === self::KIND_SEPARATORS) {
                // Between written characters only a value's separators may stand; what was written as one is optional space.
                if ($at < $length && self::isSeparator($pattern->text[$at])) {
                    $units[] = self::OPTIONAL_SPACE;
                }
                continue;
            }
            while ($at < $length && ($pattern->separators ? self::isSeparator($pattern->text[$at]) : self::isWhitespace($pattern->text[$at]))) {
                $at++;
            }
            if ($at === $length || ($pattern->text[$at] >= 0x30 && $pattern->text[$at] <= 0x39)) {
                return;
            }
            $units[] = self::plainUnit($pattern->text[$at]);
            $written++;
            $at++;
        }
        $pattern->typoUnits = $units;
        $pattern->mostTypos = $written >= self::TWO_TYPOS_FROM ? 2 : ($written >= self::ONE_TYPO_FROM ? 1 : 0);
        // Where separators are ignored a value may have them between any two characters, so no piece is found as a string.
        $pattern->typoPieces = $pattern->mostTypos > 0 && !$pattern->separators ? self::typoPieces($units, $pattern->mostTypos) : null;
    }

    /**
     * Pattern::$typoPieces: the text cut into one piece more than there may be typos, with one character left out
     * between them. A typo is in one character or in two next to each other, so it changes at most one of the pieces,
     * and one of them is in every match as it is. Of a piece with an optional space, its longest part without one.
     *
     * @param int[] $units
     * @return array<int, array{0: string, 1: int}>|null
     */
    private static function typoPieces(array $units, int $mostTypos): ?array
    {
        if (max($units) >= 0x80) {
            return null;
        }
        $pieces = [];
        $left = count($units) - $mostTypos;
        $at = 0;
        for ($count = $mostTypos + 1; $count > 0; $count--) {
            $length = intdiv($left + $count - 1, $count);
            $piece = "";
            foreach (array_slice($units, $at, $length) as $unit) {
                $piece .= $unit === self::OPTIONAL_SPACE ? " " : chr($unit);
            }
            $longest = "";
            foreach (explode(" ", $piece) as $part) {
                $longest = strlen($part) > strlen($longest) ? $part : $longest;
            }
            if ($longest === "") {
                return null;
            }
            $pieces[] = [$longest, $at];
            $left -= $length;
            $at += $length + 1;
        }
        return $pieces;
    }

    /** @var array<string, string>|null Every character whose plain form is another one in ASCII, with that. */
    private static ?array $plainCharacters = null;

    /** The value in its plain form, one byte for each unit; null when some unit's is not ASCII. */
    private static function plainText(string $value): ?string
    {
        if (preg_match('/[\x80-\xff]/', $value) === 1) {
            // A combining mark (lead bytes 0xcc and 0xcd) may be one unit with the character before it.
            if (strpbrk($value, "\xcc\xcd") !== false) {
                return null;
            }
            if (self::$plainCharacters === null) {
                self::$plainCharacters = [];
                foreach ([Tables::FOLD, Tables::STRIP] as $table) {
                    for ($index = 0; $index < count($table); $index += 2) {
                        $plain = self::plainUnit(self::fold($table[$index]));
                        if ($table[$index] >= 0x80 && $plain < 0x80) {
                            self::$plainCharacters[self::encode($table[$index])] = chr($plain);
                        }
                    }
                }
            }
            $value = strtr($value, self::$plainCharacters);
            if (preg_match('/[\x80-\xff]/', $value) === 1) {
                return null;
            }
        }
        return strtr($value, self::ASCII_UPPER, self::ASCII_LOWER);
    }

    /**
     * typoMatch for the row's value at `column`, which it decodes only when its plain form, or the pattern's, is not ASCII: the
     * pieces of the pattern are looked for in the plain form as a string, and the table is made only for what is around them.
     *
     * @return array{0: int, 1: int, 2: int}|null
     */
    private static function typosAt(Pattern $pattern, Row $row, int $column): ?array
    {
        $value = $row->values[$column] ?? null;
        if ($value === null || $pattern->mostTypos === 0) {
            return null;
        }
        if ($pattern->typoPieces !== null && !array_key_exists($column, $row->plains)) {
            $row->plains[$column] = self::plainText($value);
        }
        $plain = $pattern->typoPieces === null ? null : $row->plains[$column];
        if ($plain === null) {
            return self::typoMatch($pattern, self::textAt($row, $column));
        }
        $places = [];
        foreach ($pattern->typoPieces as [$piece, $offset]) {
            for ($at = strpos($plain, $piece); $at !== false; $at = strpos($plain, $piece, $at + 1)) {
                $places[] = $at - $offset;
            }
        }
        if ($places === []) {
            return null;
        }
        if (in_array(self::OPTIONAL_SPACE, $pattern->typoUnits, true)) {
            // The value may have any amount of whitespace there, so a match may be of any length.
            return self::typoTable($pattern, self::bytes($plain));
        }
        // A match with a piece at its place begins and ends this near to where one without typos would.
        sort($places);
        $length = strlen($plain);
        $reach = count($pattern->typoUnits) + $pattern->mostTypos;
        $best = null;
        $count = count($places);
        for ($index = 0; $index < $count; $index++) {
            $from = max(0, $places[$index] - $pattern->mostTypos);
            $to = min($length, $places[$index] + $reach);
            while ($index + 1 < $count && $places[$index + 1] - $pattern->mostTypos <= $to) {
                $index++;
                $to = min($length, $places[$index] + $reach);
            }
            $found = self::typoTable($pattern, self::bytes(substr($plain, $from, $to - $from)));
            // The places are in order, so the first of those with as few typos starts first.
            if ($found !== null && ($best === null || $found[0] < $best[0])) {
                $best = [$found[0], $found[1] + $from, $found[2] + $from];
            }
        }
        return $best;
    }

    /** @return int[] */
    private static function bytes(string $text): array
    {
        return $text === "" ? [] : array_values(unpack("C*", $text));
    }

    /**
     * The part of the value that is the pattern's text with the fewest typos, at most mostTypos, as the typos, its
     * start and its end; null without one. Of those with as few, the one that starts first, and of those the longest.
     * A typo is a character missing, added, replaced by another that is not whitespace, or swapped with the one after it.
     *
     * @return array{0: int, 1: int, 2: int}|null
     */
    private static function typoMatch(Pattern $pattern, Text $text): ?array
    {
        return $pattern->mostTypos === 0 ? null : self::typoTable($pattern, array_map(self::plainUnit(...), $text->folded));
    }

    /**
     * typoMatch in a value given as its plain units.
     *
     * A table with a row per written character and a column per position: the fewest typos, then the first start, of
     * the text so far ending there. Both are one number, typos * width + start, so the lower number is the better match.
     *
     * @param int[] $value
     * @return array{0: int, 1: int, 2: int}|null
     */
    private static function typoTable(Pattern $pattern, array $value): ?array
    {
        $most = $pattern->mostTypos;
        $length = count($value);
        $units = $pattern->typoUnits;
        $width = $length + 1;
        $tooMany = ($most + 1) * $width;
        // Where separators are ignored, a value's cost nothing between the characters matched, and a written one is any run of them.
        $skipsSeparators = $pattern->separators;
        $has = array_flip($value);
        // Every written character that the value does not have anywhere is a typo of its own: this rules most values out.
        $missing = 0;
        foreach ($units as $unit) {
            if ($unit !== self::OPTIONAL_SPACE && !isset($has[$unit]) && ++$missing > $most) {
                return null;
            }
        }
        $beforeLast = [];
        $last = range(0, $length);
        $lastFits = true;
        $before = self::OPTIONAL_SPACE;
        foreach ($units as $unit) {
            $isSpace = $unit === self::OPTIONAL_SPACE;
            $previous = $isSpace ? $last[0] : $last[0] + $width;
            $current = [$previous];
            $fits = $previous < $tooMany;
            for ($position = 1; $position <= $length; $position++) {
                $found = $value[$position - 1];
                $best = $last[$position];
                if ($isSpace) {
                    if ($previous < $best && ($skipsSeparators ? self::isSeparator($found) : self::isWhitespace($found))) {
                        $best = $previous;
                    }
                } else {
                    // The character missing in the value, or one added there.
                    if ($previous < $best) {
                        $best = $previous;
                    }
                    $best += $width;
                    $replaced = $last[$position - 1];
                    if ($found === $unit) {
                        if ($replaced < $best) {
                            $best = $replaced;
                        }
                    } elseif ($replaced + $width < $best && !self::isWhitespace($found)) {
                        $best = $replaced + $width;
                    }
                    if ($found === $before && $position > 1 && $value[$position - 2] === $unit && $beforeLast[$position - 2] + $width < $best) {
                        $best = $beforeLast[$position - 2] + $width;
                    }
                    if ($skipsSeparators && $previous < $best && self::isSeparator($found)) {
                        $best = $previous;
                    }
                }
                $current[] = $previous = $best;
                if ($best < $tooMany) {
                    $fits = true;
                }
            }
            // A row comes from the two before it, so nothing fits after two that do not.
            if (!$fits && !$lastFits) {
                return null;
            }
            $lastFits = $fits;
            $beforeLast = $last;
            $last = $current;
            $before = $unit;
        }
        $best = $tooMany;
        $end = -1;
        for ($position = 0; $position <= $length; $position++) {
            if ($last[$position] < $tooMany && $last[$position] <= $best) {
                $best = $last[$position];
                $end = $position;
            }
        }
        return $end < 0 ? null : [intdiv($best, $width), $best % $width, $end];
    }

    /** See Query::withTypos(). */
    public static function withTypos(Query $query): ?Query
    {
        if ($query->typos === Typos::OFF || $query->findsTypos) {
            return null;
        }
        foreach ($query->parts as $terms) {
            foreach ($terms as $term) {
                foreach ($term->patterns as $pattern) {
                    if (!$term->negated && $pattern->mostTypos > 0) {
                        return new Query($query->parts, $query->columns, $query->columnKeys, $query->blank, $query->looseWeight, $query->typos, true);
                    }
                }
            }
        }
        return null;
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
            $row->texts[$index] = $value === null ? null : self::decode($value, false);
        }
        return $row->texts[$index];
    }

    /** The value with ASCII letters in lower case: strtr and not strtolower() or stripos(), which before PHP 8.2 follow the locale. */
    private static function lowerAt(Row $row, int $column, string $value): string
    {
        return $row->lowers[$column] ??= strtr($value, self::ASCII_UPPER, self::ASCII_LOWER);
    }

    /**
     * The longest text the pattern requires (hasRequired, which testPattern checks in full), for the loops over a row's
     * values to skip a value without it without a call: most values. null when the pattern requires none.
     */
    private static function quickRequired(Pattern $pattern): ?string
    {
        return $pattern->comparison === null ? ($pattern->required[0] ?? null) : null;
    }

    /**
     * Whether some value of the row may have the texts the pattern requires: hasRequired on the values joined, which
     * has every text any one of them has. One native scan for the row instead of one per value, where most rows fail.
     */
    private static function rowMayMatch(Pattern $pattern, Row $row): bool
    {
        if ($pattern->comparison !== null || count($pattern->requiredPlain) === 0) {
            return true;
        }
        if ($row->joined === null) {
            $row->joined = implode("\x00", $row->values);
            $row->joinedLower = strtr($row->joined, self::ASCII_UPPER, self::ASCII_LOWER);
        }
        return self::hasRequired($pattern, $row->joined, $row->joinedLower);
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

    /**
     * Whether the pattern matches the row's value at `column`. A missing value (null) is tested by a comparison only,
     * as empty. A value without the text the pattern requires is not decoded.
     */
    private static function testPattern(Pattern $pattern, Row $row, int $column): bool
    {
        if ($pattern->comparison !== null) {
            $text = self::textAt($row, $column);
            return self::holds($pattern->comparison, $text === null ? self::emptyText() : $text);
        }
        $value = $row->values[$column] ?? null;
        if ($value === null) {
            return false;
        }
        if (!self::hasRequired($pattern, $value, self::lowerAt($row, $column, $value))) {
            return false;
        }
        // Without a combining mark (lead bytes 0xcc and 0xcd: U+0300–U+037F) and within the bounds, the expression
        // decides, unless preg_match fails (not UTF-8, or past the backtrack limit).
        if (strlen($value) <= $pattern->fastLongest && strpbrk($value, "\xcc\xcd") === false) {
            $found = preg_match(self::fastOf($pattern), $value);
            if ($found !== false) {
                return ($found === 1) !== $pattern->inverted;
            }
        }
        $text = self::textAt($row, $column);
        return $text !== null && (self::find($pattern->elements, $text, 0, $pattern->remembers) !== null) !== $pattern->inverted;
    }

    /**
     * Whether the term matches the row. A row is read with its columns: one that has fewer values than there are columns
     * has missing values for the rest.
     */
    private static function termMatches(Term $term, Query $query, Row $row): bool
    {
        $count = max(count($row->values), count($query->columns));
        $named = count($query->columns);
        for ($index = 0; $index < count($term->patterns); $index++) {
            $pattern = $term->patterns[$index];
            if (!self::rowMayMatch($pattern, $row)) {
                continue;
            }
            $quick = self::quickRequired($pattern);
            // The columns the pattern searches (searchesColumn), in order, without a call per column.
            if ($pattern->columns !== null) {
                foreach ($pattern->columns as $column) {
                    if ($quick !== null && (!isset($row->values[$column]) || !str_contains($row->lowers[$column] ??= strtr($row->values[$column], self::ASCII_UPPER, self::ASCII_LOWER), $quick))) {
                        continue;
                    }
                    if (self::testPattern($pattern, $row, $column)) {
                        return !$term->negated;
                    }
                }
                continue;
            }
            for ($column = 0; $column < $count; $column++) {
                if ($quick !== null && (!isset($row->values[$column]) || !str_contains($row->lowers[$column] ??= strtr($row->values[$column], self::ASCII_UPPER, self::ASCII_LOWER), $quick))) {
                    continue;
                }
                if (($column >= $named || !$query->columns[$column]->namedOnly) && self::testPattern($pattern, $row, $column)) {
                    return !$term->negated;
                }
            }
        }
        return $term->negated || ($query->findsTypos && self::termTypos($term, $query, $row, $count) !== null);
    }

    /**
     * The first pattern and column where a term that is not negated matches with typos, and typoMatch's match there;
     * null without one.
     *
     * @return array{0: Pattern, 1: int, 2: array{0: int, 1: int, 2: int}}|null
     */
    private static function termTypos(Term $term, Query $query, Row $row, int $columnCount): ?array
    {
        foreach ($term->patterns as $pattern) {
            for ($column = 0; $pattern->mostTypos > 0 && $column < $columnCount; $column++) {
                $match = self::searchesColumn($pattern, $query, $column) ? self::typosAt($pattern, $row, $column) : null;
                if ($match !== null) {
                    return [$pattern, $column, $match];
                }
            }
        }
        return null;
    }

    /**
     * Whether a row matches: any "|" part whose terms all match; a term that only marks ("~") is left out. Values are
     * tested one by one, so a term never spans two values; a column without a value is missing. A query without terms
     * matches everything.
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
                $all = $terms[$term]->markOnly || self::termMatches($terms[$term], $query, $row);
            }
            if ($all) {
                return true;
            }
        }
        return false;
    }

    /**
     * How alike the value and what the pattern found in it are: 1 for the value itself, less the less of it matched and
     * the further in the match is. A match of exactly what was written (a direct match) counts in full; one found only
     * through an optional accent or spacing is multiplied by `looseWeight`.
     */
    private static function similarityOf(Pattern $pattern, Text $text, float $looseWeight): float
    {
        if ($pattern->comparison !== null) {
            return 1.0;
        }
        $length = count($text->raw);
        $ratio = $length === 0 ? 1.0 : min(1.0, (float) (count($pattern->text) / $length));
        if ($pattern->searchType === SearchType::NOT_EQUALS) {
            return $ratio;
        }
        $direct = self::find($pattern->strict, $text, 0, $pattern->remembers);
        $similarity = 1.0;
        if ($pattern->searchType === SearchType::STARTS_WITH) {
            $similarity = 0.95 + $ratio * 0.05;
        } elseif ($pattern->searchType === SearchType::ENDS_WITH) {
            $similarity = 0.85 + $ratio * 0.15;
        } elseif ($pattern->searchType === SearchType::REGEX) {
            $similarity = 0.5 + $ratio * 0.5;
        } elseif ($pattern->searchType === SearchType::CONTAINS && !self::sameUnits($text->folded, $pattern->text)) {
            // The direct match when there is one; else the first match that covers something. A match of nothing (every
            // written character was optional) ranks lowest.
            $span = $direct;
            if ($span === null || $span[1] === $span[0]) {
                $span = self::find($pattern->elements, $text, 0, $pattern->remembers);
                while ($span !== null && $span[1] === $span[0]) {
                    $span = self::find($pattern->elements, $text, $span[0] + 1, $pattern->remembers);
                }
            }
            if ($span === null) {
                $similarity = 0.3;
            } else {
                $similarity = self::spanSimilarity($span[0], $span[1], $text, $pattern->separators);
            }
        }
        return $direct !== null ? $similarity : $similarity * $looseWeight;
    }

    /** How alike the value and a match in it, from unit `start` up to `end`, are. */
    private static function spanSimilarity(int $start, int $end, Text $text, bool $separators): float
    {
        $length = count($text->raw);
        $matched = (float) (($end - $start) / $length);
        if ($start === 0) {
            return 0.9 + $matched * 0.1;
        }
        if ($text->raw[$start - 1] === 0x20 || ($separators && self::isSeparator($text->raw[$start - 1]))) {
            return 0.8 + $matched * 0.2;
        }
        $base = 0.7 + $matched * 0.3;
        $penalty = (float) ($start / $length) * 0.5;
        return max(0.3, $base * (1 - $penalty));
    }

    /** Below the lowest similarity of any other match (0.3 times the default loose weight). */
    private const TYPO_WEIGHT = 0.25;

    private static function scoreTerm(Term $term, Query $query, Row $row): ?Score
    {
        $scored = self::scoreFilteringTerm($term, $query, $row);
        if ($scored === null && $term->markOnly && count($query->columns) > 0) {
            // A term that only marks keeps the row, ranked below every row it found.
            return new Score(0, 0.0);
        }
        return $scored;
    }

    private static function scoreFilteringTerm(Term $term, Query $query, Row $row): ?Score
    {
        if ($term->negated) {
            // As in matching: no value of the row may match, also those beyond the columns.
            return self::termMatches($term, $query, $row) && count($query->columns) > 0 ? new Score(0, 1.0) : null;
        }
        for ($index = 0; $index < count($term->patterns); $index++) {
            $pattern = $term->patterns[$index];
            if (!self::rowMayMatch($pattern, $row)) {
                continue;
            }
            $quick = self::quickRequired($pattern);
            for ($column = 0; $column < count($query->columns); $column++) {
                if (!self::searchesColumn($pattern, $query, $column)) {
                    continue;
                }
                if ($quick !== null && (!isset($row->values[$column]) || !str_contains($row->lowers[$column] ??= strtr($row->values[$column], self::ASCII_UPPER, self::ASCII_LOWER), $quick))) {
                    continue;
                }
                if (self::testPattern($pattern, $row, $column)) {
                    $text = self::textAt($row, $column);
                    return new Score($column, self::similarityOf($pattern, $text === null ? self::emptyText() : $text, $query->looseWeight) * $query->columns[$column]->weight);
                }
            }
        }
        $typos = $query->findsTypos ? self::termTypos($term, $query, $row, count($query->columns)) : null;
        if ($typos === null) {
            return null;
        }
        // As another match at its place, less the larger a share of the text is typos.
        [$pattern, $column, [$count, $start, $end]] = $typos;
        $right = 1.0 - (float) ($count / count($pattern->text));
        $similarity = self::spanSimilarity($start, $end, self::textAt($row, $column), $pattern->separators) * $right * self::TYPO_WEIGHT;
        return new Score($column, $similarity * $query->columns[$column]->weight);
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
    // Telling what a query searches, and what it found in a row.

    /**
     * See Query::describe().
     *
     * @return TermDescription[]
     */
    public static function describe(Query $query): array
    {
        $described = [];
        foreach ($query->parts as $part => $terms) {
            foreach ($terms as $term) {
                $columns = [];
                $typos = 0;
                foreach ($term->patterns as $pattern) {
                    for ($column = 0; $column < count($query->columns); $column++) {
                        if (self::searchesColumn($pattern, $query, $column)) {
                            $columns[$column] = $column;
                        }
                    }
                    $typos = max($typos, $pattern->mostTypos);
                }
                sort($columns);
                $described[] = new TermDescription(
                    $part,
                    $term->start,
                    $term->end,
                    $term->markOnly ? TermDescription::MARK : ($term->negated ? TermDescription::EXCLUDE : TermDescription::FILTER),
                    $columns,
                    // Only a term's first pattern can be for named columns.
                    $term->patterns[0]->columns ?? [],
                    $term->unknownColumn,
                    $query->findsTypos && !$term->negated ? $typos : 0,
                );
            }
        }
        return $described;
    }

    /**
     * See Query::explain().
     *
     * @param array<int, string|null> $values
     * @return Hit[]
     */
    public static function explain(Query $query, array $values): array
    {
        $row = new Row($values);
        $hits = [];
        $index = -1;
        foreach ($query->parts as $terms) {
            foreach ($terms as $term) {
                $index++;
                for ($column = 0; !$term->negated && $column < count($query->columns); $column++) {
                    $hit = self::hitOf($term, $index, $query, $row, $column);
                    if ($hit !== null) {
                        $hits[] = $hit;
                    }
                }
            }
        }
        return $hits;
    }

    /** How the term matches the row's value in this column: its first pattern that does; null when none does. */
    private static function hitOf(Term $term, int $index, Query $query, Row $row, int $column): ?Hit
    {
        foreach ($term->patterns as $pattern) {
            if (self::searchesColumn($pattern, $query, $column) && self::testPattern($pattern, $row, $column)) {
                $direct = $pattern->comparison !== null || $pattern->inverted
                    || self::find($pattern->strict, self::textAt($row, $column), 0, $pattern->remembers) !== null;
                return new Hit($index, $column, $direct ? Hit::DIRECT : Hit::LOOSE, 0);
            }
        }
        foreach ($term->patterns as $pattern) {
            $match = $query->findsTypos && self::searchesColumn($pattern, $query, $column) ? self::typosAt($pattern, $row, $column) : null;
            if ($match !== null) {
                return new Hit($index, $column, Hit::TYPO, $match[0]);
            }
        }
        return null;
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
        return count($markedPatterns) === 0 && count($markedComparisons) === 0 ? null : new Highlight($markedPatterns, $markedComparisons, $query->findsTypos);
    }

    /** Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them; null when there are none. */
    public static function literalHighlight(string $query): ?Highlight
    {
        $units = self::decode($query, false)->raw;
        $ranges = self::splitParts($units);
        $markedPatterns = [];
        for ($index = 0; $index < count($ranges); $index++) {
            $written = array_slice($units, $ranges[$index][0], $ranges[$index][1] - $ranges[$index][0]);
            if (count($written) < self::MIN_MARKED_LENGTH) {
                continue;
            }
            $pattern = new Pattern(SearchType::CONTAINS, null);
            $pattern->elements = self::literalElements($written, false, false);
            $pattern->strict = self::literalElements($written, true, false);
            $pattern->wildcards = [false];
            $pattern->text = self::foldAll($written);
            $pattern->elements[0]->piece = 0;
            self::setRequired($pattern);
            $pattern->remembers = self::remembersFailures($pattern->elements);
            self::setFast($pattern);
            $markedPatterns[] = $pattern;
        }
        return count($markedPatterns) === 0 ? null : new Highlight($markedPatterns, []);
    }

    /**
     * The marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise every match of
     * the patterns, piece by piece, telling what a wildcard covered from the written text. With typos, also the place
     * of each pattern that matches nowhere in the text but does with typos, unless something there is marked already.
     *
     * @return Mark[]
     */
    public static function marks(Highlight $marked, string $value): array
    {
        $found = self::exactMarks($marked, $value);
        if (!$marked->findsTypos) {
            return $found;
        }
        $text = self::decode($value);
        foreach ($marked->patterns as $pattern) {
            $match = self::find($pattern->elements, $text, 0, $pattern->remembers) === null ? self::typoMatch($pattern, $text) : null;
            if ($match === null) {
                continue;
            }
            $start = $text->offsets[$match[1]];
            $end = $text->offsets[$match[2]];
            foreach ($found as $mark) {
                if ($mark->end > $start && $mark->start < $end) {
                    continue 2;
                }
            }
            $found[] = new Mark($start, $end, false);
        }
        usort($found, static fn (Mark $a, Mark $b): int => $a->start <=> $b->start);
        return $found;
    }

    /** @return Mark[] */
    private static function exactMarks(Highlight $marked, string $value): array
    {
        $found = [];
        // Only the patterns whose required text the value has can match it.
        $patterns = [];
        $lower = strtr($value, self::ASCII_UPPER, self::ASCII_LOWER);
        for ($index = 0; $index < count($marked->patterns); $index++) {
            if (self::hasRequired($marked->patterns[$index], $value, $lower)) {
                $patterns[] = $marked->patterns[$index];
            }
        }
        if (count($patterns) === 0 && count($marked->comparisons) === 0) {
            return $found;
        }
        $text = self::decode($value);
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
        $failed = [];
        $first = [];
        for ($index = 0; $index < count($patterns); $index++) {
            $first[] = self::firstUnits($patterns[$index]->elements);
            $positions[] = self::zeros(count($patterns[$index]->elements) + 1);
            $tried[] = self::zeros(count($patterns[$index]->elements) + 1);
            $failed[] = self::failures($patterns[$index]->elements, $text, $patterns[$index]->remembers);
        }
        $from = 0;
        while ($from <= $length && count($patterns) > 0) {
            // The leftmost match; at the same place, the first pattern's.
            $bounds = null;
            $pattern = $patterns[0];
            for ($start = $from; $start <= $length && $bounds === null; $start++) {
                for ($index = 0; $index < count($patterns) && $bounds === null; $index++) {
                    $pattern = $patterns[$index];
                    if (self::canBegin($first[$index], $text, $start)) {
                        $bounds = self::matchAt($pattern, $text, $start, $positions[$index], $tried[$index], $failed[$index]);
                    }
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
