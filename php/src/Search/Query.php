<?php

declare(strict_types=1);

namespace Jnsl\Search;

use InvalidArgumentException;

/**
 * A compiled query: the list search, with one syntax, ranked results and marked matches. Accents, case and spacing
 * are optional.
 *
 * - `a|b` either, `a&b` or `a&&b` both (each in any column); `&` binds tighter.
 * - `*` and `%` stand for any text, as little as possible; doubled (`**`), as much as possible. Every other character is literal.
 * - `^` / `$` anywhere in a term: the value starts / ends with it. A leading `-` is also `^`, a trailing @ £ € also `$`.
 * - `prio:8` searches the column named "prio" (key or header; without one, the only column beginning with it), and still
 *   the text "prio:8" everywhere. `\prio:8` searches the column alone. A column term reaches `namedOnly` columns too.
 * - `*!` excludes what follows it: `bring*!export` is `bring` without `export` anywhere after it. A term that starts
 *   with it is about the whole row: `*!test` (or `prio:*!8`) finds the rows where no searched column matches.
 *   There a lone `!` is enough: `!test`, `prio:!8`.
 * - `t < 2026-12-05` (or `t: < 2026-12-05`; also `<=`, `>`, `>=`, and `=<` / `=>`) compares the column named "t": a date at
 *   its precision, a version part by part, a number by value, else alphabetically. An empty value is before everything.
 * - `~` before a term marks it without filtering: `prio:8 & ~oslo` keeps the prio 8 rows and marks oslo in them, `~oslo`
 *   keeps every row. A query that begins with `~~` marks with every term. A term that only marks and finds nothing
 *   ranks 0, so sorting by similarity puts the rows it found first.
 * - `\^ \$ \* \% \& \! \~` are the characters themselves.
 *
 * spec/search.md has the details; every other language of this library gives the same answers. Compile a query once
 * per search, not per row.
 */
final class Query
{
    /**
     * @internal Use Query::compile() or Query::compileLiteral().
     *
     * @param Term[][] $parts The "|" parts, each as the terms that must all match.
     * @param ParsedColumn[] $columns
     * @param string[] $columnKeys
     * @param bool $blank Nothing but whitespace and "|".
     * @param float $looseWeight See compile().
     * @param string $typos See compile().
     * @param bool $findsTypos Whether the query finds typos now: compiled with Typos::ALWAYS, or from withTypos().
     */
    public function __construct(
        public readonly array $parts,
        public readonly array $columns,
        public readonly array $columnKeys,
        public readonly bool $blank,
        public readonly float $looseWeight = self::LOOSE_WEIGHT,
        public readonly string $typos = Typos::FALLBACK,
        public readonly bool $findsTypos = false,
    ) {
    }

    /** The loose weight of a query that is compiled without one. */
    public const LOOSE_WEIGHT = 0.9;

    /**
     * The query in the search syntax. `columns` describes a row's values in order and is only needed for column
     * terms, ranking and marks by column.
     *
     * `looseWeight` multiplies the similarity (score()) of a match that is not direct: found only through an optional
     * accent, optional spacing or another alternative of what was written. 1 ranks such matches as direct ones.
     *
     * `typos` is when the search also finds values that are written almost as the query ("skelelf" for Skellefteå):
     * Typos::FALLBACK, when no row of a list matches (rank(), forRows()), ALWAYS or OFF.
     *
     * `separators` is what whitespace, "_" and "-" are: Separators::LITERAL (as written) or IGNORE (optional between
     * any two written characters, so "xwing" finds "X-wing" and "X_Wing").
     *
     * @param array<int, Column|array{key: string, name?: string|null, namedOnly?: bool, weight?: int|float}> $columns
     */
    public static function compile(string $query, array $columns = [], float $looseWeight = self::LOOSE_WEIGHT, string $typos = Typos::FALLBACK, string $separators = Separators::LITERAL): Query
    {
        return Core::compile($query, self::columnsOf($columns), $looseWeight, self::checkedTypos($typos), self::checkedSeparators($separators));
    }

    /**
     * The query as plain text: each "|" part is searched as it is written, by one search type (SearchType::CONTAINS,
     * EQUALS, NOT_EQUALS, STARTS_WITH or ENDS_WITH) in the columns that are not `namedOnly`. `looseWeight`, `typos` and `separators`: see compile().
     *
     * @param array<int, Column|array{key: string, name?: string|null, namedOnly?: bool, weight?: int|float}> $columns
     */
    public static function compileLiteral(string $query, string $searchType, array $columns = [], float $looseWeight = self::LOOSE_WEIGHT, string $typos = Typos::FALLBACK, string $separators = Separators::LITERAL): Query
    {
        if (!in_array($searchType, SearchType::LITERAL, true)) {
            throw new InvalidArgumentException("Not a search type for plain text: " . $searchType);
        }
        return Core::compileLiteral($query, $searchType, self::columnsOf($columns), $looseWeight, self::checkedTypos($typos), self::checkedSeparators($separators));
    }

    private static function checkedTypos(string $typos): string
    {
        if (!in_array($typos, Typos::ALL, true)) {
            throw new InvalidArgumentException("Not a way to find typos: " . $typos);
        }
        return $typos;
    }

    /** Whether the separators are ignored. */
    private static function checkedSeparators(string $separators): bool
    {
        if (!in_array($separators, Separators::ALL, true)) {
            throw new InvalidArgumentException("Not a way to treat separators: " . $separators);
        }
        return $separators === Separators::IGNORE;
    }

    /**
     * The query as it also finds typos; null when that would find nothing more: typos are off, the query finds them
     * already, or no term of it can have one. For a caller that goes through a list itself: search with this when no
     * row matched.
     */
    public function withTypos(): ?Query
    {
        return Core::withTypos($this);
    }

    /**
     * The query to search these rows with: itself, or withTypos() when typos are the fallback and no row matches.
     * Matches, scores, marks and explanations of the rows with it agree; its `findsTypos` says which one it is.
     *
     * @param array<array-key, array<int, string|null>> $rows Each row's values in column order, as a list.
     */
    public function forRows(array $rows): Query
    {
        $tolerant = $this->withTypos();
        if ($tolerant !== null) {
            foreach ($rows as $values) {
                if ($this->matches($values)) {
                    return $this;
                }
            }
        }
        return $tolerant ?? $this;
    }

    /**
     * As forRows(), for values of any type (see Search::toText()).
     *
     * @param array<array-key, array<int, mixed>> $rows
     */
    public function forRowsValues(array $rows): Query
    {
        $tolerant = $this->withTypos();
        if ($tolerant !== null) {
            foreach ($rows as $values) {
                if ($this->matchesValues($values)) {
                    return $this;
                }
            }
        }
        return $tolerant ?? $this;
    }

    /**
     * The query's terms as the search understood them, in order: the columns each searches, what it does with the
     * rows, whether it names a column there is not. One that asks for nothing (yet), as "prio:", is left out.
     *
     * @return TermDescription[]
     */
    public function describe(): array
    {
        return Core::describe($this);
    }

    /**
     * Every column of the row that a term matches, by term and then by column; also for a row that does not match, and
     * for the terms of a "|" part that does not. An excluded term has no hits. To explain the rows of a list that
     * typos may have been needed for, use the query of forRows().
     *
     * @param array<int, string|null> $values The row's values in column order, as a list.
     * @return Hit[]
     */
    public function explain(array $values): array
    {
        return Core::explain($this, $values);
    }

    /**
     * As explain(), for values of any type (see Search::toText()).
     *
     * @param array<int, mixed> $values
     * @return Hit[]
     */
    public function explainValues(array $values): array
    {
        return Core::explain($this, Search::toTexts($values));
    }

    /**
     * Whether a row matches: any "|" part whose terms all match. Values are tested one by one, so a term never spans
     * two values; a missing value (null, or a column the row has no value for) matches no text. A query without terms
     * matches everything.
     *
     * @param array<int, string|null> $values The row's values in column order, as a list.
     */
    public function matches(array $values): bool
    {
        return Core::matches($this, $values);
    }

    /**
     * As matches(), for values of any type (see Search::toText()).
     *
     * @param array<int, mixed> $values
     */
    public function matchesValues(array $values): bool
    {
        return Core::matches($this, Search::toTexts($values));
    }

    /**
     * The row's match with its similarity: of the first matching column, the weakest of a part's "&" terms, the best
     * of the "|" parts. Only the values of the query's columns rank (an excluded term still looks at every value, as
     * matching does, so a row that ranks also matches). null when the row does not match; a blank query ranks
     * nothing, one without any terms (e.g. "^") everything, as a match of the first column.
     *
     * @param array<int, string|null> $values The row's values in column order, as a list.
     */
    public function score(array $values): ?Score
    {
        return Core::score($this, $values);
    }

    /**
     * As score(), for values of any type (see Search::toText()).
     *
     * @param array<int, mixed> $values
     */
    public function scoreValues(array $values): ?Score
    {
        return Core::score($this, Search::toTexts($values));
    }

    /**
     * The rows that match, best first: by similarity, highest first, rows of equal similarity in their given order.
     * Keyed by the row's key in `rows`, each with its score as score() gives it; a blank query ranks nothing.
     * When no row matches and typos are the fallback, the rows are searched again with typos (forRows() gives the query used).
     *
     * @param array<array-key, array<int, string|null>> $rows Each row's values in column order, as a list.
     * @return array<array-key, Score>
     */
    public function rank(array $rows): array
    {
        $ranked = [];
        foreach ($rows as $key => $values) {
            $scored = Core::score($this, $values);
            if ($scored !== null) {
                $ranked[$key] = $scored;
            }
        }
        $tolerant = $ranked === [] ? $this->withTypos() : null;
        return $tolerant === null ? self::bestFirst($ranked) : $tolerant->rank($rows);
    }

    /**
     * As rank(), for values of any type (see Search::toText()).
     *
     * @param array<array-key, array<int, mixed>> $rows
     * @return array<array-key, Score>
     */
    public function rankValues(array $rows): array
    {
        $ranked = [];
        foreach ($rows as $key => $values) {
            $scored = Core::score($this, Search::toTexts($values));
            if ($scored !== null) {
                $ranked[$key] = $scored;
            }
        }
        $tolerant = $ranked === [] ? $this->withTypos() : null;
        return $tolerant === null ? self::bestFirst($ranked) : $tolerant->rankValues($rows);
    }

    /**
     * @param array<array-key, Score> $ranked
     * @return array<array-key, Score>
     */
    private static function bestFirst(array $ranked): array
    {
        // Sorting is stable, so rows of equal similarity keep their order.
        uasort($ranked, static fn (Score $a, Score $b): int => $b->similarity <=> $a->similarity);
        return $ranked;
    }

    /**
     * What the query marks in a text, or in the text of the column with this key; null when there is nothing to mark.
     * Excluded terms mark nothing; a term over every column needs two characters of text, a column term one.
     */
    public function highlight(?string $columnKey = null): ?Highlight
    {
        return Core::highlight($this, $columnKey);
    }

    /**
     * @param array<int, Column|array<string, mixed>> $columns
     * @return Column[]
     */
    private static function columnsOf(array $columns): array
    {
        $parsed = [];
        foreach ($columns as $column) {
            $parsed[] = Column::from($column);
        }
        return $parsed;
    }
}
