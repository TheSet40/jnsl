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
    ) {
    }
}
