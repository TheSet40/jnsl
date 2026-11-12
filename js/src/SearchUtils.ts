/**
 * Ranked search, ported from Logex/WebClient/src/helpers/SearchUtils.ts (searchItemsWithScoring and its helpers).
 * Supports "a|b" multi search, accent-insensitive matching and a regex mode (^ - $ % * @ £ €).
 * Differences from the original: the WebClient-only stepIndex translation is left out, and in regex mode "." is
 * escaped before % and * become ".*" (the original escaped the dots of its own wildcards).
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

export interface SearchColumnConfig<T> {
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

export function getSearchRegex(query: string, searchType: SearchType): RegExp {
  if (searchType === SearchType.regex) {
    const pattern = query
      .replace(/^-/g, "^")
      .replace(/(@|£|€)/g, "$")
      .replace(/\./g, "\\.")
      .replace(/[%*]/g, ".*")
      .replace(/\s+/g, "\\s*");

    return new RegExp(pattern, "im");
  }

  const normalizedPattern = buildNormalizedRegexStr(query);

  switch (searchType) {
    case SearchType.startsWith:
      return new RegExp("^" + normalizedPattern, "i");
    case SearchType.endsWith:
      return new RegExp(normalizedPattern + "$", "i");
    case SearchType.equals:
    case SearchType.notEquals:
      return new RegExp("^" + normalizedPattern + "$", "i");
    case SearchType.contains:
    default:
      return new RegExp(normalizedPattern, "i");
  }
}

function matchesSearch(valueStr: string, searchValue: RegExp, searchType: SearchType): boolean {
  const matches = searchValue.test(valueStr);
  return searchType === SearchType.notEquals ? !matches : matches;
}

function getSearchableValue<T extends Record<string, unknown>>(item: T, columnKey: keyof T & string): string | null {
  const value = item[columnKey];

  if (value === null || value === undefined) {
    return null;
  }

  if (typeof value === "boolean") {
    return value ? "true" : "false";
  }

  return String(value);
}

/**
 * Every item matching the query in one of the columns, with the similarity of the first matching column.
 * Results keep the order of `items`; sort by `similarity` to rank them.
 */
export function searchItemsWithScoring<T extends Record<string, unknown>>(
  items: T[],
  query: string,
  columns: SearchColumnConfig<T>[],
  searchType?: SearchType
): ScoredSearchResult<T>[] {
  const queryParts = splitQuery(query);

  if (queryParts.length === 0) {
    return [];
  }

  if (queryParts.length > 1) {
    const matchedMap = new Map<T, ScoredSearchResult<T>>();

    for (const part of queryParts) {
      for (const res of searchItemsWithScoring(items, part, columns, searchType)) {
        const existing = matchedMap.get(res.item);
        if (!existing || res.similarity > existing.similarity) {
          matchedMap.set(res.item, res);
        }
      }
    }

    return items.flatMap((item) => {
      const scored = matchedMap.get(item);
      return scored ? [scored] : [];
    });
  }

  const singleQuery = queryParts[0];
  const determinedSearchType = searchType ?? determineSearchType(singleQuery);
  const searchValue = getSearchRegex(singleQuery, determinedSearchType);
  const results: ScoredSearchResult<T>[] = [];

  for (const item of items) {
    for (const column of columns) {
      const valueStr = getSearchableValue(item, column.key);

      if (valueStr === null) {
        continue;
      }

      if (matchesSearch(valueStr, searchValue, determinedSearchType)) {
        results.push({
          item,
          matchedColumn: column.key,
          similarity: calculateSimilarity(valueStr, singleQuery, determinedSearchType, searchValue) * (column.weight ?? 1),
        });

        break;
      }
    }
  }

  return results;
}

/** The query's "|" parts, trimmed, without empty ones. */
export function splitQuery(query: string): string[] {
  return query.split("|").map((part) => part.trim()).filter((part) => part.length > 0);
}

export type ValuesMatcher = (values: unknown[]) => boolean;

let lastMatcher: { query: string; matcher: ValuesMatcher } | null = null;

/**
 * WebClient's searchItems as a predicate: true when any value matches any "|" part of `query` (each part with
 * its own search type: contains, or the regex mode for ^ - $ % * @ £ €). Values are tested one by one, so a
 * match never spans two fields; null and undefined never match. An empty query matches everything.
 * The regexes are built once per query (the last query is cached, so per-row callers stay cheap).
 */
export function createMatcher(query: string): ValuesMatcher {
  if (lastMatcher?.query === query) {
    return lastMatcher.matcher;
  }
  const parts = splitQuery(query).map((part) => {
    const searchType = determineSearchType(part);
    return { searchType, regex: getSearchRegex(part, searchType) };
  });
  const matcher: ValuesMatcher = parts.length === 0
    ? () => true
    : (values) => values.some((value) => {
      if (value === null || value === undefined) {
        return false;
      }
      const text = typeof value === "boolean" ? (value ? "true" : "false") : String(value);
      return parts.some(({ regex, searchType }) => matchesSearch(text, regex, searchType));
    });
  lastMatcher = { query, matcher };
  return matcher;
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

export function determineSearchType(query: string): SearchType {
  const trimmedQuery = query.trim();

  if (
    trimmedQuery.startsWith("^") ||
    trimmedQuery.startsWith("-") ||
    trimmedQuery.endsWith("$") ||
    trimmedQuery.includes("%") ||
    trimmedQuery.includes("*") ||
    /[@£€]$/.test(trimmedQuery)
  ) {
    return SearchType.regex;
  }

  return SearchType.contains;
}
