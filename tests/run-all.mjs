// Every version of the library against the shared suite: node tests/run-all.mjs [--available] [version…]
//
// Checks that the generated files are current, then for each version (js php c cpp rust go wasm; all by default)
// builds it, runs its own tests and its runner, and compares the runner's answers with tests/compiled/expected.txt.
// Exits 1 when a version fails, or cannot be built because its toolchain is missing; --available skips those instead.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cases = join(root, "tests/compiled/cases.txt");
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";
const arguments_ = process.argv.slice(2);
const onlyAvailable = arguments_.includes("--available");
const wanted = arguments_.filter((argument) => !argument.startsWith("--"));

// Toolchains that installers do not always put on PATH.
const extraPaths = [
  join(homedir(), ".cargo/bin"),
  "C:/Program Files/Go/bin",
  "/usr/local/go/bin",
  ...["18", "2022"].flatMap((version) => ["Community", "Professional", "Enterprise", "BuildTools"].map((edition) =>
    `C:/Program Files/Microsoft Visual Studio/${version}/${edition}/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin`)),
].filter((path) => existsSync(path));
const environment = { ...process.env, PATH: [process.env.PATH, ...extraPaths].join(delimiter) };

function has(tool) {
  return spawnSync(tool, [tool === "go" ? "version" : "--version"], { env: environment, stdio: "ignore" }).status === 0;
}

/** Runs a command in the repository (or `cwd` below it); returns its output, or throws with what it printed. */
function run(command, parameters, options = {}) {
  const result = spawnSync(command, parameters, {
    cwd: join(root, options.cwd ?? "."),
    env: { ...environment, ...(options.env ?? {}) },
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    shell: false,
  });
  if (result.error || result.status !== 0) {
    throw new Error(`${command} ${parameters.join(" ")}\n${result.error?.message ?? ""}${result.stdout?.slice(-2000) ?? ""}${result.stderr?.slice(-2000) ?? ""}`);
  }
  return result.stdout;
}

/** The first of the paths that exists: build systems put their executables in different places. */
function built(...paths) {
  const found = paths.map((path) => join(root, path)).find((path) => existsSync(path));
  if (!found) {
    throw new Error(`Not built: ${paths.join(" or ")}`);
  }
  return found;
}

const cmakeBuild = (directory) => {
  run("cmake", ["-S", directory, "-B", `${directory}/build`, "-DCMAKE_BUILD_TYPE=Release"]);
  run("cmake", ["--build", `${directory}/build`, "--config", "Release"]);
};

/**
 * Each version: the tools it needs, how to build it, its own tests, its runner, and the kinds of strings its
 * runner cannot take ("b": bytes that are not UTF-8, "u": UTF-16 that is not Unicode).
 */
const versions = {
  js: {
    tools: [],
    test: () => run(process.execPath, ["--test", "js/test/api.test.mjs"]),
    runner: () => run(process.execPath, ["js/test/runner.mjs", cases]),
    skips: "b",
  },
  php: {
    tools: ["php"],
    test: () => {
      run("php", ["php/tests/api.php"]);
      run("php", ["php/tests/searchTerms.php"]);
    },
    runner: () => run("php", ["php/tests/runner.php", cases]),
    skips: "u",
  },
  c: {
    tools: ["cmake"],
    build: () => cmakeBuild("c"),
    test: () => {
      run(built(`c/build/Release/jnsl_search_api_test${exe}`, `c/build/jnsl_search_api_test${exe}`), []);
      run(built(`c/build/Release/jnsl_search_allocation_test${exe}`, `c/build/jnsl_search_allocation_test${exe}`), []);
    },
    runner: () => run(built(`c/build/Release/jnsl_search_runner${exe}`, `c/build/jnsl_search_runner${exe}`), [cases]),
    skips: "u",
  },
  cpp: {
    tools: ["cmake"],
    build: () => cmakeBuild("cpp"),
    test: () => run(built(`cpp/build/Release/jnsl_search_cpp_api_test${exe}`, `cpp/build/jnsl_search_cpp_api_test${exe}`), []),
    runner: () => run(built(`cpp/build/Release/jnsl_search_cpp_runner${exe}`, `cpp/build/jnsl_search_cpp_runner${exe}`), [cases]),
    skips: "u",
  },
  rust: {
    tools: ["cargo"],
    build: () => run("cargo", ["build", "--release", "--quiet", "--manifest-path", "rust/Cargo.toml", "--example", "runner"]),
    test: () => run("cargo", ["test", "--quiet", "--manifest-path", "rust/Cargo.toml"]),
    runner: () => run("cargo", ["run", "--release", "--quiet", "--manifest-path", "rust/Cargo.toml", "--example", "runner", "--", cases]),
    skips: "u",
  },
  go: {
    tools: ["go"],
    test: () => run("go", ["test", "./..."], { cwd: "go" }),
    runner: () => run("go", ["run", "./cmd/runner", cases], { cwd: "go" }),
    skips: "u",
  },
  wasm: {
    tools: ["cargo"],
    build: () => run(process.execPath, ["wasm/build.mjs"]),
    test: () => {
      run(process.execPath, ["--test", "js/test/api.test.mjs"], { env: { JNSL_SEARCH_MODULE: join(root, "wasm/js/index.mjs") } });
      run(process.execPath, ["--test", "wasm/test/wrapper.test.mjs"]);
    },
    runner: () => run(process.execPath, ["js/test/runner.mjs", cases, join(root, "wasm/js/index.mjs")]),
    skips: "b",
  },
};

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
    writeFileSync(path, version.runner());
    const result = run(process.execPath, ["tests/compare.mjs", path, version.skips]).trim();
    return `${result} (${((Date.now() - started) / 1000).toFixed(1)} s)`;
  });
}

if (failed > 0) {
  console.error(`\n${failed} step${failed === 1 ? "" : "s"} failed.`);
  process.exit(1);
}
console.log("\nEvery version gives the expected answers.");
