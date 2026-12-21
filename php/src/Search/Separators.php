<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** What a query does with the separators of a value and of what was written: whitespace, "_" and "-". */
final class Separators
{
    /** As written: only whitespace is optional ("post nord" finds PostNord, "x-wing" needs the hyphen). */
    public const LITERAL = "literal";

    /** Optional between any two written characters, so "xwing", "x wing" and "x-wing" all find "X_Wing" and "X-wing". */
    public const IGNORE = "ignore";

    public const ALL = [self::LITERAL, self::IGNORE];
}
