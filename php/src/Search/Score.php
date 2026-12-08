<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** A row's match: the column that matched and how alike its value and the query are. */
final class Score
{
    /**
     * @param int $column The index of the column that matched.
     */
    public function __construct(
        public readonly int $column,
        public readonly float $similarity,
    ) {
    }
}
