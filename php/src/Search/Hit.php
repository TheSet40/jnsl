<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** A column of a row that a term of the query matches. */
final class Hit
{
    /** As written, whatever the case. */
    public const DIRECT = "direct";

    /** By an optional accent or spacing. */
    public const LOOSE = "loose";

    public const TYPO = "typo";

    /**
     * @param int $term The term's index in the list Query::describe() gives.
     * @param int $column The column's index.
     * @param string $match DIRECT, LOOSE or TYPO.
     * @param int $typos How many typos: 0 unless `match` is TYPO.
     */
    public function __construct(
        public readonly int $term,
        public readonly int $column,
        public readonly string $match,
        public readonly int $typos,
    ) {
    }
}
