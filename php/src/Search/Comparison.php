<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * `t < 2026-12-05`: what a value is ordered against.
 *
 * @internal
 */
final class Comparison
{
    /**
     * @param string $operator "<", "<=", ">" or ">=".
     * @param int[] $operand
     */
    public function __construct(
        public string $operator,
        public array $operand,
    ) {
    }
}
