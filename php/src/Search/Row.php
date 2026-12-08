<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A row's values, each decoded once and only when a term needs it.
 *
 * @internal
 */
final class Row
{
    /** @var array<int, Text|null> The values decoded so far, by index. */
    public array $texts = [];

    /**
     * @param array<int, string|null> $values
     */
    public function __construct(
        public array $values,
    ) {
    }
}
