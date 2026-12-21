# Separators option and syntax tips

Complexity: 🔴 Complex -- a spec change ported to five independent cores, so broken into the sub-plans below.

## Separators (option `separators: literal | ignore`)

Design: with `ignore`, the loose form of a pattern gets one element KIND_SEPARATORS (any run of whitespace, `_`, `-`)
between every two written characters, and a written run of separators is one such element. Values, offsets, marks and
ranking are untouched (one `before` check in the similarity). JS/PHP drop their regex fast paths for such a pattern.
Spec: section 5 step 4 and section 14. Reference: `js/src/search/core.ts`. Cases: `tests/cases/18-separators.json`.

- [x] 1. Spec section 14, JS reference, cases 18, `S` line in the compiled cases and the JS runner
- [ ] 2. C core + runner + header docs
- [ ] 3. Rust core + runner
- [ ] 4. Go core + runner
- [ ] 5. PHP core + runner
- [ ] 6. C++ wrapper option, WebAssembly wrapper option, READMEs, CHANGELOG, fuzz groups with the option
- [ ] 7. Whole suite green: `node tests/run-all.mjs`, `every-letter`, `fast-paths`

## Syntax tips (`spec/syntax.json`)

- [ ] 8. `spec/syntax.json` (id, example, meaning, a demonstration that is checked), generated into every language
- [ ] 9. Public API in each language; README table generated from it; a test that every example does what it says
