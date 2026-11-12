import { buildNormalizedRegexStr, SearchType } from "./SearchUtils.ts";

const CACHE_SIZE = 8;
const highlightRegexCache = new Map<string, RegExp>();

function getHighlightRegex(query: string, searchType: SearchType): RegExp {
  const cacheKey = `${searchType}::${query}`;

  const cached = highlightRegexCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const queryParts = query.split("|").map((part) => part.trim()).filter((part) => part.length >= 2);

  const regexParts = queryParts.map((part) => {
    if (searchType === SearchType.regex) {
      return part
        .replace(/^-/g, "^")
        .replace(/(@|£|€)/g, "$")
        .replace(/%/g, ".*")
        .replace(/\*/g, ".*")
        .replace(/\./g, "\\.")
        .replace(/\s+/g, "\\s*");
    }
    return buildNormalizedRegexStr(part);
  });

  const regex = new RegExp("(" + regexParts.join("|") + ")", "gi");

  if (highlightRegexCache.size >= CACHE_SIZE) {
    highlightRegexCache.delete(highlightRegexCache.keys().next().value!);
  }

  highlightRegexCache.set(cacheKey, regex);

  return regex;
}

/**
 * The regex that marks what a search for `query` matched ("|" parts of two or more characters, accent
 * insensitive as the search itself), or null when the query has nothing to mark. It is global: reset
 * `lastIndex` before reusing it.
 */
export function searchHighlightRegex(query: string, searchType: SearchType = SearchType.contains): RegExp | null {
  if (!query.split("|").some((part) => part.trim().length >= 2)) {
    return null;
  }
  try {
    return getHighlightRegex(query, searchType);
  } catch {
    return null;
  }
}
