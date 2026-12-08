<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * `t < 2026-12-05`: what a value is ordered against, with the operand read once (Core::comparisonOf).
 *
 * @internal
 */
final class Comparison
{
    /**
     * @param string $operator "<", "<=", ">" or ">=".
     * @param int[] $operand What the value is compared with: the operand as written, without the "v" of a version.
     * @param int $kind How the operand compares: Core::OPERAND_DATE, OPERAND_VERSION, OPERAND_NUMBER or OPERAND_TEXT.
     * @param Decimal|null $decimal OPERAND_NUMBER: the operand's value.
     * @param bool $plainNumber OPERAND_NUMBER: neither negative nor with a decimal comma, so a value that is a version is compared as one.
     */
    public function __construct(
        public string $operator,
        public array $operand,
        public int $kind,
        public ?Decimal $decimal,
        public bool $plainNumber,
    ) {
    }
}
