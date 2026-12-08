// Builds the WebAssembly module: node wasm/build.mjs
// Needs cargo on PATH and the target: rustup target add wasm32-unknown-unknown
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const target = "wasm32-unknown-unknown";

const build = spawnSync("cargo", ["build", "--release", "--target", target, "--manifest-path", path("Cargo.toml"), "--target-dir", path("target")], { stdio: "inherit" });
if (build.error || build.status !== 0) {
  console.error(build.error?.message ?? `cargo build failed (${build.status}).`);
  process.exit(1);
}

mkdirSync(path("pkg"), { recursive: true });
copyFileSync(path(`target/${target}/release/jnsl_wasm.wasm`), path("pkg/jnsl_search.wasm"));
console.log(`wasm/pkg/jnsl_search.wasm: ${statSync(path("pkg/jnsl_search.wasm")).size} bytes`);
