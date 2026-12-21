/**
 * The search, as spec/search.md defines it. This file is the reference the other languages are ported from: it uses
 * no regular expressions, locale functions or other features that differ between languages, only arrays of code
 * points and the tables of spec/tables.json.
 */
import { ACCENTS, COLLATION, COMPOSE, EMPTY_TEXT, FOLD, LETTERS, PUNCTUATION, STRIP, WHITESPACE } from "./tables.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Text: a string as units (code points, a letter and its combining marks composed), each with its place in the string.

export interface Text {
  /** The units as written. */
  raw: number[];
  /** The units folded (case). */
  folded: number[];
  /** Where each unit starts in the string, in the string's own positions (UTF-16 here); one more entry for the end. */
  offsets: number[];
}

const REPLACEMENT = 0xfffd;
const FIRST_MARK = 0x300;
const LAST_MARK = 0x36f;

/** The second value of the sorted pairs' entry for `key`, or -1. */
function lookupPair(table: readonly number[], key: number): number {
  let low = 0;
  let high = table.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const found = table[middle * 2];
    if (found === key) {
      return table[middle * 2 + 1];
    }
    if (found < key) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return -1;
}

export function fold(codePoint: number): number {
  if (codePoint < 0x80) {
    return codePoint >= 0x41 && codePoint <= 0x5a ? codePoint + 0x20 : codePoint;
  }
  const folded = lookupPair(FOLD, codePoint);
  return folded < 0 ? codePoint : folded;
}

function isWhitespace(codePoint: number): boolean {
  // The table's ASCII entries, without looking them up: most units are ASCII.
  if (codePoint < 0x80) {
    return codePoint === 0x20 || (codePoint >= 0x09 && codePoint <= 0x0d);
  }
  for (let index = 0; index < WHITESPACE.length; index++) {
    if (WHITESPACE[index] === codePoint) {
      return true;
    }
  }
  return false;
}

/** What `base` and the combining `mark` compose to, or -1. */
function compose(base: number, mark: number): number {
  let low = 0;
  let high = COMPOSE.length / 3 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const foundBase = COMPOSE[middle * 3];
    const foundMark = COMPOSE[middle * 3 + 1];
    if (foundBase === base && foundMark === mark) {
      return COMPOSE[middle * 3 + 2];
    }
    if (foundBase < base || (foundBase === base && foundMark < mark)) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  return -1;
}

/**
 * A JavaScript string as units. A lone surrogate is U+FFFD. A combining mark (U+0300–U+036F) composes with the unit
 * before it when the two have a composed form, so "o" + U+0308 is the one unit "ö".
 */
export function decode(text: string): Text {
  const size = text.length;
  const raw: number[] = new Array(size);
  const folded: number[] = new Array(size);
  const offsets: number[] = new Array(size + 1);
  let count = 0;
  let index = 0;
  while (index < size) {
    const start = index;
    let codePoint = text.charCodeAt(index);
    index++;
    if (codePoint < 0x80) {
      // Most text: no surrogate, nothing to compose, and the fold is the other case.
      raw[count] = codePoint;
      folded[count] = codePoint >= 0x41 && codePoint <= 0x5a ? codePoint + 0x20 : codePoint;
      offsets[count] = start;
      count++;
      continue;
    }
    if (codePoint >= 0xd800 && codePoint <= 0xdbff && index < size) {
      const low = text.charCodeAt(index);
      if (low >= 0xdc00 && low <= 0xdfff) {
        codePoint = 0x10000 + ((codePoint - 0xd800) << 10) + (low - 0xdc00);
        index++;
      } else {
        codePoint = REPLACEMENT;
      }
    } else if (codePoint >= 0xd800 && codePoint <= 0xdfff) {
      codePoint = REPLACEMENT;
    }
    if (codePoint >= FIRST_MARK && codePoint <= LAST_MARK && count > 0) {
      const composed = compose(raw[count - 1], codePoint);
      if (composed >= 0) {
        raw[count - 1] = composed;
        folded[count - 1] = fold(composed);
        continue;
      }
    }
    raw[count] = codePoint;
    folded[count] = fold(codePoint);
    offsets[count] = start;
    count++;
  }
  offsets[count] = size;
  // Fewer units than positions (a pair of surrogates, a composed mark): the lists end where the units do.
  raw.length = count;
  folded.length = count;
  offsets.length = count + 1;
  return { raw, folded, offsets };
}

/** A separator: whitespace, "_" or "-". Where separators are ignored (Options.separators), a value's may be skipped and a query's are optional. */
function isSeparator(codePoint: number): boolean {
  return codePoint === 0x5f || codePoint === 0x2d || isWhitespace(codePoint);
}

/** [start, end) of the units without the whitespace around them. */
function trimmedRange(units: number[], start: number, end: number): [number, number] {
  while (start < end && isWhitespace(units[start])) {
    start++;
  }
  while (end > start && isWhitespace(units[end - 1])) {
    end--;
  }
  return [start, end];
}

function trimUnits(units: number[]): number[] {
  const [start, end] = trimmedRange(units, 0, units.length);
  return units.slice(start, end);
}

/** Nothing, only whitespace, or the dash lists show for a missing value. */
function isEmptyText(text: Text): boolean {
  const [start, end] = trimmedRange(text.raw, 0, text.raw.length);
  return start === end || (end - start === 1 && text.raw[start] === EMPTY_TEXT);
}

// ---------------------------------------------------------------------------------------------------------------------
// Patterns: what a term matches in one value.

const KIND_CHAR = 0;
const KIND_SPACES = 1;
const KIND_LAZY = 2;
const KIND_GREEDY = 3;
const KIND_NOT_AFTER = 4;
const KIND_START = 5;
const KIND_END = 6;
/** Like KIND_SPACES, but any run of separators: made only where separators are ignored. */
const KIND_SEPARATORS = 7;

/** In an alternative: one whitespace character. */
const ANY_WHITESPACE = -1;

interface Element {
  kind: number;
  /** KIND_CHAR: the alternatives, tried in order; each is folded code points or ANY_WHITESPACE, and may be empty. */
  alternatives: number[][];
  /** KIND_NOT_AFTER: what must not match anywhere from here on. */
  excluded: Element[];
  /** The piece this element begins, or -1. */
  piece: number;
}

function element(kind: number): Element {
  return { kind, alternatives: [], excluded: [], piece: -1 };
}

export const SearchType = {
  contains: "contains",
  equals: "equals",
  notEquals: "notEquals",
  startsWith: "startsWith",
  endsWith: "endsWith",
  regex: "regex",
} as const;
export type SearchType = (typeof SearchType)[keyof typeof SearchType];
/** The types plain text can be searched by: every one but `regex`, which is what a term with a marker is. */
export type LiteralSearchType = Exclude<SearchType, "regex">;

interface Comparison {
  /** "<", "<=", ">" or ">=". */
  operator: string;
  /** What the value is compared with: the operand as written, without the "v" of a version. */
  operand: number[];
  /** How the operand compares: OPERAND_DATE, OPERAND_VERSION, OPERAND_NUMBER or OPERAND_TEXT. */
  kind: number;
  /** OPERAND_NUMBER: the operand's value. */
  decimal: Decimal | null;
  /** OPERAND_NUMBER: neither negative nor with a decimal comma, so a value that is a version is compared as one. */
  plainNumber: boolean;
}

/** One way a term can match: in the given columns (null: every column that is not `namedOnly`). */
interface Pattern {
  elements: Element[];
  /** Whether each piece is the text a wildcard covers. */
  wildcards: boolean[];
  /** The written text, folded: what the term says without its markers. */
  text: number[];
  searchType: SearchType;
  columns: number[] | null;
  /** Tested instead of the elements. */
  comparison: Comparison | null;
  /** A value matches when the elements do not (the literal notEquals). */
  inverted: boolean;
  /** Separators are ignored (Options.separators): the elements have KIND_SEPARATORS between written characters, and no RegExp searches. */
  separators: boolean;
  /**
   * The elements with every written character standing only for itself, whatever its case: no accent
   * alternatives, no optional or implied spacing. A match of these is a direct match.
   */
  strict: Element[];
  /**
   * ASCII text, folded, that every value the elements match must contain: the longest run of written characters
   * that have no alternatives. A value without it is not searched further. "" when there is none.
   */
  required: string;
  /**
   * The texts, longest first, that every value the elements match has in its plain form (plainLetterOf): each run of
   * written characters whose alternatives are all one unit of the same plain letter ("oslo", whose o also finds ö).
   */
  plain: string[];
  /** Where each text of `plain` is in the elements: its first element and the one after its last, in pairs. */
  plainRuns: number[];
  /** Whether a search remembers where it failed: worth it when the pattern has a wildcard. */
  remembers: boolean;
  /** JavaScript only: the longest value the pattern's RegExps are used for; 0 for none (setFast). */
  fastLongest: number;
  /** JavaScript only: the elements as a RegExp, made on first use (fastOf); null before. */
  fast: RegExp | null;
  /** JavaScript only: the strict elements as a RegExp, made with `fast`. */
  fastStrict: RegExp | null;
  /** JavaScript only: the pattern has wildcards, and its chains (chainOf) search values before its RegExps or elements do. */
  chains: boolean;
  /** JavaScript only: the chain of the elements and of the strict elements, made on first use; null before. */
  chain: Chain | null;
  strictChain: Chain | null;
  /** JavaScript only: the elements as a RegExp with a group per piece, for marks; made on first use. */
  fastPieces: RegExp | null;
  /** JavaScript only: whether a match of `fast` reads the value only up to its end (no exclusion), so missingOrUnfitOf may decide. */
  fastReadsToEnd: boolean;
  /** JavaScript only: `fast` or NOT_CODE_UNITS, made on first use (missingOrUnfitOf). */
  fastOrUnfit: RegExp | null;
  /** For each of the query's columns, whether the pattern searches it (setSearched). */
  searched: boolean[];
  /** What a typo match compares (setTypos): the plain form of each written character, and OPTIONAL_SPACE. */
  typoUnits: number[];
  /** The most typos a match may have; 0 for a pattern that is only matched as written. */
  mostTypos: number;
}

/** A term matches when any of its patterns matches one of its columns, or, `negated`, when none does. */
interface Term {
  patterns: Pattern[];
  negated: boolean;
  /** Written with a leading "~" (or in a query that begins with "~~"): marked and ranked, but never removes a row. */
  markOnly: boolean;
  /** Written with a name ("cty:oslo", "cty < 5") that is not one of the columns, so searched as text. */
  unknownColumn: boolean;
  /** Where the term is in the query, in the string's own positions. */
  start: number;
  end: number;
}

let accents: Map<number, number[][]> | null = null;

/** The alternatives a written character finds: itself, or what the accents table gives. */
function alternativesOf(folded: number): number[][] {
  if (accents === null) {
    // The table as a map, read once.
    accents = new Map();
    let index = 0;
    while (index < ACCENTS.length) {
      const key = ACCENTS[index];
      const count = ACCENTS[index + 1];
      index += 2;
      const alternatives: number[][] = [];
      for (let alternative = 0; alternative < count; alternative++) {
        const length = ACCENTS[index];
        alternatives.push(ACCENTS.slice(index + 1, index + 1 + length));
        index += 1 + length;
      }
      accents.set(key, alternatives);
    }
  }
  return accents.get(folded) ?? [[folded]];
}

function isLowerOrDigit(codePoint: number): boolean {
  return (codePoint >= 0x61 && codePoint <= 0x7a) || (codePoint >= 0x30 && codePoint <= 0x39);
}

function isUpper(codePoint: number): boolean {
  return codePoint >= 0x41 && codePoint <= 0x5a;
}

/**
 * Written text as elements: camel case counts as words ("orderVikt" is "order Vikt"), any whitespace is optional
 * whitespace, and every character finds its accent alternatives.
 */
function literalElements(written: number[], strict: boolean, separators: boolean): Element[] {
  const elements: Element[] = [];
  let spaced = false;
  for (let index = 0; index < written.length; index++) {
    const codePoint = written[index];
    if (strict) {
      // Every character as it is written: only its case is free.
      const char = element(KIND_CHAR);
      char.alternatives = [[fold(codePoint)]];
      elements.push(char);
      continue;
    }
    if (separators ? isSeparator(codePoint) : isWhitespace(codePoint)) {
      if (!spaced) {
        elements.push(element(separators ? KIND_SEPARATORS : KIND_SPACES));
        spaced = true;
      }
      continue;
    }
    if (index > 0 && isUpper(codePoint) && isLowerOrDigit(written[index - 1])) {
      if (!spaced || !separators) {
        elements.push(element(separators ? KIND_SEPARATORS : KIND_SPACES));
      }
    } else if (separators && !spaced && elements.length > 0) {
      // Where separators are ignored, a value's may stand between any two written characters.
      elements.push(element(KIND_SEPARATORS));
    }
    spaced = false;
    const char = element(KIND_CHAR);
    char.alternatives = alternativesOf(fold(codePoint));
    elements.push(char);
  }
  return elements;
}

function zeros(count: number): number[] {
  const list: number[] = [];
  for (let index = 0; index < count; index++) {
    list.push(0);
  }
  return list;
}

/** The most places a search remembers failures in: beyond it, it searches without remembering. */
const MOST_REMEMBERED = 1 << 22;

/**
 * Where a search of one value has failed: a place per element and position. An element that could not be matched
 * from a position cannot be matched from it later either, however the search got there, so it is not tried again.
 * This changes no answer; without it, wildcards make a search try the same places over and over.
 */
function failures(elements: Element[], text: Text, remembers: boolean): Uint8Array | null {
  const places = elements.length * (text.folded.length + 1);
  return remembers && places <= MOST_REMEMBERED ? new Uint8Array(places) : null;
}

/**
 * The end of the match of `elements` that starts at `start`, or -1. `positions` gets where each element begins and,
 * last, where the match ends; `tried` is the matcher's own memory. Both need a place per element and one more.
 * `failed` is failures() for this value, or null.
 *
 * The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
 * before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
 * when it has none left, the one before that does. So the first complete possibility in that order is found.
 * There is no recursion: how long a query is does not limit what can be searched.
 */
function run(elements: Element[], text: Text, start: number, positions: number[], tried: number[], failed: Uint8Array | null): number {
  const count = elements.length;
  const length = text.folded.length;
  const width = length + 1;
  let index = 0;
  let entering = true;
  positions[0] = start;
  while (index >= 0) {
    if (index === count) {
      return positions[count];
    }
    const current = elements[index];
    const position = positions[index];
    let end = -1;
    if (entering && failed !== null && failed[index * width + position] === 1) {
      // Known to fail from here.
    } else if (current.kind === KIND_CHAR) {
      // tried: the next alternative.
      let alternative = entering ? 0 : tried[index];
      while (alternative < current.alternatives.length && end < 0) {
        const items = current.alternatives[alternative];
        let at = position;
        let matched = true;
        for (let item = 0; item < items.length; item++) {
          if (at >= length || (items[item] === ANY_WHITESPACE ? !isWhitespace(text.folded[at]) : text.folded[at] !== items[item])) {
            matched = false;
            break;
          }
          at++;
        }
        if (matched) {
          end = at;
        }
        alternative++;
      }
      tried[index] = alternative;
    } else if (current.kind === KIND_SPACES || current.kind === KIND_SEPARATORS) {
      // tried: the end to try next, from the most whitespace (or separators) down to none.
      if (entering) {
        let most = position;
        while (most < length && (current.kind === KIND_SPACES ? isWhitespace(text.folded[most]) : isSeparator(text.folded[most]))) {
          most++;
        }
        tried[index] = most;
      }
      if (tried[index] >= position) {
        end = tried[index];
        tried[index]--;
      }
    } else if (current.kind === KIND_LAZY) {
      // tried: the end to try next, from nothing up to the rest of the value.
      if (entering) {
        tried[index] = position;
      }
      if (tried[index] <= length) {
        end = tried[index];
        tried[index]++;
      }
    } else if (current.kind === KIND_GREEDY) {
      // tried: the end to try next, from the rest of the value down to nothing.
      if (entering) {
        tried[index] = length;
      }
      if (tried[index] >= position) {
        end = tried[index];
        tried[index]--;
      }
    } else if (entering) {
      // One possibility each, covering nothing.
      if (current.kind === KIND_NOT_AFTER) {
        end = matchesFrom(current.excluded, text, position) ? -1 : position;
      } else if (current.kind === KIND_START) {
        end = position === 0 ? position : -1;
      } else {
        end = position === length ? position : -1;
      }
    }
    if (end >= 0) {
      index++;
      positions[index] = end;
      entering = true;
    } else {
      if (failed !== null) {
        failed[index * width + position] = 1;
      }
      index--;
      entering = false;
    }
  }
  return -1;
}

/** Whether the elements match at some position from `position` on. */
function matchesFrom(elements: Element[], text: Text, position: number): boolean {
  const positions = zeros(elements.length + 1);
  const tried = zeros(elements.length + 1);
  const failed = failures(elements, text, remembersFailures(elements));
  for (let at = position; at <= text.folded.length; at++) {
    if (run(elements, text, at, positions, tried, failed) >= 0) {
      return true;
    }
  }
  return false;
}

/**
 * The pattern's match that starts at `start`: where each piece starts and, last, where the match ends; null without
 * one. `positions`, `tried` and `failed` are run's.
 */
function matchAt(pattern: Pattern, text: Text, start: number, positions: number[], tried: number[], failed: Uint8Array | null): number[] | null {
  const end = run(pattern.elements, text, start, positions, tried, failed);
  if (end < 0) {
    return null;
  }
  const bounds: number[] = [];
  for (let index = 0; index < pattern.elements.length; index++) {
    if (pattern.elements[index].piece >= 0) {
      bounds.push(positions[index]);
    }
  }
  bounds.push(end);
  return bounds;
}

/**
 * The units a match of the elements can begin with, or null when it can begin with anything (or with nothing):
 * a position with another unit need not be tried.
 */
function firstUnits(elements: Element[]): number[] | null {
  if (elements.length === 0 || elements[0].kind !== KIND_CHAR) {
    return null;
  }
  const units: number[] = [];
  const alternatives = elements[0].alternatives;
  for (let index = 0; index < alternatives.length; index++) {
    if (alternatives[index].length === 0 || alternatives[index][0] === ANY_WHITESPACE) {
      return null;
    }
    units.push(alternatives[index][0]);
  }
  return units;
}

/** Whether a match can begin at `start`, by firstUnits. */
function canBegin(first: number[] | null, text: Text, start: number): boolean {
  if (first === null) {
    return true;
  }
  if (start >= text.folded.length) {
    return false;
  }
  const unit = text.folded[start];
  for (let index = 0; index < first.length; index++) {
    if (first[index] === unit) {
      return true;
    }
  }
  return false;
}

/** The first match of the elements at or after `from`, as its start and end; null without one. */
function find(elements: Element[], text: Text, from: number, remembers: boolean): [number, number] | null {
  const first = firstUnits(elements);
  let start = from;
  while (start <= text.folded.length && !canBegin(first, text, start)) {
    start++;
  }
  if (start > text.folded.length) {
    return null;
  }
  const positions = zeros(elements.length + 1);
  const tried = zeros(elements.length + 1);
  const failed = failures(elements, text, remembers);
  for (; start <= text.folded.length; start++) {
    if (!canBegin(first, text, start)) {
      continue;
    }
    const end = run(elements, text, start, positions, tried, failed);
    if (end >= 0) {
      return [start, end];
    }
  }
  return null;
}

const REQUIRED_MISSING = 0;
const REQUIRED_FOUND = 1;
/** The value has more than ASCII, and a plain text was not in it as written: its units tell. */
const REQUIRED_IN_UNITS = 2;

/**
 * Whether the value has the texts every match needs (Pattern.required and Pattern.plain): checked on the value as it
 * is, before it is decoded, so most values that cannot match cost a scan or two. An ASCII character is only ever its
 * own unit or that of its other case, so the units a match needs are in the value as these characters, next to each
 * other. A plain text with letters that also find accented units is only in an ASCII value as written; in another,
 * it may be written with those units (REQUIRED_IN_UNITS, decided by hasPlainUnits).
 */
function requiredIn(value: string, lower: string, pattern: Pattern): number {
  if (pattern.required === "" && pattern.plain.length === 0) {
    return REQUIRED_FOUND;
  }
  if (!lower.includes(pattern.required)) {
    return REQUIRED_MISSING;
  }
  for (let index = 0; index < pattern.plain.length; index++) {
    if (!lower.includes(pattern.plain[index])) {
      return isAscii(value) ? REQUIRED_MISSING : REQUIRED_IN_UNITS;
    }
  }
  return REQUIRED_FOUND;
}

function isAscii(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    if (value.charCodeAt(index) >= 0x80) {
      return false;
    }
  }
  return true;
}

/** Whether the folded units have every plain run: units that the run's elements find, one each, next to each other. */
function hasPlainUnits(folded: number[], pattern: Pattern): boolean {
  for (let run = 0; run < pattern.plainRuns.length; run += 2) {
    const first = pattern.plainRuns[run];
    const length = pattern.plainRuns[run + 1] - first;
    let found = false;
    for (let start = 0; start + length <= folded.length && !found; start++) {
      let at = 0;
      while (at < length && findsUnit(pattern.elements[first + at], folded[start + at])) {
        at++;
      }
      found = at === length;
    }
    if (!found) {
      return false;
    }
  }
  return true;
}

/** Whether an element of a plain run, whose alternatives are single units, finds this one. */
function findsUnit(written: Element, unit: number): boolean {
  for (let index = 0; index < written.alternatives.length; index++) {
    if (written.alternatives[index][0] === unit) {
      return true;
    }
  }
  return false;
}

let plainLetters: Map<number, number> | null = null;

/**
 * The ASCII letter whose written character also finds this folded unit as one of its alternatives, all of them
 * single units (å, ä and æ are "a"); the unit itself when it is ASCII; else -1. Read when compiling a query only.
 */
function plainLetterOf(unit: number): number {
  if (unit < 0x80) {
    return unit;
  }
  if (plainLetters === null) {
    plainLetters = new Map();
    alternativesOf(0);
    for (const [key, alternatives] of accents!) {
      if (key >= 0x80 || alternatives.some((alternative) => alternative.length !== 1 || alternative[0] < 0)) {
        continue;
      }
      for (let index = 0; index < alternatives.length; index++) {
        if (alternatives[index][0] >= 0x80 && !plainLetters.has(alternatives[index][0])) {
          plainLetters.set(alternatives[index][0], key);
        }
      }
    }
  }
  return plainLetters.get(unit) ?? -1;
}

/** Elements that may cover different lengths from which a search remembers failures, even without a wildcard. */
const MOST_VARYING = 6;

/**
 * Whether a search for these elements should remember where it failed: with a wildcard, or with enough elements that
 * may cover different lengths (optional spacing, `ö` as nothing, `o` or `oe`), whose ways through a value that almost
 * matches multiply. Fewer such elements cannot take long, and remembering costs more than it saves.
 */
function remembersFailures(elements: Element[]): boolean {
  let varying = 0;
  for (let index = 0; index < elements.length; index++) {
    const current = elements[index];
    if (current.kind === KIND_LAZY || current.kind === KIND_GREEDY) {
      return true;
    }
    if (current.kind === KIND_SPACES || current.kind === KIND_SEPARATORS || (current.kind === KIND_CHAR && current.alternatives.some((alternative) => alternative.length !== current.alternatives[0].length))) {
      varying++;
      if (varying >= MOST_VARYING) {
        return true;
      }
    }
  }
  return false;
}

/** The longest run of elements that are one ASCII character without alternatives, as text. */
function requiredText(elements: Element[]): string {
  let longest = "";
  let current = "";
  for (let index = 0; index < elements.length; index++) {
    const alternatives = elements[index].alternatives;
    if (elements[index].kind === KIND_CHAR && alternatives.length === 1 && alternatives[0].length === 1 && alternatives[0][0] >= 0 && alternatives[0][0] < 0x80) {
      current += String.fromCharCode(alternatives[0][0]);
      if (current.length > longest.length) {
        longest = current;
      }
    } else {
      current = "";
    }
  }
  return longest;
}

/**
 * Pattern.plain and Pattern.plainRuns: each run of elements that are one plain letter, whatever their accent, longest
 * first; a run with the same text as one before it, or as Pattern.required, is left out.
 */
function setPlain(pattern: Pattern): void {
  const runs: { text: string; start: number; end: number }[] = [];
  const elements = pattern.elements;
  let current = "";
  for (let index = 0; index <= elements.length; index++) {
    let letter = -1;
    if (index < elements.length && elements[index].kind === KIND_CHAR) {
      const alternatives = elements[index].alternatives;
      for (let place = 0; place < alternatives.length; place++) {
        const found = alternatives[place].length === 1 && alternatives[place][0] >= 0 ? plainLetterOf(alternatives[place][0]) : -1;
        if (found < 0 || (place > 0 && found !== letter)) {
          letter = -1;
          break;
        }
        letter = found;
      }
    }
    if (letter >= 0) {
      current += String.fromCharCode(letter);
    } else if (current !== "") {
      // The text without alternatives is checked first, on its own.
      if (current !== pattern.required && !runs.some((run) => run.text === current)) {
        runs.push({ text: current, start: index - current.length, end: index });
      }
      current = "";
    }
  }
  runs.sort((a, b) => b.text.length - a.text.length);
  pattern.plain = runs.map((run) => run.text);
  pattern.plainRuns = runs.flatMap((run) => [run.start, run.end]);
}

// ---------------------------------------------------------------------------------------------------------------------
// JavaScript only, not ported: a pattern as a RegExp. The other languages do not need it; here V8's compiled regular
// expressions match a string where it is, without decoding it, and stop at the first match, many times faster.
//
// The search's order of alternatives and of backtracking is a JavaScript regular expression's, so the translation is
// exact: a written character is its alternatives in order, `(?:a|b|)`; a folded unit is the class of every UTF-16
// code unit that folds to it (the FOLD table, not the `i` flag); optional spacing is greedy whitespace.
//
// V8 does not remember where it failed, so a RegExp is used only where its backtracking stays bounded, and only on
// values whose units are their UTF-16 code units (no surrogate, no combining mark: fastFits):
// - a pattern without a wildcard or an exclusion and with fewer than MOST_VARYING varying elements, on any value;
// - one with a single wildcard or a single exclusion, on values up to MOST_FAST_WILDCARD_LENGTH: each start may scan
//   the rest of the value, so a value costs at most its length squared. Two could cost the length cubed.
// An exclusion is written text only, so it is the lookahead (?![^]*?x): x at no position from here to the end.

let foldClasses: Map<number, number[]> | null = null;

/** unitSource of each unit asked for: queries are compiled often (once per value where marks are asked for that way). */
const unitSources = new Map<number, string>();

/** The source matching one UTF-16 code unit whose fold is `unit` (ANY_WHITESPACE: whitespace). */
function unitSource(unit: number): string {
  let source = unitSources.get(unit);
  if (source === undefined) {
    source = unitSourceOf(unit);
    unitSources.set(unit, source);
  }
  return source;
}

function unitSourceOf(unit: number): string {
  if (foldClasses === null) {
    foldClasses = new Map();
    for (let index = 0; index < FOLD.length; index += 2) {
      if (FOLD[index] < 0x10000) {
        const members = foldClasses.get(FOLD[index + 1]) ?? [];
        members.push(FOLD[index]);
        foldClasses.set(FOLD[index + 1], members);
      }
    }
  }
  const members: number[] = [];
  if (unit === ANY_WHITESPACE) {
    for (let index = 0; index < WHITESPACE.length; index++) {
      if (WHITESPACE[index] < 0x10000) {
        members.push(WHITESPACE[index]);
      }
    }
  } else {
    // A unit that folds to another is not found by itself; one outside the code units is not found at all.
    if (unit < 0x10000 && fold(unit) === unit) {
      members.push(unit);
    }
    const others = foldClasses.get(unit);
    if (others !== undefined) {
      for (let index = 0; index < others.length; index++) {
        members.push(others[index]);
      }
    }
  }
  let source = "";
  for (let index = 0; index < members.length; index++) {
    source += "\\u" + members[index].toString(16).padStart(4, "0");
  }
  return members.length === 1 ? source : "[" + source + "]";
}

/** The most elements a RegExp is made of: V8 compiles a regular expression recursively, and a long query overflows it. */
const MOST_FAST_ELEMENTS = 64;

/** The elements as a global RegExp. */
function fastRegExpOf(elements: Element[]): RegExp {
  return new RegExp(fastSource(elements, 0, elements.length), "g");
}

/** The RegExp source of elements[from..to). */
function fastSource(elements: Element[], from: number, to: number): string {
  let source = "";
  for (let index = from; index < to; index++) {
    const current = elements[index];
    if (current.kind === KIND_CHAR) {
      const alternatives: string[] = [];
      for (let alternative = 0; alternative < current.alternatives.length; alternative++) {
        let items = "";
        for (let item = 0; item < current.alternatives[alternative].length; item++) {
          items += unitSource(current.alternatives[alternative][item]);
        }
        alternatives.push(items);
      }
      source += alternatives.length === 1 && current.alternatives[0].length === 1 ? alternatives[0] : "(?:" + alternatives.join("|") + ")";
    } else if (current.kind === KIND_SPACES) {
      source += unitSource(ANY_WHITESPACE) + "*";
    } else if (current.kind === KIND_LAZY) {
      source += "[^]*?";
    } else if (current.kind === KIND_GREEDY) {
      source += "[^]*";
    } else if (current.kind === KIND_NOT_AFTER) {
      source += "(?![^]*?" + fastSource(current.excluded, 0, current.excluded.length) + ")";
    } else if (current.kind === KIND_START) {
      source += "^";
    } else {
      source += "$";
    }
  }
  return source;
}

/** The longest value a pattern with a wildcard is searched by its RegExp: at most about a million steps. */
const MOST_FAST_WILDCARD_LENGTH = 1000;

/** Pattern.fastLongest: which values, if any, the pattern's RegExps search. */
function setFast(pattern: Pattern): void {
  if (pattern.separators || pattern.elements.length > MOST_FAST_ELEMENTS || pattern.strict.length > MOST_FAST_ELEMENTS) {
    return;
  }
  let wildcards = 0;
  let exclusions = 0;
  // The elements, an exclusion's included: its lookahead backtracks through them from every place.
  const elements = [...pattern.elements];
  for (let index = 0; index < elements.length; index++) {
    const current = elements[index];
    if (current.kind === KIND_NOT_AFTER) {
      exclusions++;
      elements.push(...current.excluded);
    } else if (current.kind === KIND_LAZY || current.kind === KIND_GREEDY) {
      wildcards++;
    }
  }
  if (elements.length > MOST_FAST_ELEMENTS) {
    return;
  }
  let varying = 0;
  for (let index = 0; index < elements.length; index++) {
    const current = elements[index];
    if (current.kind === KIND_SPACES || current.kind === KIND_SEPARATORS || (current.kind === KIND_CHAR && current.alternatives.some((alternative) => alternative.length !== current.alternatives[0].length))) {
      varying++;
    }
  }
  if (wildcards + exclusions <= 1 && varying < MOST_VARYING) {
    pattern.fastLongest = wildcards + exclusions === 0 ? Infinity : MOST_FAST_WILDCARD_LENGTH;
  }
  pattern.fastReadsToEnd = exclusions === 0;
  // A chain is searched on values of any length, where an exclusion's lookahead would read the rest from every place.
  pattern.chains = wildcards > 0 && exclusions === 0;
}

/** The pattern's RegExp (and its strict one), made on first use: compiling a query stays cheap. */
function fastOf(pattern: Pattern): RegExp {
  if (pattern.fast === null) {
    pattern.fast = fastRegExpOf(pattern.elements);
    pattern.fastStrict = fastRegExpOf(pattern.strict);
  }
  return pattern.fast;
}

/**
 * The longest value a pattern with a wildcard is tested by missingOrUnfitOf: in a longer one its match covers much of
 * the value, which fitsAround reads again, and testing whether the value fits first is faster.
 */
const MOST_FUSED_WILDCARD_LENGTH = 256;

/**
 * The pattern's RegExp or, as group 1, a unit where a string's units are not its code units (NOT_CODE_UNITS), as one
 * RegExp: a value it does not find has no match of the pattern and fits (fastFits); where it finds the pattern
 * first, the value before the match fits. Made on first use.
 */
function missingOrUnfitOf(pattern: Pattern): RegExp {
  if (pattern.fastOrUnfit === null) {
    pattern.fastOrUnfit = new RegExp("(?:" + fastOf(pattern).source + ")|(" + NOT_CODE_UNITS.source + ")");
  }
  return pattern.fastOrUnfit;
}

/**
 * Whether value[start..end), found with nothing before it that keeps the units from being the code units, is in the
 * value's units as it is in its code units: nothing in it keeps them from it, and no combining mark after it joins
 * its last unit.
 */
function fitsAround(value: string, start: number, end: number): boolean {
  for (let index = start; index < end; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= FIRST_MARK && (unit <= LAST_MARK || (unit >= 0xd800 && unit <= 0xdfff))) {
      return false;
    }
  }
  if (end < value.length) {
    const after = value.charCodeAt(end);
    return after < FIRST_MARK || after > LAST_MARK;
  }
  return true;
}

/** The pattern's strict RegExp, made with fastOf's. */
function fastStrictOf(pattern: Pattern): RegExp {
  fastOf(pattern);
  return pattern.fastStrict!;
}

/**
 * A pattern with wildcards as the parts between them, each a RegExp. Searched one after another, each from where the
 * one before can have ended at the earliest, they find a match wherever the pattern has one: a part's leftmost match
 * starts no later than any other, and ends no earlier than that start and the part's fewest units. When every part
 * covers a fixed number of units, the earliest end is the end, so they find a match only where the pattern has one.
 * Each part is searched once, so a value costs about its length, where a RegExp of the whole pattern can backtrack
 * the length to the power of its wildcards on a value that does not match.
 */
interface Chain {
  parts: RegExp[];
  /** The fewest units each part covers. */
  shortest: number[];
  /** Every part covers a fixed number of units: chainFinds is exact. */
  fixed: boolean;
  /** No wildcard is greedy: once chainFinds found a match of a fixed chain, the pattern's RegExp finds it in about the value's length. */
  lazy: boolean;
}

/** The fewest and the most units an element covers (Infinity: any number). */
function coveredUnits(current: Element): [number, number] {
  if (current.kind === KIND_CHAR) {
    let fewest = Infinity;
    let most = 0;
    for (let index = 0; index < current.alternatives.length; index++) {
      fewest = Math.min(fewest, current.alternatives[index].length);
      most = Math.max(most, current.alternatives[index].length);
    }
    return [fewest, most];
  }
  return current.kind === KIND_START || current.kind === KIND_END ? [0, 0] : [0, Infinity];
}

function chainOfElements(elements: Element[]): Chain {
  const chain: Chain = { parts: [], shortest: [], fixed: true, lazy: true };
  let from = 0;
  let fewest = 0;
  for (let index = 0; index <= elements.length; index++) {
    const kind = index < elements.length ? elements[index].kind : KIND_LAZY;
    if (kind === KIND_LAZY || kind === KIND_GREEDY) {
      chain.parts.push(new RegExp(fastSource(elements, from, index), "g"));
      chain.shortest.push(fewest);
      chain.lazy = chain.lazy && kind === KIND_LAZY;
      from = index + 1;
      fewest = 0;
    } else {
      const [least, most] = coveredUnits(elements[index]);
      fewest += least;
      chain.fixed = chain.fixed && least === most;
    }
  }
  return chain;
}

/** The pattern's chain of its elements, or of its strict elements; made on first use. Only for a pattern with wildcards (Pattern.chains). */
function chainOf(pattern: Pattern, strict: boolean): Chain {
  if (strict) {
    pattern.strictChain ??= chainOfElements(pattern.strict);
    return pattern.strictChain;
  }
  pattern.chain ??= chainOfElements(pattern.elements);
  return pattern.chain;
}

/** Whether the chain's parts are in the value in order from `from`: see Chain. The value fits (fastFits). */
function chainFinds(chain: Chain, value: string, from: number): boolean {
  return chainSpan(chain, value, from) !== null;
}

/**
 * Where the chain's parts are in the value in order from `from`: the first part's start and the last one's earliest
 * end; null when they are not. For a fixed, lazy chain this is the pattern's first match at or after `from`: its
 * RegExp starts where the first part is first found, since a match goes on from there, and each lazy wildcard ends
 * where the next part is first found.
 */
function chainSpan(chain: Chain, value: string, from: number): [number, number] | null {
  let position = from;
  let start = from;
  for (let index = 0; index < chain.parts.length; index++) {
    const part = chain.parts[index];
    part.lastIndex = position;
    const found = part.exec(value);
    if (found === null) {
      return null;
    }
    if (index === 0) {
      start = found.index;
    }
    position = found.index + chain.shortest[index];
  }
  return [start, position];
}

/** Whether the RegExps find the pattern's matches in the value within their bounds: see fastFindIn. */
function chainSearches(chain: Chain, pattern: Pattern, value: string): boolean {
  return (chain.fixed && chain.lazy) || value.length <= pattern.fastLongest;
}

/**
 * The first match at or after `from` of the elements (or the strict elements) in a value that fits (fastFits), by
 * the RegExps; undefined when they cannot find it within their bounds, and the elements must be matched.
 */
function fastFindIn(pattern: Pattern, strict: boolean, value: string, from: number): [number, number] | null | undefined {
  if (pattern.chains) {
    const chain = chainOf(pattern, strict);
    if (chain.fixed && chain.lazy) {
      return chainSpan(chain, value, from);
    }
    // Within its bounds the RegExp is searched alone; beyond them, the chain can still tell that there is no match.
    if (value.length > pattern.fastLongest) {
      return chainFinds(chain, value, from) ? undefined : null;
    }
  } else if (value.length > pattern.fastLongest) {
    return undefined;
  }
  return fastFind(strict ? fastStrictOf(pattern) : fastOf(pattern), value, from);
}

/** Whether the RegExps find every pattern's matches in the value within their bounds, so marks need not decode it. */
function fastMarksFit(patterns: Pattern[], value: string): boolean {
  if (NOT_CODE_UNITS.test(value)) {
    return false;
  }
  for (let index = 0; index < patterns.length; index++) {
    const pattern = patterns[index];
    if (pattern.chains ? !chainSearches(chainOf(pattern, false), pattern, value) : value.length > pattern.fastLongest) {
      return false;
    }
  }
  return true;
}

/** The elements as a global RegExp with a group for each piece: the pieces are next to each other, so their lengths place them. */
function fastPiecesOf(pattern: Pattern): RegExp {
  pattern.fastPieces ??= new RegExp(piecesSource(pattern), "g");
  return pattern.fastPieces;
}

/** The elements as RegExp source with a group for each piece. */
function piecesSource(pattern: Pattern): string {
  let source = "";
  let start = 0;
  for (let index = 1; index <= pattern.elements.length; index++) {
    if (index === pattern.elements.length || pattern.elements[index].piece >= 0) {
      source += "(" + fastSource(pattern.elements, start, index) + ")";
      start = index;
    }
  }
  return source;
}

/** Every pattern of a highlight in one RegExp, tried in order at each place, then NOT_CODE_UNITS (alternationOf). */
interface Alternation {
  expression: RegExp;
  /** The group of each pattern's first piece. */
  firstGroups: number[];
  /** The group of NOT_CODE_UNITS. */
  unfitGroup: number;
}

function alternationOf(marked: Highlight): Alternation {
  if (marked.alternation === undefined) {
    const sources: string[] = [];
    const firstGroups: number[] = [];
    let group = 1;
    for (let index = 0; index < marked.patterns.length; index++) {
      firstGroups.push(group);
      group += marked.patterns[index].wildcards.length;
      sources.push("(?:" + piecesSource(marked.patterns[index]) + ")");
    }
    sources.push("(" + NOT_CODE_UNITS.source + ")");
    marked.alternation = { expression: new RegExp(sources.join("|"), "g"), firstGroups, unfitGroup: group };
  }
  return marked.alternation;
}

/**
 * Whether one RegExp of every pattern finds the marks: none has a wildcard. (With one, a match covers much of a long
 * value, which alternationMarks reads again; fastMarks is faster there.)
 */
function alternationFits(patterns: Pattern[]): boolean {
  for (let index = 0; index < patterns.length; index++) {
    if (patterns[index].fastLongest !== Infinity) {
      return false;
    }
  }
  return patterns.length > 0;
}

/**
 * marks by alternationOf: the leftmost match, at the same place the first pattern's, as marks finds it unit by
 * unit. null when a unit of the value is not its code unit (fastFits), as the RegExp finds on its way, in a match or
 * after it; marks then decodes the value.
 */
function alternationMarks(marked: Highlight, value: string): Mark[] | null {
  const { expression, firstGroups, unfitGroup } = alternationOf(marked);
  const found: Mark[] = [];
  let from = 0;
  while (from <= value.length) {
    expression.lastIndex = from;
    const match = expression.exec(value);
    if (match === null) {
      break;
    }
    const start = match.index;
    const end = start + match[0].length;
    if (match[unfitGroup] !== undefined || !fitsAround(value, start, end) || (end === start && !fitsAround(value, end, Math.min(end + 1, value.length)))) {
      return null;
    }
    let which = 0;
    while (match[firstGroups[which]] === undefined) {
      which++;
    }
    const pattern = marked.patterns[which];
    let at = start;
    for (let piece = 0; piece < pattern.wildcards.length; piece++) {
      const pieceEnd = at + match[firstGroups[which] + piece].length;
      if (pieceEnd > at) {
        found.push({ start: at, end: pieceEnd, wildcard: pattern.wildcards[piece] });
      }
      at = pieceEnd;
    }
    from = end > start ? end : end + 1;
  }
  return found;
}

/** The pattern's first match at or after `from` in a value fastMarksFit allows, a group per piece; null without one. */
function fastMarkFrom(pattern: Pattern, value: string, from: number): RegExpExecArray | null {
  if (from > value.length || (pattern.chains && chainOf(pattern, false).fixed && !chainFinds(chainOf(pattern, false), value, from))) {
    return null;
  }
  const expression = fastPiecesOf(pattern);
  expression.lastIndex = from;
  return expression.exec(value);
}

/**
 * marks by the RegExps, in a value whose positions are its units: each pattern's next match is kept, and the
 * leftmost (at the same place, the first pattern's) is marked, as marks does unit by unit.
 */
function fastMarks(patterns: Pattern[], value: string): Mark[] {
  const found: Mark[] = [];
  const next: (RegExpExecArray | null)[] = [];
  for (let index = 0; index < patterns.length; index++) {
    next.push(fastMarkFrom(patterns[index], value, 0));
  }
  let from = 0;
  while (from <= value.length) {
    let best = -1;
    for (let index = 0; index < patterns.length; index++) {
      let match = next[index];
      if (match !== null && match.index < from) {
        match = fastMarkFrom(patterns[index], value, from);
        next[index] = match;
      }
      if (match !== null && (best < 0 || match.index < next[best]!.index)) {
        best = index;
      }
    }
    if (best < 0) {
      break;
    }
    const match = next[best]!;
    const pattern = patterns[best];
    let start = match.index;
    for (let piece = 0; piece < pattern.wildcards.length; piece++) {
      const end = start + match[piece + 1].length;
      if (end > start) {
        found.push({ start, end, wildcard: pattern.wildcards[piece] });
      }
      start = end;
    }
    const end = match.index + match[0].length;
    from = end > match.index ? end : end + 1;
  }
  return found;
}

/** Whether the RegExps may search the row's value at `index` (not null): the pattern has them and the value fits. */
function fastSearches(pattern: Pattern, row: Row, index: number, value: string): boolean {
  return (pattern.fastLongest > 0 || pattern.chains) && fastFits(row, index, value);
}

/** A surrogate or a combining mark: where a string's units are not its code units. */
const NOT_CODE_UNITS = /[\u0300-\u036f\ud800-\udfff]/;

/** Whether the row's value at `index` (not null) is matched by the RegExps: its units are its UTF-16 code units. */
function fastFits(row: Row, index: number, value: string): boolean {
  if (index >= FITS_REMEMBERED) {
    return !NOT_CODE_UNITS.test(value);
  }
  const bit = 1 << index;
  if ((row.fitsKnown & bit) === 0) {
    row.fitsKnown |= bit;
    if (!NOT_CODE_UNITS.test(value)) {
      row.fits |= bit;
    }
  }
  return (row.fits & bit) !== 0;
}

/** The first match of the RegExp at or after `from`, as its start and end; null without one. */
function fastFind(expression: RegExp, value: string, from: number): [number, number] | null {
  expression.lastIndex = from;
  const found = expression.exec(value);
  return found === null ? null : [found.index, found.index + found[0].length];
}

/** Whether the value, folded, is the units. */
function foldsTo(value: string, units: number[]): boolean {
  if (value.length !== units.length) {
    return false;
  }
  for (let index = 0; index < value.length; index++) {
    if (fold(value.charCodeAt(index)) !== units[index]) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------------------------------------------------
// Comparisons: `t < 2026-12-05`.

const DIGIT_0 = 0x30;
const DIGIT_9 = 0x39;

function isDigit(codePoint: number): boolean {
  return codePoint >= DIGIT_0 && codePoint <= DIGIT_9;
}

/** The position after `count` digits at `at`, or -1 when there are fewer. */
function digits(units: number[], at: number, count: number): number {
  for (let index = 0; index < count; index++) {
    if (at + index >= units.length || !isDigit(units[at + index])) {
      return -1;
    }
  }
  return at + count;
}

/**
 * The end of a date and time at `at`, as far as it is written: YYYY-MM, then -DD, then "T" or a space and HH,
 * then :MM, then :SS. -1 without at least YYYY-MM.
 */
function dateEnd(units: number[], at: number): number {
  let end = digits(units, at, 4);
  if (end < 0 || end >= units.length || units[end] !== 0x2d) {
    return -1;
  }
  end = digits(units, end + 1, 2);
  if (end < 0) {
    return -1;
  }
  const separators = [0x2d, -1, 0x3a, 0x3a];
  for (let part = 0; part < separators.length; part++) {
    if (end >= units.length) {
      break;
    }
    const separator = units[end];
    const fits = part === 1 ? separator === 0x54 || separator === 0x20 : separator === separators[part];
    const next = fits ? digits(units, end + 1, 2) : -1;
    if (next < 0) {
      break;
    }
    end = next;
  }
  return end;
}

/** The end of digits and then any ".digits" groups at `at`; `groups` gets the number of groups. -1 without a digit. */
function dottedEnd(units: number[], at: number, groups: number[]): number {
  let end = at;
  while (end < units.length && isDigit(units[end])) {
    end++;
  }
  if (end === at) {
    return -1;
  }
  let count = 0;
  while (end + 1 < units.length && units[end] === 0x2e && isDigit(units[end + 1])) {
    end++;
    while (end < units.length && isDigit(units[end])) {
      end++;
    }
    count++;
  }
  groups.push(count);
  return end;
}

function skipWhitespace(units: number[], at: number): number {
  while (at < units.length && isWhitespace(units[at])) {
    at++;
  }
  return at;
}

/** Digits as a number: -1, 0 or 1 for a before, equal to or after b, whatever their length or leading zeros. */
function compareDigits(a: number[], b: number[]): number {
  let startA = 0;
  while (startA < a.length - 1 && a[startA] === DIGIT_0) {
    startA++;
  }
  let startB = 0;
  while (startB < b.length - 1 && b[startB] === DIGIT_0) {
    startB++;
  }
  const lengthA = a.length - startA;
  const lengthB = b.length - startB;
  if (lengthA !== lengthB) {
    return lengthA < lengthB ? -1 : 1;
  }
  for (let index = 0; index < lengthA; index++) {
    const difference = a[startA + index] - b[startB + index];
    if (difference !== 0) {
      return difference < 0 ? -1 : 1;
    }
  }
  return 0;
}

/** Versions part by part, a missing part as 0: 1.8 is 1.8.0, before 1.8.7. */
function compareVersions(a: number[], b: number[]): number {
  const partsA = splitUnits(a, 0x2e);
  const partsB = splitUnits(b, 0x2e);
  const zero = [DIGIT_0];
  for (let index = 0; index < partsA.length || index < partsB.length; index++) {
    const order = compareDigits(index < partsA.length ? partsA[index] : zero, index < partsB.length ? partsB[index] : zero);
    if (order !== 0) {
      return order;
    }
  }
  return 0;
}

function splitUnits(units: number[], separator: number): number[][] {
  const parts: number[][] = [];
  let start = 0;
  for (let index = 0; index <= units.length; index++) {
    if (index === units.length || units[index] === separator) {
      parts.push(units.slice(start, index));
      start = index + 1;
    }
  }
  return parts;
}

interface Decimal {
  negative: boolean;
  whole: number[];
  fraction: number[];
}

/** A number as written: "-", digits (whitespace between them ignored) and "." or "," with decimals. */
function parseDecimal(units: number[]): Decimal {
  const decimal: Decimal = { negative: false, whole: [], fraction: [] };
  let inFraction = false;
  for (let index = 0; index < units.length; index++) {
    const codePoint = units[index];
    if (codePoint === 0x2d) {
      decimal.negative = true;
    } else if (codePoint === 0x2e || codePoint === 0x2c) {
      inFraction = true;
    } else if (isDigit(codePoint)) {
      (inFraction ? decimal.fraction : decimal.whole).push(codePoint);
    }
  }
  while (decimal.fraction.length > 0 && decimal.fraction[decimal.fraction.length - 1] === DIGIT_0) {
    decimal.fraction.pop();
  }
  let isZero = decimal.fraction.length === 0;
  for (let index = 0; index < decimal.whole.length; index++) {
    if (decimal.whole[index] !== DIGIT_0) {
      isZero = false;
    }
  }
  if (isZero) {
    decimal.negative = false;
  }
  return decimal;
}

/** -1, 0 or 1 for a before, equal to or after b, exactly: no floating point. */
function compareDecimals(a: Decimal, b: Decimal): number {
  if (a.negative !== b.negative) {
    return a.negative ? -1 : 1;
  }
  let order = compareDigits(a.whole, b.whole);
  if (order === 0) {
    for (let index = 0; index < a.fraction.length || index < b.fraction.length; index++) {
      const digitA = index < a.fraction.length ? a.fraction[index] : DIGIT_0;
      const digitB = index < b.fraction.length ? b.fraction[index] : DIGIT_0;
      if (digitA !== digitB) {
        order = digitA < digitB ? -1 : 1;
        break;
      }
    }
  }
  return a.negative ? -order : order;
}

const ORDER_NONE = 2;

const OPERAND_DATE = 0;
const OPERAND_VERSION = 1;
const OPERAND_NUMBER = 2;
const OPERAND_TEXT = 3;

/** A comparison with its operand read once: what kind of operand it is decides how every value is compared. */
function comparisonOf(operator: string, written: number[]): Comparison {
  // "v1.8" is the version 1.8: a "v" before a dotted number is not part of it.
  let operand = written;
  if (written.length > 0 && (written[0] === 0x76 || written[0] === 0x56)) {
    const groups: number[] = [];
    if (dottedEnd(written, 1, groups) === written.length && groups[0] >= 1) {
      operand = written.slice(1);
    }
  }
  const comparison: Comparison = { operator, operand, kind: OPERAND_TEXT, decimal: null, plainNumber: false };
  const operandGroups: number[] = [];
  if (dateEnd(operand, 0) === operand.length) {
    comparison.kind = OPERAND_DATE;
  } else if (dottedEnd(operand, 0, operandGroups) === operand.length && operandGroups[0] >= 2) {
    comparison.kind = OPERAND_VERSION;
  } else if (operandNumberEnd(operand) === operand.length) {
    comparison.kind = OPERAND_NUMBER;
    comparison.decimal = parseDecimal(operand);
    comparison.plainNumber = true;
    for (let index = 0; index < operand.length; index++) {
      if (operand[index] === 0x2d || operand[index] === 0x2c) {
        comparison.plainNumber = false;
      }
    }
  }
  return comparison;
}

/** How the value orders against the operand: -1 before, 0 equal, 1 after; ORDER_NONE when they cannot be compared. */
function orderAgainst(comparison: Comparison, text: Text): number {
  if (isEmptyText(text)) {
    return -1;
  }
  const value = text.raw;
  const start = skipWhitespace(value, 0);
  const operand = comparison.operand;

  // A date, at the operand's precision.
  if (comparison.kind === OPERAND_DATE) {
    const end = dateEnd(value, start);
    if (end < 0) {
      return ORDER_NONE;
    }
    const length = Math.min(end - start, operand.length);
    for (let index = 0; index < length; index++) {
      const a = value[start + index] === 0x54 ? 0x20 : value[start + index];
      const b = operand[index] === 0x54 ? 0x20 : operand[index];
      if (a !== b) {
        return a < b ? -1 : 1;
      }
    }
    return end - start < operand.length ? -1 : 0;
  }

  // A version: two dots or more.
  if (comparison.kind === OPERAND_VERSION) {
    const at = start < value.length && (value[start] === 0x76 || value[start] === 0x56) ? start + 1 : start;
    const end = dottedEnd(value, at, []);
    return end < 0 ? ORDER_NONE : compareVersions(value.slice(at, end), operand);
  }

  // A number; a value that is a version is compared as one, unless the operand is negative or has a decimal comma.
  if (comparison.kind === OPERAND_NUMBER) {
    if (comparison.plainNumber) {
      const at = start < value.length && (value[start] === 0x76 || value[start] === 0x56) ? start + 1 : start;
      const groups: number[] = [];
      const end = dottedEnd(value, at, groups);
      if (end >= 0 && groups[0] >= 2) {
        return compareVersions(value.slice(at, end), operand);
      }
    }
    const end = valueNumberEnd(value, start);
    return end < 0 ? ORDER_NONE : compareDecimals(parseDecimal(value.slice(start, end)), comparison.decimal!);
  }

  // Text, by the collation.
  const [from, to] = trimmedRange(value, 0, value.length);
  return compareUnits(value.slice(from, to), operand);
}

/** The end of an operand that is a number ("-"? digits, then "." or "," and digits), or -1. */
function operandNumberEnd(operand: number[]): number {
  let at = operand.length > 0 && operand[0] === 0x2d ? 1 : 0;
  const first = at;
  while (at < operand.length && isDigit(operand[at])) {
    at++;
  }
  if (at === first) {
    return -1;
  }
  if (at + 1 < operand.length && (operand[at] === 0x2e || operand[at] === 0x2c) && isDigit(operand[at + 1])) {
    at++;
    while (at < operand.length && isDigit(operand[at])) {
      at++;
    }
  }
  return at;
}

/** The end of the number a value starts with at `at`: "-"? a digit, digits and whitespace, then "." or "," and digits. -1 without one. */
function valueNumberEnd(value: number[], at: number): number {
  if (at < value.length && value[at] === 0x2d) {
    at++;
  }
  if (at >= value.length || !isDigit(value[at])) {
    return -1;
  }
  while (at < value.length && (isDigit(value[at]) || isWhitespace(value[at]))) {
    at++;
  }
  if (at + 1 < value.length && (value[at] === 0x2e || value[at] === 0x2c) && isDigit(value[at + 1])) {
    at++;
    while (at < value.length && isDigit(value[at])) {
      at++;
    }
  }
  return at;
}

function holds(comparison: Comparison, text: Text): boolean {
  const order = orderAgainst(comparison, text);
  if (order === ORDER_NONE) {
    return false;
  }
  if (comparison.operator === "<") {
    return order < 0;
  }
  if (comparison.operator === "<=") {
    return order <= 0;
  }
  if (comparison.operator === ">") {
    return order > 0;
  }
  return order >= 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Collation: text in alphabetical order.

const CLASS_OTHER = 0;
const CLASS_NUMBER = 1;
const CLASS_LETTER = 2;

/** The base letter of a folded code point: without its accents. */
function stripAccents(folded: number): number {
  const base = lookupPair(STRIP, folded);
  return base < 0 ? folded : base;
}

/** A unit's weight among letters, or -1 when it is no letter. å ä ö follow z; other accents do not count. */
function letterWeight(codePoint: number): number {
  const folded = fold(codePoint);
  for (let index = 0; index < COLLATION.length; index += 2) {
    if (COLLATION[index] === folded) {
      return COLLATION[index + 1];
    }
  }
  const base = fold(stripAccents(folded));
  if (base >= 0x61 && base <= 0x7a) {
    return base - 0x60;
  }
  if (base >= 0x80 && isLetter(base)) {
    return 1000 + base;
  }
  return -1;
}

/** Whether a code point outside ASCII is a letter. */
function isLetter(codePoint: number): boolean {
  let low = 0;
  let high = LETTERS.length / 2 - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (codePoint < LETTERS[middle * 2]) {
      high = middle - 1;
    } else if (codePoint > LETTERS[middle * 2 + 1]) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

/** The weight of a unit that is no letter or digit: whitespace first, then ASCII punctuation in its order, then the rest by code point. */
function otherWeight(codePoint: number): number {
  if (isWhitespace(codePoint)) {
    return 0;
  }
  for (let index = 0; index < PUNCTUATION.length; index++) {
    if (PUNCTUATION[index] === codePoint) {
      return 1 + index;
    }
  }
  return 1000 + fold(codePoint);
}

/**
 * -1, 0 or 1 for a before, equal to or after b: whitespace, punctuation and symbols first, then numbers by value,
 * then letters a–z å ä ö whatever their case and accents, then other letters; text that begins another comes first.
 */
export function compareUnits(a: number[], b: number[]): number {
  let indexA = 0;
  let indexB = 0;
  while (indexA < a.length && indexB < b.length) {
    const digitA = isDigit(a[indexA]);
    const digitB = isDigit(b[indexB]);
    const weightA = digitA ? -1 : letterWeight(a[indexA]);
    const weightB = digitB ? -1 : letterWeight(b[indexB]);
    const classA = digitA ? CLASS_NUMBER : weightA >= 0 ? CLASS_LETTER : CLASS_OTHER;
    const classB = digitB ? CLASS_NUMBER : weightB >= 0 ? CLASS_LETTER : CLASS_OTHER;
    if (classA !== classB) {
      return classA < classB ? -1 : 1;
    }
    if (classA === CLASS_NUMBER) {
      let endA = indexA;
      while (endA < a.length && isDigit(a[endA])) {
        endA++;
      }
      let endB = indexB;
      while (endB < b.length && isDigit(b[endB])) {
        endB++;
      }
      const order = compareDigits(a.slice(indexA, endA), b.slice(indexB, endB));
      if (order !== 0) {
        return order;
      }
      indexA = endA;
      indexB = endB;
      continue;
    }
    const keyA = classA === CLASS_LETTER ? weightA : otherWeight(a[indexA]);
    const keyB = classB === CLASS_LETTER ? weightB : otherWeight(b[indexB]);
    if (keyA !== keyB) {
      return keyA < keyB ? -1 : 1;
    }
    indexA++;
    indexB++;
  }
  if (indexA < a.length) {
    return 1;
  }
  return indexB < b.length ? -1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------------
// Parsing: a query as the terms that must match.

export interface Column {
  key: string;
  /** The header shown to the user, which a column term can use as well as the key. */
  name?: string | null;
  /** Searched only by a term that names it, e.g. a hidden column. */
  namedOnly?: boolean;
  /** Multiplies the similarity of a match in this column (default 1). */
  weight?: number;
}

interface ParsedColumn {
  key: number[];
  name: number[];
  namedOnly: boolean;
  weight: number;
}

const MARK_LAZY = -1;
const MARK_GREEDY = -2;
const MARK_NOT_AFTER = -3;

/** A name as it is compared: trimmed, folded, without accents or lone combining marks. */
function normalizeName(units: number[]): number[] {
  const trimmed = trimUnits(units);
  const name: number[] = [];
  for (let index = 0; index < trimmed.length; index++) {
    const base = stripAccents(fold(trimmed[index]));
    if (base < FIRST_MARK || base > LAST_MARK) {
      name.push(base);
    }
  }
  return name;
}

function sameUnits(a: number[], b: number[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    if (a[index] !== b[index]) {
      return false;
    }
  }
  return true;
}

function beginsWith(units: number[], beginning: number[]): boolean {
  if (units.length < beginning.length) {
    return false;
  }
  for (let index = 0; index < beginning.length; index++) {
    if (units[index] !== beginning[index]) {
      return false;
    }
  }
  return true;
}

/**
 * The columns with exactly this key or header; without any, the one column whose key or header begins with it.
 * A beginning that several columns share names none.
 */
function namedColumns(name: number[], columns: ParsedColumn[]): number[] {
  for (let index = 0; index < name.length; index++) {
    if (name[index] < 0) {
      return [];
    }
  }
  const wanted = normalizeName(name);
  if (wanted.length === 0) {
    return [];
  }
  const exact: number[] = [];
  const beginning: number[] = [];
  for (let index = 0; index < columns.length; index++) {
    const column = columns[index];
    if (sameUnits(column.key, wanted) || sameUnits(column.name, wanted)) {
      exact.push(index);
    }
    if (beginsWith(column.key, wanted) || beginsWith(column.name, wanted)) {
      beginning.push(index);
    }
  }
  if (exact.length > 0) {
    return exact;
  }
  return beginning.length === 1 ? beginning : [];
}

function termSearchType(hasMarker: boolean, startsWith: boolean, endsWith: boolean): SearchType {
  if (hasMarker) {
    return SearchType.regex;
  }
  if (startsWith && endsWith) {
    return SearchType.equals;
  }
  if (startsWith) {
    return SearchType.startsWith;
  }
  return endsWith ? SearchType.endsWith : SearchType.contains;
}

function foldAll(units: number[]): number[] {
  const folded: number[] = [];
  for (let index = 0; index < units.length; index++) {
    folded.push(fold(units[index]));
  }
  return folded;
}

function emptyPiece(): Element[] {
  // A piece without text still counts: it matches nothing, at its place.
  const nothing = element(KIND_CHAR);
  nothing.alternatives = [[]];
  return [nothing];
}

function newPattern(searchType: SearchType, columns: number[] | null, separators = false): Pattern {
  return { elements: [], wildcards: [], text: [], searchType, columns, comparison: null, inverted: false, separators, strict: [], required: "", plain: [], plainRuns: [], remembers: false, fastLongest: 0, fast: null, fastStrict: null, chains: false, chain: null, strictChain: null, fastPieces: null, fastReadsToEnd: true, fastOrUnfit: null, searched: [], typoUnits: [], mostTypos: 0 };
}

/** A term's text (code points and markers) as a pattern in `columns`. */
function buildPattern(text: number[], startsWith: boolean, endsWith: boolean, columns: number[] | null, separators: boolean): Pattern {
  const pattern = newPattern(SearchType.contains, columns, separators);
  // A piece: its elements as the search matches them, and as a direct match has them.
  const addPiece = (elements: Element[], strict: Element[], wildcard: boolean) => {
    elements[0].piece = pattern.wildcards.length;
    pattern.wildcards.push(wildcard);
    for (let index = 0; index < elements.length; index++) {
      pattern.elements.push(elements[index]);
    }
    for (let index = 0; index < strict.length; index++) {
      pattern.strict.push(strict[index]);
    }
  };
  const addWritten = (written: number[]) => {
    const elements = literalElements(written, false, separators);
    addPiece(elements.length > 0 ? elements : emptyPiece(), literalElements(written, true, separators), false);
    for (let index = 0; index < written.length; index++) {
      pattern.text.push(fold(written[index]));
    }
  };

  // The text between the markers: parts[0], then one part after each marker.
  const parts: number[][] = [[]];
  const markers: number[] = [];
  for (let index = 0; index < text.length; index++) {
    if (text[index] < 0) {
      markers.push(text[index]);
      parts.push([]);
    } else {
      parts[parts.length - 1].push(text[index]);
    }
  }

  // An exclusion with nothing before it holds at the end of any value, so it is read from the value's start.
  if (startsWith) {
    addPiece([element(KIND_START), element(KIND_SPACES)], [element(KIND_START), element(KIND_SPACES)], false);
  } else if (markers.length > 0 && markers[0] === MARK_NOT_AFTER && parts[0].length === 0) {
    addPiece([element(KIND_START)], [element(KIND_START)], false);
  }
  addWritten(parts[0]);
  for (let index = 0; index < markers.length; index++) {
    if (markers[index] === MARK_NOT_AFTER) {
      // The text up to the next marker must not come after this point; it is not written text.
      const excluded = trimUnits(parts[index + 1]);
      if (excluded.length > 0) {
        const notAfter = element(KIND_NOT_AFTER);
        notAfter.excluded = literalElements(excluded, false, separators);
        const strict = element(KIND_NOT_AFTER);
        strict.excluded = notAfter.excluded;
        addPiece([notAfter], [strict], false);
      }
    } else {
      const kind = markers[index] === MARK_GREEDY ? KIND_GREEDY : KIND_LAZY;
      addPiece([element(kind)], [element(kind)], true);
      addWritten(parts[index + 1]);
    }
  }
  if (endsWith) {
    addPiece([element(KIND_SPACES), element(KIND_END)], [element(KIND_SPACES), element(KIND_END)], false);
  }
  pattern.searchType = termSearchType(markers.length > 0, startsWith, endsWith);
  pattern.required = requiredText(pattern.elements);
  setPlain(pattern);
  pattern.remembers = remembersFailures(pattern.elements);
  setTypos(pattern);
  setFast(pattern);
  return pattern;
}

const OPERATORS = ["<=", ">=", "=<", "=>", "<", ">"];

/** The operator written at `at`: its index in OPERATORS, or -1. */
function operatorAt(body: number[], at: number): number {
  for (let index = 0; index < OPERATORS.length; index++) {
    const operator = OPERATORS[index];
    let fits = at + operator.length <= body.length;
    for (let offset = 0; fits && offset < operator.length; offset++) {
      if (body[at + offset] !== operator.charCodeAt(offset)) {
        fits = false;
      }
    }
    if (fits) {
      return index;
    }
  }
  return -1;
}

interface ComparisonTerm {
  name: number[];
  operator: string;
  operand: number[];
}

/** `name < value`, with or without a colon after the name, the name starting at `from`: the shortest name that fits. */
function comparisonFrom(body: number[], from: number): ComparisonTerm | null {
  // Where the whitespace at or after the name's end stops: found once per run of whitespace, not once per name.
  let afterSpace = -1;
  for (let nameEnd = from + 1; nameEnd <= body.length; nameEnd++) {
    const last = body[nameEnd - 1];
    if (last === 0x3c || last === 0x3e || last === 0x3a) {
      return null;
    }
    if (nameEnd >= afterSpace) {
      afterSpace = skipWhitespace(body, nameEnd);
    }
    let at = afterSpace;
    if (at < body.length && body[at] === 0x3a) {
      at = skipWhitespace(body, at + 1);
    }
    const operator = operatorAt(body, at);
    if (operator >= 0) {
      const written = OPERATORS[operator];
      const operand = body.slice(skipWhitespace(body, at + written.length));
      return { name: body.slice(from, nameEnd), operator: written === "=<" ? "<=" : written === "=>" ? ">=" : written, operand };
    }
  }
  return null;
}

/** Whether this can be the name of a column: text without markers that is more than whitespace. */
function canName(name: number[]): boolean {
  return name.every((unit) => unit >= 0) && normalizeName(name).length > 0;
}

/** A parsed term; compile sets the rest. */
function newTerm(patterns: Pattern[], negated: boolean, unknownColumn: boolean): Term {
  return { patterns, negated, markOnly: false, unknownColumn, start: 0, end: 0 };
}

/** null for a term that asks for nothing (yet), e.g. "^" or "prio:". */
function parseTerm(source: number[], columns: ParsedColumn[], separators: boolean): Term | null {
  // A leading "-" is "^"; a trailing "@", "£" or "€" is "$".
  let startsWith = source.length > 0 && source[0] === 0x2d;
  const lastUnit = source.length > 0 ? source[source.length - 1] : 0;
  let endsWith = lastUnit === 0x40 || lastUnit === 0xa3 || lastUnit === 0x20ac;
  const from = startsWith ? 1 : 0;
  const to = Math.max(from, endsWith ? source.length - 1 : source.length);
  const written = source.slice(from, to);

  // The markers. A "!" that begins the term, or the value after its first colon, is short for "*!":
  // nothing but whitespace and "^" may stand between it and the term's start or that colon.
  const text: number[] = [];
  let bangMayExclude = true;
  let colonSeen = false;
  let index = 0;
  while (index < written.length) {
    const codePoint = written[index];
    const next = index + 1 < written.length ? written[index + 1] : -1;
    if (codePoint === 0x5c && (next === 0x5e || next === 0x24 || next === 0x2a || next === 0x25 || next === 0x26 || next === 0x21 || next === 0x7e)) {
      text.push(next);
      bangMayExclude = false;
      index += 2;
      continue;
    }
    if (codePoint === 0x5e) {
      startsWith = true;
      index++;
      continue;
    }
    if (codePoint === 0x24) {
      endsWith = true;
      bangMayExclude = false;
      index++;
      continue;
    }
    if (codePoint === 0x2a || codePoint === 0x25) {
      let end = index;
      while (end < written.length && (written[end] === 0x2a || written[end] === 0x25)) {
        end++;
      }
      if (end < written.length && written[end] === 0x21) {
        text.push(MARK_NOT_AFTER);
        end++;
      } else {
        text.push(end - index > 1 ? MARK_GREEDY : MARK_LAZY);
      }
      bangMayExclude = false;
      index = end;
      continue;
    }
    if (codePoint === 0x21 && bangMayExclude) {
      text.push(MARK_NOT_AFTER);
      bangMayExclude = false;
      index++;
      continue;
    }
    text.push(codePoint);
    if (codePoint === 0x3a && !colonSeen) {
      colonSeen = true;
      bangMayExclude = true;
    } else if (!isWhitespace(codePoint)) {
      bangMayExclude = false;
    }
    index++;
  }

  // A row may match a term in one column and not in another, so an exclusion at the start is read for the whole row.
  const trimmed = trimMarked(text);
  const negated = trimmed.length > 0 && trimmed[0] === MARK_NOT_AFTER;
  const body = trimMarked(negated ? trimmed.slice(1) : trimmed);
  if (body.length === 0) {
    return null;
  }

  // A comparison: only when the name before the operator is a column.
  let hasMarker = false;
  for (let unit = 0; unit < body.length; unit++) {
    if (body[unit] < 0) {
      hasMarker = true;
    }
  }
  let unknownColumn = false;
  if (!hasMarker) {
    let comparison = body[0] === 0x5c ? comparisonFrom(body, 1) : null;
    if (comparison === null) {
      comparison = comparisonFrom(body, 0);
    }
    if (comparison !== null) {
      const named = namedColumns(comparison.name, columns);
      if (named.length > 0) {
        const operand = trimUnits(comparison.operand);
        if (operand.length === 0) {
          return null;
        }
        const pattern = newPattern(SearchType.equals, named);
        pattern.comparison = comparisonOf(comparison.operator, operand);
        return newTerm([pattern], negated, false);
      }
      unknownColumn = canName(comparison.name);
    }
  }

  const anywhere = buildPattern(body, startsWith, endsWith, null, separators);
  let colon = -1;
  for (let unit = 0; unit < body.length && colon < 0; unit++) {
    if (body[unit] === 0x3a) {
      colon = unit;
    }
  }
  if (colon < 0) {
    return newTerm([anywhere], negated, unknownColumn);
  }
  const columnsOnly = body[0] === 0x5c;
  const name = body.slice(columnsOnly ? 1 : 0, colon);
  const named = namedColumns(name, columns);
  if (named.length === 0) {
    return newTerm([anywhere], negated, unknownColumn || canName(name));
  }
  const value = trimMarked(body.slice(colon + 1));
  const valueNegated = value.length > 0 && value[0] === MARK_NOT_AFTER;
  const excluded = trimMarked(valueNegated ? value.slice(1) : value);
  if (excluded.length === 0) {
    return null;
  }
  const inColumns = buildPattern(excluded, startsWith, endsWith, named, separators);
  if (valueNegated) {
    return newTerm([inColumns], !negated, false);
  }
  return newTerm(columnsOnly ? [inColumns] : [inColumns, anywhere], negated, false);
}

/** Without the whitespace around it; a marker is not whitespace. */
function trimMarked(text: number[]): number[] {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] >= 0 && isWhitespace(text[start])) {
    start++;
  }
  while (end > start && text[end - 1] >= 0 && isWhitespace(text[end - 1])) {
    end--;
  }
  return text.slice(start, end);
}

/** [start, end) of the query's "|" parts, trimmed, without empty ones. */
function splitParts(units: number[]): [number, number][] {
  const parts: [number, number][] = [];
  let start = 0;
  for (let index = 0; index <= units.length; index++) {
    if (index === units.length || units[index] === 0x7c) {
      const range = trimmedRange(units, start, index);
      if (range[0] < range[1]) {
        parts.push(range);
      }
      start = index + 1;
    }
  }
  return parts;
}

/** [start, end) of the terms between unescaped "&" (so "&&" too) in a part, without empty ones; "\&" is the character. */
function splitTerms(units: number[], part: [number, number]): [number, number][] {
  const terms: [number, number][] = [];
  let start = part[0];
  let index = part[0];
  while (index <= part[1]) {
    if (index === part[1] || units[index] === 0x26) {
      if (start < index) {
        terms.push([start, index]);
      }
      start = index + 1;
      index++;
    } else {
      index += units[index] === 0x5c && index + 1 < part[1] && units[index + 1] === 0x26 ? 2 : 1;
    }
  }
  return terms;
}

/** A compiled query: the "|" parts, each as the terms that must all match. */
export interface Query {
  parts: Term[][];
  columns: ParsedColumn[];
  columnKeys: string[];
  /** Nothing but whitespace and "|". */
  blank: boolean;
  /** See Options. */
  looseWeight: number;
  /** See Options. */
  typos: Typos;
  /** Whether the query finds typos now: compiled with `always`, or made by withTypos. */
  findsTypos: boolean;
}

/** When a search also finds values that are written almost as the query. */
export const Typos = {
  /** When no row of a list matches. A search of one row (matches, score) finds no typos. */
  fallback: "fallback",
  /** In every search; such matches rank below the others. */
  always: "always",
  /** Never. */
  off: "off",
} as const;
export type Typos = (typeof Typos)[keyof typeof Typos];

/** What a query does with the separators of a value and of what was written: whitespace, "_" and "-". */
export const Separators = {
  /** As written: only whitespace is optional ("post nord" finds PostNord, "x-wing" needs the hyphen). */
  literal: "literal",
  /** Optional between any two written characters, so "xwing", "x wing" and "x-wing" all find "X_Wing" and "X-wing". */
  ignore: "ignore",
} as const;
export type Separators = (typeof Separators)[keyof typeof Separators];

function separatorsOf(options: Options | undefined): boolean {
  const separators = options?.separators ?? Separators.literal;
  if (!Object.prototype.hasOwnProperty.call(Separators, separators)) {
    throw new RangeError(`Not a way to treat separators: ${String(separators)}`);
  }
  return separators === Separators.ignore;
}

/** How a query searches and ranks. */
export interface Options {
  /** What separators are: `literal` (when not given) or `ignore`. */
  separators?: Separators;
  /** When typos are found: `fallback` (when not given), `always` or `off`. */
  typos?: Typos;
  /**
   * Multiplies the similarity of a match that is not direct: found only through an optional accent, optional
   * spacing or another alternative of what was written. 0.9 when not given; 1 ranks such matches as direct ones.
   */
  looseWeight?: number;
}

const LOOSE_WEIGHT = 0.9;

function parseColumns(columns: readonly Column[]): ParsedColumn[] {
  const parsed: ParsedColumn[] = [];
  for (let index = 0; index < columns.length; index++) {
    const column = columns[index];
    parsed.push({
      key: normalizeName(decode(column.key).raw),
      name: normalizeName(decode(column.name ?? "").raw),
      namedOnly: column.namedOnly === true,
      weight: column.weight ?? 1,
    });
  }
  return parsed;
}

function columnKeys(columns: readonly Column[]): string[] {
  const keys: string[] = [];
  for (let index = 0; index < columns.length; index++) {
    keys.push(columns[index].key);
  }
  return keys;
}

function newQuery(parts: Term[][], parsedColumns: ParsedColumn[], columns: readonly Column[], blank: boolean, options: Options | undefined): Query {
  const typos = options?.typos ?? Typos.fallback;
  if (!Object.prototype.hasOwnProperty.call(Typos, typos)) {
    throw new RangeError(`Not a way to find typos: ${String(typos)}`);
  }
  for (let part = 0; part < parts.length; part++) {
    for (let term = 0; term < parts[part].length; term++) {
      for (let index = 0; index < parts[part][term].patterns.length; index++) {
        setSearched(parts[part][term].patterns[index], parsedColumns);
      }
    }
  }
  return { parts, columns: parsedColumns, columnKeys: columnKeys(columns), blank, looseWeight: options?.looseWeight ?? LOOSE_WEIGHT, typos, findsTypos: typos === Typos.always };
}

/** The query in the search syntax. `columns` describes a row's values in order. */
export function compile(query: string, columns: readonly Column[], options?: Options): Query {
  const separators = separatorsOf(options);
  const text = decode(query);
  const units = text.raw;
  const parsedColumns = parseColumns(columns);
  const ranges = splitParts(units);
  const parts: Term[][] = [];
  let everyTermMarksOnly = false;
  for (let index = 0; index < ranges.length; index++) {
    const terms: Term[] = [];
    const sources = splitTerms(units, ranges[index]);
    for (let source = 0; source < sources.length; source++) {
      const [start, end] = trimmedRange(units, sources[source][0], sources[source][1]);
      const trimmed = units.slice(start, end);
      // A leading "~" marks the term without filtering; "~~" at the start of the query does so for every term.
      let tildes = 0;
      while (tildes < trimmed.length && trimmed[tildes] === 0x7e) {
        tildes++;
      }
      if (index === 0 && source === 0 && tildes >= 2) {
        everyTermMarksOnly = true;
      }
      const term = parseTerm(trimUnits(trimmed.slice(tildes)), parsedColumns, separators);
      if (term !== null) {
        term.markOnly = everyTermMarksOnly || tildes > 0;
        term.start = text.offsets[start];
        term.end = text.offsets[end];
        terms.push(term);
      }
    }
    if (terms.length > 0) {
      parts.push(terms);
    }
  }
  return newQuery(parts, parsedColumns, columns, ranges.length === 0, options);
}

/**
 * The query as plain text: each "|" part is searched as it is written, by one search type (contains, equals,
 * notEquals, startsWith or endsWith) in the columns that are not `namedOnly`.
 */
export function compileLiteral(query: string, searchType: LiteralSearchType, columns: readonly Column[], options?: Options): Query {
  if ((searchType as SearchType) === SearchType.regex || !Object.prototype.hasOwnProperty.call(SearchType, searchType)) {
    throw new RangeError(`Not a search type for plain text: ${String(searchType)}`);
  }
  const separators = separatorsOf(options);
  const text = decode(query);
  const units = text.raw;
  const ranges = splitParts(units);
  const parts: Term[][] = [];
  for (let index = 0; index < ranges.length; index++) {
    const written = units.slice(ranges[index][0], ranges[index][1]);
    const pattern = newPattern(searchType, null, separators);
    pattern.wildcards = [false];
    pattern.text = foldAll(written);
    pattern.inverted = searchType === SearchType.notEquals;
    const atStart = searchType === SearchType.startsWith || searchType === SearchType.equals || searchType === SearchType.notEquals;
    const atEnd = searchType === SearchType.endsWith || searchType === SearchType.equals || searchType === SearchType.notEquals;
    if (atStart) {
      pattern.elements.push(element(KIND_START));
      pattern.strict.push(element(KIND_START));
    }
    const elements = literalElements(written, false, separators);
    for (let unit = 0; unit < elements.length; unit++) {
      pattern.elements.push(elements[unit]);
    }
    const strict = literalElements(written, true, separators);
    for (let unit = 0; unit < strict.length; unit++) {
      pattern.strict.push(strict[unit]);
    }
    if (atEnd) {
      pattern.elements.push(element(KIND_END));
      pattern.strict.push(element(KIND_END));
    }
    pattern.elements[0].piece = 0;
    // A value without the text matches a notEquals pattern, so nothing can be required of it.
    pattern.required = pattern.inverted ? "" : requiredText(pattern.elements);
    if (!pattern.inverted) {
      setPlain(pattern);
    }
    pattern.remembers = remembersFailures(pattern.elements);
    setTypos(pattern);
    setFast(pattern);
    parts.push([{ patterns: [pattern], negated: false, markOnly: false, unknownColumn: false, start: text.offsets[ranges[index][0]], end: text.offsets[ranges[index][1]] }]);
  }
  return newQuery(parts, parseColumns(columns), columns, ranges.length === 0, options);
}

/** The query's "|" parts as text: trimmed, without empty ones. */
export function splitQuery(query: string): string[] {
  const text = decode(query);
  const ranges = splitParts(text.raw);
  const parts: string[] = [];
  for (let index = 0; index < ranges.length; index++) {
    parts.push(query.slice(text.offsets[ranges[index][0]], text.offsets[ranges[index][1]]));
  }
  return parts;
}

// ---------------------------------------------------------------------------------------------------------------------
// Typos: a value that has almost what was written.

/** In Pattern.typoUnits: whitespace the value may have here, or not. */
const OPTIONAL_SPACE = -1;
/** The fewest written characters a match may have one typo in, and two. */
const ONE_TYPO_FROM = 4;
const TWO_TYPOS_FROM = 8;

/** A unit as typos are counted: without case and accent. */
function plainUnit(folded: number): number {
  return folded < 0x80 ? folded : fold(stripAccents(folded));
}

/**
 * Pattern.typoUnits and Pattern.mostTypos. Only plain text has typos: an anchor, a wildcard or a search type asks for
 * exactly what is written, and one digit more or less is another number.
 */
function setTypos(pattern: Pattern): void {
  if (pattern.searchType !== SearchType.contains) {
    return;
  }
  // The text's characters, with the optional spaces of the elements between them.
  const units: number[] = [];
  let written = 0;
  let at = 0;
  for (let index = 0; index < pattern.elements.length; index++) {
    if (pattern.elements[index].kind === KIND_SPACES) {
      units.push(OPTIONAL_SPACE);
      continue;
    }
    if (pattern.elements[index].kind === KIND_SEPARATORS) {
      // Between written characters only a value's separators may stand; what was written as one is optional space.
      if (at < pattern.text.length && isSeparator(pattern.text[at])) {
        units.push(OPTIONAL_SPACE);
      }
      continue;
    }
    while (at < pattern.text.length && (pattern.separators ? isSeparator(pattern.text[at]) : isWhitespace(pattern.text[at]))) {
      at++;
    }
    if (at === pattern.text.length || (pattern.text[at] >= 0x30 && pattern.text[at] <= 0x39)) {
      return;
    }
    units.push(plainUnit(pattern.text[at]));
    written++;
    at++;
  }
  pattern.typoUnits = units;
  pattern.mostTypos = written >= TWO_TYPOS_FROM ? 2 : written >= ONE_TYPO_FROM ? 1 : 0;
}

/** A bit for each letter a–z; 0 for any other unit. */
function letterBit(unit: number): number {
  return unit >= 0x61 && unit <= 0x7a ? 1 << (unit - 0x61) : 0;
}

interface TypoMatch {
  typos: number;
  start: number;
  end: number;
}

/**
 * The part of the value that is the pattern's text with the fewest typos, at most mostTypos; null without one. Of
 * those with as few, the one that starts first, and of those the longest. A typo is a character missing, added,
 * replaced by another that is not whitespace, or swapped with the one after it.
 *
 * A table with a row per written character and a column per position: the fewest typos, then the first start, of the
 * text so far ending there. Both are one number, typos * width + start, so the lower number is the better match.
 */
function typoMatch(pattern: Pattern, text: Text): TypoMatch | null {
  const most = pattern.mostTypos;
  if (most === 0) {
    return null;
  }
  const length = text.folded.length;
  const units = pattern.typoUnits;
  // Where separators are ignored, a value's cost nothing between the characters matched, and a written one is any run of them.
  const skipsSeparators = pattern.separators;
  const width = length + 1;
  const tooMany = (most + 1) * width;
  const value: number[] = new Array(length);
  let letters = 0;
  for (let index = 0; index < length; index++) {
    value[index] = plainUnit(text.folded[index]);
    letters |= letterBit(value[index]);
  }
  // Every written letter that the value does not have anywhere is a typo of its own: this rules most values out.
  let missing = 0;
  for (let index = 0; index < units.length; index++) {
    if ((letterBit(units[index]) & ~letters) !== 0) {
      missing++;
    }
  }
  if (missing > most) {
    return null;
  }
  let beforeLast: number[] = new Array(width);
  let last: number[] = new Array(width);
  let current: number[] = new Array(width);
  for (let position = 0; position <= length; position++) {
    last[position] = position;
  }
  let lastFits = true;
  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    const before = index > 0 ? units[index - 1] : OPTIONAL_SPACE;
    let fits = false;
    current[0] = unit === OPTIONAL_SPACE ? last[0] : last[0] + width;
    if (current[0] < tooMany) {
      fits = true;
    }
    for (let position = 1; position <= length; position++) {
      const found = value[position - 1];
      let best = last[position];
      if (unit === OPTIONAL_SPACE) {
        if (current[position - 1] < best && (skipsSeparators ? isSeparator(found) : isWhitespace(found))) {
          best = current[position - 1];
        }
      } else {
        // The character missing in the value, or one added there.
        best = Math.min(best, current[position - 1]) + width;
        if (found === unit) {
          best = Math.min(best, last[position - 1]);
        } else if (last[position - 1] + width < best && !isWhitespace(found)) {
          best = last[position - 1] + width;
        }
        if (position > 1 && before !== OPTIONAL_SPACE && found === before && value[position - 2] === unit) {
          best = Math.min(best, beforeLast[position - 2] + width);
        }
        if (skipsSeparators && current[position - 1] < best && isSeparator(found)) {
          best = current[position - 1];
        }
      }
      current[position] = best;
      if (best < tooMany) {
        fits = true;
      }
    }
    // A row comes from the two before it, so nothing fits after two that do not.
    if (!fits && !lastFits) {
      return null;
    }
    lastFits = fits;
    const reused = beforeLast;
    beforeLast = last;
    last = current;
    current = reused;
  }
  let best = tooMany;
  let end = -1;
  for (let position = 0; position <= length; position++) {
    if (last[position] < tooMany && last[position] <= best) {
      best = last[position];
      end = position;
    }
  }
  return end < 0 ? null : { typos: Math.floor(best / width), start: best % width, end };
}

/**
 * The query as it also finds typos; null when that would find nothing more: typos are off, the query finds them
 * already, or no term of it can have one. For a caller that searches a list itself: search with this when no row matched.
 */
export function withTypos(query: Query): Query | null {
  if (query.typos === Typos.off || query.findsTypos) {
    return null;
  }
  const canHaveTypos = query.parts.some((terms) => terms.some((term) => !term.negated && term.patterns.some((pattern) => pattern.mostTypos > 0)));
  return canHaveTypos ? { ...query, findsTypos: true } : null;
}

/**
 * The query to search these rows with: itself, or withTypos' when typos are the fallback and no row matches. Matches,
 * scores, marks and explanations of the rows with it agree; its `findsTypos` says which one it is.
 */
export function forRows(query: Query, rows: readonly (readonly unknown[])[]): Query {
  const tolerant = withTypos(query);
  return tolerant === null || rows.some((values) => matches(query, values)) ? query : tolerant;
}

// ---------------------------------------------------------------------------------------------------------------------
// Matching and ranking a row.

/**
 * A row's values, each read as text, decoded and lower-cased once and only when a term needs it. Most rows are
 * decided by a RegExp on their values as they are, so the lists are made on first use.
 */
export interface Row {
  /** The values in the columns' order; or, with `keys`, an item whose values are read by key. */
  values: readonly unknown[] | Readonly<Record<string, unknown>>;
  /** The keys of an item's values, in the columns' order; null when `values` is an array. */
  keys: readonly string[] | null;
  /** How many values the row has. */
  count: number;
  texts: (Text | null | undefined)[] | null;
  lowers: (string | undefined)[] | null;
  /** fastFits of the first FITS_REMEMBERED values: which are known, and which of those fit. */
  fitsKnown: number;
  fits: number;
}

/** The values whose fastFits a row remembers, as bits. */
const FITS_REMEMBERED = 30;

export function newRow(values: readonly unknown[]): Row {
  return { values, keys: null, count: values.length, texts: null, lowers: null, fitsKnown: 0, fits: 0 };
}

/** The row of an item, read by the keys; it is reused for the next item by `rowOf`. */
export function itemRow(keys: readonly string[]): Row {
  return { values: [], keys, count: keys.length, texts: null, lowers: null, fitsKnown: 0, fits: 0 };
}

/** The row, emptied, for this item. */
export function rowOf(row: Row, item: Row["values"]): Row {
  row.values = item;
  row.texts = null;
  row.lowers = null;
  row.fitsKnown = 0;
  row.fits = 0;
  return row;
}

/** The row's value at `index` as text: null and undefined are missing, anything else is its String(). */
function valueAt(row: Row, index: number): string | null {
  let value: unknown = null;
  if (index < row.count) {
    value = row.keys === null ? (row.values as readonly unknown[])[index] : (row.values as Readonly<Record<string, unknown>>)[row.keys[index]];
  }
  if (typeof value === "string") {
    return value;
  }
  return value === null || value === undefined ? null : String(value);
}

function lowerAt(row: Row, index: number, value: string): string {
  if (row.lowers === null) {
    row.lowers = [];
  }
  let lower = row.lowers[index];
  if (lower === undefined) {
    lower = value.toLowerCase();
    row.lowers[index] = lower;
  }
  return lower;
}

function textAt(row: Row, index: number): Text | null {
  if (index >= row.count) {
    return null;
  }
  if (row.texts === null) {
    row.texts = [];
  }
  let text = row.texts[index];
  if (text === undefined) {
    const value = valueAt(row, index);
    text = value === null ? null : decode(value);
    row.texts[index] = text;
  }
  return text;
}

/** Pattern.searched: for each of the query's columns, whether the pattern searches it. */
function setSearched(pattern: Pattern, columns: ParsedColumn[]): void {
  pattern.searched = [];
  for (let column = 0; column < columns.length; column++) {
    let searched = false;
    if (pattern.columns !== null) {
      for (let index = 0; index < pattern.columns.length; index++) {
        searched = searched || pattern.columns[index] === column;
      }
    } else {
      searched = !columns[column].namedOnly;
    }
    pattern.searched.push(searched);
  }
}

/** Whether the pattern searches the column; a value beyond the query's columns is searched by a pattern for every column. */
function searchesColumn(pattern: Pattern, column: number): boolean {
  return column < pattern.searched.length ? pattern.searched[column] : pattern.columns === null;
}

const EMPTY: Text = { raw: [], folded: [], offsets: [0] };

/**
 * Whether the pattern matches the row's value at `column`. A missing value (null) is tested by a comparison only,
 * as empty. A value without the text the pattern requires is not decoded.
 */
function testPattern(pattern: Pattern, row: Row, column: number): boolean {
  if (pattern.comparison !== null) {
    const text = textAt(row, column);
    return holds(pattern.comparison, text === null ? EMPTY : text);
  }
  const value = valueAt(row, column);
  if (value === null) {
    return false;
  }
  // One scan for the pattern or for a unit that would keep its RegExp from deciding (fastFits) decides most values:
  // a value with neither has no match, and a match that comes first and is followed by no combining mark is one.
  if (pattern.fastReadsToEnd && (pattern.fastLongest === Infinity || (value.length <= pattern.fastLongest && value.length <= MOST_FUSED_WILDCARD_LENGTH))) {
    const found = missingOrUnfitOf(pattern).exec(value);
    if (found === null) {
      return pattern.inverted;
    }
    if (found[1] === undefined && fitsAround(value, found.index, found.index + found[0].length)) {
      return !pattern.inverted;
    }
  }
  if (fastSearches(pattern, row, column, value)) {
    // A pattern with wildcards: the chain rules most values out, and decides where its parts cover fixed lengths;
    // beyond the RegExp's bounds, what it does not decide the elements do.
    const chain = pattern.chains ? chainOf(pattern, false) : null;
    if (chain !== null && (chain.fixed || value.length > pattern.fastLongest)) {
      if (!chainFinds(chain, value, 0)) {
        return pattern.inverted;
      }
      if (chain.fixed) {
        return !pattern.inverted;
      }
    }
    if (value.length <= pattern.fastLongest) {
      const expression = fastOf(pattern);
      expression.lastIndex = 0;
      return expression.test(value) !== pattern.inverted;
    }
  }
  const required = requiredIn(value, lowerAt(row, column, value), pattern);
  if (required === REQUIRED_MISSING) {
    return false;
  }
  const text = textAt(row, column);
  if (text === null || (required === REQUIRED_IN_UNITS && !hasPlainUnits(text.folded, pattern))) {
    return false;
  }
  return (find(pattern.elements, text, 0, pattern.remembers) !== null) !== pattern.inverted;
}

/**
 * Whether the term matches the row. A row is read with its columns: one that has fewer values than there are columns
 * has missing values for the rest.
 */
function termMatches(term: Term, query: Query, row: Row): boolean {
  const count = Math.max(row.count, query.columns.length);
  for (let index = 0; index < term.patterns.length; index++) {
    const pattern = term.patterns[index];
    for (let column = 0; column < count; column++) {
      if (searchesColumn(pattern, column) && testPattern(pattern, row, column)) {
        return !term.negated;
      }
    }
  }
  return term.negated || (query.findsTypos && termTypos(term, row, count) !== null);
}

/** The first pattern and column where a term that is not negated matches with typos; null without one. */
function termTypos(term: Term, row: Row, columnCount: number): { pattern: Pattern; column: number; match: TypoMatch } | null {
  for (let index = 0; index < term.patterns.length; index++) {
    const pattern = term.patterns[index];
    for (let column = 0; pattern.mostTypos > 0 && column < columnCount; column++) {
      const text = searchesColumn(pattern, column) ? textAt(row, column) : null;
      const match = text === null ? null : typoMatch(pattern, text);
      if (match !== null) {
        return { pattern, column, match };
      }
    }
  }
  return null;
}

/**
 * Whether a row matches: any "|" part whose terms all match; a term that only marks ("~") is left out. Values are
 * tested one by one, so a term never spans two values; a column without a value is missing. A query without terms
 * matches everything.
 */
export function matches(query: Query, values: readonly unknown[]): boolean {
  return matchesRow(query, newRow(values));
}

/** matches, for a row made by itemRow and rowOf. */
export function matchesRow(query: Query, row: Row): boolean {
  if (query.parts.length === 0) {
    return true;
  }
  for (let part = 0; part < query.parts.length; part++) {
    const terms = query.parts[part];
    let all = true;
    for (let term = 0; term < terms.length && all; term++) {
      all = terms[term].markOnly || termMatches(terms[term], query, row);
    }
    if (all) {
      return true;
    }
  }
  return false;
}

export interface Score {
  /** The index of the column that matched. */
  column: number;
  similarity: number;
}

/**
 * How alike the value and what the pattern found in it are: 1 for the value itself, less the less of it matched and
 * the further in the match is. A match of exactly what was written (a direct match) counts in full; one found only
 * through an optional accent or spacing is multiplied by `looseWeight`.
 */
function similarityOf(pattern: Pattern, row: Row, column: number, looseWeight: number): number {
  if (pattern.comparison !== null) {
    return 1;
  }
  // The value through the pattern's RegExps when they fit it, else decoded (fastFits).
  const value = valueAt(row, column);
  const fast = value !== null && fastSearches(pattern, row, column, value) ? value : null;
  const decoded = fast === null ? (textAt(row, column) ?? EMPTY) : EMPTY;
  // In a value that fits, positions are the same in the string and in its units: what the RegExps cannot find within
  // their bounds, the elements find in the decoded value.
  const search = (strict: boolean, from: number): [number, number] | null => {
    if (fast !== null) {
      const found = fastFindIn(pattern, strict, fast, from);
      if (found !== undefined) {
        return found;
      }
    }
    return find(strict ? pattern.strict : pattern.elements, fast !== null ? textAt(row, column)! : decoded, from, pattern.remembers);
  };
  const findLoose = (from: number) => search(false, from);
  const length = fast !== null ? fast.length : decoded.raw.length;
  const ratio = length === 0 ? 1 : Math.min(1, pattern.text.length / length);
  if (pattern.searchType === SearchType.notEquals) {
    return ratio;
  }
  const direct = search(true, 0);
  let similarity = 1;
  if (pattern.searchType === SearchType.startsWith) {
    similarity = 0.95 + ratio * 0.05;
  } else if (pattern.searchType === SearchType.endsWith) {
    similarity = 0.85 + ratio * 0.15;
  } else if (pattern.searchType === SearchType.regex) {
    similarity = 0.5 + ratio * 0.5;
  } else if (pattern.searchType === SearchType.contains && !(fast !== null ? foldsTo(fast, pattern.text) : sameUnits(decoded.folded, pattern.text))) {
    // The direct match when there is one; else the first match that covers something. A match of nothing (every
    // written character was optional) ranks lowest.
    let span = direct;
    if (span === null || span[1] === span[0]) {
      span = findLoose(0);
      while (span !== null && span[1] === span[0]) {
        span = findLoose(span[0] + 1);
      }
    }
    if (span === null) {
      similarity = 0.3;
    } else {
      const before = span[0] === 0 ? 0 : fast !== null ? fast.charCodeAt(span[0] - 1) : decoded.raw[span[0] - 1];
      similarity = spanSimilarity(span[0], span[1], length, before, pattern.separators);
    }
  }
  return direct !== null ? similarity : similarity * looseWeight;
}

/** How alike a value of this length and a match in it are; `before` is the unit before the match. */
function spanSimilarity(start: number, end: number, length: number, before: number, separators: boolean): number {
  const matched = (end - start) / length;
  if (start === 0) {
    return 0.9 + matched * 0.1;
  }
  if (before === 0x20 || (separators && isSeparator(before))) {
    return 0.8 + matched * 0.2;
  }
  const base = 0.7 + matched * 0.3;
  const penalty = (start / length) * 0.5;
  return Math.max(0.3, base * (1 - penalty));
}

/** Below the lowest similarity of any other match (0.3 times the default loose weight). */
const TYPO_WEIGHT = 0.25;

/** The similarity of a match with typos: as another match at its place, less the larger a share of the text is typos. */
function typoSimilarity(pattern: Pattern, match: TypoMatch, text: Text): number {
  const before = match.start === 0 ? 0 : text.raw[match.start - 1];
  const right = 1 - match.typos / pattern.text.length;
  return spanSimilarity(match.start, match.end, text.raw.length, before, pattern.separators) * right * TYPO_WEIGHT;
}

function scoreTerm(term: Term, query: Query, row: Row): Score | null {
  const scored = scoreFilteringTerm(term, query, row);
  if (scored === null && term.markOnly && query.columns.length > 0) {
    // A term that only marks keeps the row, ranked below every row it found.
    return { column: 0, similarity: 0 };
  }
  return scored;
}

function scoreFilteringTerm(term: Term, query: Query, row: Row): Score | null {
  if (term.negated) {
    // As in matching: no value of the row may match, also those beyond the columns.
    return termMatches(term, query, row) && query.columns.length > 0 ? { column: 0, similarity: 1 } : null;
  }
  for (let index = 0; index < term.patterns.length; index++) {
    const pattern = term.patterns[index];
    for (let column = 0; column < query.columns.length; column++) {
      if (!searchesColumn(pattern, column)) {
        continue;
      }
      if (testPattern(pattern, row, column)) {
        return { column, similarity: similarityOf(pattern, row, column, query.looseWeight) * query.columns[column].weight };
      }
    }
  }
  const typos = query.findsTypos ? termTypos(term, row, query.columns.length) : null;
  if (typos === null) {
    return null;
  }
  const similarity = typoSimilarity(typos.pattern, typos.match, textAt(row, typos.column)!);
  return { column: typos.column, similarity: similarity * query.columns[typos.column].weight };
}

/**
 * The row's match with its similarity: of the first matching column, the weakest of a part's "&" terms, the best
 * of the "|" parts. Only the values of the query's columns rank (an excluded term still looks at every value, as
 * matching does, so a row that ranks also matches). A term that only marks ("~") and finds nothing ranks 0 in the
 * first column, so the rows it found rank first. null when the row does not match; a blank
 * query ranks nothing, one without any terms (e.g. "^") everything, as a match of the first column.
 */
export function score(query: Query, values: readonly unknown[]): Score | null {
  return scoreRow(query, newRow(values));
}

/** score, for a row made by itemRow and rowOf. */
export function scoreRow(query: Query, row: Row): Score | null {
  if (query.parts.length === 0) {
    return query.blank || query.columns.length === 0 ? null : { column: 0, similarity: 1 };
  }
  let best: Score | null = null;
  for (let part = 0; part < query.parts.length; part++) {
    const terms = query.parts[part];
    let weakest: Score | null = null;
    for (let term = 0; term < terms.length; term++) {
      const scored = scoreTerm(terms[term], query, row);
      if (scored === null) {
        weakest = null;
        break;
      }
      if (weakest === null || scored.similarity < weakest.similarity) {
        weakest = scored;
      }
    }
    if (weakest !== null && (best === null || weakest.similarity > best.similarity)) {
      best = weakest;
    }
  }
  return best;
}

export interface Ranked extends Score {
  /** The index of the row in the rows given. */
  row: number;
}

/**
 * The rows that match, best first: by similarity, highest first, rows of equal similarity in their given order. Each
 * comes with its index and its score, as score() gives it; a blank query ranks nothing. When no row matches and typos
 * are the fallback, the rows are searched again with typos (forRows gives the query that was used).
 */
export function rank(query: Query, rows: readonly (readonly (string | null | undefined)[])[]): Ranked[] {
  const ranked: Ranked[] = [];
  for (let row = 0; row < rows.length; row++) {
    const scored = score(query, rows[row]);
    if (scored !== null) {
      ranked.push({ row, column: scored.column, similarity: scored.similarity });
    }
  }
  const tolerant = ranked.length === 0 ? withTypos(query) : null;
  if (tolerant !== null) {
    return rank(tolerant, rows);
  }
  ranked.sort((a, b) => b.similarity - a.similarity || a.row - b.row);
  return ranked;
}

// ---------------------------------------------------------------------------------------------------------------------
// Telling what a query searches, and what it found in a row.

/** What a term does with the rows. */
export type TermKind = "filter" | "exclude" | "mark";

/** A term of a query, as the search understood it. */
export interface TermDescription {
  /** Which "|" part it is in, counted without the parts that ask for nothing. */
  part: number;
  /** Where the term is in the query string. */
  start: number;
  end: number;
  /** Whether rows need it (`filter`), must not have it (`exclude`), or are only marked and ranked by it (`mark`). */
  kind: TermKind;
  /** The indexes of every column it searches. */
  columns: number[];
  /** Those of them the term names ("prio:8"); empty when it names none. */
  namedColumns: number[];
  /** It is written with a name before ":" or a comparison that no column has (or several begin with), so it is searched as text. */
  unknownColumn: boolean;
  /** How many typos a match may have with this query; 0 for none. */
  typos: number;
}

/** The query's terms, in order; one that asks for nothing (yet), as "prio:", is left out. */
export function describe(query: Query): TermDescription[] {
  const described: TermDescription[] = [];
  for (let part = 0; part < query.parts.length; part++) {
    for (const term of query.parts[part]) {
      const columns: number[] = [];
      for (let column = 0; column < query.columns.length; column++) {
        if (term.patterns.some((pattern) => searchesColumn(pattern, column))) {
          columns.push(column);
        }
      }
      described.push({
        part,
        start: term.start,
        end: term.end,
        kind: term.markOnly ? "mark" : term.negated ? "exclude" : "filter",
        columns,
        // Only a term's first pattern can be for named columns.
        namedColumns: term.patterns[0].columns?.slice() ?? [],
        unknownColumn: term.unknownColumn,
        typos: query.findsTypos && !term.negated ? Math.max(...term.patterns.map((pattern) => pattern.mostTypos)) : 0,
      });
    }
  }
  return described;
}

/** How a value matches: `direct` as written, whatever the case; `loose` by an optional accent or spacing; or with a `typo`. */
export type MatchKind = "direct" | "loose" | "typo";

/** A column of a row that a term matches. */
export interface Hit {
  /** The term's index in describe()'s list. */
  term: number;
  /** The column's index. */
  column: number;
  match: MatchKind;
  /** How many typos: 0 unless `match` is "typo". */
  typos: number;
}

/**
 * Every column of the row that a term matches, by term and then by column; also for a row that does not match, and
 * for the terms of a "|" part that does not. An excluded term has no hits. To explain the rows of a list that typos
 * may have been needed for, give the query of forRows.
 */
export function explain(query: Query, values: readonly unknown[]): Hit[] {
  const row = newRow(values);
  const hits: Hit[] = [];
  let index = -1;
  for (const terms of query.parts) {
    for (const term of terms) {
      index++;
      for (let column = 0; !term.negated && column < query.columns.length; column++) {
        const hit = hitOf(term, query, row, column);
        if (hit !== null) {
          hits.push({ term: index, column, ...hit });
        }
      }
    }
  }
  return hits;
}

/** How the term matches the row's value in this column: its first pattern that does; null when none does. */
function hitOf(term: Term, query: Query, row: Row, column: number): { match: MatchKind; typos: number } | null {
  for (const pattern of term.patterns) {
    if (searchesColumn(pattern, column) && testPattern(pattern, row, column)) {
      const direct = pattern.comparison !== null || pattern.inverted || find(pattern.strict, textAt(row, column)!, 0, pattern.remembers) !== null;
      return { match: direct ? "direct" : "loose", typos: 0 };
    }
  }
  const text = query.findsTypos ? textAt(row, column) : null;
  for (const pattern of term.patterns) {
    const match = text !== null && searchesColumn(pattern, column) ? typoMatch(pattern, text) : null;
    if (match !== null) {
      return { match: "typo", typos: match.typos };
    }
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------------------------
// Marks: what a search matched in a text.

/** What a search marks in a text. */
export interface Highlight {
  patterns: Pattern[];
  comparisons: Comparison[];
  /** Whether a pattern that a text does not have is marked where the text has it with typos. */
  findsTypos: boolean;
  /** JavaScript only: the patterns as one RegExp, made on first use. */
  alternation?: Alternation;
  /** JavaScript only: how many values have been marked with it. */
  used?: number;
}

export interface Mark {
  /** In the string's own positions (UTF-16 here). */
  start: number;
  end: number;
  /** Covered by a wildcard, rather than written in the query. */
  wildcard: boolean;
}

const MIN_MARKED_LENGTH = 2;

/**
 * What the query marks in a text, or in the text of the column with this key; null when there is nothing to mark.
 * Excluded terms mark nothing; a term over every column needs two characters of text, a column term one.
 */
export function highlight(query: Query, columnKey: string | null | undefined): Highlight | null {
  let column = -1;
  for (let index = 0; index < query.columnKeys.length && column < 0; index++) {
    if (query.columnKeys[index] === columnKey) {
      column = index;
    }
  }
  const marked: Highlight = { patterns: [], comparisons: [], findsTypos: query.findsTypos };
  for (let part = 0; part < query.parts.length; part++) {
    for (let term = 0; term < query.parts[part].length; term++) {
      if (query.parts[part][term].negated) {
        continue;
      }
      const patterns = query.parts[part][term].patterns;
      for (let index = 0; index < patterns.length; index++) {
        const pattern = patterns[index];
        const searched = pattern.columns !== null ? column >= 0 && searchesColumn(pattern, column) : column < 0 || !query.columns[column].namedOnly;
        if (!searched) {
          continue;
        }
        if (pattern.comparison !== null) {
          marked.comparisons.push(pattern.comparison);
        } else if (pattern.text.length >= (pattern.columns !== null ? 1 : MIN_MARKED_LENGTH)) {
          marked.patterns.push(pattern);
        }
      }
    }
  }
  return marked.patterns.length === 0 && marked.comparisons.length === 0 ? null : marked;
}

/** Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them; null when there are none. */
export function literalHighlight(query: string): Highlight | null {
  const units = decode(query).raw;
  const ranges = splitParts(units);
  const marked: Highlight = { patterns: [], comparisons: [], findsTypos: false };
  for (let index = 0; index < ranges.length; index++) {
    const written = units.slice(ranges[index][0], ranges[index][1]);
    if (written.length < MIN_MARKED_LENGTH) {
      continue;
    }
    const pattern = newPattern(SearchType.contains, null);
    pattern.elements = literalElements(written, false, false);
    pattern.strict = literalElements(written, true, false);
    pattern.wildcards = [false];
    pattern.text = foldAll(written);
    pattern.elements[0].piece = 0;
    pattern.required = requiredText(pattern.elements);
    setPlain(pattern);
    pattern.remembers = remembersFailures(pattern.elements);
    marked.patterns.push(pattern);
  }
  return marked.patterns.length === 0 ? null : marked;
}

/**
 * The marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise every match of
 * the patterns, piece by piece, telling what a wildcard covered from the written text. With typos, also the place of
 * each pattern that matches nowhere in the text but does with typos, unless something there is marked already.
 */
export function marks(marked: Highlight, value: string): Mark[] {
  const found = exactMarks(marked, value);
  if (!marked.findsTypos) {
    return found;
  }
  const text = decode(value);
  for (let index = 0; index < marked.patterns.length; index++) {
    const pattern = marked.patterns[index];
    const match = find(pattern.elements, text, 0, pattern.remembers) === null ? typoMatch(pattern, text) : null;
    if (match !== null) {
      const start = text.offsets[match.start];
      const end = text.offsets[match.end];
      if (found.every((mark) => mark.end <= start || mark.start >= end)) {
        found.push({ start, end, wildcard: false });
      }
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

function exactMarks(marked: Highlight, value: string): Mark[] {
  // A highlight used once (made for one value) is not worth its RegExps; from its second value on, they are.
  marked.used = (marked.used ?? 0) + 1;
  if (marked.comparisons.length === 0 && marked.used > 1) {
    if (alternationFits(marked.patterns)) {
      const found = alternationMarks(marked, value);
      if (found !== null) {
        return found;
      }
    } else if (fastMarksFit(marked.patterns, value)) {
      return fastMarks(marked.patterns, value);
    }
  }
  const found: Mark[] = [];
  // Only the patterns whose required text the value has can match it.
  const patterns: Pattern[] = [];
  const undecided: boolean[] = [];
  const lower = value.toLowerCase();
  for (let index = 0; index < marked.patterns.length; index++) {
    const required = requiredIn(value, lower, marked.patterns[index]);
    if (required !== REQUIRED_MISSING) {
      patterns.push(marked.patterns[index]);
      undecided.push(required === REQUIRED_IN_UNITS);
    }
  }
  if (patterns.length === 0 && marked.comparisons.length === 0) {
    return found;
  }
  const text = decode(value);
  for (let index = patterns.length - 1; index >= 0; index--) {
    if (undecided[index] && !hasPlainUnits(text.folded, patterns[index])) {
      patterns.splice(index, 1);
    }
  }
  if (!isEmptyText(text)) {
    for (let index = 0; index < marked.comparisons.length; index++) {
      if (holds(marked.comparisons[index], text)) {
        const [start, end] = trimmedRange(text.raw, 0, text.raw.length);
        found.push({ start: text.offsets[start], end: text.offsets[end], wildcard: false });
        return found;
      }
    }
  }
  const length = text.raw.length;
  const positions: number[][] = [];
  const tried: number[][] = [];
  const failed: (Uint8Array | null)[] = [];
  const first: (number[] | null)[] = [];
  for (let index = 0; index < patterns.length; index++) {
    first.push(firstUnits(patterns[index].elements));
    positions.push(zeros(patterns[index].elements.length + 1));
    tried.push(zeros(patterns[index].elements.length + 1));
    failed.push(failures(patterns[index].elements, text, patterns[index].remembers));
  }
  let from = 0;
  while (from <= length && patterns.length > 0) {
    // The leftmost match; at the same place, the first pattern's.
    let bounds: number[] | null = null;
    let pattern = patterns[0];
    for (let start = from; start <= length && bounds === null; start++) {
      for (let index = 0; index < patterns.length && bounds === null; index++) {
        pattern = patterns[index];
        if (canBegin(first[index], text, start)) {
          bounds = matchAt(pattern, text, start, positions[index], tried[index], failed[index]);
        }
      }
    }
    if (bounds === null) {
      break;
    }
    for (let piece = 0; piece < pattern.wildcards.length; piece++) {
      if (bounds[piece + 1] > bounds[piece]) {
        found.push({ start: text.offsets[bounds[piece]], end: text.offsets[bounds[piece + 1]], wildcard: pattern.wildcards[piece] });
      }
    }
    const end = bounds[bounds.length - 1];
    from = end > bounds[0] ? end : end + 1;
  }
  return found;
}

/** -1, 0 or 1 for a before, equal to or after b in alphabetical order (see compareUnits). */
export function compareText(a: string, b: string): number {
  return compareUnits(decode(a).raw, decode(b).raw);
}
