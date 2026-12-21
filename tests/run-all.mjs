// Every version of the library against the shared suite: node tests/run-all.mjs [--available] [version…]
//
// Checks that the generated files are current, then for each version (js php c cpp rust go wasm; all by default)
// builds it, runs its own tests and its runner, and compares the runner's answers with tests/compiled/expected.txt.
// Exits 1 when a version fails, or cannot be built because its toolchain is missing; --available skips those instead.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { has, root, run, versions } from "./versions.mjs";

const cases = join(root, "tests/compiled/cases.txt");
const arguments_ = process.argv.slice(2);
const onlyAvailable = arguments_.includes("--available");
const wanted = arguments_.filter((argument) => !argument.startsWith("--"));

for (const name of wanted) {
  if (!(name in versions)) {
    console.error(`Unknown version: ${name} (known: ${Object.keys(versions).join(" ")})`);
    process.exit(2);
  }
}

let failed = 0;
const step = (label, action) => {
  try {
    const output = action();
    console.log(`ok    ${label}${output ? ": " + output : ""}`);
    return true;
  } catch (error) {
    failed++;
    console.error(`FAIL  ${label}\n${String(error.message).trimEnd().replace(/^/gm, "      ")}`);
    return false;
  }
};

step("tables are current", () => run(process.execPath, ["tools/gen-tables.mjs", "--check"]).trim());
step("syntax tips are current", () => run(process.execPath, ["tools/gen-syntax.mjs", "--check"]).trim());
step("compiled cases are current", () => run(process.execPath, ["tools/build-cases.mjs", "--check"]).trim());

const answers = mkdtempSync(join(tmpdir(), "jnsl-"));
for (const [name, version] of Object.entries(versions)) {
  if (wanted.length > 0 && !wanted.includes(name)) {
    continue;
  }
  const missing = version.tools.filter((tool) => !has(tool));
  if (missing.length > 0) {
    if (onlyAvailable) {
      console.log(`skip  ${name}: ${missing.join(", ")} not found`);
    } else {
      failed++;
      console.error(`FAIL  ${name}: ${missing.join(", ")} not found (--available skips versions that cannot be built)`);
    }
    continue;
  }
  if (version.build && !step(`${name}: build`, () => void version.build())) {
    continue;
  }
  step(`${name}: own tests`, () => void version.test());
  step(`${name}: shared suite`, () => {
    const started = Date.now();
    const path = join(answers, `${name}.txt`);
    writeFileSync(path, run(...version.runner(cases)));
    const result = run(process.execPath, ["tests/compare.mjs", path, version.skips]).trim();
    return `${result} (${((Date.now() - started) / 1000).toFixed(1)} s)`;
  });
}

if (failed > 0) {
  console.error(`\n${failed} step${failed === 1 ? "" : "s"} failed.`);
  process.exit(1);
}
console.log("\nEvery version gives the expected answers.");
