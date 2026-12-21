// The JavaScript API, beyond what the shared suite checks: values that are not text, items, string positions.
// JNSL_SEARCH_MODULE runs the same checks against another module with this API (the WebAssembly wrapper).
import assert from "node:assert/strict";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const modulePath = process.env.JNSL_SEARCH_MODULE;
const search = await import(modulePath ? pathToFileURL(modulePath).href : new URL("../src/search/index.ts", import.meta.url).href);
const { createMatcher, searchItems, searchItemsWithScoring, rankItems, matchHighlight, literalHighlight, findMarks, splitQuery, compareText, toText } = search;

test("toText: only null and undefined are missing", () => {
  assert.equal(toText(null), null);
  assert.equal(toText(undefined), null);
  assert.equal(toText(""), "");
  assert.equal(toText(0), "0");
  assert.equal(toText(-0), "0");
  assert.equal(toText(-1), "-1");
  assert.equal(toText(0.5), "0.5");
  assert.equal(toText(false), "false");
  assert.equal(toText(true), "true");
  assert.equal(toText(NaN), "NaN");
  assert.equal(toText(10n), "10");
  assert.equal(toText(["a", 1]), "a,1");
  assert.equal(toText({}), "[object Object]");
  assert.equal(toText({ toString: () => "custom" }), "custom");
});

test("a matcher takes any values", () => {
  const row = [0, false, null, undefined, -1, "", 1.5, "text"];
  const found = (query) => createMatcher(query)(row);
  assert.equal(found("0"), true);
  assert.equal(found("^0$"), true);
  assert.equal(found("false"), true);
  assert.equal(found("null"), false, "a missing value is not the text null");
  assert.equal(found("undefined"), false);
  assert.equal(found("^-1$"), true);
  assert.equal(found("1.5"), true);
  assert.equal(found("true"), false);
  assert.equal(createMatcher("")([]), true, "an empty query matches everything");
  assert.equal(createMatcher("x")([]), false);
  assert.equal(createMatcher("!x")([]), true);
});

test("a matcher is compiled once and reusable", () => {
  const matches = createMatcher("dhl & prio:8", [{ key: "name" }, { key: "prio" }]);
  assert.equal(matches(["DHL Express", 8]), true);
  assert.equal(matches(["DHL Express", 9]), false);
  assert.equal(matches(["UPS", 8]), false);
  assert.equal(matches(["DHL Express", 8]), true);
});

test("searchItems reads values through the caller's function", () => {
  const items = [{ id: 1, data: { name: "DHL", city: "Oslo" } }, { id: 2, data: { name: "UPS", city: null } }, { id: 3, data: { name: "Bring", city: "Bergen" } }];
  const columns = [{ key: "name", name: "Namn" }, { key: "city", name: "Ort", namedOnly: true }];
  const value = (item, key) => item.data[key];
  const ids = (query) => searchItems(items, query, columns, value).map((item) => item.id);
  assert.deepEqual(ids("dhl|ups"), [1, 2]);
  assert.deepEqual(ids("oslo"), [], "a namedOnly column is not searched");
  assert.deepEqual(ids("ort:oslo"), [1]);
  assert.deepEqual(ids("o:berg"), [3]);
  assert.deepEqual(ids("ort < c"), [2, 3], "a comparison names a namedOnly column without a colon; a missing value is before everything");
  assert.equal(searchItems(items, "  ", columns, value), items, "a blank query returns the same list");
  assert.deepEqual(ids("^"), [1, 2, 3]);
  assert.deepEqual(ids("!dhl"), [2, 3]);
});

test("searchItemsWithScoring names the matched column and keeps the items' order", () => {
  const items = [{ code: "1037", label: "Delta Norr" }, { code: "20", label: "Delta Syd 1037" }, { code: "30", label: "Beta" }];
  const results = searchItemsWithScoring(items, "1037", [{ key: "code" }, { key: "label", weight: 0.5 }]);
  assert.deepEqual(results.map(({ item, matchedColumn }) => [item.code, matchedColumn]), [["1037", "code"], ["20", "label"]]);
  assert.equal(results[0].item, items[0], "the item itself");
  assert.equal(results[0].similarity, 1);
  assert.ok(results[1].similarity < 0.5);
  assert.deepEqual(searchItemsWithScoring(items, "", [{ key: "code" }]), []);
  assert.equal(searchItemsWithScoring(items, "^", [{ key: "code" }]).length, 3);
  assert.deepEqual(searchItemsWithScoring(items, "x", []), []);
});

test("rank and rankItems put the best first, ties in the rows' order", () => {
  const compiled = search.compile("oslo", [{ key: "name" }]);
  const ranked = search.rank(compiled, [["Oslo terminal"], ["Oslo"], ["Bergen"], ["Oslo"]]);
  compiled.free?.();
  assert.deepEqual(ranked.map(({ row, column }) => [row, column]), [[1, 0], [3, 0], [0, 0]]);
  assert.equal(ranked[0].similarity, 1);
  assert.ok(ranked[2].similarity < 1);
  const items = [{ name: "Oslo terminal" }, { name: "Oslo" }, { name: "Bergen" }, { name: "Oslo" }];
  const results = rankItems(items, "oslo", [{ key: "name" }]);
  assert.deepEqual(results.map(({ item }) => items.indexOf(item)), [1, 3, 0]);
  assert.deepEqual(rankItems(items, "", [{ key: "name" }]), [], "a blank query ranks nothing");
});

test("marks are string positions", () => {
  const marksOf = (query, text) => findMarks(text, matchHighlight(query)).map(({ start, end, wildcard }) => [text.slice(start, end), wildcard]);
  assert.deepEqual(marksOf("truck", "🚚 truck 🚚"), [["truck", false]]);
  assert.deepEqual(marksOf("🚚*🚚", "a 🚚 b 🚚 c"), [["🚚", false], [" b ", true], ["🚚", false]]);
  assert.deepEqual(marksOf("café", "Café au lait"), [["Café", false]], "a letter and its combining mark are marked together");
  assert.deepEqual(findMarks("🚚 ab", matchHighlight("ab")), [{ start: 3, end: 5, wildcard: false }], "an emoji is two positions in a JavaScript string");
  assert.deepEqual(findMarks("", matchHighlight("ab")), []);
});

test("nothing to mark is null", () => {
  assert.equal(matchHighlight(""), null);
  assert.equal(matchHighlight("a"), null);
  assert.equal(matchHighlight("!abc"), null);
  assert.equal(literalHighlight("a"), null);
  assert.notEqual(literalHighlight("ab"), null);
  assert.equal(matchHighlight("\\name:a", [{ key: "name" }], "other"), null, "a column term marks only its column");
  assert.notEqual(matchHighlight("\\name:a", [{ key: "name" }], "name"), null);
});

test("a highlight is reusable", () => {
  const highlight = matchHighlight("ab|cd");
  assert.equal(findMarks("ab cd", highlight).length, 2);
  assert.equal(findMarks("xx", highlight).length, 0);
  assert.equal(findMarks("cd ab", highlight).length, 2);
});

test("splitQuery gives the parts as written", () => {
  assert.deepEqual(splitQuery(" a | b || c "), ["a", "b", "c"]);
  assert.deepEqual(splitQuery(""), []);
  assert.deepEqual(splitQuery("Å | ö"), ["Å", "ö"]);
});

test("compareText sorts", () => {
  const sorted = ["z", "Ö", "a10", "a9", "å", "Ä", "A", "b", "_", "10", "9", " "].sort(compareText);
  assert.deepEqual(sorted, [" ", "_", "9", "10", "A", "a9", "a10", "b", "z", "å", "Ä", "Ö"]);
  assert.equal(compareText("a", "A"), 0);
});

test("a direct match ranks before a looser one, by the loose weight", () => {
  const items = [{ name: "Göteborg" }, { name: "Goteborg" }, { name: "Goteborg AB" }];
  const ranked = (options) => searchItemsWithScoring(items, "goteborg", [{ key: "name" }], options).sort((a, b) => b.similarity - a.similarity).map(({ item, similarity }) => [item.name, similarity]);
  assert.deepEqual(ranked(), [["Goteborg", 1], ["Goteborg AB", 0.9 + (8 / 11) * 0.1], ["Göteborg", 0.9]]);
  assert.deepEqual(ranked({ looseWeight: 1 }).map(([name]) => name), ["Göteborg", "Goteborg", "Goteborg AB"], "with 1 they rank the same, in the list's order");
  assert.deepEqual(ranked({ looseWeight: 0.5 })[2], ["Göteborg", 0.5]);
  assert.deepEqual(ranked({}), ranked(), "no option is the default");
});

test("a list without a match is searched with typos, unless they are off", () => {
  const items = [{ name: "Skellefteå" }, { name: "Lund" }, { name: "Sundsvall" }];
  const columns = [{ key: "name" }];
  const value = (item, key) => item[key];
  const names = (found) => found.map((item) => item.name);
  assert.deepEqual(names(searchItems(items, "skelelf", columns, value)), ["Skellefteå"]);
  assert.deepEqual(names(searchItems(items, "skelelf", columns, value, { typos: "off" })), []);
  assert.deepEqual(names(searchItems(items, "lund", columns, value)), ["Lund"]);
  assert.deepEqual(names(searchItems(items, "lund", columns, value, { typos: "always" })), ["Lund", "Sundsvall"]);
  assert.deepEqual(names(rankItems(items, "skelelf", columns).map(({ item }) => item)), ["Skellefteå"]);
  assert.equal(createMatcher("skelelf", columns)(["Skellefteå"]), false, "a matcher sees one row: typos only when always");
  assert.equal(createMatcher("skelelf", columns, { typos: "always" })(["Skellefteå"]), true);
  assert.throws(() => search.compile("a", columns, { typos: "sometimes" }), RangeError);
});

test("searchList tells what it found with, for marks and explanations that agree", () => {
  const items = [{ name: "Skellefteå", note: "x" }, { name: "Lund", note: "skelefteå" }];
  const columns = [{ key: "name" }, { key: "note" }];
  const found = search.searchList(items, "skelelf", columns);
  assert.equal(found.onlyTypos, true);
  assert.deepEqual(found.results.map(({ item, matchedColumn }) => [item.name, matchedColumn]), [["Skellefteå", "name"], ["Lund", "note"]]);
  assert.deepEqual(findMarks("Skellefteå", search.highlight(found.query, "name")), [{ start: 0, end: 7, wildcard: false }]);
  assert.deepEqual(search.explain(found.query, ["Skellefteå", "x"]), [{ term: 0, column: 0, match: "typo", typos: 1 }]);
  assert.equal(search.searchList(items, "lund", columns).onlyTypos, false);
  assert.equal(search.searchList(items, "zzzzzz", columns).onlyTypos, false, "nothing at all");
});

test("withTypos and forRows, for a caller's own loop", () => {
  const columns = [{ key: "name" }];
  const query = search.compile("skelelf", columns);
  assert.equal(query.findsTypos, false);
  const tolerant = search.withTypos(query);
  assert.equal(tolerant.findsTypos, true);
  assert.equal(search.matches(tolerant, ["Skellefteå"]), true);
  assert.equal(search.withTypos(tolerant), null, "it finds them already");
  assert.equal(search.withTypos(search.compile("skelelf", columns, { typos: "off" })), null);
  assert.equal(search.withTypos(search.compile("dhl & 12345", columns)), null, "nothing in it can have a typo");
  assert.equal(search.forRows(query, [["Skellefteå"]]).findsTypos, true);
  assert.equal(search.forRows(query, [["Skellefteå"], ["skelelf"]]), query);
});

test("describe places a term in the string", () => {
  const query = "🚚 & cty:oslo";
  const [, term] = search.describe(search.compile(query, [{ key: "city" }]));
  assert.equal(query.slice(term.start, term.end), "cty:oslo");
  assert.equal(term.unknownColumn, true);
});

/** The typos between two texts of letters and spaces, by definition: the fewest edits, no letter twice, a space only added. */
function typosBetween(written, value) {
  const rows = [Array.from({ length: value.length + 1 }, (_, index) => index)];
  for (let i = 1; i <= written.length; i++) {
    rows.push([i]);
    for (let j = 1; j <= value.length; j++) {
      const replaced = written[i - 1] === value[j - 1] ? 0 : value[j - 1] === " " ? 2 : 1;
      rows[i][j] = Math.min(rows[i - 1][j] + 1, rows[i][j - 1] + 1, rows[i - 1][j - 1] + replaced);
      if (i > 1 && j > 1 && written[i - 1] === value[j - 2] && written[i - 2] === value[j - 1]) {
        rows[i][j] = Math.min(rows[i][j], rows[i - 2][j - 2] + 1);
      }
    }
  }
  return rows[written.length][value.length];
}

test("the typo match is the part with the fewest typos, then the first, then the longest", () => {
  let state = 7;
  const draw = (letters, length) => Array.from({ length }, () => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return letters[(state >> 16) % letters.length];
  }).join("");
  let found = 0;
  for (let round = 0; round < 1500; round++) {
    const query = draw("abc", 4 + (round % 6));
    const value = draw("aabbc ", 3 + (round % 11));
    let best = null;
    for (let start = 0; start <= value.length; start++) {
      for (let end = value.length; end >= start; end--) {
        const typos = typosBetween(query, value.slice(start, end));
        if (typos <= (query.length >= 8 ? 2 : 1) && (best === null || typos < best.typos)) {
          best = { typos, start, end };
        }
      }
    }
    const compiled = search.compile(query, [{ key: "v" }], { typos: "always" });
    const [hit] = search.explain(compiled, [value]);
    assert.equal(hit?.typos, best?.typos, `${query} in "${value}"`);
    if (best !== null && best.typos > 0) {
      found++;
      assert.deepEqual(findMarks(value, search.highlight(compiled, "v")), [{ start: best.start, end: best.end, wildcard: false }], `${query} in "${value}"`);
    }
    compiled.free?.();
  }
  assert.ok(found > 100, `${found} with typos`);
});

test("syntax tips: groups and tips, each tip in a known group", () => {
  const { syntaxGroups, syntaxTips } = search;
  if (syntaxTips === undefined) {
    return; // a module without them (the WebAssembly wrapper before it re-exports them)
  }
  const groups = new Set(syntaxGroups.map((group) => group.id));
  assert.ok(syntaxTips.length >= 15);
  for (const tip of syntaxTips) {
    assert.ok(groups.has(tip.group), tip.id);
    assert.ok(tip.example !== "" && tip.meaning !== "", tip.id);
  }
  assert.equal(new Set(syntaxTips.map((tip) => tip.id)).size, syntaxTips.length);
});

test("separators: ignored when asked, as written otherwise", () => {
  const columns = [{ key: "name" }];
  assert.equal(createMatcher("xwing", columns)(["X-wing"]), false);
  assert.equal(createMatcher("xwing", columns, { separators: "ignore" })(["X-wing"]), true);
  assert.equal(createMatcher("x_wing", columns, { separators: "ignore" })(["X wing"]), true);
  assert.throws(() => createMatcher("x", columns, { separators: "nope" }), RangeError);
});
