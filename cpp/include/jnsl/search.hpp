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
#include <utility>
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

/// When a search also finds values that are written almost as the query ("skelelf" for Skelleftea).
enum class Typos {
  /// When no row of a list matches (Query::rank, Query::forRows). A search of one row finds no typos.
  fallback,
  /// In every search; such matches rank below the others.
  always,
  off
};

/// What a query does with the separators of a value and of what was written: whitespace, `_` and `-`.
enum class Separators {
  /// As written: only whitespace is optional ("post nord" finds PostNord, "x-wing" needs the hyphen).
  literal,
  /// Optional between any two written characters: "xwing", "x wing" and "x-wing" all find "X_Wing" and "X-wing".
  ignore
};

/// How a query searches and ranks.
struct Options {
  /// Multiplies the similarity of a match that is not direct: found only through an optional accent, optional
  /// spacing or another alternative of what was written. 1 ranks such matches as direct ones.
  double looseWeight = JNSL_SEARCH_LOOSE_WEIGHT;
  Typos typos = Typos::fallback;
  Separators separators = Separators::literal;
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

/// What a term does with the rows: they need it, must not have it, or are only marked and ranked by it.
enum class TermKind { filter, exclude, mark };

/// A term of a query, as the search understood it.
struct TermDescription {
  /// Which `|` part it is in, counted without the parts that ask for nothing.
  std::size_t part;
  /// Where the term is in the query: from the byte at `start` up to the one at `end`.
  std::size_t start;
  std::size_t end;
  TermKind kind;
  /// The indexes of every column it searches.
  std::vector<std::size_t> columns;
  /// Those of them the term names (`prio:8`); empty when it names none.
  std::vector<std::size_t> namedColumns;
  /// It is written with a name before ":" or a comparison that no column has (or several begin with), so it is
  /// searched as text.
  bool unknownColumn;
  /// How many typos a match may have with this query; 0 for none.
  std::size_t typos;
};

/// How a value matches: as written, whatever the case; by an optional accent or spacing; or with typos.
enum class Match { direct, loose, typo };

/// A column of a row that a term matches.
struct Hit {
  /// The term's index in what Query::describe gives.
  std::size_t term;
  std::size_t column;
  Match match;
  /// How many typos: 0 unless `match` is Match::typo.
  std::size_t typos;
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

inline ::jnsl_search_typos toTypos(Typos typos) noexcept {
  switch (typos) {
    case Typos::always:
      return JNSL_SEARCH_TYPOS_ALWAYS;
    case Typos::off:
      return JNSL_SEARCH_TYPOS_OFF;
    case Typos::fallback:
      break;
  }
  return JNSL_SEARCH_TYPOS_FALLBACK;
}

inline ::jnsl_search_options toOptions(const Options &options) noexcept {
  return {options.looseWeight, toTypos(options.typos), options.separators == Separators::ignore ? JNSL_SEARCH_SEPARATORS_IGNORE : JNSL_SEARCH_SEPARATORS_LITERAL};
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

  Query(Query &&) noexcept = default;
  Query &operator=(Query &&) noexcept = default;
  Query(const Query &) = delete;
  Query &operator=(const Query &) = delete;

  /// Whether the query finds typos: compiled with Typos::always, or from withTypos().
  bool findsTypos() const noexcept {
    return ::jnsl_search_finds_typos(handle.get());
  }

  /// The query as it also finds typos; nothing when that would find nothing more: typos are off, the query finds
  /// them already, or no term of it can have one. For a caller that goes through a list itself: search with this
  /// when no row matched. It may outlive this query.
  std::optional<Query> withTypos() const {
    const ::jnsl_search_query *tolerant = ::jnsl_search_with_typos(handle.get());
    if (tolerant == nullptr) {
      return std::nullopt;
    }
    return Query(std::shared_ptr<const ::jnsl_search_query>(handle, tolerant));
  }

  /// The query to search these rows with: the same as this one, or withTypos() when typos are the fallback and no
  /// row matches. Matches, scores, marks and explanations of the rows with it agree; findsTypos() says which one it
  /// is. `rows`: see rank().
  template <typename Rows>
  Query forRows(const Rows &rows) const {
    std::optional<Query> tolerant = withTypos();
    if (tolerant.has_value()) {
      bool matched = false;
      for (const auto &values : rows) {
        if (matches(values)) {
          matched = true;
          break;
        }
      }
      if (!matched) {
        return std::move(*tolerant);
      }
    }
    return Query(std::shared_ptr<const ::jnsl_search_query>(handle));
  }

  /// The query's terms as the search understood them, in order: the columns each searches, what it does with the
  /// rows, whether it names a column there is not. One that asks for nothing (yet), as `prio:`, is left out.
  std::vector<TermDescription> describe() const {
    const std::vector<::jnsl_search_term> terms = detail::allOf<::jnsl_search_term>([&](::jnsl_search_term *found, std::size_t capacity) {
      return ::jnsl_search_describe(handle.get(), found, capacity);
    });
    std::vector<TermDescription> described;
    described.reserve(terms.size());
    for (const ::jnsl_search_term &term : terms) {
      const TermKind kind = term.kind == JNSL_SEARCH_MARK ? TermKind::mark : term.kind == JNSL_SEARCH_EXCLUDE ? TermKind::exclude : TermKind::filter;
      const std::size_t index = described.size();
      described.push_back({term.part, term.text.start, term.text.end, kind, columnsOf(index, false), columnsOf(index, true), term.unknown_column, term.typos});
    }
    return described;
  }

  /// Every column of the row that a term matches, by term and then by column; also for a row that does not match,
  /// and for the terms of a `|` part that does not. An excluded term has no hits. To explain the rows of a list that
  /// typos may have been needed for, use the query of forRows(). `values`: see matches().
  template <typename Values>
  std::vector<Hit> explain(const Values &values) const {
    const detail::RowValues converted(values);
    const std::vector<::jnsl_search_hit> found = detail::allOf<::jnsl_search_hit>([&](::jnsl_search_hit *hits, std::size_t capacity) {
      return ::jnsl_search_explain(handle.get(), converted.data(), converted.size(), hits, capacity);
    });
    std::vector<Hit> hits;
    hits.reserve(found.size());
    for (const ::jnsl_search_hit &hit : found) {
      const Match match = hit.match == JNSL_SEARCH_TYPO ? Match::typo : hit.match == JNSL_SEARCH_LOOSE ? Match::loose : Match::direct;
      hits.push_back({hit.term, hit.column, match, hit.typos});
    }
    return hits;
  }

  std::vector<Hit> explain(std::initializer_list<Value> values) const {
    return explain<std::initializer_list<Value>>(values);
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
  /// iterate over whose items are rows, as score() takes them. When no row matches and typos are the fallback, the
  /// rows are searched again with typos (forRows() gives the query used), so `rows` must allow that.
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
    if (ranked.empty()) {
      const std::optional<Query> tolerant = withTypos();
      return tolerant.has_value() ? tolerant->rank(rows) : ranked;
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
  explicit Query(::jnsl_search_query *owned) : handle(owned, detail::QueryDeleter()) {
    if (handle == nullptr) {
      throw std::bad_alloc();
    }
  }

  explicit Query(std::shared_ptr<const ::jnsl_search_query> shared) noexcept : handle(std::move(shared)) {}

  std::vector<std::size_t> columnsOf(std::size_t term, bool named) const {
    return detail::allOf<std::size_t>([&](std::size_t *found, std::size_t capacity) {
      return ::jnsl_search_term_columns(handle.get(), term, named, found, capacity);
    });
  }

  static ::jnsl_search_query *compile(std::string_view query, const std::vector<Column> &columns, const Options &options) {
    const std::vector<::jnsl_search_column> converted = detail::toColumns(columns);
    const ::jnsl_search_options given = detail::toOptions(options);
    return ::jnsl_search_compile_with_options(query.data(), query.size(), converted.data(), converted.size(), &given);
  }

  // Shared with the query that withTypos() gives, which is a part of it in the core.
  std::shared_ptr<const ::jnsl_search_query> handle;
};

/// A kind of syntax tip, to show the tips under.
struct SyntaxGroup {
  std::string_view id;
  std::string_view title;
};

/// One thing the search syntax can do: what to write, and what it finds (the text has `backticked` code). The ids are
/// stable, for an application's own translations. The views are of the library's own text, valid for the program's life.
struct SyntaxTip {
  std::string_view id;
  std::string_view group;
  std::string_view example;
  std::string_view meaning;
};

/// The syntax tips' groups, in the order to show them (from spec/syntax.json).
inline std::vector<SyntaxGroup> syntaxGroups() {
  std::size_t count = 0;
  const ::jnsl_search_syntax_group *found = ::jnsl_search_syntax_groups(&count);
  std::vector<SyntaxGroup> groups;
  groups.reserve(count);
  for (std::size_t index = 0; index < count; index++) {
    groups.push_back({found[index].id, found[index].title});
  }
  return groups;
}

/// The syntax tips, in the order to show them.
inline std::vector<SyntaxTip> syntaxTips() {
  std::size_t count = 0;
  const ::jnsl_search_syntax_tip *found = ::jnsl_search_syntax_tips(&count);
  std::vector<SyntaxTip> tips;
  tips.reserve(count);
  for (std::size_t index = 0; index < count; index++) {
    tips.push_back({found[index].id, found[index].group, found[index].example, found[index].meaning});
  }
  return tips;
}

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
