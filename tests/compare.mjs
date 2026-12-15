// Compares a runner's answers with the expected ones: node tests/compare.mjs <answers.txt> [encodings the runner skips, e.g. "b"]
// Exits 1 on any difference. tests/run-all.mjs uses it for every language.
import { readFileSync } from "node:fs";

const compiled = new URL("./compiled/", import.meta.url);
const lines = (url) => readFileSync(url, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n");
const answers = lines(process.argv[2]);
const skipped = new Set((process.argv[3] ?? "").split(""));
const expected = lines(new URL("expected.txt", compiled));
const names = lines(new URL("names.txt", compiled));
const checks = lines(new URL("cases.txt", compiled)).filter((line) => !/^(G|W|T|C|R)( |$)/.test(line));

let failures = 0;
let skips = 0;
if (answers.length !== expected.length) {
  console.error(`${answers.length} answers for ${expected.length} checks`);
  failures++;
}
for (let index = 0; index < expected.length; index++) {
  const encoding = checks[index].split(" ")[1];
  if (answers[index] === "SKIP" && skipped.has(encoding)) {
    skips++;
    continue;
  }
  if (answers[index] !== expected[index]) {
    failures++;
    if (failures <= 20) {
      console.error(`FAIL ${names[index]}\n  expected ${expected[index]}\n  answered ${answers[index]}\n  check    ${checks[index]}`);
    }
  }
}
if (failures > 0) {
  console.error(`${failures} of ${expected.length} checks failed.`);
  process.exit(1);
}
console.log(`${expected.length - skips} checks passed${skips > 0 ? `, ${skips} skipped (not this language's strings)` : ""}.`);
