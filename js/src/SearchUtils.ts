export const SearchType = {
  contains: "contains",
  equals: "equals",
  notEquals: "notEquals",
  startsWith: "startsWith",
  endsWith: "endsWith",
  regex: "regex",
} as const;
export type SearchType = (typeof SearchType)[keyof typeof SearchType];

export interface IColumnSearch {
  column: string;
  search: string;
  type?: SearchType;
}

export interface IColumnSorting {
  column: string;
  descending: boolean;
}

export interface SearchColumnConfig<T = any> {
    key: keyof T & string;
    hidden?: boolean;
    renderValue?: (item: T, value: any) => unknown;
    /** searchItemsWithScoring only: multiplies the similarity of a match in this column (default 1). */
    weight?: number;
}

export interface SearchOptions<T = any> {
    query: string;
    searchType?: SearchType;
    column?: keyof T & string | "all";
    searchHiddenColumns?: boolean;
    columns?: SearchColumnConfig<T>[];
    visibleColumns?: (keyof T & string)[];
}

export interface SearchItemsResult<T> {
    results: T[];
    searchType: SearchType | undefined;
}

export interface SearchItemsWithScoringResult<T> {
    results: ScoredSearchResult<T>[];
    searchType: SearchType | undefined;
}

export interface ScoredSearchResult<T> {
    item: T;
    matchedColumn: keyof T & string;
    similarity: number;
}

function getSearchableValue<T>(
    item: T,
    columnKey: keyof T & string,
    columnConfig?: SearchColumnConfig<T>
): string | null {
    const value = item[columnKey];

    if (columnConfig?.renderValue) {
        const rendered = columnConfig.renderValue(item, value);
        return typeof rendered === 'string' ? rendered : String(value ?? '');
    }

    if (value === null || value === undefined) {
        return null;
    }

    if (typeof value === 'number') {
        return value.toString();
    } else if (typeof value === 'boolean') {
        return value ? 'true' : 'false';
    }

    return String(value);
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

        " ": "\\s*"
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
            .replaceAll(/^-/g, "^")
            .replaceAll(/(@|£|€)/g, "$")
            .replaceAll("%", ".*")
            .replaceAll("*", ".*")
            .replaceAll(".", "\\.")
            .replaceAll(/\s+/g, "\\s*");
            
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

function matchesSearch(
    valueStr: string,
    searchValue: RegExp,
    searchType: SearchType
): boolean {
    const matches = searchValue.test(valueStr);
    return searchType === SearchType.notEquals ? !matches : matches;
}

function prepareSearchValue(
    query: string,
    searchType: SearchType,
    columnKey?: string
): RegExp {
    let finalQuery = query;


    return getSearchRegex(finalQuery, searchType);
}

export function searchItems<T extends Record<string, any>>(
    items: T[],
    options: SearchOptions<T>
): SearchItemsResult<T> {
    const {
        query,
        searchType,
        column = "all",
        searchHiddenColumns = false,
        columns = [],
        visibleColumns = []
    } = options;

    if (!query || query.trim().length === 0) {
        return { results: items, searchType: searchType };
    }

    const queryParts = query.split("|").map(part => part.trim()).filter(part => part.length > 0);

    if (queryParts.length === 0) {
        return {
            results: items, 
            searchType: searchType 
        };
    }

    if (queryParts.length > 1) {
        const matchedSet = new Set<T>();
        let lastSearchType: SearchType | undefined = undefined;

        for (const part of queryParts) {
            const partResult = searchItems(items, { ...options, query: part });
            partResult.results.forEach(it => matchedSet.add(it));

            lastSearchType = partResult.searchType;
        }

        const unionResults = items.filter(item => matchedSet.has(item));

        return { 
            results: unionResults,
            searchType: lastSearchType 
        };
    }

    const singleQuery = queryParts[0];
    const determinedSearchType = searchType ?? determineSearchType(singleQuery);

    const searchValue = prepareSearchValue(singleQuery, determinedSearchType, column !== "all" ? column : undefined);

    const columnConfigMap = new Map(columns.map(col => [col.key, col]));

    return { 
        results: items.filter(item => {
            let columnsToSearch: (keyof T & string)[];

            if (column !== "all") {
                columnsToSearch = [column];
            } else if (searchHiddenColumns || columns.length === 0) {
                if (columns.length > 0) {
                    columnsToSearch = columns.map(col => col.key);
                } else {
                    columnsToSearch = Object.keys(item) as (keyof T & string)[];
                }
            } else {
                columnsToSearch = visibleColumns.length > 0 ? visibleColumns : Object.keys(item) as (keyof T & string)[];
            }

            return columnsToSearch.some(columnKey => {
                const columnConfig = columnConfigMap.get(columnKey);

                if (!searchHiddenColumns && columnConfig?.hidden) {
                    return false;
                }

                const valueStr = getSearchableValue(item, columnKey, columnConfig);

                if (valueStr === null) {
                    return false;
                }

                return matchesSearch(valueStr, searchValue, determinedSearchType);
            });
        }), 
        searchType: determinedSearchType 
    };
}

export function searchItemsWithScoring<T extends Record<string, any>>(
    items: T[],
    options: SearchOptions<T>
): SearchItemsWithScoringResult<T> {
    const {
        query,
        searchType,
        column = "all",
        searchHiddenColumns = false,
        columns = [],
        visibleColumns = []
    } = options;

    if (!query || query.trim().length === 0) {
        return { 
            results: [], 
            searchType: searchType 
        };
    }

    const queryParts = query.split("|").map(part => part.trim()).filter(part => part.length > 0);

    if (queryParts.length === 0) {
        return { 
            results: [], 
            searchType: searchType 
        };
    }

    if (queryParts.length > 1) {
        const matchedMap = new Map<T, ScoredSearchResult<T>>();
        let lastSearchType: SearchType | undefined = undefined;

        for (const part of queryParts) {
            const partResult = searchItemsWithScoring(items, { ...options, query: part });
            lastSearchType = partResult.searchType;
            
            for (const res of partResult.results) {
                const existing = matchedMap.get(res.item);
                if (!existing || res.similarity > existing.similarity) {
                    matchedMap.set(res.item, res);
                }
            }
        }

        const finalResults: ScoredSearchResult<T>[] = [];
        items.forEach(item => {
            const scored = matchedMap.get(item);
            if (scored) {
                finalResults.push(scored);
            }
        });

        return { 
            results: finalResults, 
            searchType: lastSearchType 
        };
    }

    const singleQuery = queryParts[0];
    const determinedSearchType = searchType ?? determineSearchType(singleQuery);

    const searchValue = prepareSearchValue(singleQuery, determinedSearchType, column !== "all" ? column : undefined);
    const columnConfigMap = new Map(columns.map(col => [col.key, col]));
    const results: ScoredSearchResult<T>[] = [];

    items.forEach(item => {
        let columnsToSearch: (keyof T & string)[];

        if (column !== "all") {
            columnsToSearch = [column];
        } else if (searchHiddenColumns || columns.length === 0) {
            if (columns.length > 0) {
                columnsToSearch = columns.map(col => col.key);
            } else {
                columnsToSearch = Object.keys(item) as (keyof T & string)[];
            }
        } else {
            columnsToSearch = visibleColumns.length > 0 ? visibleColumns : Object.keys(item) as (keyof T & string)[];
        }

        for (const columnKey of columnsToSearch) {
            const columnConfig = columnConfigMap.get(columnKey);

            if (!searchHiddenColumns && columnConfig?.hidden) {
                continue;
            }

            const valueStr = getSearchableValue(item, columnKey, columnConfig);

            if (valueStr === null) {
                continue;
            }

            if (matchesSearch(valueStr, searchValue, determinedSearchType)) {
                const similarity = calculateSimilarity(valueStr, singleQuery, determinedSearchType, searchValue) * (columnConfig?.weight ?? 1);

                results.push({
                    item,
                    matchedColumn: columnKey,
                    similarity
                });

                break;
            }
        }
    });

    return { results, searchType: determinedSearchType };
}

function calculateSimilarity(
    valueStr: string,
    query: string,
    searchType: SearchType,
    searchValue: RegExp
): number {
    const lowerValue = valueStr.toLowerCase();
    const lowerQuery = query.toLowerCase();

    let similarity = Math.min(1, lowerQuery.length / lowerValue.length);

    if (searchType === SearchType.equals) {
        return 1.0;
    }

    if (searchType === SearchType.startsWith) {
        return 0.95 + (similarity * 0.05);
    }

    if (searchType === SearchType.endsWith) {
        return 0.85 + (similarity * 0.15);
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
            return 0.9 + (similarity * 0.1);
        }

        if (index > 0 && lowerValue[index - 1] === " ") {
            return 0.8 + (similarity * 0.2);
        }

        const positionPenalty = index !== -1 ? index / lowerValue.length : 0.5;
        return Math.max(0.3, (0.7 + (similarity * 0.3)) * (1 - positionPenalty * 0.5));
    }

    if (searchType === SearchType.regex) {
        // Regex matches get moderate score based on length ratio
        return 0.5 + (similarity * 0.5);
    }

    return similarity;
}

function determineSearchType(query: string): SearchType {
    const trimmedQuery = query.trim();

    if (trimmedQuery.startsWith("^") || trimmedQuery.startsWith("-") || trimmedQuery.endsWith("$") || trimmedQuery.includes("%") || trimmedQuery.includes("*") || /[@£€]$/.test(trimmedQuery)) {
        return SearchType.regex;
    }

    return SearchType.contains;
}

export function createSearcher<T extends Record<string, any>>(defaultOptions: Partial<SearchOptions<T>> = {}) {
    return (items: T[], options: SearchOptions<T>): { results: T[], searchType: SearchType | undefined } => {
        return searchItems(items, { ...defaultOptions, ...options });
    };
}
