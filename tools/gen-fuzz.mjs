// Random queries against random rows, as cases: node tools/gen-fuzz.mjs [checks] [seed]
// Writes tests/cases/90-fuzz.json with every expectation "?"; node tools/build-cases.mjs --record then fills them in
// from the JavaScript reference. The numbers are drawn by a fixed generator, so the same arguments give the same file.
// Hand-written cases say what the search should answer; these keep every language giving the same answer, whatever it is.
import { writeFileSync } from "node:fs";

const checks = Number(process.argv[2] ?? 2400);
let state = Number(process.argv[3] ?? 20261208);
const random = () => {
  // A linear congruential generator: integers only, so every platform draws the same numbers.
  state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
  return state / 0x80000000;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const words = ["dhl", "DHL", "oslo", "Oslo", "göteborg", "Goteborg", "malmö", "å", "ä", "ö", "æ", "ø", "a", "o", "e", "u", "s", "c", "ss", "ß", "8", "18", "1.8", "1.8.7", "v1.8", "2026-12-05", "2026-12", "2026-12-05 14:30", "pall", "syd", "nord", "x", "y", " ", "  ", "\t", "orderVikt", "order vikt", "[", "]", "(", ")", ".", "'", "é", "ü", "ue", "ae", "oe", "aa", "—", "12,5", "-5", "0", "t", "n", "na", "nu", "name", "time", "ti", "värde", "v", "h", "dold", "ç", "ñ", "í", "i", "🚚", "日本", "e\u0301", "o\u0308", "\u00a0", "ǆ", "İ", "σ", "ς"];
const syntax = ["*", "**", "%", "%%", "*!", "!", "^", "$", "&", "&&", "|", ":", "\\", "\\*", "\\!", "\\&", "\\^", "\\$", "\\%", "<", "<=", ">", ">=", "=<", "=>", "=", " ", "-", "@", "€", "£"];
const columns = [{ key: "name", name: "Namn" }, { key: "number", name: "Nummer", weight: 0.5 }, { key: "time", name: "Tid" }, { key: "value", name: "Värde", weight: 2 }, { key: "hidden", name: "Dold", namedOnly: true }];
const values = ["DHL Express", "dhl", "Oslo", "Göteborg", "Goteborg", "Go\u0308teborg", "Malmö", "Malmo", "malmoe", "Ålesund", "Aalesund", "", " ", "—", "-", "8", "18", "1.8", "1.8.7", "1.10.0", "v2.0.1", "2026-12-05 14:30", "2026-12-04T23:59:00Z", "2026-12", "12,5", "1 200", "-5", "0", "pall & lager", "Syd, ingen pall", "order vikt", "ordervikt", "Order Vikt 30", "[ordervikt] > '30'", "prio:8", "a|b", "5$ (netto)", "straße", "strasse", "STRASSE", "Ça va", "x", "y", "xy", "x y", "ab", "abc", "a b c", "é", "e", "ü", "ue", "Bring Export", "Bring Oslo", null, "name: x", "t < 5", "100%", "!x", "^x", "x$", "C:\\temp", "line\nbreak", "tab\there", "🚚 truck", "日本語", "ǅ", "İstanbul", "ΣΊΣΥΦΟΣ", "a\u00a0b", "x*y", "x&y", "nål", "naïve", "Ærø", "aeroe", "Tromsø", "ñandú"];

function randomQuery() {
  const length = 1 + Math.floor(random() * 6);
  let query = "";
  for (let index = 0; index < length; index++) {
    query += random() < 0.55 ? pick(words) : pick(syntax);
  }
  return query;
}

const groups = [];
const perGroup = 60;
for (let done = 0; done < checks; done += perGroup) {
  const rows = [];
  for (let row = 0; row < 12; row++) {
    rows.push(columns.map(() => pick(values)));
  }
  const group = { name: `random queries ${groups.length + 1}`, columns, rows, checks: [] };
  for (let index = 0; index < perGroup; index++) {
    const query = randomQuery();
    const kind = random();
    if (kind < 0.4) {
      group.checks.push({ query, matches: "?" });
    } else if (kind < 0.65) {
      group.checks.push({ query, scores: "?" });
    } else if (kind < 0.9) {
      group.checks.push({ query, column: pick(["name", "value", "hidden", null]), text: pick(values) ?? "", marks: "?" });
    } else if (kind < 0.95) {
      group.checks.push({ query, type: pick(["contains", "equals", "notEquals", "startsWith", "endsWith"]), scores: "?" });
    } else {
      group.checks.push({ compare: [pick(values) ?? "", pick(words)], order: "?" });
    }
  }
  groups.push(group);
}

const one = (value) => JSON.stringify(value);
writeFileSync(new URL("../tests/cases/90-fuzz.json", import.meta.url), "[\n" + groups.map((group) => "  {\n" + [
  `    "name": ${one(group.name)}`,
  `    "columns": [${group.columns.map(one).join(", ")}]`,
  `    "rows": [\n${group.rows.map((row) => "      " + one(row)).join(",\n")}\n    ]`,
  `    "checks": [\n${group.checks.map((check) => "      " + one(check)).join(",\n")}\n    ]`,
].join(",\n") + "\n  }").join(",\n") + "\n]\n");
console.log(`tests/cases/90-fuzz.json: ${groups.length * perGroup} checks to record`);
