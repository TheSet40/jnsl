<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A term matches when any of its patterns matches one of its columns, or, `negated`, when none does.
 *
 * @internal
 */
final class Term
{
    /**
     * @param Pattern[] $patterns
     */
    public function __construct(
        public array $patterns,
        public bool $negated,
        /** Written with a name ("tste:mint", "tste < 5") that is not one of the columns, so searched as text. */
        public bool $unknownColumn = false,
    ) {
    }

    /** Written with a leading "~" (or in a query that begins with "~~"): marked and ranked, but never removes a row. */
    public bool $markOnly = false;

    /** Where the term is in the query, in bytes. */
    public int $start = 0;
    public int $end = 0;
}
