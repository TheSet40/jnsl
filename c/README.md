# jnsl for C

The list search of [jnsl](../README.md): one query syntax, ranked results and marked matches, with the same answers
as every other version of the library, bit for bit ([spec/search.md](../spec/search.md)). Standard C99, no
dependencies beyond the C standard library: one header, [`include/jnsl/search.h`](include/jnsl/search.h), and one
source file, [`src/search.c`](src/search.c) (with its generated tables, `src/search_tables.h`).

The [C++ wrapper](../cpp/README.md) is built on this.

## Usage

```c
#include <stdio.h>
#include <string.h>

#include "jnsl/search.h"

int main(void) {
  /* The columns describe a row's values, in order: key, header (or NULL), named-only, weight. */
  const jnsl_search_column columns[] = {
    { "name", 4, "Name", 4, false, 1.0 },
    { "size", 4, "Dimension", 9, false, 0.5 },
    { "note", 4, NULL, 0, true, 1.0 }, /* searched only by a term that names it: note:x */
  };
  /* A row: each value as text with its length, or NULL for a missing value. */
  const jnsl_search_value row[] = { { "Tea Organic Mint", 16 }, { "8", 1 }, { NULL, 0 } };

  /* Compile once per search, then ask about every row. */
  const char *typed = "tea*mint & size:8";
  jnsl_search_query *query = jnsl_search_compile(typed, strlen(typed), columns, 3);
  if (query == NULL) {
    return 1; /* out of memory */
  }
  printf("matches: %s\n", jnsl_search_matches(query, row, 3) ? "yes" : "no");

  /* Ranked: the column that matched and a similarity (1 is the value itself), times the column's weight. */
  size_t column = 0;
  double similarity = 0.0;
  if (jnsl_search_score(query, row, 3, &column, &similarity)) {
    printf("column %zu, similarity %g\n", column, similarity);
  }

  /* What to mark in the text of the column "name": byte offsets. NULL when there is nothing to mark. */
  struct jnsl_search_highlight *highlight = jnsl_search_highlight(query, "name", 4);
  jnsl_search_mark marks[8];
  const size_t count = jnsl_search_marks(highlight, row[0].text, row[0].length, marks, 8);
  for (size_t index = 0; index < count && index < 8; index++) {
    const int length = (int)(marks[index].end - marks[index].start);
    printf("%s: \"%.*s\"\n", marks[index].wildcard ? "wildcard" : "written", length, row[0].text + marks[index].start);
  }

  jnsl_search_highlight_free(highlight);
  jnsl_search_query_free(query);
  return 0;
}
```

```
matches: yes
column 1, similarity 0.5
written: "Tea"
wildcard: " Organic "
written: "Mint"
```

| | |
|---|---|
| `jnsl_search_compile(query, length, columns, column_count)` | a query in the search syntax |
| `jnsl_search_compile_literal(query, length, columns, column_count, type)` | a query as plain text: `JNSL_SEARCH_CONTAINS`, `_EQUALS`, `_NOT_EQUALS`, `_STARTS_WITH`, `_ENDS_WITH` |
| `jnsl_search_compile_with_options(…, options)`, `jnsl_search_compile_literal_with_options(…, type, options)` | the same with `jnsl_search_options` (the loose weight, and when to find typos); `NULL` options are the defaults |
| `jnsl_search_matches(query, values, value_count)` | whether a row matches |
| `jnsl_search_score(query, values, value_count, &column, &similarity)` | the row's matched column and similarity; false when it does not match |
| `jnsl_search_rank(query, values, row_count, value_count, ranked)` | the rows that match, best first, into `ranked` (room for `row_count`): `row`, `column`, `similarity`; returns how many. `values` holds the rows one after another; a blank query ranks nothing |
| `jnsl_search_for_rows(query, values, row_count, value_count)` | the query to search these rows with: one that also finds typos when none matches and typos are the fallback; a part of `query`, not to be freed |
| `jnsl_search_with_typos(query)`, `jnsl_search_finds_typos(query)` | the query as it also finds typos (`NULL`: that finds nothing more; not to be freed), and whether a query does |
| `jnsl_search_describe(query, terms, capacity)`, `jnsl_search_term_columns(query, term, named, columns, capacity)` | what each term searches: its place in the query, `kind`, `unknown_column`, `typos`; and its columns |
| `jnsl_search_explain(query, values, value_count, hits, capacity)` | which columns of a row each term matched: `term`, `column`, `match`, `typos` |
| `jnsl_search_highlight(query, column_key, key_length)` | what the query marks, in any text (a `NULL` key) or in a column's; `NULL` when nothing |
| `jnsl_search_literal_highlight(query, length)` | what a plain text search marks; `NULL` when nothing |
| `jnsl_search_marks(highlight, text, length, marks, capacity)` | the marked pieces: `start`, `end` (byte offsets), `wildcard` |
| `jnsl_search_split_query(query, length, parts, capacity)` | the query's `\|` parts, as byte ranges |
| `jnsl_search_compare_text(a, a_length, b, b_length)` | the search's alphabetical order: numbers by value, letters by their base letter |
| `jnsl_search_query_free(query)`, `jnsl_search_highlight_free(highlight)` | free what the functions above made; `NULL` is allowed |

The header documents each of them, and the syntax.

- **Text is bytes with a length.** It need not end with a NUL (and may contain them), and it need not be valid
  UTF-8: every byte that is not part of a well-formed sequence counts as one U+FFFD, so any text can be searched and
  its marks still point at the right bytes. An empty text may be a `NULL` pointer with length 0, except for a value,
  where `NULL` is a missing value.
- **Counting.** `jnsl_search_marks`, `jnsl_search_split_query`, `jnsl_search_describe`, `jnsl_search_term_columns` and
  `jnsl_search_explain` return how many items there are and write the
  first `capacity` of them: call them with a capacity of 0 to count, or with a buffer and check the count.
- **A column's weight** multiplies the similarity: give 1 for a column like any other. (A column that is all zero
  bytes has the weight 0.)
- **The highlight's type** is written `struct jnsl_search_highlight`: in C a typedef cannot share its name with
  the function `jnsl_search_highlight`. A highlight owns copies of what it needs, so it may outlive its query.
- **Nothing is shared or global.** A compiled query and a highlight are never changed by the functions that read
  them, so any number of threads may use the same one at once.
- **Ranking.** A match of exactly what was written, whatever its case (a direct match), ranks in full; one found
  only through an optional accent or optional spacing (`jalapeno` for Jalapeño, `ice cream` for IceCream) is
  multiplied by the query's loose weight, 0.9 unless given:

  ```c
  jnsl_search_options options = JNSL_SEARCH_DEFAULT_OPTIONS;
  options.loose_weight = 1.0; /* rank such matches as direct ones */
  jnsl_search_query *query = jnsl_search_compile_with_options(typed, strlen(typed), columns, 3, &options);
  ```

  Begin with `JNSL_SEARCH_DEFAULT_OPTIONS`: options that are all zero bytes have the loose weight 0.
- **Typos.** When no row matches, `jnsl_search_rank` searches again for rows written almost as the query (`avocdao` for
  Avocado). `options.typos` is `JNSL_SEARCH_TYPOS_FALLBACK`, `_ALWAYS` (also for one row) or `_OFF`. For marks and
  scores that agree with such a list, use the query of `jnsl_search_for_rows`; free only the one you compiled, last.
- **Separators.** `options.separators` is `JNSL_SEARCH_SEPARATORS_LITERAL` (the default: only whitespace is optional,
  `x-wing` needs its hyphen) or `JNSL_SEARCH_SEPARATORS_IGNORE`: whitespace, `_` and `-` are optional between any two
  written characters and may be skipped in a value, so `xwing`, `x wing` and `x-wing` all find `X_Wing`. A query made
  by `jnsl_search_with_typos` keeps the option. A value outside the enum makes the compile functions return `NULL`.
- **When memory runs out**, a function that returns a pointer returns `NULL`, one that returns a count 0 and one
  that returns a truth value false; nothing leaks.
- **A query may be of any length.** Nothing recurses, and a call uses a fixed amount of stack (16 KB of room for
  what it decodes, `JNSL_SEARCH_CALL_ROOM` when `search.c` is compiled; what does not fit is allocated), so a long
  query or value cannot overflow the stack.
- **Most calls allocate nothing.** A value is decoded only when a term needs it, and not at all when it lacks the
  plain ASCII text every match of the term has (`tea` in `tea*mint`), which is checked on its bytes; a pattern
  with a wildcard remembers where it failed in a value, so nested wildcards do not try the same places again.
  None of this changes an answer.
- **Similarities are bit-identical** only when the compiler does not fuse a multiplication and an addition into one
  operation. `CMakeLists.txt` sees to that (`-ffp-contract=off`, `/fp:precise`) and `search.c` says so itself where
  a pragma exists for it (Clang, MSVC). If you compile `search.c` on your own with GCC, pass `-ffp-contract=off`:

  ```
  cc -std=c99 -O2 -ffp-contract=off -Ic/include -c c/src/search.c
  ```

## Build and test

CMake 3.16 or later (3.20 for `ctest --test-dir`; before that, run `ctest` inside the build directory). The
targets are the static library `jnsl_search` and, when this directory is the project
being built, `jnsl_search_runner` (the runner of the [shared suite](../tests/README.md)), `jnsl_search_api_test`
(the C API: lengths, missing values, bytes that are not UTF-8, counting, freeing, queries of 200 000 characters) and
`jnsl_search_allocation_test` (every allocation failing in turn). From the repository's root:

**Linux** (GCC or Clang):

```sh
cmake -S c -B c/build -DCMAKE_BUILD_TYPE=Release
cmake --build c/build
ctest --test-dir c/build        # api, allocation and, when node is installed, shared_suite
```

**Windows** (MSVC). Visual Studio brings its own CMake and Ninja; they are on the PATH of a "Developer Command
Prompt" or "Developer PowerShell" (or after `vcvars64.bat`), and otherwise in
`C:\Program Files\Microsoft Visual Studio\18\Community\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin`.
With the Visual Studio generator, which needs no such prompt:

```bat
cmake -S c -B c/build
cmake --build c/build --config Release
ctest --test-dir c/build -C Release
```

or with Ninja, in a developer prompt:

```bat
cmake -S c -B c/build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build c/build
ctest --test-dir c/build
```

The shared suite by hand: the runner prints one answer per check and `compare.mjs` compares them with the expected
ones (`u`: this runner skips the checks whose text is UTF-16 that is not Unicode, which a byte string cannot hold).

```sh
c/build/jnsl_search_runner tests/compiled/cases.txt > answers.txt       # Windows: c\build\Release\jnsl_search_runner.exe
node tests/compare.mjs answers.txt u
```

(Not in Windows PowerShell 5, whose `>` writes UTF-16: use `cmd`, or let `ctest` do it.)
`node tests/run-all.mjs c` builds, tests and compares in one go.

The code has no warnings at `/W4` and `-Wall -Wextra -pedantic`, which the build asks for; add
`-DCMAKE_COMPILE_WARNING_AS_ERROR=ON` (CMake 3.24) to make them errors.

With an address sanitizer, to see that no text is read past its end (the runner and the tests keep every text in
a block of its exact size):

```sh
cmake -S c -B c/build/asan -DCMAKE_BUILD_TYPE=Debug -DCMAKE_C_FLAGS=-fsanitize=address,undefined
```

```bat
cmake -S c -B c/build/asan "-DCMAKE_C_FLAGS=/fsanitize=address" "-DCMAKE_C_FLAGS_DEBUG=/Od /Ob0 /Zi"
cmake --build c/build/asan --config Debug
```

On Windows the sanitizer's runtime (`clang_rt.asan_dynamic-x86_64.dll`) must be on the PATH when the programs run:
it is next to `cl.exe`, so a developer prompt has it. (In Git Bash, set `MSYS_NO_PATHCONV=1` for the configure
command, or `/fsanitize` is taken for a path.)

## Layout

```
include/jnsl/search.h     the API
src/search.c              the search: a port of js/src/search/core.ts, function by function
src/search_tables.h       the data tables, generated by tools/gen-tables.mjs (do not edit)
tests/runner.c            the runner of the shared suite
tests/api_test.c          tests of the C API
tests/allocation_test.c   search.c built with an allocator that fails
tests/shared_suite.cmake  what the CTest entry shared_suite runs
```
