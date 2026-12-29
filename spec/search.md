# The search

This document defines what the search answers. Every version of the library (JavaScript, PHP, C, C++, Rust, Go,
WebAssembly) must give exactly these answers; `tests/` checks that they do. Where this text and the reference
implementation [`js/src/search/core.ts`](../js/src/search/core.ts) disagree, that is a bug in one of them: fix it and
add a case.

The search finds rows by their values. A **row** is a list of values (text, or missing), described by **columns**
(a key, an optional header, whether the column is searched only when named, a weight). A **query** is what the user types.

## 1. The syntax, for users

Accents, case and spacing are optional: `jalapeno` finds Jalapeño, `ice cream` finds IceCream. An accented letter
finds itself, its base letter and its usual spelling in a–z (`ö` finds ö, o and oe), a base letter every accented form of
it. Every character is
literal except:

| Syntax | Meaning |
|---|---|
| `a\|b` | either |
| `a & b`, `a && b` | both, each in any column; `&` binds tighter than `\|` |
| `tea*mint`, `tea%mint` | any text between, as little as possible |
| `tea**mint`, `tea%%mint` | any text between, as much as possible: the same rows, marked to the last match |
| `tea*!mint` | `tea` without `mint` anywhere after it |
| `*!mint`, `!mint` | rows where no searched column has `mint` |
| `^tea`, `tea$`, `^tea$` | the value starts with, ends with, is exactly; anywhere in the term. |
| `size:8` | `8` in the column whose key or header is `size` (else the only column beginning with it), and the text `size:8` |
| `\size:8` | only in the column |
| `size:!8`, `size:*!8` | rows where that column has no `8` |
| `t < 2026-12-05`, `t: <= 5`, `t>1.8` | compares the column `t`: `<`, `<=`, `>`, `>=` (`=<` and `=>` too) |
| `~mint`, `size:8 & ~mint` | marks `mint` without filtering: every row the other terms keep stays, and the rows with `mint` rank first |
| `~~tea & mint` | at the start of the query: every term marks without filtering |
| `\^ \$ \* \% \& \! \~` | the characters themselves |

There is no way to write a literal `|`.

A query may be compiled so that **separators are ignored** (section 14): whitespace, `_` and `-` are then optional between
any two written characters, so `xwing`, `x wing` and `x-wing` all find `X-wing` and `X_Wing`.

When no row of a list matches, the list is searched again with **typos** (section 12): `avocdao` finds Avocado.

## 2. Text

All work is done on **units**: Unicode code points, with one adjustment.

- **Decoding.** A string is read as code points. In a byte string (UTF-8) every byte that is not part of a well-formed
  sequence (no overlong forms, no surrogates U+D800–U+DFFF, nothing above U+10FFFF, no truncated sequence) is the unit
  U+FFFD, one per byte. In a UTF-16 string a surrogate without its pair is U+FFFD.
- **Composing.** A combining mark U+0300–U+036F that follows a unit with which it has a composed form (table `compose`)
  becomes one unit with it: `o` + U+0308 is the unit `ö`. This repeats (`a` + U+0308 + U+0304 is `ǟ`). Other marks stay units.
- **Positions.** Every unit knows where it starts in the string it came from, in that string's own positions (UTF-16
  code units in JavaScript, bytes elsewhere). Marks are reported in those positions and always begin and end between units.
- **Lengths** below are counted in units.

The tables are in [`tables.json`](tables.json); each language has a generated copy (`tools/gen-tables.mjs`).

- **Whitespace** is the set `whitespace` (what JavaScript's `\s` matches). **Trimming** removes whitespace units at both ends.
- **fold(c)** (case): ASCII `A`–`Z` to `a`–`z`; otherwise table `fold`, else `c`.
- **strip(c)** (accents): table `strip`, else `c`. It gives the base letter: that of the letter's Unicode decomposition,
  or, for a letter without one (ø, ł, đ, ß, æ …), the first letter of its transliteration in ICAO Doc 9303, the standard
  for names in passports.
- **What a letter finds** (table `accents`) comes from the same two sources, so that no language is preferred: a base
  letter finds itself, then every letter it is the base of, by code point; any other letter finds itself, then its base,
  then its transliteration where that has several letters (`ä` ae, `å` aa, `æ` ae, `ö` oe, `ø` oe, `œ` oe, `ü` ue, `ß` ss,
  `þ` th, `ĳ` ij). A base letter does not find a transliteration: `strasse` does not find Straße, and `strase` does.

## 3. A query's structure

1. Decode the query. Split it at every `|` into **parts**; trim each; drop empty ones. A query without parts is **blank**.
2. Split each part into **term sources** at every `&` that is not preceded by a `\` belonging to it: scanning left to
   right, `\&` is two characters of the term, any other `&` ends the term. Trim each source.
3. **Marking only.** If a source begins with `~`, remove the run of `~` at its start and trim it again; the term it
   gives is `markOnly`. If the query's first source (of its first part) begins with two or more `~`, every term of
   the query is `markOnly`.
4. Parse each source into a **term** (section 4). A source may give no term ("asks for nothing"); a part without terms
   is dropped.

A row **matches** when, for some part, every term that is not `markOnly` matches (so a part whose terms are all
`markOnly` matches every row). A query without any terms matches every row.

A **term** is a list of patterns and the flags `negated` and `markOnly`. A pattern either matches a value or not (section 5). A pattern
has a column list, or none; it **searches** the row's value at index `i` when: it has a column list and `i` is in it;
or it has none and column `i` is not `namedOnly` (a value beyond the columns counts as not `namedOnly`).
A row is read with its columns: a row with fewer values than there are columns has missing values for the rest.
A term matches when some pattern of it matches some value it searches, or, when `negated`, when none does.
A missing value matches only a comparison (section 6), as an empty value.

## 4. Parsing a term

Given the source `s` (units):

1. `startsWith` and `endsWith` are false.
2. Scan the source from the left into a list of characters and **markers**. At each position, the first rule that applies:
   1. `\` followed by one of `^ $ * % & ! ~`: the second character, as a plain character.
   2. `^`: sets `startsWith`; nothing is added. `$`: sets `endsWith`; nothing is added.
   3. A run of `*` and `%` (any mix): if a `!` follows it, consume that too and add **NOT_AFTER**; else add **GREEDY**
      if the run is longer than one, else **LAZY**.
   4. `!`, when every unit of the source before it is whitespace or `^`, or when the source before it is: units without a
      colon, then a colon, then only whitespace or `^`: add **NOT_AFTER**. (What comes before is judged on the
      text as written, before any of these rules.)
   5. Any other character: itself.
3. Trim the list (markers are not whitespace). If it begins with NOT_AFTER, the term is `negated`: remove it and trim
   again. If nothing is left, there is no term.
4. **Comparison.** If the list has no markers, try to read it as `name operator operand` (section 6). If that works and
   the name is a column, the term is that comparison in that column (with `negated`), or no term if the operand is empty.
5. Otherwise let `anywhere` = pattern(list, no columns). Find the first `:` in the list. Without one, the term is `[anywhere]`.
6. Let `columnsOnly` = the list begins with `\`. The **name** is what stands before the colon (after that `\`). If the
   name has a marker or names no column (below), the term is `[anywhere]`.
7. The **value** is what follows the colon, trimmed. If it begins with NOT_AFTER, remove it, trim again and remember
   `valueNegated`. If nothing is left, there is no term.
8. Let `inColumns` = pattern(value, the named columns). The term is `[inColumns]` with `negated` flipped when
   `valueNegated`; else `[inColumns]` when `columnsOnly`; else `[inColumns, anywhere]`.

**Naming columns.** normalize(text) = trim, then for each unit `strip(fold(unit))`, dropping results in U+0300–U+036F.
Normalize the name; if it is empty it names nothing. The named columns are those whose normalized key or normalized
header equals it; if there are none, the single column whose normalized key or header begins with it; if several
columns begin with it, none.

**pattern(list, columns).** The list is text separated by markers: `t0 m1 t1 m2 t2 …`. Pieces, in order:

- if `startsWith`: an anchor piece *start, optional whitespace*; else if `t0` is empty and `m1` is NOT_AFTER: an anchor piece *start*;
- `t0` as written text;
- for each marker: LAZY or GREEDY gives a wildcard piece followed by the next text as written text; NOT_AFTER gives
  an exclusion piece for the next text, trimmed (no piece if that is empty), and that text is *not* written text;
- if `endsWith`: an anchor piece *optional whitespace, end*.

The pattern's **text** is the written texts joined (folded, for comparing). Its **search type** is: `regex` if the
list has any marker; else `equals` if `startsWith` and `endsWith`; else `startsWith`; else `endsWith`; else `contains`.

## 5. Matching a pattern against a value

**Written text** becomes elements:

1. Between an ASCII lowercase letter or digit and an ASCII uppercase letter that follows it, a space is implied
   (`orderDate` is `order Date`).
2. Every run of whitespace (and every implied space) is one element *optional whitespace*: any number of whitespace
   units, as many as possible first.
3. Every other unit `c` is one element with **alternatives**, tried in order: those of table `accents` for `fold(c)`,
   else just `fold(c)`. An alternative is a sequence of one or more folded code points, each matching a value unit `v`
   when `fold(v)` equals it.
4. **Separators ignored** (section 14) changes steps 2 and 3 for the loose form only: a run of whitespace, `_` or `-`
   units in the written text is one element *optional separators* (any number of separator units, whitespace, `_` or `-`,
   as many as possible first), and one such element also stands between every two written characters that have no
   element between them; at an implied space (step 1) it replaces the *optional whitespace*, and a separator run that
   is already there takes the place of the one that would be added. The strict form is as written, separators included.

Written text with no elements is a piece that always succeeds, covering no unit, at its place.

**Wildcards** match any units, line breaks included: LAZY tries the fewest first, GREEDY the most first.

**Exclusion** (NOT_AFTER with text `x`): succeeds, covering nothing, when the elements of `x` match at no position
from here to the end of the value.

**Anchors**: *start* succeeds only at position 0; *end* only at the value's end.

A pattern **matches at** a start position by matching its pieces one after another, backtracking: when a later
element fails, the earlier ones try their next possibility (next alternative; fewer whitespace; more, or less, wildcard).
The first complete possibility in this order is *the* match at that position; it defines where each piece begins and ends.
A pattern **matches** a value when it matches at some position, tried from 0 upwards; the first such is its **first match**.

A query may be of any length: an implementation must not need memory or call depth that a long query or value can
exhaust (the reference keeps, per element, what it tries next, instead of recursing).

An implementation may find these answers faster in any way that never changes one. The reference does three things,
and the versions follow it: an element that could not be matched from a position is not tried from that position
again within one search of a value (a pattern with a wildcard remembers these); a start position whose unit cannot
begin the pattern is skipped; and a value that lacks the longest run of ASCII characters without alternatives that
the pattern has (`tea` in `tea*mint`), in either case, is not searched at all.

**Direct matches.** A pattern also has its **strict** form: the same pieces, but written text becomes one element
per unit that matches only `fold` of that unit (no accent alternatives, no implied spaces, whitespace as written).
Exclusions and anchors are as in the pattern. A value has a **direct match** when the strict form matches it: it has
exactly what was written, whatever the case.

## 6. Comparisons

A list of characters `b` is `name operator operand` when, with an optional leading `\` skipped first (and, if that
fails, not skipped): for the shortest non-empty name of units other than `<`, `>` and `:` it holds that after the
name, optional whitespace, optionally a colon and optional whitespace, one of `<=`, `>=`, `=<`, `=>`, `<`, `>` follows
(tried in this order). The operand is the rest, trimmed. `=<` means `<=`, `=>` means `>=`.

A comparison pattern searches only its named columns. It **holds** for a value when order(value, operand) fits the
operator; when the order is undefined it does not hold. A missing value is an empty value.

order(value, operand), the first rule that applies:

1. **Empty value** (nothing, or only whitespace): before the operand (−1).
2. If the operand is `v` or `V` followed by digits with at least one `.digits` group, drop that letter.
3. **Date.** The operand is entirely a date: `YYYY-MM`, optionally `-DD`, optionally `T` or a space and `HH`,
   optionally `:MM`, optionally `:SS` (ASCII digits, each part only if the one before is there). The value's date is
   the longest such date after its leading whitespace; without one the order is undefined. Compare the two, unit by
   unit with `T` as a space, over the shorter of the two lengths; if equal that far, a value date shorter than the
   operand is before it, otherwise they are equal. (So a value is compared at the operand's precision.)
4. **Version.** The operand is entirely digits with two or more `.digits` groups. The value's version is, after its
   leading whitespace and an optional `v` or `V`, digits with any number of `.digits` groups; without one the order
   is undefined. Compare part by part as whole numbers of any length, a missing part being 0.
5. **Number.** The operand is entirely: optional `-`, digits, optionally `.` or `,` and digits.
   - If the operand has neither `-` nor `,` and the value (after leading whitespace and an optional `v`/`V`) is
     digits with two or more `.digits` groups, compare as versions (rule 4).
   - Else the value's number is, after its leading whitespace: optional `-`, a digit, then any digits and whitespace,
     then optionally `.` or `,` followed by digits (taken only if at least one digit follows); without one the order
     is undefined. Compare the two as exact decimal numbers (whitespace ignored, `,` as `.`, `-0` as `0`): no
     floating point.
6. **Text.** Compare the trimmed value with the operand in alphabetical order (section 7).

## 7. Alphabetical order

compare(a, b) goes through both unit lists together. Each unit, or run of ASCII digits, is one of three classes,
which sort in this order:

- **other** (0): whitespace weighs 0; ASCII punctuation weighs 1 + its index in table `punctuation`; anything else 1000 + `fold(unit)`.
- **number** (1): a maximal run of ASCII digits, compared by value (any length; leading zeros do not count).
- **letter** (2): with `s = fold(strip(fold(unit)))`: `s − 0x60` if `s` is `a`–`z` (so a letter sorts as its base
  letter, whatever its accents); else `1000 + s` if `s` is in table `letters`; else the unit is *other*.

Different classes: the lower class is first. Same class: the lower weight (or number) is first; equal ones continue
with the next units (after a number, past both runs). If one list ends first, it is first. Otherwise they are equal.

## 8. Ranking

score(row), for a query with terms, gives the matched column and a similarity, or nothing:

- For a term that is not negated: go through its patterns in order, and for each through the *columns* in order
  (values beyond the columns are not ranked; a column without a value is missing). The first pattern and column
  where the pattern searches the column and matches gives `similarity(pattern, value) × weight(column)`. None: the
  term does not match.
- For a negated term: if the term does not match the row as in section 3 (so if any value it searches matches,
  also one beyond the columns), it does not match; otherwise it matches as column 0 with similarity 1 (and does not
  match at all when there are no columns). So a row that has a score also matches.
- A `markOnly` term that does not match as above matches as column 0 with similarity 0 (and does not match at all
  when there are no columns): it ranks the row below every row it found, and never removes one.
- A part's score is that of its term with the lowest similarity (the first such); it has none if a term does not match.
- The row's score is that of the part with the highest similarity (the first such).

A blank query scores nothing. A query that is not blank but has no terms scores every row as column 0 with
similarity 1, or nothing when there are no columns.

similarity(pattern, value), with `L` the value's length, `T` the pattern text's length, `ratio = 1 if L = 0 else min(1, T / L)`:

1. A comparison: `1`. A `notEquals` pattern (plain text only): `ratio`. Neither goes on to step 3.
2. Otherwise, by search type:

   | Search type | Similarity |
   |---|---|
   | `equals` | `1` |
   | `startsWith` | `0.95 + ratio × 0.05` |
   | `endsWith` | `0.85 + ratio × 0.15` |
   | `regex` | `0.5 + ratio × 0.5` |
   | `contains` | below |

   For `contains`: if the folded value equals the pattern's text, `1`. Otherwise take the first direct match (the
   first match of the strict form) if there is one and it covers at least one unit; else the first match of the
   pattern that covers at least one unit (searching on from one position after each match that covers nothing);
   without any, `0.3`. With `start` and `end` of that match and `matched = (end − start) / L`:

   - `start = 0`: `0.9 + matched × 0.1`
   - the unit before `start` is U+0020 (with separators ignored: whitespace, `_` or `-`): `0.8 + matched × 0.2`
   - else `max(0.3, (0.7 + matched × 0.3) × (1 − (start / L) × 0.5))`
3. If the value has no direct match, multiply by the query's **loose weight**.

The loose weight is an option of compiling a query: 0.9 unless given. With 1, a match found only through an optional
accent or spacing ranks as one of exactly what was written. The column's weight is multiplied in after it.

All arithmetic is IEEE 754 double precision, each operation rounded on its own, in the order written (no fused
multiply-add): the results are compared bit for bit.

## 9. Marks

highlight(query, column key) is what the query marks in a text; the key selects the first column with exactly that
key, or no column. Take every pattern of every term that is not negated, in order, that searches the column:
a pattern with a column list when the column is in it; a pattern without one when there is no column or the column is
not `namedOnly`. Comparisons are kept as they are; of the others only those whose text has at least 2 units (1 for a
pattern with a column list). If nothing is kept there is nothing to mark.

marks(highlight, text):

1. If the text is not an empty value and one of the comparisons holds for it: one mark, the text without the
   whitespace around it.
2. Otherwise, from position 0: find the lowest position at or after it where one of the kept patterns matches; at the
   same position the earlier pattern wins. Each of its pieces that covers at least one unit is a mark, `wildcard`
   when it is a wildcard piece. Continue from the match's end, or from one position after it when the match covered
   nothing. Stop when no pattern matches.

For a query that finds typos (section 12), each kept pattern, in order, that matches nowhere in the text but has a typo
match in it then adds that match as one more mark, unless it overlaps a mark there already. Marks are in text order.

literalHighlight(query) marks plain text: every part of the query (split at `|`, trimmed) with at least 2 units is a
pattern of that written text alone, with no syntax.

## 10. Plain text by a search type

compileLiteral(query, type) is a search without the syntax, for a search box with its own "contains / equals / …"
choice: each part of the query (split at `|`, trimmed, not empty) is one term with one pattern over the columns that
are not `namedOnly`. There are exactly these five types (`regex` is what a syntax term with a marker is, not a way
to search plain text; an API rejects it or cannot express it). The pattern is the part as written text, preceded by *start* for `startsWith`, `equals` and
`notEquals`, followed by *end* for `endsWith`, `equals` and `notEquals` (no optional whitespace). For `notEquals` a
value matches when the pattern does *not* match it. The pattern's text is the part; its search type is the type.

## 11. Values that are not text

The core takes text or a missing value. A language whose values have types converts them first: a missing value
(null, undefined, nil, None) stays missing; a boolean is `true` or `false`; an integer is its decimal digits; any
other number is written as JavaScript writes it (the shortest decimal that reads back as the same number: `0.5`,
`-0.25`, `1e+25`); anything else is the language's own string of it. An empty string is a value, not a missing one.

## 12. Typos

A query is compiled with one of three ways to find typos: `fallback` (the default), `always` and `off`. A query either
**finds typos** or not: `always` does; `fallback` and `off` do not.

- **withTypos(query)** is the same query finding typos; nothing when typos are `off`, when the query finds them already,
  or when no pattern of a term that is not negated may have any (below).
- **forRows(query, rows)** is withTypos(query) when there is one and no row matches the query; else the query itself.
- Everything that searches a list at once searches it again with withTypos(query), when there is one, if it found no row
  the first time. (The fallback is for the list and the whole query: not for one row, nor for one `|` part.)

**Which patterns.** Only a pattern of search type `contains` without an ASCII digit in its text may have typos. Its
written characters are its text's units that are not whitespace; with 4–7 of them it may have **1** typo, from 8 **2**,
with fewer none. Each is compared in its plain form, `fold(strip(fold(c)))`, with the value's units in theirs. Where the
pattern has *optional whitespace*, also an implied one, the value may have any whitespace. With separators ignored (section
14), the written characters and the swapped pairs are those of the text without separators, and a value's separators cost nothing (below).

**A typo** is one of: a written character that the value lacks; a unit of the value that is not written (whitespace too);
a written character in place of which the value has another unit that is not whitespace; two written characters next to
each other, without optional whitespace between them, that the value has next to each other the other way round (neither
is part of another typo). With separators ignored (section 14) a unit of the value that is whitespace, `_` or `-`, and
comes after a written character is not a typo, whatever the query wrote: it is skipped, and a separator written in the
query stands for any run of them (or none).

The **typo match** of a pattern in a value is the part of the value that is the text with the fewest typos, if those are
no more than the pattern may have; of several such parts the one that starts first, and of those the longest.

**Matching.** In a query that finds typos, a term that is not negated and does not match as in section 3 also matches
when a pattern of it has a typo match in a value it searches. A negated term is always judged as written.

**Ranking.** A term that has no score as in section 8 (before `markOnly` gives it 0) then goes through its patterns and
the columns in the same order; the first that has a typo match gives `s × right × 0.25 × weight(column)`, where `s` is
what step 2 of similarity gives `contains` for a match with this `start` and `end`, and `right = 1 − typos / T`. With the
default loose weight and equal column weights this is below every other match.

## 13. What a query searches, and what a row matched

**describe(query)** lists the terms in order, without those that ask for nothing. For each:

- the index of its part (of the parts that have terms), and its place in the query string: its trimmed source, `~` included;
- its kind: `mark` when `markOnly`; else `exclude` when `negated`; else `filter`;
- the columns some pattern of it searches, and those of its first pattern's column list, if it has one (the columns it names);
- whether it has an **unknown column**: it was parsed with a name that names no column, either of a comparison (step 4 of
  section 4) or before the first colon (step 6), where the name has no marker and is not empty when normalized. It
  is searched as text, as `12:30` is meant to be and `tste:mint` is not;
- how many typos it may have: the most any of its patterns may have when the query finds typos and it is not negated; else 0.

**explain(query, row)** lists, for each term that is not negated and each column in order, whether the term matches the
row's value there, whether or not the row matches. The first pattern that searches the column and matches the value tells how:
**direct** when the value has a direct match, and always for a comparison and `notEquals`; else **loose**. Without one, in a
query that finds typos, the first pattern that has a typo match there: **typo**, with how many typos.

## 14. Separators

An option of compiling a query, `separators`: `literal` (when not given) or `ignore`. `literal` is everything above.

With `ignore`, whitespace, `_` and `-` do not have to be written: the loose form of a pattern (section 5, step 4) has an
element *optional separators* between every two written characters, so a value's separators are free wherever the query
has none, and a separator written in the query stands for any run of them (or none). A search type, a column term, a
wildcard, an exclusion, `^`/`$` and marks work as before, on those elements:

- **Direct matches.** The strict form keeps every character as written, so `x-wing` is a direct match of `X-wing` and
  `xwing` is a loose one (it ranks by the loose weight; with 1, as a direct one).
- **Comparisons** (section 6) and alphabetical order are not changed: the value is compared as it is.
- **Marks** (section 9) cover from the first written character found to the last, separators between them included, and
  not the separators around the match, unless the query has a separator written at that end.
- **Typos** (section 12): the written characters are the text's units that are not separators, and a value's separators
  cost nothing: `xwng` finds `X-wing` with one typo (the missing `i`), `star destroer` finds `Star_Destroyer` with one.
  A typo match may end after separators it skipped, as it may end after any unit that costs nothing.
- **A single character** has no element between its characters: `x` finds every `x`.
- **Speed.** Separators between every character are more elements to match: JavaScript and PHP do not use their `RegExp`
  and PCRE fast paths for such a pattern, and the others match as they do for any pattern.
