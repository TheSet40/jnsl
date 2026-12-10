// Every version of the library: how to build it, test it and run its runner. Used by run-all.mjs and bench.mjs.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const windows = process.platform === "win32";
const exe = windows ? ".exe" : "";

// Toolchains that installers do not always put on PATH.
const extraPaths = [
  join(homedir(), ".cargo/bin"),
  "C:/Program Files/Go/bin",
  "/usr/local/go/bin",
].filter((path) => existsSync(path));
// The CMake that comes with Visual Studio, newest first, ahead of PATH: a CMake older than the Visual Studio has no
// generator for it and falls back to NMake, which only works inside a developer prompt.
const visualStudioCmake = ["18", "2022"].flatMap((version) => ["Community", "Professional", "Enterprise", "BuildTools"].map((edition) =>
  `C:/Program Files/Microsoft Visual Studio/${version}/${edition}/Common7/IDE/CommonExtensions/Microsoft/CMake/CMake/bin`))
  .filter((path) => existsSync(path))
  .slice(0, 1);
const environment = { ...process.env, PATH: [...visualStudioCmake, process.env.PATH, ...extraPaths].join(delimiter) };

export function has(tool) {
  return spawnSync(tool, [tool === "go" ? "version" : "--version"], { env: environment, stdio: "ignore" }).status === 0;
}

/** Runs a command in the repository (or `cwd` below it); returns its output, or throws with what it printed. */
export function run(command, parameters, options = {}) {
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
 * Each version: the tools it needs, how to build it, its own tests, the command of its runner for a cases file, and
 * the kinds of strings its runner cannot take ("b": bytes that are not UTF-8, "u": UTF-16 that is not Unicode).
 */
export const versions = {
  js: {
    tools: [],
    test: () => run(process.execPath, ["--test", "js/test/api.test.mjs"]),
    runner: (cases) => [process.execPath, ["js/test/runner.mjs", cases]],
    skips: "b",
  },
  php: {
    tools: ["php"],
    test: () => {
      run("php", ["php/tests/api.php"]);
      run("php", ["php/tests/searchTerms.php"]);
    },
    runner: (cases) => ["php", ["php/tests/runner.php", cases]],
    skips: "u",
  },
  c: {
    tools: ["cmake"],
    build: () => cmakeBuild("c"),
    test: () => {
      run(built(`c/build/Release/jnsl_search_api_test${exe}`, `c/build/jnsl_search_api_test${exe}`), []);
      run(built(`c/build/Release/jnsl_search_allocation_test${exe}`, `c/build/jnsl_search_allocation_test${exe}`), []);
    },
    runner: (cases) => [built(`c/build/Release/jnsl_search_runner${exe}`, `c/build/jnsl_search_runner${exe}`), [cases]],
    skips: "u",
  },
  cpp: {
    tools: ["cmake"],
    build: () => cmakeBuild("cpp"),
    test: () => run(built(`cpp/build/Release/jnsl_search_cpp_api_test${exe}`, `cpp/build/jnsl_search_cpp_api_test${exe}`), []),
    runner: (cases) => [built(`cpp/build/Release/jnsl_search_cpp_runner${exe}`, `cpp/build/jnsl_search_cpp_runner${exe}`), [cases]],
    skips: "u",
  },
  rust: {
    tools: ["cargo"],
    build: () => run("cargo", ["build", "--release", "--quiet", "--manifest-path", "rust/Cargo.toml", "--example", "runner"]),
    test: () => run("cargo", ["test", "--quiet", "--manifest-path", "rust/Cargo.toml"]),
    runner: (cases) => [built(`rust/target/release/examples/runner${exe}`), [cases]],
    skips: "u",
  },
  go: {
    tools: ["go"],
    build: () => run("go", ["build", "-o", `build/runner${exe}`, "./cmd/runner"], { cwd: "go" }),
    test: () => run("go", ["test", "./..."], { cwd: "go" }),
    runner: (cases) => [built(`go/build/runner${exe}`), [cases]],
    skips: "u",
  },
  wasm: {
    tools: ["cargo"],
    build: () => run(process.execPath, ["wasm/build.mjs"]),
    test: () => {
      run(process.execPath, ["--test", "js/test/api.test.mjs"], { env: { JNSL_SEARCH_MODULE: join(root, "wasm/js/index.mjs") } });
      run(process.execPath, ["--test", "wasm/test/wrapper.test.mjs"]);
    },
    runner: (cases) => [process.execPath, ["js/test/runner.mjs", cases, join(root, "wasm/js/index.mjs")]],
    skips: "b",
  },
};
