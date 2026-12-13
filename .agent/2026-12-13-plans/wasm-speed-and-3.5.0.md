# WebAssembly built for speed, and release 3.5.0

The user chose speed over bundle size for the WebAssembly module, "while still trying to keep the bundle size small",
and asked for the C++ change (af322d6) to be pushed as a new version. Both go into 3.5.0 (a minor version: faster
paths are features).

## Steps

- [x] 1. ✅ Measure the build settings: `opt-level` `"s"` (now), `2`, `3`, and `"s"` for the module with `3` for the
  `jnsl` crate only. Keep the fastest unless another is about as fast and clearly smaller.
  - Validation: `node tests/bench.mjs --runs=5 wasm` per setting; size and gzip size of `wasm/pkg/jnsl_search.wasm`.
- [x] 2. ✅ Keep the chosen setting in `wasm/Cargo.toml`, rebuild the module, record the figures in
  `docs/performance.md`, the CHANGELOG's "Unreleased" and ARCHITECTURE.md if it names the setting.
  - Validation: `node tests/run-all.mjs --available`; `node tests/every-letter.mjs js wasm`.
- [x] 3. ✅ Release 3.5.0: version commit, tags `v3.5.0` and `go/v3.5.0`, push, GitHub release with the npm tarball.
  - Validation: `git fetch --all --prune` before; after, the remote tags point at the version commit and the release's
    tarball has that commit's files.
