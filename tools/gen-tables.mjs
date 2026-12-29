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

// How letters are written in a–z, by ICAO Doc 9303 (the machine-readable zone of passports): the one international
// standard for it, so that no language's own habit is preferred. The first letter is also the base of a letter that has
// no decomposition in Unicode.
const transliterations = {
  "ä": "ae", "å": "aa", "æ": "ae", "ð": "d", "ö": "oe", "ø": "oe", "ü": "ue", "þ": "th", "ß": "ss",
  "đ": "d", "ħ": "h", "ı": "i", "ĳ": "ij", "ĸ": "q", "ł": "l", "ŋ": "n", "œ": "oe", "ŧ": "t",
};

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

  // Letters that are no base with marks, but have a base letter all the same: the first of their transliteration.
  const foldOf = new Map();
  for (let index = 0; index < fold.length; index += 2) {
    foldOf.set(fold[index], fold[index + 1]);
  }
  const folded = (code) => code >= 0x41 && code <= 0x5a ? code + 0x20 : foldOf.get(code) ?? code;
  const base = new Map();
  for (let index = 0; index < strip.length; index += 2) {
    base.set(strip[index], strip[index + 1]);
  }
  for (const [letter, written] of Object.entries(transliterations)) {
    for (const code of [cp(letter), ...fold.filter((_, index) => index % 2 === 0 && foldOf.get(fold[index]) === cp(letter))]) {
      if (!base.has(code)) {
        base.set(code, cp(written));
      }
    }
  }
  const bases = [...base].sort((a, b) => a[0] - b[0]);

  // What each letter finds: a base letter itself and every letter it is the base of; any other letter itself, its base
  // and its transliteration.
  const accents = new Map();
  for (const [code, stripped] of bases) {
    const plain = folded(stripped);
    if (folded(code) !== code || code === plain || !/\p{L}/u.test(String.fromCodePoint(plain))) {
      continue;
    }
    if (!accents.has(plain)) {
      accents.set(plain, [[plain]]);
    }
    accents.get(plain).push([code]);
    const written = transliterations[String.fromCodePoint(code)];
    accents.set(code, [[code], [plain], ...(written !== undefined && written.length > 1 ? [[...written].map(cp)] : [])]);
  }

  return {
    unicode: process.versions.unicode,
    // [code point, folded code point, …], sorted by code point.
    fold,
    // [base, combining mark, composed, …], sorted by base, then mark.
    compose: triples.flat(),
    // [code point, its base letter without accents, …], sorted by code point.
    strip: bases.flat(),
    // What JavaScript's \s matches.
    whitespace: [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20, 0xa0, 0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff],
    // What a letter finds, tried in this order: [code point, [alternative, …]], sorted by code point.
    accents: [...accents].sort((a, b) => a[0] - b[0]),
    // The letters outside ASCII, as ranges: [first, last, …], sorted.
    letters,
    // ASCII punctuation in its sorting order (the Unicode collation's); whitespace sorts before it, digits after.
    punctuation: [...String.raw`_-,;:!?.'"()[]{}@*/\&#%` + "`^+<=>|~$"].map(cp),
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
    `  "letters": ${row(tables.letters, 16)}`,
    `  "punctuation": ${JSON.stringify(tables.punctuation)}`,
  ].join(",\n") + "\n}\n";
}

if (mode === "--unicode") {
  writeFileSync(tablesPath, formatTables(buildFromUnicode()));
  console.log(`spec/tables.json rebuilt from Unicode ${process.versions.unicode}`);
}

const tables = JSON.parse(readFileSync(tablesPath, "utf8"));
// One flat list: key, number of alternatives, then each alternative as its length and items.
const accentsFlat = tables.accents.flatMap(([key, list]) => [key, list.length, ...list.flatMap((alternative) => [alternative.length, ...alternative])]);
const accentPlaces = [];
for (let index = 0; index < accentsFlat.length;) {
  accentPlaces.push(accentsFlat[index], index + 1);
  let count = accentsFlat[index + 1];
  for (index += 2; count > 0; count--) {
    index += 1 + accentsFlat[index];
  }
}
const lists = [
  ["FOLD", "Pairs: a code point and what it folds to (case), sorted by code point.", tables.fold],
  ["COMPOSE", "Triples: a base, a combining mark and what they compose to, sorted by base, then mark.", tables.compose],
  ["STRIP", "Pairs: a code point and its base letter without accents, sorted by code point.", tables.strip],
  ["WHITESPACE", "The whitespace code points, sorted.", tables.whitespace],
  ["ACCENTS", "What a written character also finds: its code point, the number of alternatives, then each alternative as its length and items.", accentsFlat],
  ["ACCENT_PLACES", "Pairs: a code point ACCENTS has, and where its number of alternatives is there, sorted by code point.", accentPlaces],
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
const strides = { FOLD: 2, COMPOSE: 3, STRIP: 2, ACCENT_PLACES: 2 };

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

// Where a letter is in ACCENTS: for the languages that search the table as it is, instead of reading it into a map.
const inMaps = lists.filter(([name]) => name !== "ACCENT_PLACES");
const outputs = {
  "js/src/search/tables.ts": () => `// ${header}\n\n${javaScriptDecoder}\n` + inMaps.map(([name, comment, numbers]) =>
    `/** ${comment} */\nexport const ${name} = table("${differences(numbers, strides[name] ?? 1)}", ${strides[name] ?? 1});\n`).join("\n"),

  "php/src/Search/Tables.php": () => `<?php\n\n// ${header}\n\nnamespace Jnsl\\Search;\n\nfinal class Tables\n{\n` + inMaps.map(([name, comment, numbers]) =>
    `    /** ${comment} */\n    public const ${name} = [\n${wrap(numbers, "        ")}\n    ];\n`).join("\n") +
    `}\n`,

  "c/src/search_tables.h": () => `/* ${header} */\n\n#ifndef JNSL_SEARCH_TABLES_H\n#define JNSL_SEARCH_TABLES_H\n\n#include <stdint.h>\n\n` + lists.map(([name, comment, numbers]) =>
    `/* ${comment} */\nstatic const int32_t JNSL_${name}[] = {\n${wrap(numbers, "    ")}\n};\n#define JNSL_${name}_COUNT ${numbers.length}\n`).join("\n") +
    `\n#endif\n`,

  "rust/src/search/tables.rs": () => `// ${header}\n\n` + lists.map(([name, comment, numbers]) =>
    `/// ${comment}\npub(crate) static ${name}: [i32; ${numbers.length}] = [\n${wrap(numbers, "    ")}\n];\n`).join("\n"),

  "go/search/tables.go": () => `// Code generated by tools/gen-tables.mjs from spec/tables.json. DO NOT EDIT.\n\npackage search\n\n` + inMaps.map(([name, comment, numbers]) => {
    const identifier = "table" + name.split("_").map((word) => word[0] + word.slice(1).toLowerCase()).join("");
    return `// ${identifier}: ${comment}\nvar ${identifier} = [...]int32{\n${wrap(numbers, "\t")}\n}\n`;
  }).join("\n"),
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
