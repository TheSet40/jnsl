# jnsl as WebAssembly

The Rust version of the list search ([rust/](../rust/README.md)) compiled for `wasm32-unknown-unknown`, with a
JavaScript wrapper that has the API of the JavaScript version ([js/src/search/index.ts](../js/src/search/index.ts))
and gives the same answers. No dependencies: no wasm-bindgen, no generated glue.

```
wasm/src/lib.rs      the C ABI over the module's memory (documented there)
wasm/test/           the wrapper's own tests
wasm/js/index.mjs    the wrapper: an ES module with JSDoc types
wasm/build.mjs       builds wasm/pkg/jnsl_search.wasm (not committed)
```

The module is 154 177 bytes (60 585 gzipped), of which about 35 000 are the tables of `spec/tables.json`. It is built
for speed (`opt-level = 3`): `docs/performance.md` compares the settings.

## Build

```sh
rustup target add wasm32-unknown-unknown   # once
node wasm/build.mjs
```

which is `cargo build --release --target wasm32-unknown-unknown --manifest-path wasm/Cargo.toml` and a copy of the
result to `wasm/pkg/jnsl_search.wasm`. The wrapper loads `../pkg/jnsl_search.wasm`, relative to itself.

## Usage

The wrapper instantiates the module with top-level await, so it is ready when the import is.

In Node (22.3 or later), which reads the module from its file:

```js
import { createMatcher, rankItems, matchHighlight, findMarks } from "./wasm/js/index.mjs";

const columns = [{ key: "name", name: "Namn" }, { key: "prio", name: "Prioritet" }];
const matches = createMatcher("dhl & prio:8", columns);       // a predicate over a row's values, in the columns' order
rows.filter((row) => matches([row.name, row.prio]));
rankItems(items, "dhl", columns);                             // best first, with the matched column and a similarity
rankItems(items, "dhl", columns, { looseWeight: 1 });         // a match through an optional accent ranks in full
findMarks(text, matchHighlight("dhl*oslo", columns, "name")); // what to mark in a column's text: string indexes
```

In a browser the same import fetches the module, from `new URL("../pkg/jnsl_search.wasm", import.meta.url)`: bundlers
that understand that pattern (Vite, webpack 5, Parcel) copy the file and rewrite the URL;
without a bundler, serve `wasm/js/` and `wasm/pkg/` next to each other. The page needs top-level await (every
current browser; in a bundler a build target of ES2022).

```html
<script type="module">
  import { createMatcher } from "./wasm/js/index.mjs";
  console.log(createMatcher("goteborg")(["Göteborg"]));
</script>
```

### Memory

`compile`, `compileLiteral`, `highlight`, `matchHighlight` and `literalHighlight` return objects that hold memory of
the module. It is freed when the object is garbage collected (a `FinalizationRegistry`); call `free()` to free it at
once, after which the object throws when used. `withTypos` gives one too, and so do `forRows` (when it is not the query it
was given) and `searchList` (its `query`). `createMatcher`, `searchItems`, `searchItemsWithScoring` and `rankItems` need
no care: the last three free what they compile before they return, and a matcher's query goes with the matcher.

```js
const query = compile("dhl", columns);
try {
  rows.filter((row) => matches(query, row));
} finally {
  query.free();
}
```

Every call writes its strings into the module's memory as UTF-8 and turns the byte positions that come back into
string indexes, also for strings with a surrogate that has no pair (which is searched as U+FFFD, as in the
JavaScript version). The memory grows to fit the largest text it has been given and stays that size.

### Speed

What a search in the module costs most is getting a row there: every value is encoded as UTF-8 and copied into the
module's memory. So the wrapper asks the module once per query which values it can tell from missing ones (a value
must contain one of a few ASCII texts, such as `dhl` for `dhl*oslo`), tests that on the strings themselves, and hands
over only the values that pass; a row without any is answered without a call. The answers are the same.
`node tests/bench.mjs wasm js` compares it with the JavaScript version.

### Differences from the JavaScript version

- A compiled query and a highlight are opaque: of the JavaScript version's fields a query has only `blank`,
  `columnKeys` and `findsTypos` (its other fields are the wrapper's own).
- `matches`, `score`, `rank`, `forRows` and `explain` take values that are strings, null or undefined; the JavaScript
  version takes any.
- Importing is asynchronous (top-level await), and the module file has to be reachable.

## Test

```sh
node wasm/build.mjs
node js/test/runner.mjs tests/compiled/cases.txt wasm/js/index.mjs > answers.txt   # the shared suite
node tests/compare.mjs answers.txt b                                              # "b": checks of bytes that are not UTF-8 are skipped
JNSL_SEARCH_MODULE=wasm/js/index.mjs node --test js/test/api.test.mjs              # the JavaScript API's own tests
node --test wasm/test/wrapper.test.mjs                                            # what only the wrapper has: memory, long texts
```
