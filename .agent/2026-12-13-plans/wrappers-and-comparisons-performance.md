# Performance: the wrappers, and comparisons in JavaScript

⚠️ Intermediate: several independent changes, each measured on its own and kept only if it is faster. No answer
changes.

## Why

The bench on 2026-12-13 (best of 5, ms beyond the baseline):

| Workload | js | php | c | cpp | rust | go | wasm |
|---|---:|---:|---:|---:|---:|---:|---:|
| 1-filter-words | 110 | 1387 | 114 | 209 | 110 | 118 | 252 |
| 2-filter-syntax | 141 | 1656 | 146 | 236 | 145 | 151 | 332 |
| 3-filter-compare | 99 | 934 | 21 | 67 | 36 | 37 | 109 |
| 4-rank | 213 | 2440 | 156 | 237 | 155 | 157 | 369 |
| 5-mark | 46 | 306 | 33 | 31 | 52 | 28 | 82 |

C++ is the C core behind a header and WebAssembly the Rust core behind a JavaScript wrapper, yet each costs up to
twice its core: that is the wrappers (or their runners). JavaScript's comparisons cost 3–5× the compiled versions'.

## Steps

- [x] 1. C++: a row's values converted without allocating (`detail::toValues` built a `std::vector` per row, with no
  reserve): on the stack up to a fixed count, a vector beyond it.
  - Validation: `node tests/run-all.mjs cpp`; `node tests/bench.mjs c cpp`: cpp's workloads 1–4 closer to c's.
- [x] 2. WebAssembly: profile what the wrapper costs per row (copying values into the module's memory, UTF-8
  encoding, calls) and remove what is not needed.
  - Nothing kept. The wrapper already hands over only values that have the needed text; what is left is copying
    them as UTF-8 (about 80 of workload 1's 252 ms) and the module itself. `opt-level = 3` instead of `"s"` was 8–18 %
    faster (workload 1: 258 → 232 ms) for a module 28 % larger (gzip 43.7 → 50.0 KB): not taken without asking.
    Handing UTF-16 over instead would change the module's input and its marks' positions: too large for this pass.
  - Validation: `node tests/run-all.mjs wasm`; `node tests/bench.mjs rust wasm`.
- [x] 3. JavaScript comparisons: a comparison reads only a value's code points (`text.raw`), but `decode` also makes
  the folded units and offsets; profile workload 3 and read what a comparison needs only.
  - Nothing kept. Code units as the raw units of an ASCII value (a prototype) took workload 3 from 273 to 261 ms
    with its baseline: about 12 %, the rest is spread over the comparison and the row. Not worth a second way of
    reading units in JavaScript only.
  - Validation: `node tests/run-all.mjs js`, `tests/fast-paths.mjs`, `tests/every-letter.mjs js c`, `node tests/bench.mjs js`.
- [x] 4. PHP: profile workloads 1 and 4 and take what is cheap and safe; stop where it would mean restructuring the port.
  - Nothing kept. Stopped where it needs restructuring. Decoding and matching the values that pass the shortcuts is
    half of workload 1 (with them stubbed out: 1 508 → 842 ms, baseline 115); the other half is calls per row. The
    lever is JavaScript's: patterns as PCRE expressions (PCRE has its own JIT), on UTF-8 with byte positions, which
    is a port of the "JavaScript only" section: a plan of its own, for the user to decide.
    The opcache JIT could not be tried: this PHP build (Herd Lite) has none.
  - Validation: `node tests/run-all.mjs php`; `node tests/bench.mjs php`.
- [x] 5. Documents: `docs/performance.md` (figures, what made the difference), CHANGELOG (an unreleased entry: the
  version is set when it is released), ARCHITECTURE if a contract or caveat changes.
  - Validation: `node tests/run-all.mjs --available` passes.
