<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** When a search also finds values that are written almost as the query. */
final class Typos
{
    /** When no row of a list matches (rank(), forRows()). A search of one row (matches(), score()) finds no typos. */
    public const FALLBACK = "fallback";

    /** In every search; such matches rank below the others. */
    public const ALWAYS = "always";

    /** Never. */
    public const OFF = "off";

    public const ALL = [self::FALLBACK, self::ALWAYS, self::OFF];
}
