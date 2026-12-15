<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** What a search marks in a text: from Query::highlight() or Highlight::literal(). */
final class Highlight
{
    /**
     * @internal Use Query::highlight() or Highlight::literal().
     *
     * @param Pattern[] $patterns
     * @param Comparison[] $comparisons
     * @param bool $findsTypos Whether a pattern that a text does not have is marked where the text has it with typos.
     */
    public function __construct(
        public readonly array $patterns,
        public readonly array $comparisons,
        public readonly bool $findsTypos = false,
    ) {
    }

    /** Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them; null when there are none. */
    public static function literal(string $query): ?Highlight
    {
        return Core::literalHighlight($query);
    }

    /**
     * The marked pieces of a text, in order; positions are byte offsets. A comparison that holds marks the whole
     * value; otherwise every match is marked, piece by piece, telling what a wildcard covered from the written text.
     *
     * @return Mark[]
     */
    public function marks(string $text): array
    {
        return Core::marks($this, $text);
    }
}
