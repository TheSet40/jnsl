// The JavaScript version's runner of the shared suite: node js/test/runner.mjs <cases.txt> [module]
// Prints one answer per check, which tests/run-all.mjs compares with tests/compiled/expected.txt.
// The module is the search to run: the TypeScript source by default, or the WebAssembly wrapper.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const [casesPath, modulePath] = process.argv.slice(2);
const search = await import(modulePath ? pathToFileURL(modulePath).href : new URL("../src/search/index.ts", import.meta.url).href);

const encoder = new TextEncoder();
// ignoreBOM: a text that begins with U+FEFF keeps it.
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const hex = (bytes) => Buffer.from(bytes).toString("hex");

/** A token as a string: "N" is null, "S<hex>" UTF-8, "W<hex>" UTF-16 units. */
function value(token) {
  if (token === "N") {
    return null;
  }
  const bytes = Buffer.from(token.slice(1), "hex");
  if (token[0] === "W") {
    let text = "";
    for (let index = 0; index < bytes.length; index += 2) {
      text += String.fromCharCode(bytes.readUInt16LE(index));
    }
    return text;
  }
  return decoder.decode(bytes);
}

function bits(number) {
  const bytes = Buffer.alloc(8);
  bytes.writeDoubleBE(number);
  return hex(bytes);
}

function utf16(text) {
  const bytes = Buffer.alloc(text.length * 2);
  for (let index = 0; index < text.length; index++) {
    bytes.writeUInt16LE(text.charCodeAt(index), index * 2);
  }
  return hex(bytes);
}

/**
 * The text as plain (p), written (m) and wildcard (w) segments, each as the hex of its UTF-8 bytes; of its UTF-16
 * units when the check is about text that is not Unicode ("u").
 */
function segments(text, highlight, encoding) {
  if (highlight === null) {
    return "-";
  }
  const piece = (start, end) => encoding === "u" ? utf16(text.slice(start, end)) : hex(encoder.encode(text.slice(start, end)));
  const parts = [];
  let at = 0;
  for (const mark of search.findMarks(text, highlight)) {
    if (mark.start > at) {
      parts.push("p:" + piece(at, mark.start));
    }
    parts.push((mark.wildcard ? "w:" : "m:") + piece(mark.start, mark.end));
    at = mark.end;
  }
  if (at < text.length) {
    parts.push("p:" + piece(at, text.length));
  }
  return parts.length === 0 ? "=" : parts.join(",");
}

let columns = [];
let rows = [];
let options = {};
/** The answer's items, or "=" for none. */
const joined = (items) => items.length === 0 ? "=" : items.join(",");
const indexes = (list) => list.length === 0 ? "-" : list.join(".");
const output = [];
for (const line of readFileSync(casesPath, "utf8").split("\n")) {
  const fields = line.trim().split(" ");
  const kind = fields[0];
  if (kind === "") {
    continue;
  }
  if (kind === "G") {
    columns = [];
    rows = [];
    options = {};
    continue;
  }
  if (kind === "W") {
    options.looseWeight = Buffer.from(fields[1], "hex").readDoubleBE(0);
    continue;
  }
  if (kind === "T") {
    options.typos = fields[1];
    continue;
  }
  if (kind === "S") {
    options.separators = fields[1];
    continue;
  }
  if (kind === "C") {
    columns.push({ key: value(fields[1]), name: value(fields[2]), namedOnly: fields[3] === "1", weight: Buffer.from(fields[4], "hex").readDoubleBE(0) });
    continue;
  }
  if (kind === "R") {
    // A row of bytes that are not UTF-8 is only used by checks this runner skips.
    rows.push(fields.slice(2).map((field) => {
      try {
        return value(field);
      } catch {
        return null;
      }
    }));
    continue;
  }
  // Bytes that are not UTF-8 cannot be JavaScript strings.
  if (fields[1] === "b") {
    output.push("SKIP");
    continue;
  }
  const literal = kind[0] === "L";
  const check = literal ? kind.slice(1) : kind;
  if ("MXKDE".includes(check)) {
    const query = literal ? search.compileLiteral(value(fields[3]), fields[2], columns, options) : search.compile(value(fields[2]), columns, options);
    if (check === "K") {
      const ranked = search.rank(query, rows).map(({ row, column, similarity }) => `${row}:${column}:${bits(similarity)}`);
      output.push(`${kind} ${search.forRows(query, rows).findsTypos ? 1 : 0} ${joined(ranked)}`);
    } else if (check === "D") {
      const text = value(fields[literal ? 3 : 2]);
      const terms = search.describe(query).map((term) => [term.part, hex(encoder.encode(text.slice(term.start, term.end))), term.kind,
        indexes(term.columns), indexes(term.namedColumns), term.unknownColumn ? 1 : 0, term.typos].join(":"));
      output.push(`${kind} ${joined(terms)}`);
    } else if (check === "E") {
      const used = search.forRows(query, rows);
      const hits = rows.flatMap((row, index) => search.explain(used, row).map((hit) => [index, hit.term, hit.column, hit.match, hit.typos].join(":")));
      output.push(`${kind} ${joined(hits)}`);
    } else if (check === "M") {
      const found = rows.flatMap((row, index) => search.matches(query, row) ? [index] : []);
      output.push(`${kind} ${found.length === 0 ? "=" : found.join(",")}`);
    } else {
      const scores = rows.flatMap((row, index) => {
        const scored = search.score(query, row);
        return scored ? [`${index}:${scored.column}:${bits(scored.similarity)}`] : [];
      });
      output.push(`${kind} ${scores.length === 0 ? "=" : scores.join(",")}`);
    }
  } else if (kind === "H") {
    output.push("H " + segments(value(fields[4]), search.matchHighlight(value(fields[2]), columns, value(fields[3]), options), fields[1]));
  } else if (kind === "I") {
    output.push("I " + segments(value(fields[3]), search.literalHighlight(value(fields[2])), fields[1]));
  } else if (kind === "P") {
    const parts = search.splitQuery(value(fields[2]));
    output.push("P " + (parts.length === 0 ? "=" : parts.map((part) => hex(encoder.encode(part))).join(",")));
  } else if (kind === "O") {
    output.push(`O ${search.compareText(value(fields[2]), value(fields[3]))}`);
  } else {
    throw new Error(`Unknown line: ${line}`);
  }
}
process.stdout.write(output.join("\n") + "\n");
