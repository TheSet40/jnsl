import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as search from "../js/src/SearchUtils.ts";

// Every case of cases.json: the call, its arguments and the answer this version gives.
const { items, cases } = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
for (const { name, call, options, expect } of cases) {
  const { results } = search[call](items, options);
  const answer = results.map((entry) => entry.item ? [entry.item.id, entry.matchedColumn, entry.similarity] : entry.id);
  assert.deepEqual(answer, expect, name);
}
console.log(`${cases.length} cases passed.`);
