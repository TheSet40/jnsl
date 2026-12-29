// Random queries against random rows, as cases: node tools/gen-fuzz.mjs [checks] [seed]
// Writes tests/cases/90-fuzz.json with every expectation "?"; node tools/build-cases.mjs --record then fills them in
// from the JavaScript reference. The numbers are drawn by a fixed generator, so the same arguments give the same file.
// Hand-written cases say what the search should answer; these keep every language giving the same answer, whatever it is.
import { writeFileSync } from "node:fs";

// A third argument "wildcards" writes tests/cases/91-fuzz-wildcards.json instead: short texts of a few letters and
// queries full of wildcards, exclusions and ends, where a matcher has the most ways to go wrong.
const checks = Number(process.argv[2] ?? 2400);
let state = Number(process.argv[3] ?? 20261208);
const torture = process.argv[4] === "wildcards";
// "typos" writes tests/cases/92-fuzz-typos.json: the words of the rows with letters missing, added, replaced and swapped.
const misspelling = process.argv[4] === "typos";
// "separators" writes tests/cases/93-fuzz-separators.json: names with hyphens, underscores and spaces, searched with
// separators ignored, by queries that write them, leave them out or put others in their place.
const separating = process.argv[4] === "separators";
const random = () => {
  // A linear congruential generator: integers only, so every platform draws the same numbers.
  state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
  return state / 0x80000000;
};
const pick = (list) => list[Math.floor(random() * list.length)];

const words = ["tea", "Tea", "oslo", "Oslo", "göteborg", "Goteborg", "malmö", "å", "ä", "ö", "æ", "ø", "a", "o", "e", "u", "s", "c", "ss", "ß", "8", "18", "1.8", "1.8.7", "v1.8", "2026-12-05", "2026-12", "2026-12-05 14:30", "salt", "east", "price", "x", "y", " ", "  ", "\t", "unitPrice", "unit price", "[", "]", "(", ")", ".", "'", "é", "ü", "ue", "ae", "oe", "aa", "—", "12,5", "-5", "0", "t", "n", "na", "nu", "name", "time", "ti", "värde", "v", "h", "dold", "ç", "ñ", "í", "i", "🚚", "日本", "e\u0301", "o\u0308", "\u00a0", "ǆ", "İ", "σ", "ς", "ł", "š", "ã", "ệ", "þ", "œ", "ά", "α", "й", "и", "≠"];
const syntax = ["*", "**", "%", "%%", "*!", "!", "^", "$", "&", "&&", "|", ":", "\\", "\\*", "\\!", "\\&", "\\^", "\\$", "\\%", "<", "<=", ">", ">=", "=<", "=>", "=", " ", "-", "@", "€", "£"];
const columns = [{ key: "name", name: "Namn" }, { key: "number", name: "Nummer", weight: 0.5 }, { key: "time", name: "Tid" }, { key: "value", name: "Värde", weight: 2 }, { key: "hidden", name: "Dold", namedOnly: true }];
const values = ["Tea Organic", "tea", "Oslo", "Göteborg", "Goteborg", "Go\u0308teborg", "Malmö", "Malmo", "malmoe", "Ålesund", "Aalesund", "", " ", "—", "-", "8", "18", "1.8", "1.8.7", "1.10.0", "v2.0.1", "2026-12-05 14:30", "2026-12-04T23:59:00Z", "2026-12", "12,5", "1 200", "-5", "0", "salt & pepper", "East, no salt", "unit price", "unitprice", "Unit Price 30", "[unitprice] > '30'", "size:8", "a|b", "5$ (netto)", "straße", "strasse", "STRASSE", "Ça va", "x", "y", "xy", "x y", "ab", "abc", "a b c", "é", "e", "ü", "ue", "Cocoa Sugar", "Cocoa Oslo", null, "name: x", "t < 5", "100%", "!x", "^x", "x$", "C:\\temp", "line\nbreak", "tab\there", "🚚 truck", "日本語", "ǅ", "İstanbul", "ΣΊΣΥΦΟΣ", "a\u00a0b", "x*y", "x&y", "nål", "naïve", "Ærø", "aeroe", "Tromsø", "ñandú", "Łódź", "São Paulo", "Škoda", "Việt Nam", "Αθήνα", "Чайка", "Þingvellir", "cœur", "≠ x", "100€", "me@x"];

const separated = ["X-wing Squadron", "X_Wing_Squadron", "TIE Fighter", "tie_fighter", "Star-Destroyer II", "star destroyer", "mc 80", "MC80", "a-b", "a_b", "a b", "ab", "- -", "_", "  x ", "unitPrice", "unit-price", "Göteborg", "Go-teborg", "Goteborg", "tea - oslo", "Tea_Oslo", "12-05", "2026-12-05", "x", "-", "", null, "Ünï-cödé", "unicode", "aa--bb", "a__b", "a - b", "ab-", "-ab", "x y z", "xyz", "X-Y_Z"];
const pieces_ = ["xwing", "x-wing", "x_wing", "x wing", "tie", "fighter", "star", "destroyer", "mc", "80", "a", "b", "ab", "a-b", "go", "teborg", "tea", "oslo", "unitPrice", "unit", "price", "unicode", "ü", "x", "y", "z", "12", "05", "-", "_", " "];
function separatedQuery() {
  let query = "";
  for (let count = 1 + Math.floor(random() * 3); count > 0; count--) {
    query += pick(pieces_) + (count > 1 ? pick(["", "", " ", "-", "_", "*", "%", "**", " & ", " | ", "*!"]) : "");
  }
  const lead = pick(["", "", "", "", "^", "-", "!", "~", "name:", "\\name:", "\\value:"]);
  return lead + query + pick(["", "", "", "", "$", "@"]);
}

function randomText(letters, most) {
  let text = "";
  for (let length = Math.floor(random() * most); length > 0; length--) {
    text += pick(letters);
  }
  return text;
}

const places = ["Skellefteå", "Göteborg", "Go\u0308teborg", "Örnsköldsvik", "Malmö Central", "IceCream Shop", "unitPrice", "Łódź", "Sundsvall", "Lund", "straße", "ab-cd.ef", "Trollhättan\u00a0C", "aabbaabb", "abababab", "E4 Norr", "🚚 truck", "São Paulo", "Việt Nam", "Reykjavík", "Αθήνα", "Чайка"];

function misspelled() {
  const letters = [...pick(places)];
  const from = random() < 0.3 ? Math.floor(random() * letters.length / 2) : 0;
  const query = letters.slice(from);
  for (let typos = Math.floor(random() * 4); typos > 0; typos--) {
    const at = Math.floor(random() * query.length);
    const kind = random();
    if (kind < 0.25) {
      query.splice(at, 1);
    } else if (kind < 0.5) {
      query.splice(at, 0, pick(["a", "b", "e", "ö", " ", "l"]));
    } else if (kind < 0.75) {
      query[at] = pick(["a", "b", "e", "ö", "l", "X"]);
    } else if (at + 1 < query.length) {
      [query[at], query[at + 1]] = [query[at + 1], query[at]];
    }
  }
  return query.join("");
}

function misspelledQuery() {
  let query = pick(["", "", "", "", "", "name:", "dold:", "nme:", "~", "!", "\\value:"]) + misspelled();
  if (random() < 0.25) {
    query += pick([" & ", "|", " & ~", " & !"]) + misspelled();
  }
  return query;
}

function randomQuery() {
  if (torture) {
    const pieces = ["*", "*", "**", "%", "*!", "^", "$", " ", "&", "|", "!", "a", "a", "b", "b", "ab", "ba", "aa", "o", "ö", "A", "x"];
    let query = "";
    for (let length = 1 + Math.floor(random() * 9); length > 0; length--) {
      query += pick(pieces);
    }
    return query;
  }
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
    rows.push(columns.map(() => separating ? pick(separated) : misspelling ? (random() < 0.2 ? pick([null, "", "x", "8"]) : (random() < 0.3 ? misspelled() + " " : "") + pick(places)) : torture ? randomText(["a", "a", "b", "b", "o", "ö", " ", "A", "B", "x"], 22) : pick(values)));
  }
  const group = { name: `${separating ? "random separators" : misspelling ? "random typos" : torture ? "random wildcards" : "random queries"} ${groups.length + 1}`, ...(separating && { separators: "ignore", typos: pick(["always", "fallback", "off"]), looseWeight: pick([0.9, 0.9, 1, 0.5]) }), ...(misspelling && { typos: pick(["always", "fallback"]) }), columns, rows, checks: [] };
  for (let index = 0; index < perGroup; index++) {
    const query = separating ? separatedQuery() : misspelling ? misspelledQuery() : randomQuery();
    const kind = random();
    if (misspelling) {
      const asks = kind < 0.4 ? { ranked: "?" } : kind < 0.5 ? { matches: "?" } : kind < 0.6 ? { terms: "?" } : kind < 0.8 ? { hits: "?" }
        : { column: pick(["name", "value", "hidden", null]), text: misspelled() + " " + pick(places), marks: "?" };
      group.checks.push({ query, ...asks });
      continue;
    }
    if (kind < 0.4) {
      group.checks.push({ query, matches: "?" });
    } else if (kind < 0.65) {
      group.checks.push({ query, scores: "?" });
    } else if (kind < 0.9) {
      group.checks.push({ query, column: pick(["name", "value", "hidden", null]), text: separating ? pick(separated) ?? "" : torture ? randomText(["a", "a", "b", "b", "o", "ö", " ", "A", "x"], 30) : pick(values) ?? "", marks: "?" });
    } else if (kind < 0.95) {
      group.checks.push({ query, type: pick(["contains", "equals", "notEquals", "startsWith", "endsWith"]), scores: "?" });
    } else {
      group.checks.push(torture ? { query, matches: "?" } : { compare: [pick(values) ?? "", pick(words)], order: "?" });
    }
  }
  groups.push(group);
}

const one = (value) => JSON.stringify(value);
const file = separating ? "93-fuzz-separators.json" : misspelling ? "92-fuzz-typos.json" : torture ? "91-fuzz-wildcards.json" : "90-fuzz.json";
writeFileSync(new URL(`../tests/cases/${file}`, import.meta.url), "[\n" + groups.map((group) => "  {\n" + [
  `    "name": ${one(group.name)}`,
  ...(group.looseWeight !== undefined ? [`    "looseWeight": ${one(group.looseWeight)}`] : []),
  ...(group.typos ? [`    "typos": ${one(group.typos)}`] : []),
  ...(group.separators ? [`    "separators": ${one(group.separators)}`] : []),
  `    "columns": [${group.columns.map(one).join(", ")}]`,
  `    "rows": [\n${group.rows.map((row) => "      " + one(row)).join(",\n")}\n    ]`,
  `    "checks": [\n${group.checks.map((check) => "      " + one(check)).join(",\n")}\n    ]`,
].join(",\n") + "\n  }").join(",\n") + "\n]\n");
console.log(`tests/cases/${file}: ${groups.length * perGroup} checks to record`);
