<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A term read as `name operator operand`, before the name is known to be a column.
 *
 * @internal
 */
final class ComparisonTerm
{
    /**
     * @param int[] $name
     * @param int[] $operand
     */
    public function __construct(
        public array $name,
        public string $operator,
        public array $operand,
    ) {
    }
}
