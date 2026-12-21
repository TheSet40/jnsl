<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * One way a term can match: in the given columns (null: every column that is not `namedOnly`).
 *
 * @internal
 */
final class Pattern
{
    /** @var Element[] */
    public array $elements = [];

    /** @var bool[] Whether each piece is the text a wildcard covers. */
    public array $wildcards = [];

    /** @var int[] The written text, folded: what the term says without its markers. */
    public array $text = [];

    /** Tested instead of the elements. */
    public ?Comparison $comparison = null;

    /** A value matches when the elements do not (the literal notEquals). */
    public bool $inverted = false;

    /**
     * @var Element[] The elements with every written character standing only for itself, whatever its case: no
     * accent alternatives, no optional or implied spacing. A match of these is a direct match.
     */
    public array $strict = [];

    /**
     * @var string[] ASCII texts, folded, that every value the elements match must contain: the runs of written
     * characters that have no alternatives, longest first. A value without one of them is not searched further.
     */
    public array $required = [];

    /**
     * @var string[] As `required`, for the value's plain form (Core::hasRequired): the runs of written characters
     * whatever their accents. Empty when nothing is required.
     */
    public array $requiredPlain = [];

    /** Whether a search remembers where it failed (Core::remembersFailures). */
    public bool $remembers = false;

    /** The longest value, in bytes, the elements are searched as a PCRE expression (Core::setFast); 0: none. */
    public int $fastLongest = 0;

    /** The elements as a PCRE expression, made on first use (Core::fastOf); null before. */
    public ?string $fast = null;

    /** @var int[] What a typo match compares (Core::setTypos): the plain form of each written character, and the optional spaces. */
    public array $typoUnits = [];

    /** The most typos a match may have; 0 for a pattern that is only matched as written. */
    public int $mostTypos = 0;

    /**
     * @var array<int, array{0: string, 1: int}>|null Pieces of the text, each with its place in it, of which a match has
     * at least one as it is (Core::typoPieces); null when nothing can be told.
     */
    public ?array $typoPieces = null;

    /**
     * @param int[]|null $columns
     */
    public function __construct(
        public string $searchType,
        public ?array $columns,
        /** Separators are ignored (Separators::IGNORE): the elements have KIND_SEPARATORS between written characters, and no expression searches. */
        public bool $separators = false,
    ) {
    }
}
