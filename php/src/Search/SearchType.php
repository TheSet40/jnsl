<?php

declare(strict_types=1);

namespace Jnsl\Search;

/** How plain text is searched (Query::compileLiteral); `REGEX` is what a term with a wildcard or an exclusion is. */
final class SearchType
{
    public const CONTAINS = "contains";
    public const EQUALS = "equals";
    public const NOT_EQUALS = "notEquals";
    public const STARTS_WITH = "startsWith";
    public const ENDS_WITH = "endsWith";
    public const REGEX = "regex";

    /** The types plain text can be searched by: every one but REGEX. */
    public const LITERAL = [self::CONTAINS, self::EQUALS, self::NOT_EQUALS, self::STARTS_WITH, self::ENDS_WITH];
}
