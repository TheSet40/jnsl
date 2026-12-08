<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A column as the terms compare it: its key and header normalized.
 *
 * @internal
 */
final class ParsedColumn
{
    /**
     * @param int[] $key
     * @param int[] $name
     */
    public function __construct(
        public array $key,
        public array $name,
        public bool $namedOnly,
        public float $weight,
    ) {
    }
}
