//! The list search: one syntax, ranked results and marked matches. Accents, case and spacing are optional.
//!
//! - `a|b` either, `a&b` or `a&&b` both (each in any column); `&` binds tighter.
//! - `*` and `%` stand for any text, as little as possible; doubled (`**`), as much as possible. Every other character is literal.
//! - `^` / `$` anywhere in a term: the value starts / ends with it. A leading `-` is also `^`, a trailing @ £ € also `$`.
//! - `prio:8` searches the column named "prio" (key or header; without one, the only column beginning with it), and still
//!   the text "prio:8" everywhere. `\prio:8` searches the column alone. A column term reaches `named_only` columns too.
//! - `*!` excludes what follows it: `bring*!export` is `bring` without `export` anywhere after it. A term that starts
//!   with it is about the whole row: `*!test` (or `prio:*!8`) finds the rows where no searched column matches.
//!   There a lone `!` is enough: `!test`, `prio:!8`.
//! - `t < 2026-12-05` (or `t: < 2026-12-05`; also `<=`, `>`, `>=`, and `=<` / `=>`) compares the column named "t": a date at
//!   its precision, a version part by part, a number by value, else alphabetically. An empty value is before everything.
//! - `\^ \$ \* \% \& \!` are the characters themselves.
//!
//! `spec/search.md` has the details; every other language of this library gives the same answers.
//!
//! Text is bytes: UTF-8, where every byte that is not part of a well-formed sequence counts as U+FFFD. Every function
//! takes `&str` as well as `&[u8]`; positions are byte offsets.
//!
//! ```
//! use jnsl::search::{Column, Query};
//!
//! let columns = [Column::new("name").name("Namn"), Column::new("prio").name("Prioritet")];
//! let query = Query::compile("dhl & prio:8", &columns);
//! assert!(query.matches(&[Some("DHL Express"), Some("8")]));
//! assert!(!query.matches(&[Some("DHL Express"), None]));
//!
//! let marks = query.highlight(Some("name")).unwrap().marks("DHL Express");
//! assert_eq!((marks[0].start, marks[0].end), (0, 3));
//! ```

mod collation;
mod comparison;
mod parse;
mod pattern;
// Generated: kept as tools/gen-tables.mjs writes it, which tests/run-all.mjs checks.
#[rustfmt::skip]
mod tables;
mod text;

use std::cell::OnceCell;
use std::cmp::Ordering;
use std::ops::Range;

use collation::compare_units;
use comparison::{holds, Comparison};
use parse::{parse_columns, parse_term, split_parts, split_terms, ParsedColumn};
use pattern::{element, find, literal_elements, match_at, Kind, Pattern, PatternType, Term};
use text::{decode, fold_all, is_empty_text, trim_units, trimmed_range, Text};

/// What a row's value at one index is, for a query.
#[derive(Debug, Clone, PartialEq)]
pub struct Column {
    pub key: Vec<u8>,
    /// The header shown to the user, which a column term (`name:`) can use as well as the key.
    pub name: Option<Vec<u8>>,
    /// Searched only by a term that names it, e.g. a hidden column.
    pub named_only: bool,
    /// Multiplies the similarity of a match in this column (default 1); lower it to rank the column's matches after others.
    pub weight: f64,
}

impl Column {
    /// A column that every term searches, without a header, of weight 1.
    pub fn new(key: impl AsRef<[u8]>) -> Self {
        Column { key: key.as_ref().to_vec(), name: None, named_only: false, weight: 1.0 }
    }

    pub fn name(mut self, name: impl AsRef<[u8]>) -> Self {
        self.name = Some(name.as_ref().to_vec());
        self
    }

    pub fn named_only(mut self, named_only: bool) -> Self {
        self.named_only = named_only;
        self
    }

    pub fn weight(mut self, weight: f64) -> Self {
        self.weight = weight;
        self
    }
}

/// The ways plain text is searched: how [`Query::compile_literal`] takes each part of its query.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SearchType {
    Contains,
    Equals,
    NotEquals,
    StartsWith,
    EndsWith,
}

/// A row's match: the column that matched and how alike its value and the query are.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Score {
    /// The index of the column that matched.
    pub column: usize,
    pub similarity: f64,
}

/// A marked piece of a text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Mark {
    /// In bytes.
    pub start: usize,
    pub end: usize,
    /// Covered by a wildcard, rather than written in the query.
    pub wildcard: bool,
}

/// A compiled query: the "|" parts, each as the terms that must all match.
#[derive(Debug, Clone)]
pub struct Query {
    parts: Vec<Vec<Term>>,
    columns: Vec<ParsedColumn>,
    column_keys: Vec<Vec<u8>>,
    blank: bool,
}

/// A row's values, each decoded once and only when a term needs it.
struct Row<'a, V> {
    values: &'a [Option<V>],
    texts: Vec<OnceCell<Option<Text>>>,
}

impl<'a, V: AsRef<[u8]>> Row<'a, V> {
    fn new(values: &'a [Option<V>]) -> Self {
        Row { values, texts: values.iter().map(|_| OnceCell::new()).collect() }
    }

    fn text_at(&self, index: usize) -> Option<&Text> {
        let text = self.texts.get(index)?;
        text.get_or_init(|| self.values[index].as_ref().map(|value| decode(value.as_ref()))).as_ref()
    }
}

/// Whether the pattern matches the value. A missing value is tested by a comparison only, as empty.
fn test_pattern(pattern: &Pattern, text: Option<&Text>) -> bool {
    if let Some(comparison) = &pattern.comparison {
        return holds(comparison, text.map_or(&[], |text| &text.raw));
    }
    let Some(text) = text else {
        return false;
    };
    find(pattern, text, 0).is_some() != pattern.inverted
}

/// How alike the value and what the pattern found in it are: 1 for the value itself, less the less of it matched.
fn similarity_of(pattern: &Pattern, text: &Text) -> f64 {
    if pattern.comparison.is_some() || pattern.search_type == PatternType::Equals {
        return 1.0;
    }
    let length = text.raw.len();
    let ratio = if length == 0 { 1.0 } else { f64::min(1.0, pattern.text.len() as f64 / length as f64) };
    match pattern.search_type {
        PatternType::StartsWith => return 0.95 + ratio * 0.05,
        PatternType::EndsWith => return 0.85 + ratio * 0.15,
        PatternType::Regex => return 0.5 + ratio * 0.5,
        PatternType::NotEquals => return ratio,
        PatternType::Contains | PatternType::Equals => {}
    }
    if text.folded == pattern.text {
        return 1.0;
    }
    // The first match that covers something; a match of nothing (every written character was optional) ranks lowest.
    let mut bounds = find(pattern, text, 0);
    while let Some(found) = &bounds {
        if found[found.len() - 1] != found[0] {
            break;
        }
        bounds = find(pattern, text, found[0] + 1);
    }
    let Some(bounds) = bounds else {
        return 0.3;
    };
    let start = bounds[0];
    let end = bounds[bounds.len() - 1];
    let matched = (end - start) as f64 / length as f64;
    if start == 0 {
        return 0.9 + matched * 0.1;
    }
    if text.raw[start - 1] == 0x20 {
        return 0.8 + matched * 0.2;
    }
    let base = 0.7 + matched * 0.3;
    let penalty = (start as f64 / length as f64) * 0.5;
    f64::max(0.3, base * (1.0 - penalty))
}

impl Query {
    /// The query in the search syntax. `columns` describes a row's values in order.
    pub fn compile(query: impl AsRef<[u8]>, columns: &[Column]) -> Query {
        let units = decode(query.as_ref()).raw;
        let parsed_columns = parse_columns(columns);
        let ranges = split_parts(&units);
        let mut parts = Vec::new();
        for range in &ranges {
            let mut terms = Vec::new();
            for source in split_terms(&units[range.clone()]) {
                if let Some(term) = parse_term(trim_units(&source), &parsed_columns) {
                    terms.push(term);
                }
            }
            if !terms.is_empty() {
                parts.push(terms);
            }
        }
        Query { parts, columns: parsed_columns, column_keys: column_keys(columns), blank: ranges.is_empty() }
    }

    /// The query as plain text: each "|" part is searched as it is written, by one search type (contains, equals,
    /// not equals, starts with or ends with) in the columns that are not `named_only`.
    pub fn compile_literal(query: impl AsRef<[u8]>, search_type: SearchType, columns: &[Column]) -> Query {
        let units = decode(query.as_ref()).raw;
        let ranges = split_parts(&units);
        let from_start = matches!(search_type, SearchType::StartsWith | SearchType::Equals | SearchType::NotEquals);
        let to_end = matches!(search_type, SearchType::EndsWith | SearchType::Equals | SearchType::NotEquals);
        let mut parts = Vec::new();
        for range in &ranges {
            let written = &units[range.clone()];
            let mut elements = Vec::new();
            if from_start {
                elements.push(element(Kind::Start));
            }
            elements.extend(literal_elements(written));
            if to_end {
                elements.push(element(Kind::End));
            }
            elements[0].piece = Some(0);
            let pattern = Pattern {
                elements,
                wildcards: vec![false],
                text: fold_all(written),
                search_type: search_type.into(),
                columns: None,
                comparison: None,
                inverted: search_type == SearchType::NotEquals,
            };
            parts.push(vec![Term { patterns: vec![pattern], negated: false }]);
        }
        Query { parts, columns: parse_columns(columns), column_keys: column_keys(columns), blank: ranges.is_empty() }
    }

    /// Whether the query is nothing but whitespace and "|". A blank query matches every row and ranks none.
    pub fn is_blank(&self) -> bool {
        self.blank
    }

    fn searches_column(&self, pattern: &Pattern, column: usize) -> bool {
        match &pattern.columns {
            Some(columns) => columns.contains(&column),
            None => self.columns.get(column).is_none_or(|column| !column.named_only),
        }
    }

    /// Whether the term matches the row. A row is read with its columns: one that has fewer values than there are
    /// columns has missing values for the rest.
    fn term_matches<V: AsRef<[u8]>>(&self, term: &Term, row: &Row<V>) -> bool {
        let count = row.values.len().max(self.columns.len());
        for pattern in &term.patterns {
            for column in 0..count {
                if self.searches_column(pattern, column) && test_pattern(pattern, row.text_at(column)) {
                    return !term.negated;
                }
            }
        }
        term.negated
    }

    /// Whether a row matches: any "|" part whose terms all match. `values` are the row's values in the columns'
    /// order, `None` for a missing one. Values are tested one by one, so a term never spans two values; a column
    /// without a value is missing. A query without terms matches everything.
    pub fn matches<V: AsRef<[u8]>>(&self, values: &[Option<V>]) -> bool {
        if self.parts.is_empty() {
            return true;
        }
        let row = Row::new(values);
        self.parts.iter().any(|terms| terms.iter().all(|term| self.term_matches(term, &row)))
    }

    fn score_term<V: AsRef<[u8]>>(&self, term: &Term, row: &Row<V>) -> Option<Score> {
        if term.negated {
            // As in matching: no value of the row may match, also those beyond the columns.
            let matched = self.term_matches(term, row) && !self.columns.is_empty();
            return matched.then_some(Score { column: 0, similarity: 1.0 });
        }
        for pattern in &term.patterns {
            for (column, parsed) in self.columns.iter().enumerate() {
                if !self.searches_column(pattern, column) {
                    continue;
                }
                let text = row.text_at(column);
                if test_pattern(pattern, text) {
                    // Only a comparison matches a missing value, and its similarity is 1.
                    let similarity = text.map_or(1.0, |text| similarity_of(pattern, text));
                    return Some(Score { column, similarity: similarity * parsed.weight });
                }
            }
        }
        None
    }

    /// The row's match with its similarity: of the first matching column, the weakest of a part's "&" terms, the best
    /// of the "|" parts. Only the values of the query's columns rank (an excluded term still looks at every value, as
    /// matching does, so a row that ranks also matches). `None` when the row does not match; a blank query ranks
    /// nothing, one without any terms (e.g. "^") everything, as a match of the first column.
    pub fn score<V: AsRef<[u8]>>(&self, values: &[Option<V>]) -> Option<Score> {
        if self.parts.is_empty() {
            return if self.blank || self.columns.is_empty() {
                None
            } else {
                Some(Score { column: 0, similarity: 1.0 })
            };
        }
        let row = Row::new(values);
        let mut best: Option<Score> = None;
        for terms in &self.parts {
            let mut weakest: Option<Score> = None;
            for term in terms {
                let Some(scored) = self.score_term(term, &row) else {
                    weakest = None;
                    break;
                };
                if weakest.is_none_or(|weakest| scored.similarity < weakest.similarity) {
                    weakest = Some(scored);
                }
            }
            if let Some(weakest) = weakest {
                if best.is_none_or(|best| weakest.similarity > best.similarity) {
                    best = Some(weakest);
                }
            }
        }
        best
    }

    /// What the query marks in a text (`None` as the key), or in the text of the first column with exactly this key;
    /// `None` when there is nothing to mark. Excluded terms mark nothing; a term over every column needs two
    /// characters of text, a column term one.
    pub fn highlight<K: AsRef<[u8]>>(&self, column_key: Option<K>) -> Option<Highlight> {
        let column = column_key.and_then(|key| self.column_keys.iter().position(|own| own.as_slice() == key.as_ref()));
        self.highlight_column(column)
    }

    /// As [`Query::highlight`], for the column at this index; `None`, or an index beyond the columns, is no column.
    pub fn highlight_column(&self, column: Option<usize>) -> Option<Highlight> {
        let column = column.filter(|&column| column < self.columns.len());
        let mut marked = Highlight { patterns: Vec::new(), comparisons: Vec::new() };
        for term in self.parts.iter().flatten().filter(|term| !term.negated) {
            for pattern in &term.patterns {
                let searched = match column {
                    Some(column) => self.searches_column(pattern, column),
                    None => pattern.columns.is_none(),
                };
                if !searched {
                    continue;
                }
                if let Some(comparison) = &pattern.comparison {
                    marked.comparisons.push(comparison.clone());
                } else if pattern.text.len() >= (if pattern.columns.is_some() { 1 } else { MIN_MARKED_LENGTH }) {
                    marked.patterns.push(pattern.clone());
                }
            }
        }
        marked.or_nothing()
    }
}

fn column_keys(columns: &[Column]) -> Vec<Vec<u8>> {
    columns.iter().map(|column| column.key.clone()).collect()
}

const MIN_MARKED_LENGTH: usize = 2;

/// What a search marks in a text.
#[derive(Debug, Clone)]
pub struct Highlight {
    patterns: Vec<Pattern>,
    comparisons: Vec<Comparison>,
}

impl Highlight {
    /// Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them;
    /// `None` when there are none.
    pub fn literal(query: impl AsRef<[u8]>) -> Option<Highlight> {
        let units = decode(query.as_ref()).raw;
        let mut marked = Highlight { patterns: Vec::new(), comparisons: Vec::new() };
        for range in split_parts(&units) {
            let written = &units[range];
            if written.len() < MIN_MARKED_LENGTH {
                continue;
            }
            let mut elements = literal_elements(written);
            elements[0].piece = Some(0);
            marked.patterns.push(Pattern {
                elements,
                wildcards: vec![false],
                text: fold_all(written),
                search_type: PatternType::Contains,
                columns: None,
                comparison: None,
                inverted: false,
            });
        }
        marked.or_nothing()
    }

    fn or_nothing(self) -> Option<Highlight> {
        if self.patterns.is_empty() && self.comparisons.is_empty() {
            None
        } else {
            Some(self)
        }
    }

    /// The marked pieces of a text, in order. A comparison that holds marks the whole value; otherwise every match of
    /// the patterns, piece by piece, telling what a wildcard covered from the written text.
    pub fn marks(&self, text: impl AsRef<[u8]>) -> Vec<Mark> {
        let text = decode(text.as_ref());
        let mut found = Vec::new();
        if !is_empty_text(&text.raw) && self.comparisons.iter().any(|comparison| holds(comparison, &text.raw)) {
            let (start, end) = trimmed_range(&text.raw, 0, text.raw.len());
            found.push(Mark { start: text.offsets[start], end: text.offsets[end], wildcard: false });
            return found;
        }
        let length = text.raw.len();
        let mut positions: Vec<Vec<usize>> =
            self.patterns.iter().map(|pattern| vec![0; pattern.elements.len() + 1]).collect();
        let mut tried = positions.clone();
        let mut from = 0;
        while from <= length {
            // The leftmost match; at the same place, the first pattern's.
            let leftmost = (from..=length).find_map(|start| {
                self.patterns.iter().enumerate().find_map(|(index, pattern)| {
                    let bounds = match_at(pattern, &text, start, &mut positions[index], &mut tried[index])?;
                    Some((pattern, bounds))
                })
            });
            let Some((pattern, bounds)) = leftmost else {
                break;
            };
            for (piece, &wildcard) in pattern.wildcards.iter().enumerate() {
                if bounds[piece + 1] > bounds[piece] {
                    found.push(Mark {
                        start: text.offsets[bounds[piece]],
                        end: text.offsets[bounds[piece + 1]],
                        wildcard,
                    });
                }
            }
            let end = bounds[bounds.len() - 1];
            from = if end > bounds[0] { end } else { end + 1 };
        }
        found
    }
}

/// The byte ranges of the query's "|" parts: trimmed, without empty ones.
pub fn split_query(query: impl AsRef<[u8]>) -> Vec<Range<usize>> {
    let text = decode(query.as_ref());
    split_parts(&text.raw).into_iter().map(|part| text.offsets[part.start]..text.offsets[part.end]).collect()
}

/// Whether a is before, equal to or after b in the search's alphabetical order: whitespace, punctuation and symbols
/// first, then numbers by value, then letters a–z å ä ö whatever their case and accents, then other letters.
pub fn compare_text(a: impl AsRef<[u8]>, b: impl AsRef<[u8]>) -> Ordering {
    compare_units(&decode(a.as_ref()).raw, &decode(b.as_ref()).raw)
}
