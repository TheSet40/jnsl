/**
 * The list search as WebAssembly: the Rust version of jnsl behind the API of the JavaScript version
 * (js/src/search/index.ts), with the same answers. Accents, case and spacing are optional.
 *
 * - `a|b` either, `a&b` or `a&&b` both (each in any column); `&` binds tighter.
 * - `*` and `%` stand for any text, as little as possible; doubled (`**`), as much as possible. Every other character is literal.
 * - `^` / `$` anywhere in a term: the value starts / ends with it.
 * - `size:8` searches the column named "size" (key or header; without one, the only column beginning with it), and still
 *   the text "size:8" everywhere. `\size:8` searches the column alone. A column term reaches `namedOnly` columns too.
 * - `*!` excludes what follows it: `cocoa*!sugar` is `cocoa` without `sugar` anywhere after it. A term that starts
 *   with it is about the whole row: `*!test` (or `size:*!8`) finds the rows where no searched column matches.
 *   There a lone `!` is enough: `!test`, `size:!8`.
 * - `t < 2026-12-05` (or `t: < 2026-12-05`; also `<=`, `>`, `>=`, and `=<` / `=>`) compares the column named "t": a date at
 *   its precision, a version part by part, a number by value, else alphabetically. An empty value is before everything.
 * - `~` before a term marks it without filtering: `size:8 & ~mint` keeps the size 8 rows and marks mint in them, `~mint`
 *   keeps every row. A query that begins with `~~` marks with every term. A term that only marks and finds nothing
 *   ranks 0, so sorting by similarity puts the rows it found first.
 * - `\^ \$ \* \% \& \! \~` are the characters themselves.
 *
 * A list where nothing matches is searched again for what is written almost as the query ("avocdao" finds Avocado);
 * `options.typos` makes that always or never so.
 *
 * spec/search.md has the details.
 *
 * A compiled query and a highlight hold memory of the WebAssembly module. It is freed when they are garbage
 * collected; `free()` frees it at once.
 */

/**
 * @typedef {object} SearchColumn
 * @property {string} key
 * @property {string | null} [name] The header shown to the user, which a column term (`name:`) can use as well as the key.
 * @property {boolean} [namedOnly] Searched only by a term that names it, e.g. a hidden column.
 */

/**
 * @typedef {SearchColumn & { weight?: number }} Column
 * `weight` multiplies the similarity of a match in this column (default 1); lower it to rank the column's matches after others.
 */

/**
 * @template T
 * @typedef {Column & { key: keyof T & string }} SearchColumnConfig
 */

/**
 * @template T
 * @typedef {{ item: T, matchedColumn: keyof T & string, similarity: number }} ScoredSearchResult
 */

/**
 * @typedef {object} Score
 * @property {number} column The index of the column that matched.
 * @property {number} similarity
 */

/**
 * @typedef {Score & { row: number }} Ranked A row's score, with the index of the row in the rows given.
 */

/**
 * @typedef {object} Mark
 * @property {number} start In the string's own positions (UTF-16).
 * @property {number} end
 * @property {boolean} wildcard Covered by a wildcard, rather than written in the query.
 */

/**
 * @typedef {object} Options How a query searches and ranks.
 * @property {Typos} [typos] When typos are found: `fallback` (when not given), `always` or `off`.
 * @property {Separators} [separators] What separators (whitespace, `_`, `-`) are: `literal` (when not given) or `ignore`.
 * @property {number} [looseWeight] Multiplies the similarity of a match that is not direct: found only through an
 * optional accent, optional spacing or another alternative of what was written. 0.9 when not given; 1 ranks such
 * matches as direct ones.
 */

/** @typedef {"literal" | "ignore"} Separators What a query does with the separators of a value and of what was written. */

/** @typedef {"fallback" | "always" | "off"} Typos When a search also finds values that are written almost as the query. */

/**
 * @typedef {object} TermDescription A term of a query, as the search understood it.
 * @property {number} part Which "|" part it is in, counted without the parts that ask for nothing.
 * @property {number} start Where the term is in the query string.
 * @property {number} end
 * @property {"filter" | "exclude" | "mark"} kind Whether rows need it, must not have it, or are only marked and ranked by it.
 * @property {number[]} columns The indexes of every column it searches.
 * @property {number[]} namedColumns Those of them the term names ("size:8"); empty when it names none.
 * @property {boolean} unknownColumn It is written with a name before ":" or a comparison that no column has (or several
 * begin with), so it is searched as text.
 * @property {number} typos How many typos a match may have with this query; 0 for none.
 */

/**
 * @typedef {object} Hit A column of a row that a term matches.
 * @property {number} term The term's index in describe()'s list.
 * @property {number} column The column's index.
 * @property {"direct" | "loose" | "typo"} match As written, whatever the case; by an optional accent or spacing; or with typos.
 * @property {number} typos How many typos: 0 unless `match` is "typo".
 */

/**
 * @template T
 * @typedef {object} ListSearch
 * @property {ScoredSearchResult<T>[]} results As searchItemsWithScoring gives them: in the items' order.
 * @property {Query} query The query that found them: give it to highlight() and explain(), so they agree with the results.
 * @property {boolean} onlyTypos Nothing matched as written: the results are written almost as the query. False when there are none.
 */

/** @typedef {Mark} SearchMark */
/** @typedef {Highlight} SearchHighlight What a search marks in a text: pass it to findMarks. */
/** @typedef {(values: readonly unknown[]) => boolean} ValuesMatcher */
/** @typedef {"contains" | "equals" | "notEquals" | "startsWith" | "endsWith"} LiteralSearchType The types plain text can be searched by. */

const moduleUrl = new URL("../pkg/jnsl_search.wasm", import.meta.url);

/**
 * The module's bytes: read from its file where Node's modules are at hand, fetched elsewhere.
 * @returns {Promise<BufferSource>}
 */
async function moduleBytes() {
  const fileSystem = /** @type {any} */ (globalThis).process?.getBuiltinModule?.("node:fs");
  if (fileSystem && moduleUrl.protocol === "file:") {
    return fileSystem.readFileSync(moduleUrl);
  }
  const response = await fetch(moduleUrl);
  if (!response.ok) {
    throw new Error(`Could not load ${moduleUrl}: ${response.status}`);
  }
  return response.arrayBuffer();
}

const { instance } = await WebAssembly.instantiate(await moduleBytes());
const wasm = /** @type {any} */ (instance.exports);

// ---------------------------------------------------------------------------------------------------------------------
// The module's memory: what a call takes is written to one buffer, the input, which grows as needed.

const encoder = new TextEncoder();
const LOOSE_WEIGHT = 0.9;
/** The most characters of a required text that a value is looked through for. */
const MOST_REQUIRED = 32;
/** The longest text that is written to the module's memory character by character when it is ASCII. */
const MOST_WRITTEN_HERE = 64;
/** The length that stands for a missing text. */
const MISSING = 0xffffffff;
/** The most bytes a UTF-16 unit becomes in UTF-8. */
const BYTES_PER_UNIT = 3;

let memoryBytes = new Uint8Array(wasm.memory.buffer);
let memoryView = new DataView(wasm.memory.buffer);
let inputCapacity = 4096;
let inputPointer = wasm.alloc(inputCapacity) >>> 0;
let inputLength = 0;
/** Where the module writes a similarity. */
const similarityPointer = wasm.alloc(8) >>> 0;

/**
 * The memory gets a new buffer when it grows, which any call that allocates can make it do. The old buffer is
 * detached then, and so empty; asking that is cheaper than asking the module for its buffer on every call.
 */
function refreshMemory() {
  if (memoryBytes.length === 0) {
    memoryBytes = new Uint8Array(wasm.memory.buffer);
    memoryView = new DataView(wasm.memory.buffer);
  }
}

/**
 * Starts a call's input, with room for `capacity` bytes.
 * @param {number} capacity
 */
function beginInput(capacity) {
  if (capacity > inputCapacity) {
    wasm.dealloc(inputPointer, inputCapacity);
    inputCapacity = Math.max(capacity, inputCapacity * 2);
    inputPointer = wasm.alloc(inputCapacity) >>> 0;
  }
  refreshMemory();
  inputLength = 0;
}

/**
 * The most bytes a text takes in the input, with its length.
 * @param {string | null | undefined} text
 */
function textCapacity(text) {
  return 4 + (text === null || text === undefined ? 0 : text.length * BYTES_PER_UNIT);
}

/** @param {number} value */
function writeUint32(value) {
  memoryView.setUint32(inputPointer + inputLength, value, true);
  inputLength += 4;
}

/** @param {number} value */
function writeFloat64(value) {
  memoryView.setFloat64(inputPointer + inputLength, value, true);
  inputLength += 8;
}

/**
 * Writes the string as UTF-8 (a surrogate without its pair as U+FFFD); returns its length in bytes.
 * @param {string} text
 */
function writeBytes(text) {
  const start = inputPointer + inputLength;
  const length = text.length;
  // A short text of ASCII, as most values are, is written faster here than by the encoder.
  let ascii = 0;
  if (length <= MOST_WRITTEN_HERE) {
    while (ascii < length) {
      const unit = text.charCodeAt(ascii);
      if (unit >= 0x80) {
        break;
      }
      memoryBytes[start + ascii] = unit;
      ascii++;
    }
    if (ascii === length) {
      inputLength += length;
      return length;
    }
  }
  const { written } = encoder.encodeInto(text, memoryBytes.subarray(start, inputPointer + inputCapacity));
  inputLength += written;
  return written;
}

/**
 * Writes a text, or a missing one, as the module reads it: its length in bytes and then its bytes.
 * @param {string | null | undefined} text
 */
function writeText(text) {
  if (text === null || text === undefined) {
    writeUint32(MISSING);
    return;
  }
  const lengthAt = inputPointer + inputLength;
  inputLength += 4;
  memoryView.setUint32(lengthAt, writeBytes(text), true);
}

/**
 * @param {string} query
 * @param {readonly Column[]} columns
 * @param {Options} [options]
 */
function writeQueryAndColumns(query, columns, options) {
  const typos = options?.typos ?? Typos.fallback;
  if (!Object.prototype.hasOwnProperty.call(Typos, typos)) {
    throw new RangeError(`Not a way to find typos: ${String(typos)}`);
  }
  const separators = options?.separators ?? Separators.literal;
  if (!Object.prototype.hasOwnProperty.call(Separators, separators)) {
    throw new RangeError(`Not a way to treat separators: ${String(separators)}`);
  }
  let capacity = textCapacity(query) + 4 + 8 + 4 + 4;
  for (const column of columns) {
    capacity += textCapacity(column.key) + textCapacity(column.name) + 4 + 8;
  }
  beginInput(capacity);
  writeText(query);
  writeUint32(columns.length);
  for (const column of columns) {
    writeText(column.key);
    writeText(column.name);
    writeUint32(column.namedOnly === true ? 1 : 0);
    writeFloat64(column.weight ?? 1);
  }
  writeFloat64(options?.looseWeight ?? LOOSE_WEIGHT);
  writeUint32(TYPOS_NUMBERS.indexOf(typos));
  writeUint32(separators === Separators.ignore ? 1 : 0);
}

/**
 * Whether each value of the row being written is handed to the module.
 * @type {boolean[]}
 */
const handed = [];

/**
 * Writes a row for the query: of its values only those the query can tell from a missing one, the others as
 * missing. Most values lack every text the query requires (Query.looksAt), which is found here, on the string:
 * encoding a value and copying it into the module's memory is what a search in the module costs most.
 * Returns false, with nothing written, when no value is handed over: the answer is that of a row without values.
 * @param {Query} query
 * @param {readonly (string | null | undefined)[]} values
 */
function writeRow(query, values) {
  // Asked of the module at the query's first row: a query that only marks texts never needs it.
  query.looksAt ??= takeRequired(wasm.query_required(query.pointer, query.columnKeys.length), query.columnKeys.length + 1);
  const looksAt = query.looksAt;
  const beyond = looksAt.length - 1;
  let capacity = 4;
  let some = false;
  for (let index = 0; index < values.length; index++) {
    const value = values[index];
    let hand = false;
    if (value !== null && value !== undefined) {
      const having = looksAt[index < beyond ? index : beyond];
      hand = having === null || (having !== undefined && having.test(value));
      if (hand) {
        some = true;
        capacity += value.length * BYTES_PER_UNIT;
      }
    }
    handed[index] = hand;
    capacity += 4;
  }
  if (!some) {
    return false;
  }
  beginInput(capacity);
  writeUint32(values.length);
  for (let index = 0; index < values.length; index++) {
    writeText(handed[index] ? values[index] : null);
  }
  return true;
}

/** Writes a row without values. */
function writeEmptyRow() {
  beginInput(4);
  writeUint32(0);
}

/**
 * Which values a query looks at, from what the module returned (query_required): per column, and last for the
 * values beyond the columns, an expression for the texts of which a value must have one (ASCII, in either case; each
 * letter itself or a character beyond ASCII, which may be the letter with an accent, and any combining marks), null when every value is looked at, undefined when none
 * is. Frees what the module returned.
 * @param {number} pointer
 * @param {number} count
 * @returns {(RegExp | null | undefined)[]}
 */
function takeRequired(pointer, count) {
  refreshMemory();
  const address = pointer >>> 0;
  const length = memoryView.getUint32(address, true);
  let at = address + 4;
  const looksAt = [];
  for (let index = 0; index < count; index++) {
    const texts = memoryView.getUint32(at, true);
    at += 4;
    if (texts === MISSING) {
      looksAt.push(null);
      continue;
    }
    const list = [];
    for (let text = 0; text < texts; text++) {
      const size = memoryView.getUint32(at, true);
      // ASCII: a byte is a character. The beginning of a long text is enough: a value without it lacks the text.
      const text = String.fromCharCode(...memoryBytes.subarray(at + 4, at + 4 + Math.min(size, MOST_REQUIRED)));
      list.push([...text].map((character) => /[a-z]/.test(character)
        ? `(?:${character}|[^\\x00-\\x7f\\u0300-\\u036f])[\\u0300-\\u036f]*`
        // Written so that it stands for itself in an expression.
        : `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`).join(""));
      at += 4 + size;
    }
    looksAt.push(list.length === 0 ? undefined : new RegExp(list.join("|"), "i"));
  }
  wasm.dealloc(address, 4 + length);
  return looksAt;
}

/**
 * The numbers of a list the module returned (their count, then each); frees the list.
 * @param {number} pointer
 */
function takeNumbers(pointer) {
  refreshMemory();
  const address = pointer >>> 0;
  const count = memoryView.getUint32(address, true);
  const numbers = [];
  for (let index = 0; index < count; index++) {
    numbers.push(memoryView.getUint32(address + 4 + index * 4, true));
  }
  wasm.dealloc(address, 4 + count * 4);
  return numbers;
}

/**
 * Turns positions in a string's UTF-8 bytes into positions in the string: the returned function takes byte
 * positions in ascending order, each between two code points. `byteLength` is the length of the string's bytes.
 * @param {string} text
 * @param {number} byteLength
 * @returns {(position: number) => number}
 */
function stringPositions(text, byteLength) {
  if (byteLength === text.length) {
    // Only ASCII: a byte is a UTF-16 unit.
    return (position) => position;
  }
  let index = 0;
  let bytes = 0;
  return (position) => {
    while (bytes < position) {
      const unit = text.charCodeAt(index);
      index++;
      if (unit < 0x80) {
        bytes += 1;
      } else if (unit < 0x800) {
        bytes += 2;
      } else if (unit >= 0xd800 && unit <= 0xdbff && text.charCodeAt(index) >= 0xdc00 && text.charCodeAt(index) <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        // The rest of the BMP, and a surrogate without its pair: it was written as U+FFFD.
        bytes += 3;
      }
    }
    return index;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Compiled queries and highlights: memory of the module, freed with the object.

/** @type {FinalizationRegistry<{ free: (pointer: number) => void, pointer: number }>} */
const registry = new FinalizationRegistry(({ free, pointer }) => free(pointer));

class Handle {
  #pointer;
  #free;

  /**
   * @param {number} pointer
   * @param {(pointer: number) => void} free The module's function that frees it.
   */
  constructor(pointer, free) {
    this.#pointer = pointer;
    this.#free = free;
    registry.register(this, { free, pointer }, this);
  }

  /** The address in the module's memory. */
  get pointer() {
    if (this.#pointer === 0) {
      throw new Error("This search object has been freed.");
    }
    return this.#pointer;
  }

  /** Frees the module's memory now, rather than when the object is garbage collected. The object cannot be used afterwards. */
  free() {
    if (this.#pointer !== 0) {
      registry.unregister(this);
      this.#free(this.#pointer);
      this.#pointer = 0;
    }
  }
}

/** A compiled query. */
class Query extends Handle {
  /**
   * @param {number} pointer
   * @param {string} text What it was compiled from.
   * @param {string[]} columnKeys
   * @param {boolean} findsTypos
   */
  constructor(pointer, text, columnKeys, findsTypos) {
    super(pointer, wasm.query_free);
    /** @readonly @type {string} */
    this.text = text;
    /** @readonly @type {string[]} */
    this.columnKeys = columnKeys;
    /** Whether the query finds typos now: compiled with `always`, or made by withTypos. @readonly @type {boolean} */
    this.findsTypos = findsTypos;
    /** Nothing but whitespace and "|". @readonly @type {boolean} */
    this.blank = wasm.query_is_blank(pointer) !== 0;
    /**
     * Per column, and last for the values beyond the columns: what a value must have for the query to tell it from
     * a missing one; null when it looks at every value, undefined when at none. Undefined until a row is searched.
     * @type {(RegExp | null | undefined)[] | undefined}
     */
    this.looksAt = undefined;
    /** Whether a row without values matches, once that has been asked. @type {boolean | undefined} */
    this.matchesNothing = undefined;
    /** The score of a row without values, once that has been asked. @type {Score | null | undefined} */
    this.scoreOfNothing = undefined;
  }
}

/** What a search marks in a text. */
class Highlight extends Handle {
  /** @param {number} pointer */
  constructor(pointer) {
    super(pointer, wasm.highlight_free);
  }
}

/**
 * A highlight of the module, or null for none (a null pointer).
 * @param {number} pointer
 */
function highlightOrNull(pointer) {
  return pointer === 0 ? null : new Highlight(pointer);
}

// ---------------------------------------------------------------------------------------------------------------------
// The core: compile a query once, then test and rank rows and mark texts with it.

export const SearchType = Object.freeze({
  contains: "contains",
  equals: "equals",
  notEquals: "notEquals",
  startsWith: "startsWith",
  endsWith: "endsWith",
  regex: "regex",
});

/** When a search also finds values that are written almost as the query. */
export const Typos = Object.freeze({
  /** When no row of a list matches. A search of one row (matches, score) finds no typos. */
  fallback: "fallback",
  /** In every search; such matches rank below the others. */
  always: "always",
  /** Never. */
  off: "off",
});

/** In the order of the module's numbers for them. */
/** What a query does with the separators of a value and of what was written: whitespace, `_` and `-`. */
export const Separators = Object.freeze({
  /** As written: only whitespace is optional. */
  literal: "literal",
  /** Optional between any two written characters: "xwing" finds "X-wing" and "X_Wing". */
  ignore: "ignore",
});

export { syntaxGroups, syntaxTips } from "./syntax.mjs";

const TYPOS_NUMBERS = [Typos.fallback, Typos.always, Typos.off];

/**
 * @param {number} pointer
 * @param {string} query
 * @param {readonly Column[]} columns
 * @param {Options} [options]
 */
function compiledQuery(pointer, query, columns, options) {
  return new Query(pointer, query, columns.map(({ key }) => key), options?.typos === Typos.always);
}

/** The types plain text can be searched by, in the order of the module's numbers for them. */
const LITERAL_SEARCH_TYPES = [SearchType.contains, SearchType.equals, SearchType.notEquals, SearchType.startsWith, SearchType.endsWith];

/**
 * The query in the search syntax. `columns` describes a row's values in order.
 * @param {string} query
 * @param {readonly Column[]} columns
 * @param {Options} [options]
 * @returns {Query}
 */
export function compile(query, columns, options) {
  writeQueryAndColumns(query, columns, options);
  return compiledQuery(wasm.query_compile(inputPointer, inputLength), query, columns, options);
}

/**
 * The query as plain text: each "|" part is searched as it is written, by one search type (contains, equals,
 * notEquals, startsWith or endsWith) in the columns that are not `namedOnly`.
 * @param {string} query
 * @param {LiteralSearchType} searchType
 * @param {readonly Column[]} columns
 * @param {Options} [options]
 * @returns {Query}
 */
export function compileLiteral(query, searchType, columns, options) {
  if (/** @type {string} */ (searchType) === SearchType.regex || !Object.prototype.hasOwnProperty.call(SearchType, searchType)) {
    throw new RangeError(`Not a search type for plain text: ${String(searchType)}`);
  }
  writeQueryAndColumns(query, columns, options);
  return compiledQuery(wasm.query_compile_literal(inputPointer, inputLength, LITERAL_SEARCH_TYPES.indexOf(searchType)), query, columns, options);
}

/**
 * The query as it also finds typos; null when that would find nothing more: typos are off, the query finds them
 * already, or no term of it can have one. For a caller that searches a list itself: search with this when no row matched.
 * @param {Query} query
 * @returns {Query | null}
 */
export function withTypos(query) {
  const pointer = wasm.query_with_typos(query.pointer);
  return pointer === 0 ? null : new Query(pointer, query.text, query.columnKeys, true);
}

/**
 * The query to search these rows with: itself, or withTypos' when typos are the fallback and no row matches. Matches,
 * scores, marks and explanations of the rows with it agree; its `findsTypos` says which one it is.
 * @param {Query} query
 * @param {readonly (readonly (string | null | undefined)[])[]} rows
 * @returns {Query}
 */
export function forRows(query, rows) {
  const tolerant = withTypos(query);
  if (tolerant !== null && rows.some((values) => matches(query, values))) {
    tolerant.free();
    return query;
  }
  return tolerant ?? query;
}

const TERM_KINDS = /** @type {const} */ (["filter", "exclude", "mark"]);
const MATCH_KINDS = /** @type {const} */ (["direct", "loose", "typo"]);

/**
 * The query's terms, in order; one that asks for nothing (yet), as "size:", is left out.
 * @param {Query} query
 * @returns {TermDescription[]}
 */
export function describe(query) {
  const numbers = takeNumbers(wasm.query_describe(query.pointer));
  const position = stringPositions(query.text, encoder.encode(query.text).length);
  const described = [];
  let at = 0;
  const list = () => {
    const count = numbers[at];
    at += 1 + count;
    return numbers.slice(at - count, at);
  };
  while (at < numbers.length) {
    const [part, start, end, kind, unknownColumn, typos] = numbers.slice(at, at + 6);
    at += 6;
    const columns = list();
    const namedColumns = list();
    described.push({ part, start: position(start), end: position(end), kind: TERM_KINDS[kind], columns, namedColumns, unknownColumn: unknownColumn !== 0, typos });
  }
  return described;
}

/**
 * Every column of the row that a term matches, by term and then by column; also for a row that does not match, and
 * for the terms of a "|" part that does not. An excluded term has no hits. To explain the rows of a list that typos
 * may have been needed for, give the query of forRows.
 * @param {Query} query
 * @param {readonly (string | null | undefined)[]} values
 * @returns {Hit[]}
 */
export function explain(query, values) {
  const pointer = query.pointer;
  if (!writeRow(query, values)) {
    writeEmptyRow();
  }
  const numbers = takeNumbers(wasm.query_explain(pointer, inputPointer, inputLength));
  const hits = [];
  for (let index = 0; index < numbers.length; index += 4) {
    hits.push({ term: numbers[index], column: numbers[index + 1], match: MATCH_KINDS[numbers[index + 2]], typos: numbers[index + 3] });
  }
  return hits;
}

/**
 * Whether a row matches: any "|" part whose terms all match. Values are tested one by one, so a term never spans two
 * values. A query without terms matches everything.
 * @param {Query} query
 * @param {readonly (string | null | undefined)[]} values
 * @returns {boolean}
 */
export function matches(query, values) {
  const pointer = query.pointer;
  if (writeRow(query, values)) {
    return wasm.query_matches(pointer, inputPointer, inputLength) !== 0;
  }
  if (query.matchesNothing === undefined) {
    writeEmptyRow();
    query.matchesNothing = wasm.query_matches(pointer, inputPointer, inputLength) !== 0;
  }
  return query.matchesNothing;
}

/**
 * The score of the row that is written as the input.
 * @param {number} pointer The query's.
 * @returns {Score | null}
 */
function scoreOfInput(pointer) {
  const column = wasm.query_score(pointer, inputPointer, inputLength, similarityPointer);
  if (column < 0) {
    return null;
  }
  refreshMemory();
  return { column, similarity: memoryView.getFloat64(similarityPointer, true) };
}

/**
 * The row's match with its similarity: of the first matching column, the weakest of a part's "&" terms, the best
 * of the "|" parts. Only the values of the query's columns count. null when the row does not match; a blank
 * query ranks nothing, one without any terms (e.g. "^") everything, as a match of the first column.
 * @param {Query} query
 * @param {readonly (string | null | undefined)[]} values
 * @returns {Score | null}
 */
export function score(query, values) {
  const pointer = query.pointer;
  if (writeRow(query, values)) {
    return scoreOfInput(pointer);
  }
  if (query.scoreOfNothing === undefined) {
    writeEmptyRow();
    query.scoreOfNothing = scoreOfInput(pointer);
  }
  return query.scoreOfNothing === null ? null : { ...query.scoreOfNothing };
}

/**
 * The rows that match, best first: by similarity, highest first, rows of equal similarity in their given order. Each
 * comes with its index and its score, as score() gives it; a blank query ranks nothing. When no row matches and typos
 * are the fallback, the rows are searched again with typos (forRows gives the query that was used).
 * @param {Query} query
 * @param {readonly (readonly (string | null | undefined)[])[]} rows
 * @returns {Ranked[]}
 */
export function rank(query, rows) {
  /** @type {Ranked[]} */
  const ranked = [];
  for (let row = 0; row < rows.length; row++) {
    const scored = score(query, rows[row]);
    if (scored !== null) {
      ranked.push({ row, column: scored.column, similarity: scored.similarity });
    }
  }
  const tolerant = ranked.length === 0 ? withTypos(query) : null;
  if (tolerant !== null) {
    try {
      return rank(tolerant, rows);
    } finally {
      tolerant.free();
    }
  }
  ranked.sort((a, b) => b.similarity - a.similarity || a.row - b.row);
  return ranked;
}

/**
 * What the query marks in a text, or in the text of the column with this key; null when there is nothing to mark.
 * Excluded terms mark nothing; a term over every column needs two characters of text, a column term one.
 * @param {Query} query
 * @param {string | null} [columnKey]
 * @returns {Highlight | null}
 */
export function highlight(query, columnKey) {
  // The index of the first column with this key; -1, also for no key, is no column.
  const column = query.columnKeys.indexOf(/** @type {string} */ (columnKey));
  return highlightOrNull(wasm.query_highlight(query.pointer, column));
}

/**
 * Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them; null when there are none.
 * @param {string} query
 * @returns {Highlight | null}
 */
export function literalHighlight(query) {
  beginInput(query.length * BYTES_PER_UNIT);
  return highlightOrNull(wasm.highlight_literal(inputPointer, writeBytes(query)));
}

/**
 * The marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise every match of
 * the patterns, piece by piece, telling what a wildcard covered from the written text.
 * @param {Highlight} marked
 * @param {string} text
 * @returns {Mark[]}
 */
export function marks(marked, text) {
  const pointer = marked.pointer;
  beginInput(text.length * BYTES_PER_UNIT);
  const byteLength = writeBytes(text);
  const numbers = takeNumbers(wasm.highlight_marks(pointer, inputPointer, byteLength));
  const position = stringPositions(text, byteLength);
  const found = [];
  for (let index = 0; index < numbers.length; index += 3) {
    const start = position(numbers[index]);
    const end = position(numbers[index + 1]);
    found.push({ start, end, wildcard: numbers[index + 2] !== 0 });
  }
  return found;
}

/**
 * The query's "|" parts, trimmed, without empty ones.
 * @param {string} query
 * @returns {string[]}
 */
export function splitQuery(query) {
  beginInput(query.length * BYTES_PER_UNIT);
  const byteLength = writeBytes(query);
  const numbers = takeNumbers(wasm.split_query_parts(inputPointer, byteLength));
  const position = stringPositions(query, byteLength);
  const parts = [];
  for (let index = 0; index < numbers.length; index += 2) {
    const start = position(numbers[index]);
    parts.push(query.slice(start, position(numbers[index + 1])));
  }
  return parts;
}

/**
 * -1, 0 or 1 for a before, equal to or after b in the search's alphabetical order: numbers by value, letters by their base letter.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareText(a, b) {
  beginInput((a.length + b.length) * BYTES_PER_UNIT);
  const lengthA = writeBytes(a);
  const lengthB = writeBytes(b);
  return wasm.compare_texts(inputPointer, lengthA, inputPointer + lengthA, lengthB);
}

// ---------------------------------------------------------------------------------------------------------------------
// The search over values of any type and over items.

/**
 * A value as the text that is searched: null and undefined are missing; anything else is its String().
 * @param {unknown} value
 * @returns {string | null}
 */
export function toText(value) {
  return value === null || value === undefined ? null : String(value);
}

/** @param {readonly unknown[]} values */
function toTexts(values) {
  const texts = [];
  for (let index = 0; index < values.length; index++) {
    texts.push(toText(values[index]));
  }
  return texts;
}

/**
 * The query as a predicate over a row's values. Values are tested one by one, so a term never spans two values;
 * null and undefined match no text. An empty query matches everything. `columns` describes the values in order
 * and is only needed for column terms. The query is compiled here: create the matcher once per search, not per row.
 * It sees one row at a time, so it finds typos only with `options.typos` "always".
 * @param {string} query
 * @param {readonly SearchColumn[]} [columns]
 * @param {Options} [options]
 * @returns {ValuesMatcher}
 */
export function createMatcher(query, columns = [], options) {
  // The compiled query is freed when the matcher is garbage collected.
  const compiled = compile(query, columns, options);
  return (values) => matches(compiled, toTexts(values));
}

/**
 * The items matching the query, in their given order; every item for a blank query. `value` reads an item's value
 * for a column key. When no item matches, those that match with typos (`options.typos`).
 * @template T
 * @param {T[]} items
 * @param {string} query
 * @param {readonly SearchColumn[]} columns
 * @param {(item: T, key: string) => unknown} value
 * @param {Options} [options]
 * @returns {T[]}
 */
export function searchItems(items, query, columns, value, options) {
  const compiled = compile(query, columns, options);
  let tolerant = null;
  try {
    if (compiled.blank) {
      return items;
    }
    const matching = (/** @type {Query} */ used) => items.filter((item) => matches(used, columns.map(({ key }) => toText(value(item, key)))));
    const found = matching(compiled);
    tolerant = found.length === 0 ? withTypos(compiled) : null;
    return tolerant === null ? found : matching(tolerant);
  } finally {
    compiled.free();
    tolerant?.free();
  }
}

/**
 * Every item matching the query, with the similarity of the first matching column (the best "|" part's; the
 * weakest "&" term's). Results keep the order of `items`; sort by `similarity` to rank them. A blank query
 * matches nothing; one without any terms (e.g. "^") everything. When no item matches, those that match with typos
 * (`options.typos`); searchList also tells that.
 * @template {Record<string, unknown>} T
 * @param {readonly T[]} items
 * @param {string} query
 * @param {readonly SearchColumnConfig<T>[]} columns
 * @param {Options} [options]
 * @returns {ScoredSearchResult<T>[]}
 */
export function searchItemsWithScoring(items, query, columns, options) {
  const { results, query: used } = searchList(items, query, columns, options);
  used.free();
  return results;
}

/**
 * As searchItemsWithScoring, with the query that found the items and whether they were only found with typos.
 * @template {Record<string, unknown>} T
 * @param {readonly T[]} items
 * @param {string} query
 * @param {readonly SearchColumnConfig<T>[]} columns
 * @param {Options} [options]
 * @returns {ListSearch<T>}
 */
export function searchList(items, query, columns, options) {
  const compiled = compile(query, columns, options);
  const results = scoredItems(items, compiled, columns);
  const tolerant = results.length === 0 ? withTypos(compiled) : null;
  if (tolerant === null) {
    return { results, query: compiled, onlyTypos: false };
  }
  const almost = scoredItems(items, tolerant, columns);
  if (almost.length === 0) {
    tolerant.free();
    return { results, query: compiled, onlyTypos: false };
  }
  compiled.free();
  return { results: almost, query: tolerant, onlyTypos: true };
}

/**
 * @template {Record<string, unknown>} T
 * @param {readonly T[]} items
 * @param {Query} compiled
 * @param {readonly SearchColumnConfig<T>[]} columns
 * @returns {ScoredSearchResult<T>[]}
 */
function scoredItems(items, compiled, columns) {
  const results = [];
  for (const item of items) {
    const scored = score(compiled, columns.map(({ key }) => toText(item[key])));
    if (scored !== null) {
      results.push({ item, matchedColumn: columns[scored.column].key, similarity: scored.similarity });
    }
  }
  return results;
}

/**
 * As searchItemsWithScoring, best first: by similarity, highest first, items of equal similarity in their given order.
 * A blank query ranks nothing, so a list that shows every item while the search is empty should not rank then.
 * @template {Record<string, unknown>} T
 * @param {readonly T[]} items
 * @param {string} query
 * @param {readonly SearchColumnConfig<T>[]} columns
 * @param {Options} [options]
 * @returns {ScoredSearchResult<T>[]}
 */
export function rankItems(items, query, columns, options) {
  return searchItemsWithScoring(items, query, columns, options).sort((a, b) => b.similarity - a.similarity);
}

/**
 * Marks what the query matched in a text, or in the text of one of `columns`; null when nothing is to be marked. It
 * sees no list, so it marks typos only with `options.typos` "always"; for a list's results, see searchList.
 * @param {string} query
 * @param {readonly SearchColumn[]} [columns]
 * @param {string | null} [columnKey]
 * @param {Options} [options]
 * @returns {SearchHighlight | null}
 */
export function matchHighlight(query, columns = [], columnKey, options) {
  const compiled = compile(query, columns, options);
  try {
    return highlight(compiled, columnKey);
  } finally {
    compiled.free();
  }
}

/**
 * The marked pieces of a text, in order; positions are string indexes.
 * @param {string} text
 * @param {SearchHighlight} marked
 * @returns {SearchMark[]}
 */
export function findMarks(text, marked) {
  return marks(marked, text);
}
