<?php

namespace Jnsl\Search;

/**
 * "a|b" multi search for SQL, as the JavaScript search: a row matches when it matches any part.
 *
 * Only the "|" split is the same: accents and the rest of the syntax are not applied, so `%` and `_` keep their LIKE
 * meaning.
 */
final class SearchTerms
{
    /**
     * The search's "|" parts: trimmed, without empty or repeated ones. Each costs a scan of its columns in SQL, so
     * a search that comes from a user should have a limit: only the first `limit` parts are kept.
     *
     * @return string[]
     */
    public static function split(?string $search, ?int $limit = null): array
    {
        $terms = [];
        foreach (explode("|", (string) $search) as $part) {
            $term = trim($part);
            if ($term !== "" && !in_array($term, $terms, true)) {
                $terms[] = $term;
            }
        }

        return array_slice($terms, 0, $limit);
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
