// The shared test suite, compiled for every language's runner.
//
//   node tools/build-cases.mjs            tests/cases/*.json -> tests/compiled/{cases,expected,names}.txt
//   node tools/build-cases.mjs --check    fails when the compiled files are not what the cases give
//   node tools/build-cases.mjs --record   first fills in every expectation written as "?" from the JavaScript reference
//
// tests/README.md describes the cases and the compiled format.
import { readFileSync, writeFileSync, readdirSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const casesDir = join(root, "tests/cases");
const compiledDir = join(root, "tests/compiled");
const mode = process.argv[2] ?? "";

const hexOf = (bytes) => Buffer.from(bytes).toString("hex");
const utf8 = (text) => hexOf(Buffer.from(text, "utf8"));

/** A string of a case: plain text, { hex } for bytes that may not be UTF-8, or { utf16 } for UTF-16 units that may not be Unicode. */
function encodingOf(value) {
  if (value !== null && typeof value === "object") {
    return "hex" in value ? "b" : "u";
  }
  return "a";
}

function token(value) {
  if (value === null || value === undefined) {
    return "N";
  }
  if (typeof value === "object" && "hex" in value) {
    if (!/^([0-9a-f]{2})*$/.test(value.hex)) {
      throw new Error(`Not hex: ${value.hex}`);
    }
    return "S" + value.hex;
  }
  if (typeof value === "object" && "utf16" in value) {
    const bytes = Buffer.alloc(value.utf16.length * 2);
    value.utf16.forEach((unit, index) => bytes.writeUInt16LE(unit, index * 2));
    return "W" + hexOf(bytes);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    // A typed value is searched as JavaScript's String() of it; the suite only holds numbers every language writes the same.
    if (typeof value === "number" && String(value) !== JSON.stringify(value)) {
      throw new Error(`A number that is not written the same everywhere: ${value}`);
    }
    return "S" + utf8(String(value));
  }
  return "S" + utf8(value);
}

/**
 * Bytes as the search reads them (spec/search.md, "Text"): well-formed UTF-8 as its code points, every other byte
 * as U+FFFD. Returns the JavaScript string and, for each of its indexes, the byte it starts at.
 */
function lossy(hex) {
  const bytes = Buffer.from(hex, "hex");
  const continuation = (index, low = 0x80, high = 0xbf) => index < bytes.length && bytes[index] >= low && bytes[index] <= high;
  let text = "";
  const offsets = [];
  let index = 0;
  while (index < bytes.length) {
    const first = bytes[index];
    let length = 0;
    if (first < 0x80) {
      length = 1;
    } else if (first >= 0xc2 && first <= 0xdf) {
      length = continuation(index + 1) ? 2 : 0;
    } else if (first >= 0xe0 && first <= 0xef) {
      const second = first === 0xe0 ? continuation(index + 1, 0xa0) : first === 0xed ? continuation(index + 1, 0x80, 0x9f) : continuation(index + 1);
      length = second && continuation(index + 2) ? 3 : 0;
    } else if (first >= 0xf0 && first <= 0xf4) {
      const second = first === 0xf0 ? continuation(index + 1, 0x90) : first === 0xf4 ? continuation(index + 1, 0x80, 0x8f) : continuation(index + 1);
      length = second && continuation(index + 2) && continuation(index + 3) ? 4 : 0;
    }
    const piece = length === 0 ? "�" : bytes.subarray(index, index + length).toString("utf8");
    for (let unit = 0; unit < piece.length; unit++) {
      offsets.push(index);
    }
    text += piece;
    index += Math.max(1, length);
  }
  offsets.push(bytes.length);
  return { text, offsets, bytes };
}

/** The value as the JavaScript reference takes it. */
function jsValue(value) {
  if (value !== null && typeof value === "object") {
    return "utf16" in value ? String.fromCharCode(...value.utf16) : lossy(value.hex).text;
  }
  return typeof value === "number" || typeof value === "boolean" ? String(value) : value;
}

function bitsOf(number) {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(number);
  return hexOf(bytes);
}

const KINDS = { plain: "p", written: "m", wildcard: "w" };
const TYPOS = ["fallback", "always", "off"];
const SEPARATORS = ["literal", "ignore"];
const SEARCH_TYPES = ["contains", "equals", "notEquals", "startsWith", "endsWith"];

function segmentsLine(marks) {
  if (marks === "none") {
    return "-";
  }
  if (marks.length === 0) {
    return "=";
  }
  return marks.map(([text, kind]) => {
    if (!(kind in KINDS)) {
      throw new Error(`Unknown kind of segment: ${kind}`);
    }
    return KINDS[kind] + ":" + token(text).slice(1);
  }).join(",");
}

let reference = null;
async function loadReference() {
  if (reference === null) {
    reference = await import(new URL("../js/src/search/index.ts", import.meta.url).href);
  }
  return reference;
}

/** The text as plain, written and wildcard segments, as the reference marks it; each segment written as the text is. */
function segmentsOf(value, marks) {
  const text = jsValue(value);
  let piece = (start, end) => text.slice(start, end);
  if (typeof value === "object" && "hex" in value) {
    const { offsets, bytes } = lossy(value.hex);
    piece = (start, end) => ({ hex: bytes.subarray(offsets[start], offsets[end]).toString("hex") });
  } else if (typeof value === "object") {
    piece = (start, end) => ({ utf16: value.utf16.slice(start, end) });
  }
  const segments = [];
  let at = 0;
  for (const mark of marks) {
    if (mark.start > at) {
      segments.push([piece(at, mark.start), "plain"]);
    }
    segments.push([piece(mark.start, mark.end), mark.wildcard ? "wildcard" : "written"]);
    at = mark.end;
  }
  if (at < text.length) {
    segments.push([piece(at, text.length), "plain"]);
  }
  return segments;
}

async function record(group, check) {
  const search = await loadReference();
  const columns = group.columns ?? [];
  const rows = (group.rows ?? []).map((row) => row.map(jsValue));
  const options = { looseWeight: group.looseWeight, typos: group.typos, separators: group.separators };
  const compile = () => check.type ? search.compileLiteral(jsValue(check.query), check.type, columns, options) : search.compile(jsValue(check.query), columns, options);
  if (check.matches === "?") {
    const query = compile();
    check.matches = rows.flatMap((row, index) => search.matches(query, row) ? [index] : []);
  }
  if (check.scores === "?") {
    const query = compile();
    check.scores = rows.flatMap((row, index) => {
      const scored = search.score(query, row);
      return scored ? [[index, scored.column, scored.similarity]] : [];
    });
  }
  if (check.ranked === "?") {
    const query = compile();
    check.ranked = { typos: search.forRows(query, rows).findsTypos, scores: search.rank(query, rows).map(({ row, column, similarity }) => [row, column, similarity]) };
  }
  if (check.terms === "?") {
    check.terms = search.describe(compile()).map((term) =>
      [term.part, jsValue(check.query).slice(term.start, term.end), term.kind, term.columns, term.namedColumns, term.unknownColumn, term.typos]);
  }
  if (check.hits === "?") {
    const query = search.forRows(compile(), rows);
    check.hits = rows.flatMap((row, index) => search.explain(query, row).map((hit) => [index, hit.term, hit.column, hit.match, hit.typos]));
  }
  if (check.marks === "?") {
    const text = jsValue(check.text);
    const highlight = "literal" in check ? search.literalHighlight(jsValue(check.literal)) : search.matchHighlight(jsValue(check.query), columns, check.column ?? null, options);
    check.marks = highlight === null ? "none" : segmentsOf(check.text, search.findMarks(text, highlight));
  }
  if (check.parts === "?") {
    const parts = search.splitQuery(jsValue(check.split));
    if (typeof check.split === "object" && "hex" in check.split) {
      // Each part as its bytes: found again in the query, in order.
      const { text, offsets, bytes } = lossy(check.split.hex);
      let from = 0;
      check.parts = parts.map((part) => {
        const start = text.indexOf(part, from);
        from = start + part.length;
        return { hex: bytes.subarray(offsets[start], offsets[from]).toString("hex") };
      });
    } else {
      check.parts = parts;
    }
  }
  if (check.order === "?") {
    check.order = search.compareText(jsValue(check.compare[0]), jsValue(check.compare[1]));
  }
}

function encodingOfCheck(check) {
  const strings = [check.query, check.literal, check.text, check.split, ...(check.compare ?? [])];
  const encodings = new Set(strings.filter((value) => value !== undefined).map(encodingOf));
  encodings.delete("a");
  if (encodings.size > 1) {
    throw new Error("A check mixes bytes and UTF-16 units");
  }
  return encodings.size === 1 ? [...encodings][0] : "a";
}

function compileCheck(check, groupEncoding) {
  const own = encodingOfCheck(check);
  const encoding = own !== "a" ? own : groupEncoding;
  if (own !== "a" && groupEncoding !== "a" && own !== groupEncoding) {
    throw new Error("A check and its rows mix bytes and UTF-16 units");
  }
  if ("split" in check) {
    return [`P ${encoding} ${token(check.split)}`, "P " + (check.parts.length === 0 ? "=" : check.parts.map((part) => token(part).slice(1)).join(","))];
  }
  if ("compare" in check) {
    return [`O ${encoding} ${token(check.compare[0])} ${token(check.compare[1])}`, `O ${check.order}`];
  }
  if ("literal" in check) {
    return [`I ${encoding} ${token(check.literal)} ${token(check.text)}`, "I " + segmentsLine(check.marks)];
  }
  if ("text" in check) {
    return [`H ${encoding} ${token(check.query)} ${token(check.column ?? null)} ${token(check.text)}`, "H " + segmentsLine(check.marks)];
  }
  if (check.type !== undefined && !SEARCH_TYPES.includes(check.type)) {
    throw new Error(`Unknown search type: ${check.type}`);
  }
  const literal = check.type !== undefined;
  if ("matches" in check) {
    const line = literal ? `LM ${encoding} ${check.type} ${token(check.query)}` : `M ${encoding} ${token(check.query)}`;
    return [line, (literal ? "LM " : "M ") + (check.matches.length === 0 ? "=" : check.matches.join(","))];
  }
  if ("scores" in check) {
    const line = literal ? `LX ${encoding} ${check.type} ${token(check.query)}` : `X ${encoding} ${token(check.query)}`;
    const scores = check.scores.map(([row, column, similarity]) => `${row}:${column}:${bitsOf(similarity)}`);
    return [line, (literal ? "LX " : "X ") + (scores.length === 0 ? "=" : scores.join(","))];
  }
  const list = (items) => items.length === 0 ? "=" : items.join(",");
  const query = literal ? `${encoding} ${check.type} ${token(check.query)}` : `${encoding} ${token(check.query)}`;
  const prefix = literal ? "L" : "";
  if ("ranked" in check) {
    const scores = check.ranked.scores.map(([row, column, similarity]) => `${row}:${column}:${bitsOf(similarity)}`);
    return [`${prefix}K ${query}`, `${prefix}K ${check.ranked.typos ? 1 : 0} ${list(scores)}`];
  }
  if ("terms" in check) {
    const columns = (indexes) => indexes.length === 0 ? "-" : indexes.join(".");
    const terms = check.terms.map(([part, text, kind, searched, named, unknown, typos]) =>
      [part, token(text).slice(1), kind, columns(searched), columns(named), unknown ? 1 : 0, typos].join(":"));
    return [`${prefix}D ${query}`, `${prefix}D ${list(terms)}`];
  }
  if ("hits" in check) {
    return [`${prefix}E ${query}`, `${prefix}E ${list(check.hits.map((hit) => hit.join(":")))}`];
  }
  throw new Error("A check needs matches, scores, ranked, terms, hits, text (marks), split or compare");
}

const cases = [];
const expected = [];
const names = [];
let recorded = 0;
for (const file of readdirSync(casesDir).filter((name) => name.endsWith(".json")).sort()) {
  const path = join(casesDir, file);
  const groups = JSON.parse(readFileSync(path, "utf8"));
  let changed = false;
  for (const group of groups) {
    const rowEncodings = new Set((group.rows ?? []).flat().map(encodingOf));
    rowEncodings.delete("a");
    if (rowEncodings.size > 1) {
      throw new Error(`${file} › ${group.name}: rows mix bytes and UTF-16 units`);
    }
    const groupEncoding = rowEncodings.size === 1 ? [...rowEncodings][0] : "a";
    cases.push("G");
    if (group.looseWeight !== undefined) {
      cases.push(`W ${bitsOf(group.looseWeight)}`);
    }
    if (group.typos !== undefined) {
      if (!TYPOS.includes(group.typos)) {
        throw new Error(`${file} › ${group.name}: unknown typos: ${group.typos}`);
      }
      cases.push(`T ${group.typos}`);
    }
    if (group.separators !== undefined) {
      if (!SEPARATORS.includes(group.separators)) {
        throw new Error(`${file} › ${group.name}: unknown separators: ${group.separators}`);
      }
      cases.push(`S ${group.separators}`);
    }
    for (const column of group.columns ?? []) {
      cases.push(`C ${token(column.key)} ${token(column.name ?? null)} ${column.namedOnly ? 1 : 0} ${bitsOf(column.weight ?? 1)}`);
    }
    for (const row of group.rows ?? []) {
      cases.push(["R", row.length, ...row.map(token)].join(" "));
    }
    for (const check of group.checks) {
      const label = `${file} › ${group.name} › ${check.name ?? JSON.stringify(check.query ?? check.literal ?? check.split ?? check.compare)}`;
      try {
        const open = ["matches", "scores", "ranked", "terms", "hits", "marks", "parts", "order"].some((key) => check[key] === "?");
        if (mode === "--record" && open) {
          await record(group, check);
          changed = true;
          recorded++;
        }
        if (mode !== "--record" && open) {
          throw new Error('An expectation is still "?": run with --record');
        }
        const [line, answer] = compileCheck(check, groupEncoding);
        cases.push(line);
        expected.push(answer);
        names.push(label);
      } catch (error) {
        console.error(`${label}: ${error.message}`);
        process.exit(1);
      }
    }
  }
  if (changed) {
    writeFileSync(path, formatCases(groups));
  }
}

/** One check per line, so a diff shows what changed. */
function formatCases(groups) {
  const one = (value) => JSON.stringify(value);
  return "[\n" + groups.map((group) => {
    const lines = [`    "name": ${one(group.name)}`];
    if (group.looseWeight !== undefined) {
      lines.push(`    "looseWeight": ${one(group.looseWeight)}`);
    }
    if (group.typos !== undefined) {
      lines.push(`    "typos": ${one(group.typos)}`);
    }
    if (group.separators !== undefined) {
      lines.push(`    "separators": ${one(group.separators)}`);
    }
    if (group.columns) {
      lines.push(`    "columns": [${group.columns.map(one).join(", ")}]`);
    }
    if (group.rows) {
      lines.push(`    "rows": [\n${group.rows.map((row) => "      " + one(row)).join(",\n")}\n    ]`);
    }
    lines.push(`    "checks": [\n${group.checks.map((check) => "      " + one(check)).join(",\n")}\n    ]`);
    return "  {\n" + lines.join(",\n") + "\n  }";
  }).join(",\n") + "\n]\n";
}

const outputs = {
  "cases.txt": cases.join("\n") + "\n",
  "expected.txt": expected.join("\n") + "\n",
  "names.txt": names.join("\n") + "\n",
};
let stale = 0;
for (const [name, text] of Object.entries(outputs)) {
  const target = join(compiledDir, name);
  if (mode === "--check") {
    if (!existsSync(target) || readFileSync(target, "utf8").replace(/\r\n/g, "\n") !== text) {
      console.error(`tests/compiled/${name} is not what tests/cases gives: run node tools/build-cases.mjs`);
      stale++;
    }
  } else {
    mkdirSync(compiledDir, { recursive: true });
    writeFileSync(target, text);
  }
}
if (stale > 0) {
  process.exit(1);
}
console.log(mode === "--check" ? `The compiled suite is current: ${expected.length} checks.` : `${expected.length} checks compiled${recorded > 0 ? `, ${recorded} recorded` : ""}.`);
