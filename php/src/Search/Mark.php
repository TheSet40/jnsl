<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** A marked piece of a text. */
final class Mark
{
    /**
     * @param int $start Byte offset of the piece in the text.
     * @param int $end Byte offset after the piece.
     * @param bool $wildcard Covered by a wildcard, rather than written in the query.
     */
    public function __construct(
        public readonly int $start,
        public readonly int $end,
        public readonly bool $wildcard,
    ) {
    }
}
