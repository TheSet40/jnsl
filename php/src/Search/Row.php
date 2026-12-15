<?php

declare(strict_types=1);

namespace Jnsl\Search;

/**
 * A row's values, each decoded (and lower-cased) once and only when a term needs it.
 *
 * @internal
 */
final class Row
{
    /** @var array<int, Text|null> The values decoded so far, by index. */
    public array $texts = [];

    /** @var array<int, string> The values with ASCII letters in lower case so far, by index. */
    public array $lowers = [];

    /** @var array<int, string|null> The values' plain forms (Core::plainText), by column. */
    public array $plains = [];

    /** Every value, joined, as it is and with ASCII letters in lower case: once a term needs them. */
    public ?string $joined = null;

    public string $joinedLower = "";

    /**
     * @param array<int, string|null> $values
     */
    public function __construct(
        public array $values,
    ) {
    }
}
