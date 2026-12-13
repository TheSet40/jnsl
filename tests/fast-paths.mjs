// JavaScript's RegExp fast paths against its own reference matcher: the same source with setFast doing nothing (so no
// pattern is ever searched by a RegExp or a chain) must give the same matches, scores (to the last bit) and marks on
// random queries and values: accents, combining marks, surrogates, whitespace, wildcards and long values.
// Usage: node tests/fast-paths.mjs [iterations] [seed]   (from the repository root)
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const iterations = Number(process.argv[2] ?? 20000);
let seed = Number(process.argv[3] ?? 1);

const source = join(import.meta.dirname, "..", "js", "src", "search");
const directory = mkdtempSync(join(tmpdir(), "jnsl-fast-paths-"));
cpSync(source, directory, { recursive: true });
const core = readFileSync(join(directory, "core.ts"), "utf8");
const withoutFast = core.replace("function setFast(pattern: Pattern): void {", "function setFast(pattern: Pattern): void {\n  return;");
if (withoutFast === core) {
  throw new Error("setFast was not found in core.ts");
}
writeFileSync(join(directory, "core.ts"), withoutFast);
const fast = await import(pathToFileURL(join(source, "index.ts")).href);
const reference = await import(pathToFileURL(join(directory, "index.ts")).href);
rmSync(directory, { recursive: true, force: true });

const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const pick = (list) => list[Math.floor(random() * list.length)];
const atoms = [
  "dhl", "oslo", "göteborg", "goteborg", "Göteborg", "ö", "Göteborg", "ö", "oe", "å", "ä", "ø", "æ", "é", "é", "ß", "ss",
  "a\u0301", "pa\u0301ll", "n\u0303", "x\u0301", "İ", "ı", "K", "K", " ", "  ", "\t", " ", "😀", "a😀b", "\ud800", "x", "pall", "post nord", "PostNord", "orderVikt", "12",
  "1.8.7", "2026-12-05", "-", "@", "€", "̈", "ͅ", "ŉ", "ǰ", "ﬁ", "ǅ", "Ω", "ſ", "kk", "lager", "export", "b12", "Åkeri", "a", "b",
];
const markers = ["*", "**", "%", "*!", "!", "^", "$", "&", "|", "~", "\\*", "a:", "b:", "prio:", "<", ">=", "  "];
const value = () => {
  if (random() < 0.05) {
    return null;
  }
  let text = "";
  for (let count = 1 + Math.floor(random() * 6); count > 0; count--) {
    text += pick(atoms) + (random() < 0.4 ? " " : "");
  }
  // Some values past the RegExps' bounds for a wildcard (1 000 characters).
  return random() < 0.05 ? text.repeat(40 + Math.floor(random() * 40)) : text;
};
const query = (wildcards) => {
  // Some text, an exclusion of more text: a combining mark or a surrogate in the value after the match changes what the
  // exclusion finds, which the RegExp reads with a lookahead.
  if (random() < 0.2) {
    const words = () => pick(atoms) + (random() < 0.5 ? pick(["", " ", "  "]) + pick(atoms) : "");
    return (random() < 0.5 ? words() : "") + pick(["*!", "%!", "**!"]) + words() + (random() < 0.2 ? pick(["$", "*", " x"]) : "");
  }
  let text = "";
  for (let count = 1 + Math.floor(random() * 5); count > 0; count--) {
    text += wildcards && random() < 0.35 ? pick(["*", "*", "**", "%"]) : random() < 0.6 ? pick(atoms) : pick(markers);
  }
  return text;
};

const columns = [{ key: "a", name: "Alfa" }, { key: "b" }, { key: "prio", namedOnly: true }];
const bits = (number) => {
  const buffer = Buffer.alloc(8);
  buffer.writeDoubleBE(number);
  return buffer.toString("hex");
};
const scoreText = (scored) => (scored === null ? "null" : `${scored.column}:${bits(scored.similarity)}`);
let differences = 0;
let checks = 0;
let exclusionChecks = 0;
const differ = (what, ...details) => {
  differences++;
  console.log(`differs: ${what}`, ...details.map((detail) => JSON.stringify(detail)));
};

/** Every answer of the query for these rows, from both, compared. */
const compare = (text, rows, options) => {
  const fastQuery = fast.compile(text, columns, options);
  const referenceQuery = reference.compile(text, columns, options);
  for (const row of rows) {
    checks += 2;
    if (/[*%]!/.test(text)) {
      exclusionChecks += 2;
    }
    if (fast.matches(fastQuery, row) !== reference.matches(referenceQuery, row)) {
      differ("matches", text, row);
    }
    if (scoreText(fast.score(fastQuery, row)) !== scoreText(reference.score(referenceQuery, row))) {
      differ("score", text, row, scoreText(fast.score(fastQuery, row)), scoreText(reference.score(referenceQuery, row)));
    }
  }
  for (const key of [null, "a", "prio"]) {
    const fastMarked = fast.highlight(fastQuery, key);
    const referenceMarked = reference.highlight(referenceQuery, key);
    if ((fastMarked === null) !== (referenceMarked === null)) {
      differ("highlight", text, key);
      continue;
    }
    for (const row of fastMarked === null ? [] : rows) {
      for (const marked of row) {
        if (marked !== null) {
          checks++;
          const fastMarks = JSON.stringify(fast.marks(fastMarked, marked));
          const referenceMarks = JSON.stringify(reference.marks(referenceMarked, marked));
          if (fastMarks !== referenceMarks) {
            differ("marks", text, key, marked, fastMarks, referenceMarks);
          }
        }
      }
    }
  }
};

// Where a value's units are not its code units, next to or inside what a RegExp finds: a combining mark that joins
// the last letter found (and makes a letter the query does not find), one inside a wildcard's text, a surrogate.
const boundaries = [
  ["pa", "pa\u0301ll"], ["pa", "xpa\u0301"], ["n", "n\u0303"], ["an", "an\u0303a"], ["pall", "pa\u0301ll pall"],
  ["p*l", "pa\u0301l"], ["p*a", "pxa\u0301"], ["p*a*l", "pxa\u0301l"], ["p**a", "pa\u0301xa"], ["a*b*c", "a b c\u0301"],
  ["x", "\ud800x"], ["x", "x\udc00"], ["x*y", "x\ud83d\ude00y"], ["\ufffd", "\ud800"], ["x", "x\u0308"], ["ab|b", "a\u0301b"],
  // A mark the RegExp itself finds: written in the query, or one that folds to a letter (U+0345 is \u03b9).
  ["x\u0308", "x\u0308"], ["\u03b1\u03b9", "\u03b1\u0345"], ["\u03b9", "\u0345"], ["x\u0308y", "x\u0308y"],
  // An exclusion reads the value after the match: a mark there joins what it excludes.
  ["dhl*!e x", "dhl e\u0301 x"], ["dhl*!ex", "dhl e\u0301x"], ["a*!b", "a\u0301b"], ["a*!xy", "a x\u0301y"], ["a*!x", "a \ud83d\ude00x"],
];
for (const [text, marked] of boundaries) {
  compare(text, [[marked, null, null], [null, marked, marked]], undefined);
}
for (let iteration = 0; iteration < iterations && differences < 10; iteration++) {
  const text = query(iteration % 2 === 1);
  const options = random() < 0.5 ? undefined : { looseWeight: 1 };
  compare(text, [[value(), value(), value()], [value(), value(), value()], [value(), value(), value()]], options);
}
console.log(differences === 0 ? `The fast paths give the reference's answers: ${checks} checks, ${exclusionChecks} of matches and scores with an exclusion.` : `${differences} differences.`);
process.exitCode = differences === 0 ? 0 : 1;
