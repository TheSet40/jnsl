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
     * @param int[]|null $columns
     */
    public function __construct(
        public string $searchType,
        public ?array $columns,
    ) {
    }
}
