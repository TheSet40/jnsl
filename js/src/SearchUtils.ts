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

function matchesSearch(
    valueStr: string,
    searchValue: string | RegExp,
    searchType: SearchType
): boolean {
    const lowerValue = valueStr.toLowerCase();

    switch (searchType) {
        case SearchType.contains:
            return lowerValue.includes(searchValue as string);
        case SearchType.startsWith:
            return lowerValue.startsWith(searchValue as string);
        case SearchType.endsWith:
            return lowerValue.endsWith(searchValue as string);
        case SearchType.equals:
            return lowerValue === (searchValue as string);
        case SearchType.notEquals:
            return lowerValue !== (searchValue as string);
        case SearchType.regex:
            return (searchValue as RegExp).test(lowerValue);
        default:
            return false;
    }
}

function prepareSearchValue(
    query: string,
    searchType: SearchType,
    columnKey?: string
): string | RegExp {
    if (searchType === SearchType.regex) {
        return RegExp(query.replaceAll(/^-/g, "^").replaceAll(/(@|£|€)/g, "$").replaceAll("%", ".*").replaceAll("*", ".*").replaceAll(".", "\.").replaceAll(/\s+/g, "\\s*"), "im");
    }


    return query.toLowerCase();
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

    const determinedSearchType = searchType ?? determineSearchType(query);

    const searchValue = prepareSearchValue(query, determinedSearchType, column !== "all" ? column : undefined);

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
                const columnConfig = columns.find(col => col.key === columnKey);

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
        return { results: [], searchType: searchType };
    }

    const determinedSearchType = searchType ?? determineSearchType(query);

    const searchValue = prepareSearchValue(query, determinedSearchType, column !== "all" ? column : undefined);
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
            const columnConfig = columns.find(col => col.key === columnKey);

            if (!searchHiddenColumns && columnConfig?.hidden) {
                continue;
            }

            const valueStr = getSearchableValue(item, columnKey, columnConfig);

            if (valueStr === null) {
                continue;
            }

            if (matchesSearch(valueStr, searchValue, determinedSearchType)) {
                const similarity = calculateSimilarity(valueStr, query, determinedSearchType, searchValue);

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
    searchValue: string | RegExp
): number {
    const lowerValue = valueStr.toLowerCase();
    const lowerQuery = query.toLowerCase();

    let similarity = Math.min(1, lowerQuery.length / lowerValue.length);

    if (searchType === SearchType.equals) {
        // Exact match gets highest score
        return 1.0;
    }

    if (searchType === SearchType.startsWith) {
        // Starts with gets very high score
        return 0.95 + (similarity * 0.05);
    }

    if (searchType === SearchType.endsWith) {
        // Ends with gets high score
        return 0.85 + (similarity * 0.15);
    }

    if (searchType === SearchType.contains) {
        const index = lowerValue.indexOf(lowerQuery);
        
        // Exact match (case-insensitive)
        if (lowerValue === lowerQuery) {
            return 1.0;
        }

        // Match at the beginning
        if (index === 0) {
            return 0.9 + (similarity * 0.1);
        }

        // Match after a space (word boundary)
        if (index > 0 && lowerValue[index - 1] === ' ') {
            return 0.8 + (similarity * 0.2);
        }

        // Match elsewhere - score based on position and length
        const positionPenalty = index / lowerValue.length;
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
