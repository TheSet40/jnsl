<?php

namespace Jnsl\Search;

/**
 * "a|b" multi search for SQL, as the JavaScript search: a row matches when it matches any part.
 *
 * Only the "|" split is shared with the client; accent folding and the client's regex mode (^ - $ % *) are not
 * applied here, so `%` and `_` keep their LIKE meaning as before.
 */
final class SearchTerms
{
    /** Each LIKE part costs a scan of its columns, so a search is cut to this many parts. */
    public const MAX_TERMS = 20;

    /**
     * The search's "|" parts: trimmed, without empty or repeated ones, at most MAX_TERMS.
     *
     * @return string[]
     */
    public static function split(?string $search): array
    {
        $terms = [];
        foreach (explode("|", (string) $search) as $part) {
            $term = trim($part);
            if ($term !== "" && !in_array($term, $terms, true)) {
                $terms[] = $term;
            }
        }

        return array_slice($terms, 0, self::MAX_TERMS);
    }

    /**
     * The LIKE group for hand-written SQL: "(c1 LIKE ? OR c2 LIKE ? …)" and its parameters, every column
     * against every term; "1=1" without terms.
     *
     * @param string[] $columns SQL column expressions (never user input)
     * @param string[] $terms
     * @return array{0: string, 1: array<int, string>}
     */
    public static function likeSql(array $columns, array $terms): array
    {
        if ($terms === [] || $columns === []) {
            return ["1=1", []];
        }

        $conditions = [];
        $params = [];
        foreach ($terms as $term) {
            foreach ($columns as $column) {
                $conditions[] = $column . " LIKE ?";
                $params[] = "%" . $term . "%";
            }
        }

        return ["(" . implode(" OR ", $conditions) . ")", $params];
    }
}
