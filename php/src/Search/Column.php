<?php

declare(strict_types=1);

namespace Jnsl\Search;

use InvalidArgumentException;

/** What a query needs to know about one of a row's values. */
final class Column
{
    /**
     * @param string $key What the column is called in code; a column term can use it.
     * @param string|null $name The header shown to the user, which a column term can use as well as the key.
     * @param bool $namedOnly Searched only by a term that names it, e.g. a hidden column.
     * @param float $weight Multiplies the similarity of a match in this column.
     */
    public function __construct(
        public readonly string $key,
        public readonly ?string $name = null,
        public readonly bool $namedOnly = false,
        public readonly float $weight = 1.0,
    ) {
    }

    /**
     * @param Column|array{key: string, name?: string|null, namedOnly?: bool, weight?: int|float} $column
     */
    public static function from(Column|array $column): Column
    {
        if ($column instanceof Column) {
            return $column;
        }
        if (!isset($column["key"])) {
            throw new InvalidArgumentException("A column needs a key.");
        }
        return new Column($column["key"], $column["name"] ?? null, $column["namedOnly"] ?? false, (float) ($column["weight"] ?? 1.0));
    }
}
