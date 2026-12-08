<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A number as written: its digits, exactly.
 *
 * @internal
 */
final class Decimal
{
    public bool $negative = false;

    /** @var int[] */
    public array $whole = [];

    /** @var int[] */
    public array $fraction = [];
}
