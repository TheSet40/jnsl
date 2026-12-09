# Search 3.0: terms that mark without filtering

⚠️ Intermediate: one syntax rule in the spec and the reference, ported to four cores, held by the shared suite. The
same shape as 2.1. It changes the answer for queries that start a term with `~`, so it is a major version.

## Why

A list view (control-logex's `MasterDetailView`) should let the **user** decide, in the query, whether a search
filters the list or only marks where the text is. Filtering stays the default. control-logex already filters
(`createMatcher`), sorts and marks (`matchHighlight`) in separate steps, so the views need no code change when
`matches` keeps the rows a mark-only term would have removed.

## The rule

- **`~` at the start of a term** makes it **mark-only**: `prio:8 & ~oslo` keeps the prio 8 rows and marks oslo in
  them; `~oslo` keeps every row and marks oslo. Checked on the trimmed term source *before* the `-` / `@` rules, then
  the rest is trimmed and parsed as now (`~-dhl`, `~prio:8`, `~t < 5` all work). A run of `~` counts as one.
- **`~~` at the start of the query** (of its first term source) makes **every** term mark-only:
  `~~dhl & oslo | ups`. Chosen over a backtick: on Swedish, German and French keyboards a backtick is a dead key
  (press it, then space), it would be a second special character to learn, and it shows up in pasted code. `~~`
  follows `*` / `**` (doubling widens the meaning).
- **`\~`** is a literal `~` everywhere (it joins the escape set `^ $ * % & !`). A `\~` at the start of a term is
  not the column-only `\`.
- **Matching:** a mark-only term is left out when deciding whether a row matches. A part whose terms are all
  mark-only matches every row. So `dhl | ~ups` keeps every row ("either": the second part keeps everything).
- **Ranking:** a mark-only term that matches scores as now. One that does not match scores **0** in column 0, so it
  never removes a row and ranks it last. The part's score is still its weakest term, so sorting by similarity puts the
  rows the mark-only terms found first ("matching rows first", without a separate API). No columns: no score, as for
  a negated term. "A row that has a score also matches" still holds.
- **Marks:** unchanged. Mark-only terms are marked like any other.
- **Edge cases:** `~` alone is a term with nothing left (no term), so the query has no terms and keeps every row,
  instead of finding a literal `~` (case 05-escapes changes to `\~`). `~!oslo` marks nothing and filters nothing.
  `compileLiteral` and `literalHighlight` have no syntax and do not change.
- **Cost:** `matches` skips mark-only terms (cheaper). `score` evaluates them as before. Parsing gains one unit check
  per term.

## Steps

- [x] 1. Spec (`spec/search.md` sections 1, 3, 4, 8) and reference (`js/src/search/core.ts`): `markOnly` on `Term`,
  the query-wide `~~`, `\~` escape, `matches` and `score` as above. The doc comment in `js/src/search/index.ts`.
  - Validation: `npm run typecheck`; `node tests/run-all.mjs js` fails only on the `~` case in 05-escapes.
- [x] 2. Cases: new `tests/cases/15-mark-only.json` with **hand-written** expectations (matches, scores, marks):
  `~x`, `a & ~b`, `a | ~b`, `~~a & b`, `~~a | b`, `~-x`, `~prio:8`, `~t < 5`, `~!x`, `~`, `\~x`, `a\~b`, `-~x`,
  a mark-only term that matches nothing (score 0, still kept), no columns. 05-escapes: `~` keeps every row; `\~`
  finds row 69. `node tools/build-cases.mjs`.
  - Validation: `node tests/run-all.mjs js` passes; the new expectations read through, not only recorded.
- [x] 3. Port to PHP, C (C++ wraps it), Rust (WebAssembly is it), Go, function by function from the reference.
  - Validation: `node tests/run-all.mjs` passes for every version; `node tests/every-letter.mjs` passes.
- [x] 4. Go module path `github.com/TheSet40/jnsl/go/v3`: `go/go.mod`, imports in `go/cmd/runner`, `go/search` tests,
  `go/README.md`, `README.md`, `ARCHITECTURE.md`.
  - Validation: `go build ./... && go test ./...` in `go/`; the Go runner in the suite.
- [x] 5. Docs: syntax tables in `README.md` and `spec/search.md`, ARCHITECTURE section 3, a "Marking without
  filtering" note in `js/README.md` (and the other READMEs where they list the syntax), CHANGELOG 3.0.0 naming the
  changed answers (`~` at a term's start, `\~`). Versions in `package.json`, `composer.json`, `Cargo.toml` files.
  - Validation: `node tests/run-all.mjs` once more; `node tests/bench.mjs` shows no slowdown (no new figures unless
    they move).
- [x] 6. Commit. Tags `v3.0.0` / `go/v3.0.0` and the push only when asked.
  - Validation: clean working tree; suite green.

## Not in this change

- control-logex: adopting jnsl 3 replaces its `helpers/SearchUtils`. Sorting the found rows first there would be a
  change to its `sortItems` (sort by `score` when the query has mark-only terms); not planned, since it is unlikely.
