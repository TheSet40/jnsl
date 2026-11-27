/**
 * Ranked search. Accents, case and spacing are ignored.
 *
 * - `a|b` either, `a&b` or `a&&b` both (each in any column); `&` binds tighter.
 * - `*` and `%` stand for any text, as little as possible; doubled (`**`), as much as possible. Every other character is literal.
 * - `^` / `$` anywhere in a term: the value starts / ends with it. A leading `-` is also `^`, a trailing @ £ € also `$`.
 * - `prio:8` searches the column named "prio" (without one, the only column beginning with it), and still the text "prio:8" everywhere.
 *   `\prio:8` searches the column alone.
 * - `*!` excludes what follows it: `bring*!export` is `bring` without `export` anywhere after it. A term that starts
 *   with it is about the whole row: `*!test` (or `prio:*!8`) finds the rows where no searched column matches.
 *   There a lone `!` is enough: `!test`, `prio:!8`.
 * - `\^ \$ \* \% \& \!` are the characters themselves.
 */

export const SearchType = {
  contains: "contains",
  equals: "equals",
  notEquals: "notEquals",
  startsWith: "startsWith",
  endsWith: "endsWith",
  regex: "regex",
} as const;
export type SearchType = (typeof SearchType)[keyof typeof SearchType];

export interface SearchColumn {
  key: string;
  /** The header shown to the user, which a `name:` term can use as well as the key. */
  name?: string;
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

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function buildNormalizedRegexStr(query: string): string {
  let processed = query.replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  processed = processed.replace(/\s+/g, " ");

  processed = escapeRegExp(processed);

  const accentMaps: { [key: string]: string } = {
    // special
    "ä": "(?:ä|a|ae|\\s|)",
    "å": "(?:å|a|aa|\\s|)",
    "æ": "(?:æ|a|ae|\\s|)",
    "ö": "(?:ö|o|oe|\\s|)",
    "ø": "(?:ø|o|oe|\\s|)",
    "é": "(?:é|e|\\s|)",
    "è": "(?:è|e|\\s|)",
    "í": "(?:i|í|\\s|)",
    "ü": "(?:ü|u|ue|\\s|)",
    "ß": "(?:ß|ss|\\s|)",
    "ñ": "(?:ñ|n|\\s|)",
    "ç": "(?:ç|c|\\s|)",

    // reverse special (not optional matches)
    "a": "(?:a|å|ä|æ)",
    "o": "(?:o|ö|ø)",
    "e": "(?:e|é|è)",
    "i": "(?:i|í)",
    "u": "(?:u|ü)",
    "s": "(?:s|ß)",
    "c": "(?:c|ç)",

    " ": "\\s*",
  };

  let regexStr = "";
  for (let i = 0; i < processed.length; i++) {
    const char = processed[i].toLowerCase();
    if (accentMaps[char] !== undefined) {
      regexStr += accentMaps[char];
    } else {
      regexStr += processed[i];
    }
  }

  return regexStr;
}

/** One way a term can match: a pattern, in the given columns (null: every column that is not `namedOnly`). */
interface TermPattern {
  regex: RegExp;
  /** The regex's sources in order. */
  pieces: PatternPiece[];
  /** The term without its markers. */
  text: string;
  searchType: SearchType;
  columns: SearchColumn[] | null;
}

interface PatternPiece {
  source: string;
  /** Matches what a `*` covers, rather than written text. */
  wildcard: boolean;
}

/** A term matches when any of its patterns matches one of its columns, or, `negated`, when none does. */
interface SearchTerm {
  patterns: TermPattern[];
  negated: boolean;
}

/** Stand for a term's markers while it is parsed (private-use characters). */
const LAZY_WILDCARD = "\uE000";
const GREEDY_WILDCARD = "\uE001";
/** `*!`: the text up to the next marker must not come after this point. */
const NOT_AFTER = "\uE002";
const WILDCARD_SOURCES: Record<string, string> = { [LAZY_WILDCARD]: ".*?", [GREEDY_WILDCARD]: ".*" };
const MARKERS = /([\uE000-\uE002])/;
const MIN_HIGHLIGHT_LENGTH = 2;

function normalizeName(name: string): string {
  return name.trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
}

/**
 * The columns with exactly this key or header; without any, the one column whose key or header begins with it.
 * A beginning that several columns share names none, so `n` is no column beside "name" and "number", while `nu` is.
 */
function namedColumns(name: string, columns: SearchColumn[]): SearchColumn[] {
  const wanted = normalizeName(name);
  if (!wanted) {
    return [];
  }
  const withName = (matches: (candidate: string) => boolean) => columns.filter(({ key, name: header = "" }) => [key, header].some((candidate) => matches(normalizeName(candidate))));
  const exact = withName((candidate) => candidate === wanted);
  if (exact.length > 0) {
    return exact;
  }
  const beginning = withName((candidate) => candidate.startsWith(wanted));
  return beginning.length === 1 ? beginning : [];
}

function termSearchType(hasWildcard: boolean, startsWith: boolean, endsWith: boolean): SearchType {
  if (hasWildcard) {
    return SearchType.regex;
  }
  if (startsWith && endsWith) {
    return SearchType.equals;
  }
  if (startsWith) {
    return SearchType.startsWith;
  }
  return endsWith ? SearchType.endsWith : SearchType.contains;
}

function buildPattern(text: string, startsWith: boolean, endsWith: boolean, columns: SearchColumn[] | null): TermPattern {
  // Text and markers alternate: a marker is always followed by the text up to the next one.
  const parts = text.split(MARKERS);
  const pieces: PatternPiece[] = [];
  const written: string[] = [];
  for (let index = 0; index < parts.length; index++) {
    const part = parts[index];
    if (part === NOT_AFTER) {
      const excluded = parts[++index].trim();
      if (excluded) {
        pieces.push({ source: `(?!.*?${buildNormalizedRegexStr(excluded)})`, wildcard: false });
      }
    } else if (WILDCARD_SOURCES[part]) {
      pieces.push({ source: WILDCARD_SOURCES[part], wildcard: true });
    } else {
      pieces.push({ source: buildNormalizedRegexStr(part), wildcard: false });
      written.push(part);
    }
  }
  // An exclusion with nothing before it holds at the end of any value, so it is read from the value's start
  // (a term only starts with one when it is excluded twice, `*!*!x`).
  if (startsWith || (parts[0] === "" && parts[1] === NOT_AFTER)) {
    pieces.unshift({ source: startsWith ? "^\\s*" : "^", wildcard: false });
  }
  if (endsWith) {
    pieces.push({ source: "\\s*$", wildcard: false });
  }
  return {
    regex: new RegExp(pieces.map((piece) => piece.source).join(""), "is"),
    pieces,
    text: written.join(""),
    searchType: termSearchType(parts.length > 1, startsWith, endsWith),
    columns,
  };
}

/** null for a term that asks for nothing (yet), e.g. "^" or "prio:". */
function parseTerm(source: string, columns: SearchColumn[]): SearchTerm | null {
  let startsWith = source.startsWith("-");
  let endsWith = /[@£€]$/.test(source);
  const text = source
    .slice(startsWith ? 1 : 0, endsWith ? -1 : undefined)
    // A `!` that begins the term or the value after its first colon is short for `*!`.
    .replace(/\\([\^$*%&!])|[\^$]|[*%]+!?|(?<=^[\s^]*|^[^:]*:[\s^]*)!/g, (marker, escaped?: string) => {
      if (escaped) {
        return escaped;
      }
      if (marker === "^") {
        startsWith = true;
        return "";
      }
      if (marker === "$") {
        endsWith = true;
        return "";
      }
      if (marker.endsWith("!")) {
        return NOT_AFTER;
      }
      return marker.length > 1 ? GREEDY_WILDCARD : LAZY_WILDCARD;
    })
    .trim();
  // A row may match a term in one column and not in another, so an exclusion at the start is read for the whole row.
  const negated = text.startsWith(NOT_AFTER);
  const body = text.slice(negated ? 1 : 0).trim();
  if (!body) {
    return null;
  }

  const anywhere = buildPattern(body, startsWith, endsWith, null);
  const colon = body.indexOf(":");
  if (colon < 0) {
    return { patterns: [anywhere], negated };
  }
  const columnsOnly = body.startsWith("\\");
  const named = namedColumns(body.slice(columnsOnly ? 1 : 0, colon), columns);
  if (named.length === 0) {
    return { patterns: [anywhere], negated };
  }
  const value = body.slice(colon + 1).trim();
  const valueNegated = value.startsWith(NOT_AFTER);
  const excluded = value.slice(valueNegated ? 1 : 0).trim();
  if (!excluded) {
    return null;
  }
  const inColumns = buildPattern(excluded, startsWith, endsWith, named);
  if (valueNegated) {
    return { patterns: [inColumns], negated: !negated };
  }
  return { patterns: columnsOnly ? [inColumns] : [inColumns, anywhere], negated };
}

/** The query's "|" parts, trimmed, without empty ones. */
export function splitQuery(query: string): string[] {
  return query.split("|").map((part) => part.trim()).filter((part) => part.length > 0);
}

/** The terms between unescaped "&" or "&&". */
function splitTerms(part: string): string[] {
  return part.match(/(?:\\&|[^&])+/g) ?? [];
}

/** The "|" parts, each as the terms that must all match. Parts without terms are left out. */
function parseQuery(query: string, columns: SearchColumn[]): SearchTerm[][] {
  return splitQuery(query)
    .map((part) => splitTerms(part).flatMap((term) => {
      const parsed = parseTerm(term.trim(), columns);
      return parsed ? [parsed] : [];
    }))
    .filter((terms) => terms.length > 0);
}

function searchesColumn(pattern: TermPattern, column: SearchColumn | undefined): boolean {
  return pattern.columns ? column !== undefined && pattern.columns.includes(column) : !column?.namedOnly;
}

function searchableText(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function scoreTerm<T extends Record<string, unknown>>(item: T, term: SearchTerm, columns: SearchColumnConfig<T>[]): ScoredSearchResult<T> | null {
  if (term.negated) {
    const found = scoreTerm(item, { ...term, negated: false }, columns);
    return found || columns.length === 0 ? null : { item, matchedColumn: columns[0].key, similarity: 1 };
  }
  for (const pattern of term.patterns) {
    for (const column of columns) {
      const text = searchesColumn(pattern, column) ? searchableText(item[column.key]) : null;
      if (text !== null && pattern.regex.test(text)) {
        const similarity = calculateSimilarity(text, pattern.text, pattern.searchType, pattern.regex) * (column.weight ?? 1);
        return { item, matchedColumn: column.key, similarity };
      }
    }
  }
  return null;
}

/** The weakest of the terms' matches, or null unless all of them match. */
function scoreTerms<T extends Record<string, unknown>>(item: T, terms: SearchTerm[], columns: SearchColumnConfig<T>[]): ScoredSearchResult<T> | null {
  let weakest: ScoredSearchResult<T> | null = null;
  for (const term of terms) {
    const scored = scoreTerm(item, term, columns);
    if (!scored) {
      return null;
    }
    if (!weakest || scored.similarity < weakest.similarity) {
      weakest = scored;
    }
  }
  return weakest;
}

/**
 * Every item matching the query, with the similarity of the first matching column (the best "|" part's; the
 * weakest "&" term's). Results keep the order of `items`; sort by `similarity` to rank them. A query without
 * any terms matches nothing when it is blank, else (e.g. "^") everything.
 */
export function searchItemsWithScoring<T extends Record<string, unknown>>(
  items: T[],
  query: string,
  columns: SearchColumnConfig<T>[]
): ScoredSearchResult<T>[] {
  const parts = parseQuery(query, columns);

  if (parts.length === 0) {
    return splitQuery(query).length === 0 || columns.length === 0 ? [] : items.map((item) => ({ item, matchedColumn: columns[0].key, similarity: 1 }));
  }

  return items.flatMap((item) => {
    let best: ScoredSearchResult<T> | null = null;
    for (const terms of parts) {
      const scored = scoreTerms(item, terms, columns);
      if (scored && (!best || scored.similarity > best.similarity)) {
        best = scored;
      }
    }
    return best ? [best] : [];
  });
}

export type ValuesMatcher = (values: unknown[]) => boolean;

/**
 * The query as a predicate over a row's values. Values are tested one by one, so a term never spans two fields;
 * null and undefined never match. An empty query matches everything. `columns` describes the values in order and
 * is only needed for `name:` terms. The regexes are built here: create the matcher once per search, not per row.
 */
export function createMatcher(query: string, columns: SearchColumn[] = []): ValuesMatcher {
  const parts = parseQuery(query, columns);
  if (parts.length === 0) {
    return () => true;
  }
  return (values) => {
    const texts = values.map(searchableText);
    const matchesPattern = (pattern: TermPattern) => texts.some((text, index) => text !== null && searchesColumn(pattern, columns[index]) && pattern.regex.test(text));
    return parts.some((terms) => terms.every((term) => term.patterns.some(matchesPattern) !== term.negated));
  };
}

/** What a search marks in a text: the regex captures all it matches, piece by piece. */
export interface SearchHighlight {
  regex: RegExp;
  /** Whether each capture group is the text a wildcard covered. */
  wildcardGroups: boolean[];
}

export interface SearchMark {
  start: number;
  end: number;
  /** Covered by a `*` or `%`, rather than written in the query. */
  wildcard: boolean;
}

/** Each pattern as its pieces, see TermPattern. */
function buildHighlight(patterns: PatternPiece[][]): SearchHighlight | null {
  if (patterns.length === 0) {
    return null;
  }
  const source = patterns.map((pieces) => pieces.map((piece) => `(${piece.source})`).join("")).join("|");
  return {
    regex: new RegExp(source, "gis"),
    wildcardGroups: patterns.flatMap((pieces) => pieces.map((piece) => piece.wildcard)),
  };
}

/** Marks the "|" parts of two or more characters as literal text, as the API searches them; null when there are none. */
export function literalHighlight(query: string): SearchHighlight | null {
  return buildHighlight(splitQuery(query).filter((part) => part.length >= MIN_HIGHLIGHT_LENGTH).map((part) => [{ source: buildNormalizedRegexStr(part), wildcard: false }]));
}

/** Marks what the query matched in a text, or in the text of one of `columns`; null when nothing is to be marked. */
export function matchHighlight(query: string, columns: SearchColumn[] = [], columnKey?: string): SearchHighlight | null {
  const column = columns.find(({ key }) => key === columnKey);
  const patterns = parseQuery(query, columns).flat().filter((term) => !term.negated).flatMap((term) => term.patterns).filter((pattern) => searchesColumn(pattern, column) && pattern.text.length >= (pattern.columns ? 1 : MIN_HIGHLIGHT_LENGTH));
  return buildHighlight(patterns.map((pattern) => pattern.pieces));
}

/** The marked pieces of a text, in order. */
export function findMarks(text: string, { regex, wildcardGroups }: SearchHighlight): SearchMark[] {
  const marks: SearchMark[] = [];
  for (const match of text.matchAll(regex)) {
    let start = match.index ?? 0;
    wildcardGroups.forEach((wildcard, group) => {
      const length = match[group + 1]?.length ?? 0;
      if (length > 0) {
        marks.push({ start, end: start + length, wildcard });
        start += length;
      }
    });
  }
  return marks;
}

function calculateSimilarity(valueStr: string, query: string, searchType: SearchType, searchValue: RegExp): number {
  const lowerValue = valueStr.toLowerCase();
  const lowerQuery = query.toLowerCase();

  let similarity = Math.min(1, lowerQuery.length / lowerValue.length);

  if (searchType === SearchType.equals) {
    return 1.0;
  }

  if (searchType === SearchType.startsWith) {
    return 0.95 + similarity * 0.05;
  }

  if (searchType === SearchType.endsWith) {
    return 0.85 + similarity * 0.15;
  }

  if (searchType === SearchType.contains) {
    if (lowerValue === lowerQuery) {
      return 1.0;
    }

    let index = lowerValue.indexOf(lowerQuery);
    if (index === -1) {
      const match = valueStr.match(searchValue);
      if (match && match.index !== undefined) {
        index = match.index;
      }
    }

    const matchText = valueStr.match(searchValue)?.[0] ?? query;
    similarity = Math.min(1, matchText.length / valueStr.length);

    if (index === 0) {
      return 0.9 + similarity * 0.1;
    }

    if (index > 0 && lowerValue[index - 1] === " ") {
      return 0.8 + similarity * 0.2;
    }

    const positionPenalty = index !== -1 ? index / lowerValue.length : 0.5;
    return Math.max(0.3, (0.7 + similarity * 0.3) * (1 - positionPenalty * 0.5));
  }

  if (searchType === SearchType.regex) {
    // Regex matches get moderate score based on length ratio
    return 0.5 + similarity * 0.5;
  }

  return similarity;
}
