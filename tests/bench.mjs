// How fast every version is: node tests/bench.mjs [--rows=20000] [--runs=3] [--timeout=120] [version…]
//
// Runs the workloads of tools/gen-bench.mjs through each version's runner (build the versions first: node
// tests/run-all.mjs) and prints, per version, the time each workload takes beyond what starting the runner and
// reading that workload's rows costs. It also checks that every version gave the same answers. "regex-1.3" is the
// search as it was before version 2, on JavaScript regular expressions, where its syntax covers the workload.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { has, root, run, versions } from "./versions.mjs";

const options = Object.fromEntries(process.argv.slice(2).filter((argument) => argument.startsWith("--")).map((argument) => argument.slice(2).split("=")));
const wanted = process.argv.slice(2).filter((argument) => !argument.startsWith("--"));
const rows = Number(options.rows ?? 20000);
const runs = Number(options.runs ?? 3);
const timeout = Number(options.timeout ?? 120) * 1000;

const directory = mkdtempSync(join(tmpdir(), "jnsl-bench-"));
run(process.execPath, ["tools/gen-bench.mjs", directory, String(rows)]);
const workloads = readdirSync(directory).filter((name) => name.endsWith(".txt")).sort();
// Each workload is timed beyond its own baseline: starting the runner, reading that workload's rows, one trivial check.
const baselineOf = JSON.parse(readFileSync(join(directory, "workloads.json"), "utf8"));
const listBaseline = "baselines/rows.txt";

// The search before version 2, behind the API the JavaScript runner uses.
const candidates = { ...versions };
const tagged = spawnSync("git", ["show", "v1.3.0:js/src/SearchUtils.ts"], { cwd: root, encoding: "utf8" });
if (tagged.status === 0) {
  writeFileSync(join(directory, "SearchUtils.ts"), tagged.stdout);
  writeFileSync(join(directory, "regex13.mjs"), `
import * as old from "./SearchUtils.ts";
export const compile = (query, columns) => ({ query, columns, matcher: old.createMatcher(query, columns) });
export const matches = (compiled, values) => compiled.matcher(values);
export const score = (compiled, values) => {
  const item = Object.fromEntries(compiled.columns.map((column, index) => [column.key, values[index]]));
  const [found] = old.searchItemsWithScoring([item], compiled.query, compiled.columns);
  return found ? { column: compiled.columns.findIndex((column) => column.key === found.matchedColumn), similarity: found.similarity } : null;
};
export const matchHighlight = old.matchHighlight;
export const literalHighlight = old.literalHighlight;
export const findMarks = old.findMarks;
`);
  candidates["regex-1.3"] = { tools: [], runner: (cases) => [process.execPath, ["js/test/runner.mjs", cases, join(directory, "regex13.mjs")]], unsupported: ["3-filter-compare", "7-typos"] };
}

function time(command, parameters) {
  let best = Infinity;
  let answers = "";
  for (let index = 0; index < runs; index++) {
    const started = process.hrtime.bigint();
    const result = spawnSync(command, parameters, { cwd: root, encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, timeout });
    const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
    if (result.error?.code === "ETIMEDOUT") {
      return { timedOut: true };
    }
    if (result.status !== 0) {
      throw new Error(`${command} ${parameters.join(" ")}\n${result.stderr?.slice(-1000)}`);
    }
    best = Math.min(best, elapsed);
    answers = result.stdout.replace(/\r\n/g, "\n");
  }
  return { ms: best, digest: createHash("sha256").update(answers).digest("hex") };
}

const table = {};
const digests = {};
for (const [name, version] of Object.entries(candidates)) {
  if ((wanted.length > 0 && !wanted.includes(name)) || version.tools.some((tool) => !has(tool))) {
    continue;
  }
  table[name] = {};
  const baselines = {};
  const baselineFor = (file) => {
    if (baselines[file] === undefined) {
      const [command, parameters] = version.runner(join(directory, file));
      baselines[file] = time(command, parameters).ms;
    }
    return baselines[file];
  };
  table[name]["0-baseline"] = `${Math.round(baselineFor(listBaseline))} ms`;
  for (const workload of workloads) {
    const label = workload.replace(/\.txt$/, "");
    if (version.unsupported?.includes(label)) {
      table[name][label] = "n/a";
      continue;
    }
    const [command, parameters] = version.runner(join(directory, workload));
    const result = time(command, parameters);
    if (result.timedOut) {
      table[name][label] = `> ${timeout / 1000} s`;
      continue;
    }
    table[name][label] = `${Math.max(0, Math.round(result.ms - baselineFor(baselineOf[label])))} ms`;
    // The old search answers some checks differently by design; the versions of this library must agree.
    if (name !== "regex-1.3") {
      digests[label] ??= {};
      digests[label][name] = result.digest;
    }
  }
  console.error(`${name}: ${Object.values(table[name]).join(", ")}`);
}

const names = Object.keys(table);
const labels = ["0-baseline", ...workloads.map((workload) => workload.replace(/\.txt$/, ""))];
console.log(`\n${rows} rows, best of ${runs} runs, time beyond each workload's baseline (start, read its rows, one check); 0-baseline is that of the ${rows} rows\n`);
console.log(`| Workload | ${names.join(" | ")} |`);
console.log(`|---|${names.map(() => "---:").join("|")}|`);
for (const label of labels) {
  console.log(`| ${label} | ${names.map((name) => table[name][label] ?? "").join(" | ")} |`);
}

let differing = 0;
for (const [label, byVersion] of Object.entries(digests)) {
  // JavaScript strings are compared with JavaScript strings, byte strings with byte strings: both run every check here.
  const groups = new Set(Object.values(byVersion));
  if (groups.size > 1) {
    differing++;
    console.error(`\nDIFFERENT ANSWERS in ${label}: ${JSON.stringify(byVersion)}`);
  }
}
if (differing > 0) {
  process.exit(1);
}
console.log("\nEvery version gave the same answers.");
