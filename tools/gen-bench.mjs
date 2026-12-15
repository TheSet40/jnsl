// The benchmark's workloads, as compiled case files: node tools/gen-bench.mjs <directory> [rows]
// tests/bench.mjs runs them through every version's runner. The data is drawn by a fixed generator, so every run
// and every version searches the same rows.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const directory = process.argv[2];
const rowCount = Number(process.argv[3] ?? 20000);
if (!directory) {
  console.error("node tools/gen-bench.mjs <directory> [rows]");
  process.exit(2);
}

let state = 20261208;
const random = () => {
  state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
  return state / 0x80000000;
};
const pick = (list) => list[Math.floor(random() * list.length)];
const hex = (text) => Buffer.from(text, "utf8").toString("hex");
const token = (value) => value === null ? "N" : "S" + hex(String(value));
const one = hex(Buffer.from([0x3f, 0xf0, 0, 0, 0, 0, 0, 0]));

const companies = ["DHL", "UPS", "Bring", "PostNord", "Schenker", "DSV", "Best Transport", "Jetpak", "Budbee", "Instabox", "Åkeriet", "Örebro Frakt", "Älvsborgs Bud", "Göteborgs Lastbilcentral", "Malmö Express", "Nordic Cargo", "Östgöta Åkeri", "Västerås Transport"];
const kinds = ["Express", "Freight", "Linehaul", "Parcel", "Logistik", "Åkeri", "Terminal", "Distribution", "Hemleverans", "Pall", "Kyl", "Farligt gods"];
const cities = ["Oslo", "Göteborg", "Malmö", "Stockholm", "Bergen", "Ålesund", "Tromsø", "København", "Århus", "Örebro", "Västerås", "Umeå", "Luleå", "Helsingborg", "Jönköping", "Norrköping", "Trondheim", "Stavanger"];
const words = ["order", "vikt", "pall", "kolli", "leverans", "hämtning", "försenad", "skadad", "kund", "terminal", "rutt", "zon", "prio", "express", "retur", "avvikelse", "kvitto", "signatur", "port", "kod", "ring", "innan", "leverera", "mellan", "och", "efter", "klockan", "ej", "hemma", "lämnas", "vid", "dörr"];
const note = () => {
  const length = 4 + Math.floor(random() * 14);
  const parts = [];
  for (let index = 0; index < length; index++) {
    parts.push(random() < 0.08 ? String(Math.floor(random() * 90000) + 10000) : pick(words));
  }
  return parts.join(" ");
};
const two = (number) => String(number).padStart(2, "0");
const columns = [["id", "Id"], ["name", "Namn"], ["city", "Ort"], ["prio", "Prioritet"], ["created", "Skapad"], ["version", "Version"], ["note", "Anteckning"]];

const rows = [];
for (let id = 1; id <= rowCount; id++) {
  rows.push([
    id,
    `${pick(companies)} ${pick(kinds)}${random() < 0.3 ? " " + pick(cities) : ""}`,
    random() < 0.03 ? null : pick(cities),
    Math.floor(random() * 20),
    `2026-${two(1 + Math.floor(random() * 12))}-${two(1 + Math.floor(random() * 28))} ${two(Math.floor(random() * 24))}:${two(Math.floor(random() * 60))}`,
    random() < 0.1 ? null : `${1 + Math.floor(random() * 3)}.${Math.floor(random() * 12)}.${Math.floor(random() * 10)}`,
    note(),
  ]);
}

const head = ["G", ...columns.map(([key, name]) => `C ${token(key)} ${token(name)} 0 ${one}`), ...rows.map((row) => ["R", row.length, ...row.map(token)].join(" "))];
const matches = (queries) => queries.map((query) => `M a ${token(query)}`);
const ranked = (queries) => queries.map((query) => `K a ${token(query)}`);
const scores = (queries) => queries.map((query) => `X a ${token(query)}`);

// A short list with long values, where a search that backtracks blindly has the most to redo.
const longRows = [];
for (let index = 0; index < 200; index++) {
  let text = "";
  while (text.length < 2000) {
    text += note() + " ";
  }
  longRows.push([index, text]);
}
const longHead = ["G", `C ${token("id")} N 0 ${one}`, `C ${token("text")} N 0 ${one}`, ...longRows.map((row) => ["R", 2, ...row.map(token)].join(" "))];

const marked = [];
const markQueries = ["dhl", "express", "göteborg", "goteborg", "d*l", "order vikt", "leverans|retur", "pall & kund", "ring**dörr", "ej hemma"];
for (let index = 0; index < 4000; index++) {
  const row = rows[index % rows.length];
  marked.push(`H a ${token(markQueries[index % markQueries.length])} N ${token(index % 2 === 0 ? row[6] : row[1])}`);
}

// The rows a workload reads: its baseline is starting the runner, reading them and answering one trivial check.
const heads = {
  rows: head,
  columns: head.slice(0, columns.length + 1),
  long: longHead,
};

const workloads = {
  "1-filter-words": ["rows", matches(["dhl", "oslo", "express", "göteborg", "goteborg", "transport", "ab", "åkeri", "akeri", "terminal", "försenad", "forsenad", "12", "2026-03", "pall", "x", "kund terminal", "ej hemma", "zz", "bud"])],
  "2-filter-syntax": ["rows", matches(["dhl & oslo", "dhl | ups | bring", "name:dhl", "\\city:os", "d*l", "^dhl", "oslo$", "!oslo", "bring*!export", "prio:8 & !note:retur", "orderVikt", "o:berg", "^dhl express$", "pall & kund & terminal", "express|freight|parcel|linehaul", "n:d**t", "!dhl & !ups", "försenad*kund", "\\note:^order", "leverans & city:^g"])],
  "3-filter-compare": ["rows", matches(["created < 2026-06-01", "prio >= 5", "version < 1.8", "name < c", "created >= 2026-01 & created < 2026-02", "prio < 3 | prio > 17", "version >= 2.0.0", "city >= m", "id > 15000", "!created < 2026-12"])],
  "4-rank": ["rows", scores(["dhl", "oslo", "express", "göteborg", "goteborg", "dhl & oslo", "name:dhl", "d*l", "^dhl", "transport|frakt", "pall", "o", "ö", "kund terminal", "prio:8", "åkeri", "bring", "leverans", "ej", "2026"])],
  "5-mark": ["columns", marked],
  "6-wildcards-on-long-values": ["long", matches(["order*vikt*pall*kund*zz", "*a*e*i*o*u*y*zz", "leverans**retur**avvikelse**zz", "o*o*o*o*o*o*q", "pall & kund & order*zz", "ring * innan * leverera * qq"])],
  "7-typos": ["rows", ranked(["gotebrog", "stokholm", "expresss", "terminla", "leverasn", "xqzwk", "helsinborg & exprses", "name:schenkre", "norrkpöing frakt", "avikelse"])],
};

mkdirSync(join(directory, "baselines"), { recursive: true });
for (const [name, lines] of Object.entries(heads)) {
  writeFileSync(join(directory, "baselines", `${name}.txt`), [...lines, "M a S"].join("\n") + "\n");
}
const baselineOf = {};
for (const [name, [rowsRead, checks]] of Object.entries(workloads)) {
  writeFileSync(join(directory, `${name}.txt`), [...heads[rowsRead], ...checks].join("\n") + "\n");
  baselineOf[name] = `baselines/${rowsRead}.txt`;
}
writeFileSync(join(directory, "workloads.json"), JSON.stringify(baselineOf, null, 2) + "\n");
console.log(`${Object.keys(workloads).length} workloads over ${rowCount} rows in ${directory}`);
