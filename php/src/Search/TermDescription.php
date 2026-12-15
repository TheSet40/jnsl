<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** A term of a query, as the search understood it. */
final class TermDescription
{
    /** Rows need it. */
    public const FILTER = "filter";

    /** Rows must not have it. */
    public const EXCLUDE = "exclude";

    /** Rows are only marked and ranked by it. */
    public const MARK = "mark";

    /**
     * @param int $part Which "|" part it is in, counted without the parts that ask for nothing.
     * @param int $start Where the term is in the query, in bytes.
     * @param string $kind FILTER, EXCLUDE or MARK.
     * @param int[] $columns The indexes of every column it searches.
     * @param int[] $namedColumns Those of them the term names ("prio:8"); empty when it names none.
     * @param bool $unknownColumn It is written with a name before ":" or a comparison that no column has (or several
     *     begin with), so it is searched as text.
     * @param int $typos How many typos a match may have with this query; 0 for none.
     */
    public function __construct(
        public readonly int $part,
        public readonly int $start,
        public readonly int $end,
        public readonly string $kind,
        public readonly array $columns,
        public readonly array $namedColumns,
        public readonly bool $unknownColumn,
        public readonly int $typos,
    ) {
    }
}
