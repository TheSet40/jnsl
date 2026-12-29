# jnsl for C++

The list search of [jnsl](../README.md): one query syntax, ranked results and marked matches, with the same answers
as every other version of the library ([spec/search.md](../spec/search.md)). C++17, one header:
[`include/jnsl/search.hpp`](include/jnsl/search.hpp).

It is a thin wrapper over the [C core](../c/README.md): it owns the core's handles (RAII), converts
`std::string_view` and `std::optional` to what the core takes, and has no search logic of its own. Link the C
library `jnsl_search` with it.

## Usage

```cpp
#include <iostream>
#include <optional>
#include <string_view>
#include <vector>

#include "jnsl/search.hpp"

int main() {
  namespace search = jnsl::search;

  // The columns describe a row's values, in order: key, header, namedOnly, weight.
  const std::vector<search::Column> columns = {
    {"name", "Name"},
    {"size", "Dimension", false, 0.5},
    {"note", std::nullopt, true},  // searched only by a term that names it: note:x
  };
  // A row: text, or std::nullopt for a missing value.
  const std::vector<search::Value> row = {"Tea Organic Mint", "8", std::nullopt};

  // Compile once per search, then ask about every row.
  const search::Query query("tea*mint & size:8", columns);
  std::cout << "matches: " << (query.matches(row) ? "yes" : "no") << "\n";

  // Ranked: the column that matched and a similarity (1 is the value itself), times the column's weight.
  if (const std::optional<search::Score> score = query.score(row)) {
    std::cout << "column " << score->column << ", similarity " << score->similarity << "\n";
  }

  // What to mark in the text of the column "name": byte offsets.
  const std::string_view text = *row[0];
  for (const search::Mark &mark : query.highlight("name").marks(text)) {
    std::cout << (mark.wildcard ? "wildcard" : "written") << ": \"" << text.substr(mark.start, mark.end - mark.start) << "\"\n";
  }
}
```

```
matches: yes
column 1, similarity 0.5
written: "Tea"
wildcard: " Organic "
written: "Mint"
```

Everything is in the namespace `jnsl::search`:

| | |
|---|---|
| `Query(query, columns = {}, options = {})` | a query in the search syntax |
| `Query::literal(query, type, columns = {}, options = {})` | a query as plain text: `SearchType::contains`, `equals`, `notEquals`, `startsWith`, `endsWith` |
| `query.matches(values)` | whether a row matches |
| `query.score(values)` | the row's `Score` (`column`, `similarity`), or `std::nullopt` when it does not match |
| `query.rank(rows)` | the rows that match, best first, as `std::vector<Ranked>` (`row`, `column`, `similarity`); a blank query ranks nothing |
| `query.forRows(rows)` | the `Query` to search these rows with: one that also finds typos when none matches and typos are the fallback (`findsTypos()` tells) |
| `query.withTypos()` | the query as it also finds typos, or `std::nullopt` when that finds nothing more |
| `query.describe()` | what each term searches, as `std::vector<TermDescription>`: its place in the query, `kind`, `columns`, `namedColumns`, `unknownColumn`, `typos` |
| `query.explain(values)` | which columns of a row each term matched, as `std::vector<Hit>`: `term`, `column`, `match`, `typos` |
| `query.highlight(columnKey = std::nullopt)` | the `Highlight`: what the query marks, in any text or in a column's |
| `literalHighlight(query)` | what a plain text search marks |
| `highlight.marks(text)` | the marked pieces as `std::vector<Mark>`: `start`, `end` (byte offsets), `wildcard` |
| `splitQuery(query)` | the query's `\|` parts, as `std::string_view`s into `query` |
| `compareText(a, b)` | the search's alphabetical order: numbers by value, letters by their base letter |

- **A row** is anything to iterate over (a `std::vector`, a `std::array`, a braced list) whose items are text
  (`std::string`, `std::string_view`, `const char *`) or a `std::optional` of text. `Value` is
  `std::optional<std::string_view>`: `std::nullopt` is a missing value, an empty text is a value.
- **Text is bytes** (UTF-8, though it need not be valid: see the C core) and may contain NULs; positions are byte
  offsets.
- **`Query` and `Highlight` own what they hold** and are move-only (a query from `forRows` or `withTypos` shares the
  memory of the one it came from, and may outlive it). Neither keeps anything of the strings or
  columns it was made from, and a `Highlight` does not depend on its `Query`. A `Query` that was moved from can only
  be assigned to or destroyed.
- **A `Highlight` may have nothing to mark** (`!highlight`); its `marks()` are then empty. A default-constructed
  one is like that.
- **Views.** `splitQuery` returns views into its argument: keep that string alive. `marks()` gives positions, not views.
- **Threads.** A `Query` and a `Highlight` are not changed by their `const` member functions, so several threads may
  use the same one at once.
- **Ranking.** A match of exactly what was written, whatever its case (a direct match), ranks in full; one found
  only through an optional accent or optional spacing (`jalapeno` for Jalapeño) is multiplied by the query's loose
  weight: `Options::looseWeight`, 0.9 unless given. `Query(text, columns, Options{1.0})` ranks such matches as
  direct ones.
- **Typos.** When no row matches, `rank` searches again for rows written almost as the query (`avocdao` for Avocado), so
  its rows must allow being iterated over twice. `Options::typos` is `Typos::fallback`, `always` (also for one row) or
  `off`. For marks and scores that agree with such a list, use the query of `forRows`.
- **When the core runs out of memory**, compiling a query throws `std::bad_alloc`; the other functions answer as
  the core does then (no match, no score, nothing to mark, no parts).

## Build and test

CMake 3.16 or later (3.20 for `ctest --test-dir`); `CMakeLists.txt` includes `../c`. The targets are the header's interface library
`jnsl_search_cpp` (which brings the C library `jnsl_search` along) and, when this directory is the project being
built, `jnsl_search_cpp_runner` (the runner of the [shared suite](../tests/README.md), through this API) and
`jnsl_search_cpp_api_test` (ownership and moves, optionals, views, the kinds of rows). From the repository's root:

**Linux** (GCC or Clang):

```sh
cmake -S cpp -B cpp/build -DCMAKE_BUILD_TYPE=Release
cmake --build cpp/build
ctest --test-dir cpp/build      # api and, when node is installed, shared_suite
```

**Windows** (MSVC; see the [C core](../c/README.md#build-and-test) for where Visual Studio's CMake is):

```bat
cmake -S cpp -B cpp/build
cmake --build cpp/build --config Release
ctest --test-dir cpp/build -C Release
```

The shared suite by hand (`u`: this runner skips the checks whose text is UTF-16 that is not Unicode):

```sh
cpp/build/jnsl_search_cpp_runner tests/compiled/cases.txt > answers.txt     # Windows: cpp\build\Release\jnsl_search_cpp_runner.exe
node tests/compare.mjs answers.txt u
```

`node tests/run-all.mjs cpp` builds, tests and compares in one go.

In your own CMake project:

```cmake
add_subdirectory(jnsl/cpp)
target_link_libraries(your_target PRIVATE jnsl_search_cpp)
```

## Layout

```
include/jnsl/search.hpp   the API
tests/runner.cpp          the runner of the shared suite
tests/api_test.cpp        tests of the C++ API
```
