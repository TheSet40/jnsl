// Every version against the reference on every letter a–z inside a word, with each code point of the Basic
// Multilingual Plane (and the letter with each combining mark) in its place: about 1.7 million rows. The shortcuts
// that skip a value before matching it (the text a match needs, and PHP's form of it without accents) must never
// skip a value the matcher would find; the shared suite only has a sample of these.
// Usage: node tests/every-letter.mjs [versions…]   (versions that are not built are left out)
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run, versions } from "./versions.mjs";

const hex = (text) => "S" + Buffer.from(text, "utf8").toString("hex");
const lines = [];
const codePoints = [];
for (let codePoint = 0x80; codePoint < 0x10000; codePoint++) {
  if (codePoint < 0xd800 || codePoint > 0xdfff) {
    codePoints.push(String.fromCodePoint(codePoint));
  }
}
for (let letter = 0x61; letter <= 0x7a; letter++) {
  const lower = String.fromCharCode(letter);
  const upper = lower.toUpperCase();
  const values = [...codePoints, lower, upper];
  for (let mark = 0x300; mark < 0x370; mark++) {
    values.push(lower + String.fromCharCode(mark), upper + String.fromCharCode(mark));
  }
  lines.push("G", "C S61 S61 0 3ff0000000000000");
  for (const value of values) {
    lines.push(`R 1 ${hex(`lev${value}rans`)}`);
  }
  for (const query of [`lev${lower}rans`, `ev${lower}ra`, `LEV${upper}RANS`, `lev${lower}`, `${lower}rans`]) {
    lines.push(`M a ${hex(query)}`);
  }
}
const directory = mkdtempSync(join(tmpdir(), "jnsl-every-letter-"));
const cases = join(directory, "cases.txt");
writeFileSync(cases, lines.join("\n") + "\n");

const answers = (name) => {
  const [command, parameters] = versions[name].runner(cases);
  return command === "php" ? run(command, ["-d", "memory_limit=-1", ...parameters]) : run(command, parameters);
};
let failed = false;
try {
  const expected = answers("js");
  console.log(`${lines.filter((line) => line.startsWith("R ")).length} rows, ${expected.trim().split("\n").length} checks.`);
  for (const name of process.argv.slice(2).length > 0 ? process.argv.slice(2) : Object.keys(versions).filter((name) => name !== "js")) {
    let answered;
    try {
      answered = answers(name);
    } catch (error) {
      console.log(`skip  ${name}: ${error.message.split("\n")[0]}`);
      continue;
    }
    const same = answered.replace(/\r\n/g, "\n") === expected.replace(/\r\n/g, "\n");
    failed ||= !same;
    console.log(`${same ? "ok  " : "FAIL"}  ${name}`);
  }
} finally {
  rmSync(directory, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
