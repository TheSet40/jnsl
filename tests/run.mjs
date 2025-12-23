import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { searchColumns } from "../js/src/searchColumns.js";

const { rows, cases } = JSON.parse(readFileSync(new URL("./cases.json", import.meta.url), "utf8"));
for (const { name, value, expect } of cases) {
  assert.deepEqual(searchColumns(rows, value), expect, name);
}
console.log(`${cases.length} cases passed.`);
