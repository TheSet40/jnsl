// The data every version of the search uses, and each language's copy of it.
//
//   node tools/gen-tables.mjs            writes each language's table file from spec/tables.json
//   node tools/gen-tables.mjs --check    fails when a language's table file is not what spec/tables.json gives
//   node tools/gen-tables.mjs --unicode  rebuilds spec/tables.json from this Node's Unicode data (a new Unicode version)
//
// spec/tables.json is the source of truth: it is committed, so a Node with newer Unicode data changes nothing by itself.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const tablesPath = join(root, "spec/tables.json");
const mode = process.argv[2] ?? "";

const cp = (text) => text.codePointAt(0);
const single = (text) => [...text].length === 1;

function buildFromUnicode() {
  const fold = [];
  const compose = [];
  const strip = [];
  const letters = [];
  let letterStart = -1;
  for (let code = 0; code <= 0x10ffff; code++) {
    const isLetter = code >= 0x80 && !(code >= 0xd800 && code <= 0xdfff) && /\p{L}/u.test(String.fromCodePoint(code));
    if (isLetter && letterStart < 0) {
      letterStart = code;
    } else if (!isLetter && letterStart >= 0) {
      letters.push(letterStart, code - 1);
      letterStart = -1;
    }
    if (code >= 0xd800 && code <= 0xdfff) {
      continue;
    }
    const text = String.fromCodePoint(code);

    // Case: the lowercase of the uppercase, where both are one code point; never from outside ASCII into it.
    const upper = single(text.toUpperCase()) ? text.toUpperCase() : text;
    let folded = single(upper.toLowerCase()) ? upper.toLowerCase() : upper;
    if (code >= 0x80 && cp(folded) < 0x80) {
      folded = text;
    }
    if (folded !== text) {
      fold.push(code, cp(folded));
    }

    // Accents: a letter that is a base and combining marks (U+0300–U+036F) composes from, and strips to, its base.
    const parts = [...text.normalize("NFD")];
    const marks = parts.slice(1);
    if (marks.length > 0 && marks.every((mark) => cp(mark) >= 0x300 && cp(mark) <= 0x36f)) {
      const before = parts.slice(0, -1).join("").normalize("NFC");
      const last = parts[parts.length - 1];
      if (single(before) && (before + last).normalize("NFC") === text) {
        compose.push(cp(before), cp(last), code);
      }
      if (single(parts[0])) {
        strip.push(code, cp(parts[0]));
      }
    }
  }
  // Sorted by base, then mark, for a binary search.
  const triples = [];
  for (let index = 0; index < compose.length; index += 3) {
    triples.push(compose.slice(index, index + 3));
  }
  triples.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

  const ws = -1;
  const alternatives = (...list) => list.map((item) => item === "" ? [] : item === " " ? [ws] : [...item].map(cp));
  return {
    unicode: process.versions.unicode,
    // [code point, folded code point, …], sorted by code point.
    fold,
    // [base, combining mark, composed, …], sorted by base, then mark.
    compose: triples.flat(),
    // [code point, its base letter without accents, …], sorted by code point.
    strip,
    // What JavaScript's \s matches.
    whitespace: [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff],
    // What a written character also finds, tried in this order. -1 is one whitespace character; [] is nothing at all.
    accents: [
      ["ä", alternatives("ä", "a", "ae", " ", "")],
      ["å", alternatives("å", "a", "aa", " ", "")],
      ["æ", alternatives("æ", "a", "ae", " ", "")],
      ["ö", alternatives("ö", "o", "oe", " ", "")],
      ["ø", alternatives("ø", "o", "oe", " ", "")],
      ["é", alternatives("é", "e", " ", "")],
      ["è", alternatives("è", "e", " ", "")],
      ["í", alternatives("i", "í", " ", "")],
      ["ü", alternatives("ü", "u", "ue", " ", "")],
      ["ß", alternatives("ß", "ss", " ", "")],
      ["ñ", alternatives("ñ", "n", " ", "")],
      ["ç", alternatives("ç", "c", " ", "")],
      ["a", alternatives("a", "å", "ä", "æ")],
      ["o", alternatives("o", "ö", "ø")],
      ["e", alternatives("e", "é", "è")],
      ["i", alternatives("i", "í")],
      ["u", alternatives("u", "ü")],
      ["s", alternatives("s", "ß")],
      ["c", alternatives("c", "ç")],
    ].map(([key, list]) => [cp(key), list]),
    // The letters that do not sort as their base letter: [code point, weight, …]. a–z weigh 1–26.
    collation: [cp("å"), 27, cp("ä"), 28, cp("æ"), 28, cp("ö"), 29, cp("ø"), 29, cp("ü"), 25],
    // The letters outside ASCII, as ranges: [first, last, …], sorted.
    letters,
    // ASCII punctuation in its sorting order (the Unicode collation's); whitespace sorts before it, digits after.
    punctuation: [...String.raw`_-,;:!?.'"()[]{}@*/\&#%` + "`^+<=>|~$"].map(cp),
    // What lists show for a missing value: an empty value for a comparison.
    emptyText: 0x2014,
  };
}

function formatTables(tables) {
  const row = (numbers, width) => {
    const lines = [];
    for (let index = 0; index < numbers.length; index += width) {
      lines.push("    " + numbers.slice(index, index + width).join(", "));
    }
    return "[\n" + lines.join(",\n") + "\n  ]";
  };
  return "{\n" + [
    `  "unicode": ${JSON.stringify(tables.unicode)}`,
    `  "fold": ${row(tables.fold, 16)}`,
    `  "compose": ${row(tables.compose, 15)}`,
    `  "strip": ${row(tables.strip, 16)}`,
    `  "whitespace": ${JSON.stringify(tables.whitespace)}`,
    `  "accents": [\n${tables.accents.map((entry) => "    " + JSON.stringify(entry)).join(",\n")}\n  ]`,
    `  "collation": ${JSON.stringify(tables.collation)}`,
    `  "letters": ${row(tables.letters, 16)}`,
    `  "punctuation": ${JSON.stringify(tables.punctuation)}`,
    `  "emptyText": ${tables.emptyText}`,
  ].join(",\n") + "\n}\n";
}

if (mode === "--unicode") {
  writeFileSync(tablesPath, formatTables(buildFromUnicode()));
  console.log(`spec/tables.json rebuilt from Unicode ${process.versions.unicode}`);
}

const tables = JSON.parse(readFileSync(tablesPath, "utf8"));
// One flat list: key, number of alternatives, then each alternative as its length and items.
const accentsFlat = tables.accents.flatMap(([key, list]) => [key, list.length, ...list.flatMap((alternative) => [alternative.length, ...alternative])]);
const lists = [
  ["FOLD", "Pairs: a code point and what it folds to (case), sorted by code point.", tables.fold],
  ["COMPOSE", "Triples: a base, a combining mark and what they compose to, sorted by base, then mark.", tables.compose],
  ["STRIP", "Pairs: a code point and its base letter without accents, sorted by code point.", tables.strip],
  ["WHITESPACE", "The whitespace code points, sorted.", tables.whitespace],
  ["ACCENTS", "What a written character also finds: its code point, the number of alternatives, then each alternative as its length and items (-1: one whitespace).", accentsFlat],
  ["COLLATION", "Pairs: a letter that does not sort as its base letter, and its weight (a-z weigh 1-26).", tables.collation],
  ["LETTERS", "Pairs: the first and last code point of each range of letters outside ASCII, sorted.", tables.letters],
  ["PUNCTUATION", "ASCII punctuation in its sorting order.", tables.punctuation],
];
const header = "Generated by tools/gen-tables.mjs from spec/tables.json. Do not edit.";

function wrap(numbers, indent, perLine = 20) {
  const lines = [];
  for (let index = 0; index < numbers.length; index += perLine) {
    lines.push(indent + numbers.slice(index, index + perLine).join(", ") + ",");
  }
  return lines.join("\n");
}

// How many numbers make one entry of a list: JavaScript stores each number as the difference from the one an entry before.
const strides = { FOLD: 2, COMPOSE: 3, STRIP: 2, COLLATION: 2 };

/** The numbers as JavaScript stores them, to keep the bundle small: differences within each column, in base 36. */
function differences(numbers, stride) {
  return numbers.map((number, index) => (number - (index >= stride ? numbers[index - stride] : 0)).toString(36)).join(",");
}

const javaScriptDecoder = `/** A table as it is stored here: each number the difference from the one \`stride\` places before it, in base 36. */
function table(stored: string, stride: number): readonly number[] {
  const numbers = stored.split(",");
  const decoded: number[] = [];
  for (let index = 0; index < numbers.length; index++) {
    decoded.push((index >= stride ? decoded[index - stride] : 0) + parseInt(numbers[index], 36));
  }
  return decoded;
}
`;

const outputs = {
  "js/src/search/tables.ts": () => `// ${header}\n\n${javaScriptDecoder}\n` + lists.map(([name, comment, numbers]) =>
    `/** ${comment} */\nexport const ${name} = table("${differences(numbers, strides[name] ?? 1)}", ${strides[name] ?? 1});\n`).join("\n") +
    `\n/** What lists show for a missing value. */\nexport const EMPTY_TEXT = ${tables.emptyText};\n`,

  "php/src/Search/Tables.php": () => `<?php\n\n// ${header}\n\nnamespace Jnsl\\Search;\n\nfinal class Tables\n{\n` + lists.map(([name, comment, numbers]) =>
    `    /** ${comment} */\n    public const ${name} = [\n${wrap(numbers, "        ")}\n    ];\n`).join("\n") +
    `\n    /** What lists show for a missing value. */\n    public const EMPTY_TEXT = ${tables.emptyText};\n}\n`,

  "c/src/search_tables.h": () => `/* ${header} */\n\n#ifndef JNSL_SEARCH_TABLES_H\n#define JNSL_SEARCH_TABLES_H\n\n#include <stdint.h>\n\n` + lists.map(([name, comment, numbers]) =>
    `/* ${comment} */\nstatic const int32_t JNSL_${name}[] = {\n${wrap(numbers, "    ")}\n};\n#define JNSL_${name}_COUNT ${numbers.length}\n`).join("\n") +
    `\n/* What lists show for a missing value. */\n#define JNSL_EMPTY_TEXT ${tables.emptyText}\n\n#endif\n`,

  "rust/src/search/tables.rs": () => `// ${header}\n\n` + lists.map(([name, comment, numbers]) =>
    `/// ${comment}\npub(crate) static ${name}: [i32; ${numbers.length}] = [\n${wrap(numbers, "    ")}\n];\n`).join("\n") +
    `\n/// What lists show for a missing value.\npub(crate) const EMPTY_TEXT: i32 = ${tables.emptyText};\n`,

  "go/search/tables.go": () => `// Code generated by tools/gen-tables.mjs from spec/tables.json. DO NOT EDIT.\n\npackage search\n\n` + lists.map(([name, comment, numbers]) => {
    const identifier = "table" + name[0] + name.slice(1).toLowerCase();
    return `// ${identifier}: ${comment}\nvar ${identifier} = [...]int32{\n${wrap(numbers, "\t")}\n}\n`;
  }).join("\n") + `\n// tableEmptyText is what lists show for a missing value.\nconst tableEmptyText = ${tables.emptyText}\n`,
};

let stale = 0;
for (const [path, build] of Object.entries(outputs)) {
  const target = join(root, path);
  const text = build();
  if (mode === "--check") {
    if (!existsSync(target) || readFileSync(target, "utf8").replace(/\r\n/g, "\n") !== text) {
      console.error(`${path} is not what spec/tables.json gives: run node tools/gen-tables.mjs`);
      stale++;
    }
  } else {
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, text);
    console.log(`${path} written`);
  }
}
if (stale > 0) {
  process.exit(1);
}
if (mode === "--check") {
  console.log("Every table file is current.");
}
