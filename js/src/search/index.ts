/**
 * The list search: one syntax, ranked results and marked matches. Accents, case and spacing are optional.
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
 * spec/search.md has the details; every other language of this library gives the same answers.
 */
import * as core from "./core.ts";

export { SearchType } from "./core.ts";
export type { Column, Highlight, LiteralSearchType, Mark, Options, Query, Ranked, Score } from "./core.ts";
export { compile, compileLiteral, highlight, marks, matches, rank, score } from "./core.ts";

export interface SearchColumn {
  key: string;
  /** The header shown to the user, which a column term (`name:`) can use as well as the key. */
  name?: string | null;
  /** Searched only by a term that names it, e.g. a hidden column. */
  namedOnly?: boolean;
}

export interface SearchColumnConfig<T> extends SearchColumn {
  key: keyof T & string;
  /** Multiplies the similarity of a match in this column (default 1); lower it to rank the column's matches after others. */
  weight?: number;
}

export interface ScoredSearchResult<T> {
  item: T;
  matchedColumn: keyof T & string;
  similarity: number;
}

/** What a search marks in a text: pass it to findMarks. */
export type SearchHighlight = core.Highlight;
export type SearchMark = core.Mark;
export type ValuesMatcher = (values: readonly unknown[]) => boolean;

/** A value as the text that is searched: null and undefined are missing; anything else is its String(). */
export function toText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** The query's "|" parts, trimmed, without empty ones. */
export function splitQuery(query: string): string[] {
  return core.splitQuery(query);
}

/**
 * The query as a predicate over a row's values. Values are tested one by one, so a term never spans two values;
 * null and undefined match no text. An empty query matches everything. `columns` describes the values in order
 * and is only needed for column terms. The query is compiled here: create the matcher once per search, not per row.
 */
export function createMatcher(query: string, columns: readonly SearchColumn[] = []): ValuesMatcher {
  const compiled = core.compile(query, columns);
  return (values) => core.matches(compiled, values);
}

/**
 * The items matching the query, in their given order; every item for a blank query. `value` reads an item's value
 * for a column key.
 */
export function searchItems<T>(items: T[], query: string, columns: readonly SearchColumn[], value: (item: T, key: string) => unknown): T[] {
  const compiled = core.compile(query, columns);
  if (compiled.blank) {
    return items;
  }
  const values: unknown[] = new Array(columns.length);
  const row = core.newRow(values);
  return items.filter((item) => {
    for (let index = 0; index < columns.length; index++) {
      values[index] = value(item, columns[index].key);
    }
    return core.matchesRow(compiled, core.rowOf(row, values));
  });
}

/**
 * Every item matching the query, with the similarity of the first matching column (the best "|" part's; the
 * weakest "&" term's). Results keep the order of `items`; sort by `similarity` to rank them. A blank query
 * matches nothing; one without any terms (e.g. "^") everything. A match of exactly what was written ranks in full;
 * one found only through an optional accent or spacing is multiplied by `options.looseWeight` (0.9; 1 to rank it the same).
 */
export function searchItemsWithScoring<T extends Record<string, unknown>>(
  items: readonly T[],
  query: string,
  columns: readonly SearchColumnConfig<T>[],
  options?: core.Options
): ScoredSearchResult<T>[] {
  const compiled = core.compile(query, columns, options);
  const results: ScoredSearchResult<T>[] = [];
  const keys: string[] = [];
  for (let index = 0; index < columns.length; index++) {
    keys.push(columns[index].key);
  }
  const row = core.itemRow(keys);
  for (const item of items) {
    const scored = core.scoreRow(compiled, core.rowOf(row, item));
    if (scored !== null) {
      results.push({ item, matchedColumn: columns[scored.column].key, similarity: scored.similarity });
    }
  }
  return results;
}

/**
 * As searchItemsWithScoring, best first: by similarity, highest first, items of equal similarity in their given order.
 * A blank query ranks nothing, so a list that shows every item while the search is empty should not rank then.
 */
export function rankItems<T extends Record<string, unknown>>(
  items: readonly T[],
  query: string,
  columns: readonly SearchColumnConfig<T>[],
  options?: core.Options
): ScoredSearchResult<T>[] {
  return searchItemsWithScoring(items, query, columns, options).sort((a, b) => b.similarity - a.similarity);
}

/** Marks what the query matched in a text, or in the text of one of `columns`; null when nothing is to be marked. */
export function matchHighlight(query: string, columns: readonly SearchColumn[] = [], columnKey?: string | null): SearchHighlight | null {
  return core.highlight(core.compile(query, columns), columnKey);
}

/** Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them; null when there are none. */
export function literalHighlight(query: string): SearchHighlight | null {
  return core.literalHighlight(query);
}

/** The marked pieces of a text, in order; positions are string indexes. */
export function findMarks(text: string, highlight: SearchHighlight): SearchMark[] {
  return core.marks(highlight, text);
}

/** -1, 0 or 1 for a before, equal to or after b in the search's alphabetical order: numbers by value, å ä ö after z. */
export function compareText(a: string, b: string): number {
  return core.compareText(a, b);
}
