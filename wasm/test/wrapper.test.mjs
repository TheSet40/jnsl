// The WebAssembly wrapper, beyond what it shares with the JavaScript version (js/test/api.test.mjs runs against it
// too): the module's memory, long texts, positions in strings that are not UTF-8 one to one.
// node --test wasm/test/wrapper.test.mjs (after node wasm/build.mjs)
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  compile, compileLiteral, createMatcher, findMarks, highlight, literalHighlight, marks, matches, matchHighlight, score,
  searchItemsWithScoring, splitQuery,
} from "../js/index.mjs";

test("a query of any length", () => {
  // Text that does not repeat: "0,1,2,…", 200 000 characters of it.
  let text = "";
  for (let number = 0; text.length < 200000; number++) {
    text += `${number},`;
  }
  text = text.slice(0, 200000);
  const started = Date.now();

  assert.equal(createMatcher(text)([text]), true);
  assert.equal(createMatcher(text)([text.slice(0, -1)]), false, "all but the last character is not the query");
  assert.equal(createMatcher(text)([text.slice(1)]), false);
  assert.deepEqual(searchItemsWithScoring([{ text }], text, [{ key: "text" }]), [{ item: { text }, matchedColumn: "text", similarity: 1 }]);
  assert.deepEqual(findMarks(`x ${text} x`, matchHighlight(text)), [{ start: 2, end: 200002, wildcard: false }]);
  assert.equal(createMatcher(`^${text.slice(0, 100000)}**${text.slice(100000)}$`)([text]), true);
  assert.equal(createMatcher(`^0,1*!${text.slice(100000)}`)([text]), false);
  assert.equal(createMatcher(`^0,1*!${text.slice(100000)}`)([text.slice(0, 150000)]), true);

  // Generous for a busy machine; a matcher that is quadratic in the length takes minutes.
  assert.ok(Date.now() - started < 30000, `took ${Date.now() - started} ms`);
});

test("a text larger than the module's memory makes it grow", () => {
  const text = "åäö 🚚 dhl \ud800 日本 é x".repeat(150000);
  const found = findMarks(text, matchHighlight("日本"));
  assert.equal(found.length, 150000);
  assert.deepEqual(found[149999], { start: text.lastIndexOf("日本"), end: text.lastIndexOf("日本") + 2, wildcard: false });
  assert.equal(createMatcher("x$")([text, null]), true);
  assert.equal(splitQuery(` ${text} | b`)[0], text);
});

test("positions are string indexes, whatever a character takes in UTF-8", () => {
  const marked = (query, text) => findMarks(text, matchHighlight(query)).map(({ start, end }) => [start, end]);
  assert.deepEqual(marked("dhl", "é 日本 🚚 dhl"), [[8, 11]]);
  assert.deepEqual(marked("dhl", "\ud800 \udc00\ud800 dhl"), [[5, 8]], "a surrogate without its pair is one position");
  assert.deepEqual(marked("�*x", "a\ud83dbx"), [[1, 2], [2, 3], [3, 4]], "and is searched as U+FFFD");
  assert.deepEqual(marked("café", "Café 🚚 café"), [[0, 5], [9, 13]]);
  assert.deepEqual(splitQuery("🚚 a | \ud800 | é"), ["🚚 a", "\ud800", "é"], "parts are pieces of the query itself");
});

test("a byte-order mark is kept, as the whitespace it is", () => {
  assert.deepEqual(findMarks("﻿abc", matchHighlight("abc")), [{ start: 1, end: 4, wildcard: false }]);
  assert.deepEqual(findMarks("x﻿abc", matchHighlight("x﻿abc")), [{ start: 0, end: 5, wildcard: false }]);
  assert.equal(createMatcher("^abc")(["﻿abc"]), true);
  assert.equal(createMatcher("a﻿b")(["ab"]), true);
  assert.deepEqual(splitQuery("﻿a|b﻿"), ["a", "b"]);
});

test("free() frees at once, and a freed object throws", () => {
  const query = compile("abc", [{ key: "name" }]);
  assert.equal(query.blank, false);
  assert.deepEqual(query.columnKeys, ["name"]);
  assert.equal(matches(query, ["abc"]), true);
  const marked = highlight(query, "name");
  query.free();
  query.free();
  assert.throws(() => matches(query, ["abc"]), /freed/);
  assert.throws(() => score(query, ["abc"]), /freed/);
  assert.throws(() => highlight(query, "name"), /freed/);
  assert.equal(marks(marked, "xabc").length, 1, "a highlight outlives its query");
  marked.free();
  assert.throws(() => marks(marked, "xabc"), /freed/);
  const literal = literalHighlight("abc");
  literal.free();
  assert.throws(() => findMarks("abc", literal), /freed/);
});

test("plain text is searched by one of five types", () => {
  assert.equal(matches(compileLiteral("a*", "startsWith", []), ["a*b"]), true);
  assert.equal(matches(compileLiteral("a*", "equals", []), ["a*b"]), false);
  for (const type of ["regex", "toString", "Contains", "", undefined, null]) {
    assert.throws(() => compileLiteral("a", type, []), RangeError, String(type));
  }
});
