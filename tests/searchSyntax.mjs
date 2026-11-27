import assert from "node:assert/strict";
import { createMatcher, findMarks, literalHighlight, matchHighlight, searchItemsWithScoring } from "../js/src/SearchUtils.ts";

// The search syntax, as lists and ranked selects use it.

/** The items matching `query`, in their given order: a `namedOnly` column is searched only by a `name:` term. */
function searchItems(items, query, columns, value) {
  if (!query.trim()) {
    return items;
  }
  const searched = query.includes(":") ? columns : columns.filter((column) => !column.namedOnly);
  const matches = createMatcher(query, searched);
  return items.filter((item) => matches(searched.map(({ key }) => value(item, key))));
}

let assertions = 0;
function check(condition, message) {
  assert.ok(condition, message);
  assertions++;
}

const rules = [
  { id: 1, value: "[RecPostnr] BETWEEN '86141' AND '86143' AND [ordervikt] > '30'", title: "Nord", priority: 8, hidden: "x" },
  { id: 2, value: "[ordervikt] > '30' AND\n[RecPostnr] BETWEEN '86141' AND '86143'", title: "Syd", priority: 18, hidden: "x" },
  { id: 3, value: "[ordervikt]>'30'", title: "8 pall&lager", priority: 2, hidden: "x" },
  { id: 4, value: "[RecPostnr] between '1' and '2' AND [vikt] > '30'", title: "Lager, pall 5$ (netto)", priority: 5, hidden: "gömd" },
  { id: 5, value: "[flakmeter] = '2'", title: "prio:8 i texten", priority: null, hidden: null },
];
const columns = [
  { key: "id", name: "Id" },
  { key: "value", name: "Värde" },
  { key: "title", name: "Titel" },
  { key: "priority", name: "Prioritet" },
  { key: "hidden", name: "Dold", namedOnly: true },
];
function finds(query, ids, message) {
  const found = searchItems(rules, query, columns, (row, key) => row[key]).map((row) => row.id);
  check(JSON.stringify(found) === JSON.stringify(ids), `${message}: ${query} -> ${JSON.stringify(found)}`);
}

// 1. Wildcards between literal text.
finds("between*[ordervikt] > '30'", [1], "* finds text in order, brackets literal");
finds("[ordervikt] > '30'*between", [2], "* also spans line breaks");
finds("between**[ordervikt] > '30'", [1], "** finds the same rows");
finds("^[ordervikt]**'86143'$", [2], "also between ^ and $");
finds("between*!ordervikt", [2, 4], "*! leaves out rows where the text comes after");
finds("^[RecPostnr]*!ordervikt", [4], "also with ^");
finds("between**!ordervikt", [2, 4], "**! is the same");
finds("between*!", [1, 2, 4], "an exclusion without text yet asks for nothing more");
finds("between*!ordervikt*86143", [2], "and is followed by more of the term");
check(createMatcher("*!oslo")(["Bergen"]) && !createMatcher("*!oslo")(["Bergen, Oslo"]), "*! first: values without the text");
check(!createMatcher("*!oslo")([1, "Oslo"]) && createMatcher("*!oslo")([1, "Bergen"]), "*! first is about the row: another column without the text does not make it match");
finds("*!ordervikt", [4, 5], "*! first: rows where no column has the text");
finds("*!^[RecPostnr]", [2, 3, 5], "also with ^");
finds("*!pall & *!syd", [1, 5], "two exclusions");
finds("title:*!pall", [1, 2, 5], "in one column");
finds("*!prio:8", [3, 4], "or for a column term");
finds("*!", [1, 2, 3, 4, 5], "an exclusion without text yet asks for nothing");
const excludedRanked = searchItemsWithScoring(rules, "*!pall", [{ key: "title" }]).map(({ item }) => item.id);
check(JSON.stringify(excludedRanked) === "[1,2,5]", "ranked searches leave the excluded rows out: " + JSON.stringify(excludedRanked));
finds("!pall", [1, 2, 5], "a lone ! first is short for *!");
finds("title:!pall", [1, 2, 5], "also first in a column's value");
check(createMatcher("^!pall")(["Syd pall"]) && !createMatcher("^!pall")(["Pall syd"]), "also after ^: no value starts with it");
const appRules = [{ key: "department", name: "Avdelning" }, { key: "priority" }, { key: "value" }];
const appRule = (value) => ["DP04", "7", value];
const appQuery = (query) => createMatcher(query, appRules);
check(appQuery("av: DP04 & p: 7 && !extraid2")(appRule("[ordervikt] > 30")) && !appQuery("av: DP04 & p: 7 && !extraid2")(appRule("[extraid2] = 'x'")), "!x with column terms");
check(appQuery("av: DP04 & p: 7 && val:!extraid2")(appRule("[ordervikt] > 30")) && !appQuery("av: DP04 & p: 7 && val: !extraid2")(appRule("[extraid2] = 'x'")), "!x in a named column");
check(createMatcher("\\!pall")(["!pall"]) && !createMatcher("\\!pall")(["Syd"]) && createMatcher("a !b")(["a !b"]) && createMatcher("x:y:!z")(["x:y:!z"]), "\\! first, and a ! further in, are the character");
check(createMatcher("a*\\!b")(["a !b"]) && !createMatcher("a*\\!b")(["a b"]) && createMatcher("[x] != '1'")(["[x] != '1'"]), "\\! and ! without * are the character");
finds("between%[vikt] > '30'", [4], "% is the same wildcard");
finds("(netto)", [4], "parentheses are literal");
finds("^(netto", [], "an unbalanced parenthesis is no error");

// 2. && with a column term.
finds("[ordervikt] > '30'&&priority:8", [1, 2], "both must match, the column by its key");
finds("[ordervikt] > '30' && prioritet:8", [1, 2], "the column by its header");
finds("[ordervikt] > '30'&&priority:^8$", [1], "^ and $ in a column term match the whole value");
finds("[ordervikt] > '30'&&^priority:8$", [1], "they may stand outside the column name as well");

// 3. && over all columns, short and exact column names.
finds("[ordervikt] > '30'&& 8", [1, 2, 3], "both terms over every column");
finds("prio:8", [1, 2, 5], "a short name finds the column, and the text stays searchable");
finds("\\prio:8", [1, 2], "\\ searches the column but not the text");
finds("\\priority:8", [1, 2], "\\ also takes the whole name");
const similarNames = [{ key: "prio" }, { key: "priority" }];
const people = [{ key: "name", name: "Namn" }, { key: "number", name: "Nummer" }, { key: "city", name: "Ort" }];
const person = ["Bring Express", "52", "Oslo"];
check(!createMatcher("\\n:52", people)(person) && createMatcher("\\nu:52", people)(person) && createMatcher("\\na:bring", people)(person), "a beginning names the one column that has it, not one that several share");
check(createMatcher("n:bring*!expo", [{ key: "name" }, { key: "city" }])(["Bring Oslo", "Bergen"]) && !createMatcher("n:bring*!expo", [{ key: "name" }, { key: "city" }])(["Bring Export", "Bergen"]), "one letter is enough when no other column begins with it");
check(createMatcher("\\o:oslo", people)(person) && createMatcher("\\ort:oslo", people)(person) && !createMatcher("\\na:oslo", people)(person), "by the header too, and only in that column");
check(createMatcher("n: 52", people)(["", "", "n: 52"]) && !createMatcher("n: 52", people)(person), "a shared beginning is ordinary text");
check(createMatcher("\\prio:8", similarNames)(["8", "1"]) && !createMatcher("prio:8", similarNames)(["1", "8"]), "a column with the exact name is preferred to longer names");
finds("\\VARDE:flakmeter", [5], "names ignore case and accents");
finds("gömd", [], "a hidden column is not searched");
finds("dold:gömd", [4], "unless it is named");
finds("syd&&prio:", [2], "a term without a value yet asks for nothing");
finds("syd&&", [2], "nor does an empty one");
finds("nord&&prio:18", [], "&& needs every term");
finds("[ordervikt] > '30' & prio:8", [1, 2], "& is the same as &&");
finds("nord&prio:8|syd&prio:18", [1, 2], "also beside |");
finds("pall\\&lager", [3], "\\& is the character");
finds("pall&lager", [3, 4], "an unescaped & is not");
finds("dold: gömd", [4], "a hidden column is searched when named, with a space after the colon too");
finds("nord&&prio:8|syd&&prio:18", [1, 2], "| binds looser than &&");

// 4. ^ and $ wherever they stand.
finds("^[RecPostnr] BETWEEN '86141' AND '86143'", [1], "^ first: starts with");
finds("[RecPostnr] BETWEEN '86141' AND '86143'^", [1], "^ last: starts with");
finds("$[RecPostnr] BETWEEN '86141' AND '86143'", [2], "$ first: ends with");
finds("[RecPostnr] BETWEEN '86141' AND '86143'$", [2], "$ last: ends with");
finds("[RecPostnr] BETWEEN $ '86141' AND '86143'", [2], "$ in the middle: ends with");
finds("5\\$", [4], "\\$ is the character");
finds("-[flak", [5], "a leading - still means ^");
finds("^", [1, 2, 3, 4, 5], "a marker alone asks for nothing");

check(createMatcher("C:\\temp", [{ key: "customer" }])(["C:\\temp\\a.xml"]) && createMatcher("12:30", columns)([1, "12:30"]), "a colon after no column name is text");

const options = [{ code: "1037", label: "Delta Norr" }, { code: "20", label: "Delta Syd 1037" }, { code: "30", label: "Beta" }];
const ranked = (query) => searchItemsWithScoring(options, query, [{ key: "code" }, { key: "label" }]).sort((a, b) => b.similarity - a.similarity).map(({ item }) => item.code);
check(JSON.stringify(ranked("delta&&1037")) === "[\"1037\",\"20\"]", "ranked searches know &&");
check(JSON.stringify(ranked("norr|^beta")) === "[\"30\",\"1037\"]", "and ^ per | part");
check(ranked("^").length === 3 && ranked(" ").length === 0, "a marker alone keeps every option");

const marksIn = (text, highlight) => highlight ? findMarks(text, highlight).map(({ start, end, wildcard }) => (wildcard ? "~" : "") + text.slice(start, end)) : [];
const marked = (query, text, key) => marksIn(text, matchHighlight(query, columns, key));
const same = (actual, expected, message) => check(JSON.stringify(actual) === JSON.stringify(expected), `${message}: ${JSON.stringify(actual)}`);
same(marked("between*[ordervikt]", rules[0].value, "value"), ["BETWEEN", "~ '86141' AND '86143' AND ", "[ordervikt]"], "a wildcard's text is told from the written text");
same(marked("a*c%e", "xabcde a c e", "title"), ["a", "~b", "c", "~d", "e", "a", "~ ", "c", "~ ", "e"], "with several wildcards and matches");
same(marked("a*c", "a1c2c", "title"), ["a", "~1", "c"], "* reaches to the first match");
same(marked("a**c", "a1c2c", "title"), ["a", "~1c2", "c"], "** reaches to the last");
same(marked("a%%c", "a1c2c", "title"), ["a", "~1c2", "c"], "as does %%");
same(marked("ab**", "xabcd", "title"), ["ab", "~cd"], "** last reaches to the end");
same(marked("a*c**e", "abccdede", "title"), ["a", "~b", "c", "~cded", "e"], "both kinds in one term");
same(marked("a**\\*", "a*b*c", "title"), ["a", "~*b", "*"], "beside an escaped *");
same(marked("between*!ordervikt", rules[1].value, "value"), ["BETWEEN"], "an exclusion marks nothing itself");
same(marked("syd & *!pall", "Syd, ingen pall", "title"), ["Syd"], "nor does an excluded term");
same(marked("be*tween", "between", "title"), ["be", "tween"], "a wildcard that covers nothing is not marked");
same(marked("nord|a*c&syd", "syd abc nord", "title"), ["syd", "a", "~b", "c", "nord"], "and per part of the query");
same(marked("ab&&priority:8", "18", "priority"), ["8"], "a column term is marked in its column");
same(marked("ab&&priority:8", "8", "id"), [], "but not in others");
same(marked("^nord", "Nord nord", "title"), ["Nord"], "^ marks the start only");
same(marksIn("axb a*b ^x", literalHighlight("a*b|^x")), ["a*b", "^x"], "API searches are marked literally");
check(literalHighlight("a") === null && matchHighlight("") === null, "a single character or nothing marks nothing");

console.log(`Passed ${assertions} search syntax checks.`);
