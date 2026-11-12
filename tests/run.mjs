import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as search from "../js/src/SearchUtils.ts";
import { searchHighlightRegex } from "../js/src/highlight.ts";

// Every case of cases.json: the call, its arguments and the answer this version gives.
const { items, cases } = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
const answers = {
  searchItemsWithScoring: ({ query, columns }) => search.searchItemsWithScoring(items, query, columns).map(({ item, matchedColumn, similarity }) => [item.id, matchedColumn, similarity]),
  createMatcher: ({ query, values }) => search.createMatcher(query)(values.map((value) => value?.undefined ? undefined : value)),
  splitQuery: ({ query }) => search.splitQuery(query),
  highlight: ({ query, text }) => {
    const regex = searchHighlightRegex(query);
    return regex ? (text.match(regex) ?? []) : null;
  },
};
for (const item of cases) {
  assert.deepEqual(answers[item.call](item), item.expect, item.name);
}
console.log(`${cases.length} cases passed.`);
