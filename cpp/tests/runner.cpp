// The C++ version's runner of the shared suite: jnsl_search_cpp_runner <cases.txt>
// Prints one answer per check, which tests/compare.mjs compares with tests/compiled/expected.txt
// (tests/README.md has the format). Checks about UTF-16 that is not Unicode ("u") are answered SKIP.
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <fstream>
#include <iostream>
#include <optional>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <vector>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#include "jnsl/search.hpp"

namespace search = jnsl::search;

namespace {

using Text = std::optional<std::string>;

int hexDigit(char digit) {
  if (digit >= 'a' && digit <= 'f') {
    return digit - 'a' + 10;
  }
  if (digit < '0' || digit > '9') {
    throw std::runtime_error("Not a hex digit in the cases");
  }
  return digit - '0';
}

/// A token as a text: "N" is missing, "S<hex>" bytes. "W<hex>" is UTF-16, which only skipped checks use: missing here.
Text textOf(const std::string &token) {
  if (token.empty() || token[0] != 'S') {
    return std::nullopt;
  }
  std::string bytes;
  for (std::size_t index = 1; index + 1 < token.size(); index += 2) {
    bytes.push_back(static_cast<char>(hexDigit(token[index]) * 16 + hexDigit(token[index + 1])));
  }
  return bytes;
}

/// A text that a check cannot do without.
std::string requiredText(const std::string &token) {
  return textOf(token).value_or(std::string());
}

std::string hex(std::string_view bytes) {
  static const char digits[] = "0123456789abcdef";
  std::string written;
  for (const char byte : bytes) {
    const auto value = static_cast<unsigned char>(byte);
    written.push_back(digits[value >> 4]);
    written.push_back(digits[value & 15]);
  }
  return written;
}

/// A double from the 16 hex digits of its IEEE 754 bits.
double doubleOf(const std::string &token) {
  std::uint64_t bits = 0;
  for (const char digit : token) {
    bits = bits * 16 + static_cast<std::uint64_t>(hexDigit(digit));
  }
  double number = 0.0;
  std::memcpy(&number, &bits, sizeof(number));
  return number;
}

std::string bitsOf(double number) {
  std::uint64_t bits = 0;
  std::memcpy(&bits, &number, sizeof(bits));
  std::string written;
  for (int shift = 60; shift >= 0; shift -= 4) {
    written.push_back("0123456789abcdef"[(bits >> shift) & 15]);
  }
  return written;
}

search::SearchType searchTypeOf(const std::string &name) {
  if (name == "contains") {
    return search::SearchType::contains;
  }
  if (name == "equals") {
    return search::SearchType::equals;
  }
  if (name == "notEquals") {
    return search::SearchType::notEquals;
  }
  if (name == "startsWith") {
    return search::SearchType::startsWith;
  }
  if (name == "endsWith") {
    return search::SearchType::endsWith;
  }
  throw std::runtime_error("Unknown search type: " + name);
}

search::Separators separatorsOf(const std::string &name) {
  if (name != "literal" && name != "ignore") {
    throw std::runtime_error("Unknown separators: " + name);
  }
  return name == "ignore" ? search::Separators::ignore : search::Separators::literal;
}

search::Typos typosOf(const std::string &name) {
  if (name == "always") {
    return search::Typos::always;
  }
  if (name == "off") {
    return search::Typos::off;
  }
  if (name != "fallback") {
    throw std::runtime_error("Unknown typos: " + name);
  }
  return search::Typos::fallback;
}

/// The text as plain (p), written (m) and wildcard (w) segments, each as the hex of its bytes.
std::string segments(const search::Highlight &highlight, std::string_view text) {
  if (!highlight) {
    return "-";
  }
  std::string written;
  const auto add = [&](char kind, std::size_t start, std::size_t end) {
    written += written.empty() ? "" : ",";
    written += kind;
    written += ":" + hex(text.substr(start, end - start));
  };
  std::size_t at = 0;
  for (const search::Mark &mark : highlight.marks(text)) {
    if (mark.start > at) {
      add('p', at, mark.start);
    }
    add(mark.wildcard ? 'w' : 'm', mark.start, mark.end);
    at = mark.end;
  }
  if (at < text.size()) {
    add('p', at, text.size());
  }
  return written.empty() ? "=" : written;
}

std::string joined(const std::vector<std::string> &items) {
  std::string written;
  for (const std::string &item : items) {
    written += written.empty() ? "" : ",";
    written += item;
  }
  return written.empty() ? "=" : written;
}

std::string indexes(const std::vector<std::size_t> &items) {
  std::string written;
  for (const std::size_t item : items) {
    written += (written.empty() ? "" : ".") + std::to_string(item);
  }
  return written.empty() ? "-" : written;
}

std::string described(const search::Query &query, std::string_view text) {
  std::vector<std::string> terms;
  for (const search::TermDescription &term : query.describe()) {
    const std::string kind = term.kind == search::TermKind::mark ? "mark" : term.kind == search::TermKind::exclude ? "exclude" : "filter";
    terms.push_back(std::to_string(term.part) + ":" + hex(text.substr(term.start, term.end - term.start)) + ":" + kind + ":" + indexes(term.columns)
      + ":" + indexes(term.namedColumns) + ":" + (term.unknownColumn ? "1" : "0") + ":" + std::to_string(term.typos));
  }
  return joined(terms);
}

std::string explained(const search::Query &query, const std::vector<std::vector<Text>> &rows) {
  const search::Query used = query.forRows(rows);
  std::vector<std::string> hits;
  for (std::size_t index = 0; index < rows.size(); index++) {
    for (const search::Hit &hit : used.explain(rows[index])) {
      const std::string match = hit.match == search::Match::typo ? "typo" : hit.match == search::Match::loose ? "loose" : "direct";
      hits.push_back(std::to_string(index) + ":" + std::to_string(hit.term) + ":" + std::to_string(hit.column) + ":" + match + ":" + std::to_string(hit.typos));
    }
  }
  return joined(hits);
}

std::string ranked(const search::Query &query, const std::vector<std::vector<Text>> &rows) {
  std::vector<std::string> found;
  for (const search::Ranked &row : query.rank(rows)) {
    found.push_back(std::to_string(row.row) + ":" + std::to_string(row.column) + ":" + bitsOf(row.similarity));
  }
  return (query.forRows(rows).findsTypos() ? "1 " : "0 ") + joined(found);
}

std::string answer(const std::vector<std::string> &fields, const std::vector<search::Column> &columns, const std::vector<std::vector<Text>> &rows, const search::Options &options) {
  const std::string &kind = fields.at(0);
  // UTF-16 that is not Unicode cannot be a byte string.
  if (fields.at(1) == "u") {
    return "SKIP";
  }
  const bool literal = kind[0] == 'L';
  const std::string check = literal ? kind.substr(1) : kind;
  if (check == "M" || check == "X" || check == "K" || check == "D" || check == "E") {
    const std::string text = requiredText(fields.at(literal ? 3 : 2));
    const search::Query query = literal
      ? search::Query::literal(text, searchTypeOf(fields.at(2)), columns, options)
      : search::Query(text, columns, options);
    if (check == "K") {
      return kind + " " + ranked(query, rows);
    }
    if (check == "D") {
      return kind + " " + described(query, text);
    }
    if (check == "E") {
      return kind + " " + explained(query, rows);
    }
    std::vector<std::string> found;
    for (std::size_t index = 0; index < rows.size(); index++) {
      if (check == "M") {
        if (query.matches(rows[index])) {
          found.push_back(std::to_string(index));
        }
      } else if (const std::optional<search::Score> scored = query.score(rows[index])) {
        found.push_back(std::to_string(index) + ":" + std::to_string(scored->column) + ":" + bitsOf(scored->similarity));
      }
    }
    return kind + " " + joined(found);
  }
  if (kind == "H") {
    const Text columnKey = textOf(fields.at(3));
    const search::Query query(requiredText(fields.at(2)), columns, options);
    const search::Highlight highlight = columnKey.has_value() ? query.highlight(*columnKey) : query.highlight();
    return "H " + segments(highlight, requiredText(fields.at(4)));
  }
  if (kind == "I") {
    return "I " + segments(search::literalHighlight(requiredText(fields.at(2))), requiredText(fields.at(3)));
  }
  if (kind == "P") {
    const std::string query = requiredText(fields.at(2));
    std::vector<std::string> parts;
    for (const std::string_view part : search::splitQuery(query)) {
      parts.push_back(hex(part));
    }
    return "P " + joined(parts);
  }
  if (kind == "O") {
    return "O " + std::to_string(search::compareText(requiredText(fields.at(2)), requiredText(fields.at(3))));
  }
  throw std::runtime_error("Unknown line: " + kind);
}

std::string answers(std::istream &cases) {
  std::vector<search::Column> columns;
  std::vector<std::vector<Text>> rows;
  // How the group's queries search and rank: the defaults, or what "W" and "T" lines say.
  search::Options options;
  std::string output;
  std::string line;
  while (std::getline(cases, line)) {
    std::istringstream words(line);
    std::vector<std::string> fields;
    for (std::string field; words >> field;) {
      fields.push_back(field);
    }
    if (fields.empty()) {
      continue;
    }
    const std::string &kind = fields[0];
    if (kind == "G") {
      columns.clear();
      rows.clear();
      options = search::Options();
    } else if (kind == "W") {
      options.looseWeight = doubleOf(fields.at(1));
    } else if (kind == "T") {
      options.typos = typosOf(fields.at(1));
    } else if (kind == "S") {
      options.separators = separatorsOf(fields.at(1));
    } else if (kind == "C") {
      columns.push_back({requiredText(fields.at(1)), textOf(fields.at(2)), fields.at(3) == "1", doubleOf(fields.at(4))});
    } else if (kind == "R") {
      std::vector<Text> row;
      for (std::size_t index = 2; index < fields.size(); index++) {
        row.push_back(textOf(fields[index]));
      }
      rows.push_back(row);
    } else {
      output += answer(fields, columns, rows, options) + "\n";
    }
  }
  return output;
}

}  // namespace

int main(int argc, char **argv) {
  if (argc != 2) {
    std::cerr << "Usage: " << argv[0] << " <cases.txt>\n";
    return 2;
  }
  try {
    std::ifstream cases(argv[1], std::ios::binary);
    if (!cases) {
      throw std::runtime_error(std::string("Cannot read ") + argv[1]);
    }
    const std::string output = answers(cases);
#ifdef _WIN32
    // Answers end with "\n" on every platform.
    _setmode(_fileno(stdout), _O_BINARY);
#endif
    std::fwrite(output.data(), 1, output.size(), stdout);
  } catch (const std::exception &error) {
    std::cerr << error.what() << "\n";
    return 1;
  }
  return 0;
}
