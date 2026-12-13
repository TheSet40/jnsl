// jnsl: the list search, for C++17. One syntax, ranked results and marked matches; accents, case and spacing are
// optional. spec/search.md defines every answer, and jnsl/search.h lists the syntax.
//
// This is a thin wrapper over the C core (jnsl/search.h): it owns the core's handles and converts arguments, and
// has no search logic of its own. Text is bytes (UTF-8, though it need not be valid); positions are byte offsets.
//
// A Query and a Highlight keep nothing of the strings they were made from. They are not changed by the functions
// that read them, so several threads may use the same one at once.
//
// When the core runs out of memory, compiling a query throws std::bad_alloc; the other functions answer as the
// core does then: no match, no score, nothing to mark, no parts, equal.
#ifndef JNSL_SEARCH_HPP
#define JNSL_SEARCH_HPP

#include <algorithm>
#include <cstddef>
#include <initializer_list>
#include <memory>
#include <new>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

#include "jnsl/search.h"

namespace jnsl::search {

/// A column of the list: describes the value at the same index of every row.
struct Column {
  std::string key;
  /// The header shown to the user, which a column term (`name:`) can use as well as the key.
  std::optional<std::string> name = std::nullopt;
  /// Searched only by a term that names it, e.g. a hidden column.
  bool namedOnly = false;
  /// Multiplies the similarity of a match in this column.
  double weight = 1.0;
};

/// How a query ranks.
struct Options {
  /// Multiplies the similarity of a match that is not direct: found only through an optional accent, optional
  /// spacing or another alternative of what was written. 1 ranks such matches as direct ones.
  double looseWeight = JNSL_SEARCH_LOOSE_WEIGHT;
};

/// A row's value: no value is a missing one, which only a comparison matches; an empty text is a value.
using Value = std::optional<std::string_view>;

/// How Query::literal searches plain text.
enum class SearchType { contains, equals, notEquals, startsWith, endsWith };

/// A row's match: the index of the column that matched, and how alike the value and what was searched for are.
struct Score {
  std::size_t column;
  double similarity;
};

/// A row's match in Query::rank: its index in the rows given, the column that matched and the similarity.
struct Ranked {
  std::size_t row;
  std::size_t column;
  double similarity;
};

/// A marked piece of a text: from the byte at `start` up to the one at `end`; `wildcard` when a wildcard covered it.
using Mark = ::jnsl_search_mark;

namespace detail {

/// An empty string_view may have no data at all, which the core would read as "none": give it some.
inline const char *dataOf(std::string_view text) noexcept {
  return text.data() != nullptr ? text.data() : "";
}

inline ::jnsl_search_value toValue(std::string_view text) noexcept {
  return {dataOf(text), text.size()};
}

inline ::jnsl_search_value toValue(std::nullopt_t) noexcept {
  return {nullptr, 0};
}

template <typename Text>
::jnsl_search_value toValue(const std::optional<Text> &text) {
  return text.has_value() ? toValue(std::string_view(*text)) : toValue(std::nullopt);
}

/// A row's values as the core takes them: on the stack for a row of up to `inPlace` values, so checking a row does
/// not allocate.
class RowValues {
 public:
  template <typename Values>
  explicit RowValues(const Values &values) {
    for (const auto &value : values) {
      if (count < inPlace) {
        local[count] = toValue(value);
      } else {
        if (count == inPlace) {
          spilled.assign(local, local + inPlace);
        }
        spilled.push_back(toValue(value));
      }
      count++;
    }
  }

  const ::jnsl_search_value *data() const noexcept {
    return count <= inPlace ? local : spilled.data();
  }

  std::size_t size() const noexcept {
    return count;
  }

 private:
  static constexpr std::size_t inPlace = 32;
  ::jnsl_search_value local[inPlace];
  std::vector<::jnsl_search_value> spilled;
  std::size_t count = 0;
};

inline std::vector<::jnsl_search_column> toColumns(const std::vector<Column> &columns) {
  std::vector<::jnsl_search_column> converted;
  converted.reserve(columns.size());
  for (const Column &column : columns) {
    converted.push_back({
      column.key.data(),
      column.key.size(),
      column.name.has_value() ? column.name->data() : nullptr,
      column.name.has_value() ? column.name->size() : 0,
      column.namedOnly,
      column.weight,
    });
  }
  return converted;
}

inline ::jnsl_search_options toOptions(const Options &options) noexcept {
  return {options.looseWeight};
}

inline ::jnsl_search_type toType(SearchType type) noexcept {
  switch (type) {
    case SearchType::equals:
      return JNSL_SEARCH_EQUALS;
    case SearchType::notEquals:
      return JNSL_SEARCH_NOT_EQUALS;
    case SearchType::startsWith:
      return JNSL_SEARCH_STARTS_WITH;
    case SearchType::endsWith:
      return JNSL_SEARCH_ENDS_WITH;
    case SearchType::contains:
      break;
  }
  return JNSL_SEARCH_CONTAINS;
}

struct QueryDeleter {
  void operator()(::jnsl_search_query *query) const noexcept {
    ::jnsl_search_query_free(query);
  }
};

// The core's highlight shares its name with the function that makes it: the type is written with `struct`.
struct HighlightDeleter {
  void operator()(struct ::jnsl_search_highlight *highlight) const noexcept {
    ::jnsl_search_highlight_free(highlight);
  }
};

/// What a core function that counts (and fills what there is room for) finds, all of it.
template <typename Item, typename Fill>
std::vector<Item> allOf(Fill fill) {
  std::vector<Item> items(8);
  const std::size_t count = fill(items.data(), items.size());
  const bool hadRoom = count <= items.size();
  items.resize(count);
  if (!hadRoom) {
    items.resize(fill(items.data(), items.size()));
  }
  return items;
}

}  // namespace detail

/// What a search marks in a text. Move-only; it does not depend on the Query it came from.
class Highlight {
 public:
  /// A highlight that marks nothing.
  Highlight() noexcept = default;

  /// Whether there is anything to mark.
  explicit operator bool() const noexcept {
    return handle != nullptr;
  }

  /// The marked pieces of a text, in order and without overlap.
  std::vector<Mark> marks(std::string_view text) const {
    if (handle == nullptr) {
      return {};
    }
    return detail::allOf<Mark>([&](Mark *found, std::size_t capacity) {
      return ::jnsl_search_marks(handle.get(), text.data(), text.size(), found, capacity);
    });
  }

 private:
  friend class Query;
  friend Highlight literalHighlight(std::string_view query);

  explicit Highlight(struct ::jnsl_search_highlight *owned) noexcept : handle(owned) {}

  std::unique_ptr<struct ::jnsl_search_highlight, detail::HighlightDeleter> handle;
};

/// A compiled query. Move-only: compile once per search, not per row. A Query that was moved from can only be
/// assigned to or destroyed.
class Query {
 public:
  /// The query in the search syntax, for rows whose values `columns` describes in order (needed for column terms,
  /// comparisons and ranking). An empty query matches every row.
  explicit Query(std::string_view query, const std::vector<Column> &columns = {}, const Options &options = {})
      : Query(compile(query, columns, options)) {}

  /// The query as plain text, without the syntax, for a search box with its own "contains / equals / ..." choice:
  /// each `|` part is searched as it is written, by `type`, in the columns that are not `namedOnly`.
  static Query literal(std::string_view query, SearchType type, const std::vector<Column> &columns = {}, const Options &options = {}) {
    const std::vector<::jnsl_search_column> converted = detail::toColumns(columns);
    const ::jnsl_search_options given = detail::toOptions(options);
    return Query(::jnsl_search_compile_literal_with_options(query.data(), query.size(), converted.data(), converted.size(), detail::toType(type), &given));
  }

  /// Whether a row matches: some `|` part whose terms all match. Values are tested one by one, so a term never
  /// spans two values. A row is read with its columns: one with fewer values than there are columns has missing
  /// values for the rest. `values` is anything to iterate over whose items are text (std::string,
  /// std::string_view, const char *) or an optional of text.
  template <typename Values>
  bool matches(const Values &values) const {
    const detail::RowValues converted(values);
    return ::jnsl_search_matches(handle.get(), converted.data(), converted.size());
  }

  bool matches(std::initializer_list<Value> values) const {
    return matches<std::initializer_list<Value>>(values);
  }

  /// The row's match, or nothing when it does not match: the first matching column, with the similarity of the
  /// weakest of a part's `&` terms and the best of the `|` parts, times the column's weight. Only the values of
  /// the query's columns rank (an excluded term still looks at every value, as matching does, so a row that has a
  /// score also matches). A blank query scores nothing; one without any terms (e.g. "^") every row.
  template <typename Values>
  std::optional<Score> score(const Values &values) const {
    const detail::RowValues converted(values);
    Score scored{0, 0.0};
    if (!::jnsl_search_score(handle.get(), converted.data(), converted.size(), &scored.column, &scored.similarity)) {
      return std::nullopt;
    }
    return scored;
  }

  std::optional<Score> score(std::initializer_list<Value> values) const {
    return score<std::initializer_list<Value>>(values);
  }

  /// The rows that match, best first: by similarity, highest first, rows of equal similarity in their given order.
  /// Each comes with its index and its score, as score() gives it; a blank query ranks nothing. `rows` is anything to
  /// iterate over whose items are rows, as score() takes them.
  template <typename Rows>
  std::vector<Ranked> rank(const Rows &rows) const {
    std::vector<Ranked> ranked;
    std::size_t index = 0;
    for (const auto &values : rows) {
      if (const std::optional<Score> scored = score(values)) {
        ranked.push_back(Ranked{index, scored->column, scored->similarity});
      }
      index++;
    }
    std::stable_sort(ranked.begin(), ranked.end(), [](const Ranked &a, const Ranked &b) { return a.similarity > b.similarity; });
    return ranked;
  }

  /// What the query marks in a text, or in the text of the first column with exactly this key. Excluded terms
  /// mark nothing; a term over every column needs two characters of text, a column term one.
  Highlight highlight(std::optional<std::string_view> columnKey = std::nullopt) const {
    if (!columnKey.has_value()) {
      return Highlight(::jnsl_search_highlight(handle.get(), nullptr, 0));
    }
    return Highlight(::jnsl_search_highlight(handle.get(), detail::dataOf(*columnKey), columnKey->size()));
  }

 private:
  explicit Query(::jnsl_search_query *owned) : handle(owned) {
    if (handle == nullptr) {
      throw std::bad_alloc();
    }
  }

  static ::jnsl_search_query *compile(std::string_view query, const std::vector<Column> &columns, const Options &options) {
    const std::vector<::jnsl_search_column> converted = detail::toColumns(columns);
    const ::jnsl_search_options given = detail::toOptions(options);
    return ::jnsl_search_compile_with_options(query.data(), query.size(), converted.data(), converted.size(), &given);
  }

  std::unique_ptr<::jnsl_search_query, detail::QueryDeleter> handle;
};

/// Marks the `|` parts of two or more characters as plain text, as a search without the syntax finds them.
inline Highlight literalHighlight(std::string_view query) {
  return Highlight(::jnsl_search_literal_highlight(query.data(), query.size()));
}

/// The query's `|` parts, trimmed, without empty ones: views into `query`.
inline std::vector<std::string_view> splitQuery(std::string_view query) {
  const std::vector<::jnsl_search_range> ranges = detail::allOf<::jnsl_search_range>([&](::jnsl_search_range *found, std::size_t capacity) {
    return ::jnsl_search_split_query(query.data(), query.size(), found, capacity);
  });
  std::vector<std::string_view> parts;
  parts.reserve(ranges.size());
  for (const ::jnsl_search_range &range : ranges) {
    parts.push_back(query.substr(range.start, range.end - range.start));
  }
  return parts;
}

/// -1, 0 or 1 for a before, equal to or after b in the search's alphabetical order: whitespace and punctuation,
/// then numbers by value, then letters whatever their case and accents, with the Swedish letters after z.
inline int compareText(std::string_view a, std::string_view b) noexcept {
  return ::jnsl_search_compare_text(a.data(), a.size(), b.data(), b.size());
}

}  // namespace jnsl::search

#endif
