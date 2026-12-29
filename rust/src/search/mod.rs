//! The list search: one syntax, ranked results and marked matches. Accents, case and spacing are optional.
//!
//! - `a|b` either, `a&b` or `a&&b` both (each in any column); `&` binds tighter.
//! - `*` and `%` stand for any text, as little as possible; doubled (`**`), as much as possible. Every other character is literal.
//! - `^` / `$` anywhere in a term: the value starts / ends with it.
//! - `size:8` searches the column named "size" (key or header; without one, the only column beginning with it), and still
//!   the text "size:8" everywhere. `\size:8` searches the column alone. A column term reaches `named_only` columns too.
//! - `*!` excludes what follows it: `cocoa*!sugar` is `cocoa` without `sugar` anywhere after it. A term that starts
//!   with it is about the whole row: `*!test` (or `size:*!8`) finds the rows where no searched column matches.
//!   There a lone `!` is enough: `!test`, `size:!8`.
//! - `t < 2026-12-05` (or `t: < 2026-12-05`; also `<=`, `>`, `>=`, and `=<` / `=>`) compares the column named "t": a date at
//!   its precision, a version part by part, a number by value, else alphabetically. An empty value is before everything.
//! - `~` before a term marks it without filtering: `size:8 & ~mint` keeps the size 8 rows and marks mint in them, `~mint`
//!   keeps every row. A query that begins with `~~` marks with every term. A term that only marks and finds nothing
//!   ranks 0, so sorting by similarity puts the rows it found first.
//! - `\^ \$ \* \% \& \! \~` are the characters themselves.
//!
//! A list where nothing matches is searched again for what is written almost as the query ("avocdao" finds
//! Avocado): [`Query::rank`], [`Query::for_rows`]. [`Options::typos`] makes that always or never so.
//!
//! `spec/search.md` has the details; every other language of this library gives the same answers.
//!
//! Text is bytes: UTF-8, where every byte that is not part of a well-formed sequence counts as U+FFFD. Every function
//! takes `&str` as well as `&[u8]`; positions are byte offsets.
//!
//! ```
//! use jnsl::search::{Column, Query};
//!
//! let columns = [Column::new("name").name("Name"), Column::new("size").name("Dimension")];
//! let query = Query::compile("tea & size:8", &columns);
//! assert!(query.matches(&[Some("Tea Organic"), Some("8")]));
//! assert!(!query.matches(&[Some("Tea Organic"), None]));
//!
//! let marks = query.highlight(Some("name")).unwrap().marks("Tea Organic");
//! assert_eq!((marks[0].start, marks[0].end), (0, 3));
//! ```

mod collation;
mod comparison;
mod parse;
mod pattern;
mod syntax;
// Generated: kept as tools/gen-tables.mjs writes it, which tests/run-all.mjs checks.
#[rustfmt::skip]
mod tables;
mod text;
mod typos;

use std::borrow::Cow;
use std::cell::Cell;
use std::cmp::Ordering;
use std::ops::Range;
use std::sync::Arc;

use collation::compare_units;
use comparison::{holds, Comparison};
use parse::{parse_columns, parse_term, split_parts, split_terms, ParsedColumn};
use pattern::{
    can_begin, find, has_plain_units, has_required, match_at, plain_in_bytes, Kind, Pattern, PatternType, PlainIn,
    Scratch, Term,
};
use text::{decode, decode_onto, decode_text, fold_all, is_empty_text, is_separator, trim_units, trimmed_range};
use typos::{find_typos, TypoMatch, TypoTable};

pub use syntax::{SyntaxGroup, SyntaxTip, SYNTAX_GROUPS, SYNTAX_TIPS};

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

/// A row's match in [`Query::rank`]: its index in the rows given, the column that matched and the similarity.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Ranked {
    pub row: usize,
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

/// What a query does with the separators of a value and of what was written: whitespace, "_" and "-".
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Separators {
    /// As written: only whitespace is optional ("ice cream" finds IceCream, "x-wing" needs the hyphen).
    #[default]
    Literal,
    /// Optional between any two written characters, so "xwing", "x wing" and "x-wing" all find "X_Wing" and "X-wing".
    Ignore,
}

/// When a search also finds values that are written almost as the query.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum Typos {
    /// When no row of a list matches ([`Query::rank`], [`Query::for_rows`]). A search of one row finds no typos.
    #[default]
    Fallback,
    /// In every search; such matches rank below the others.
    Always,
    Off,
}

/// What a term does with the rows.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TermKind {
    /// Rows need it.
    Filter,
    /// Rows must not have it.
    Exclude,
    /// Rows are only marked and ranked by it.
    Mark,
}

/// A term of a query, as the search understood it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TermDescription {
    /// Which "|" part it is in, counted without the parts that ask for nothing.
    pub part: usize,
    /// Where the term is in the query, in bytes.
    pub range: Range<usize>,
    pub kind: TermKind,
    /// The indexes of every column it searches.
    pub columns: Vec<usize>,
    /// Those of them the term names ("size:8"); empty when it names none.
    pub named_columns: Vec<usize>,
    /// It is written with a name before ":" or a comparison that no column has (or several begin with), so it is
    /// searched as text.
    pub unknown_column: bool,
    /// How many typos a match may have with this query; 0 for none.
    pub typos: usize,
}

/// How a value matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum Match {
    /// As written, whatever the case.
    Direct,
    /// By an optional accent or spacing.
    Loose,
    /// With this many typos.
    Typo(usize),
}

/// A column of a row that a term matches.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Hit {
    /// The term's index in what [`Query::describe`] gives.
    pub term: usize,
    pub column: usize,
    pub kind: Match,
}

/// How a query searches and ranks.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Options {
    /// Multiplies the similarity of a match that is not direct: found only through an optional accent, optional
    /// spacing or another alternative of what was written. 0.9 by default; 1 ranks such matches as direct ones.
    pub loose_weight: f64,
    /// When values that are written almost as the query are found too.
    pub typos: Typos,
    /// What separators are: [`Separators::Literal`] (the default) or [`Separators::Ignore`].
    pub separators: Separators,
}

impl Default for Options {
    fn default() -> Self {
        Options { loose_weight: 0.9, typos: Typos::Fallback, separators: Separators::Literal }
    }
}

/// A compiled query: the "|" parts, each as the terms that must all match.
#[derive(Debug, Clone)]
pub struct Query {
    parts: Vec<Vec<Term>>,
    columns: Vec<ParsedColumn>,
    column_keys: Vec<Vec<u8>>,
    blank: bool,
    loose_weight: f64,
    typos: Typos,
    /// Whether the query finds typos now: compiled with `Always`, or made by `with_typos`.
    finds_typos: bool,
}

/// One value of a row, once a term has asked for it.
#[derive(Clone, Copy)]
enum Read {
    NotYet,
    Missing,
    /// Where its units are in the memory's lists.
    Units(usize, usize),
}

/// What reading and searching a row needs: lists that are filled per row and kept from one row to the next, so
/// that a search allocates when its first row is read and not again.
#[derive(Default)]
struct Memory {
    /// The units of the row's values that were decoded, as written and folded (case).
    raw: Vec<i32>,
    folded: Vec<i32>,
    read: Vec<Read>,
    scratch: Scratch,
    typo_table: TypoTable,
}

/// The most units a thread keeps lists for between rows: a row with more gives its memory back.
const MOST_KEPT: usize = 1 << 16;

thread_local! {
    /// The memory of this thread's last row, for its next one.
    static MEMORY: Cell<Memory> = Cell::default();
}

/// A row's values, each decoded once and only when a term needs it.
struct Row<'a, V> {
    values: &'a [Option<V>],
    /// The thread's, from when the first value is decoded: most rows are turned down before that.
    memory: Memory,
    has_memory: bool,
}

impl<'a, V: AsRef<[u8]>> Row<'a, V> {
    fn new(values: &'a [Option<V>]) -> Self {
        Row { values, memory: Memory::default(), has_memory: false }
    }

    fn value_at(&self, index: usize) -> Option<&'a [u8]> {
        let values = self.values;
        values.get(index)?.as_ref().map(AsRef::as_ref)
    }

    /// Where the value's units are in the memory's lists; `None` for a missing value.
    fn units_at(&mut self, index: usize) -> Option<Range<usize>> {
        if index >= self.values.len() {
            return None;
        }
        if !self.has_memory {
            self.memory = MEMORY.take();
            self.memory.raw.clear();
            self.memory.folded.clear();
            self.memory.read.clear();
            self.memory.read.resize(self.values.len(), Read::NotYet);
            self.has_memory = true;
        }
        if let Read::NotYet = self.memory.read[index] {
            self.memory.read[index] = match self.value_at(index) {
                None => Read::Missing,
                Some(value) => {
                    let start = self.memory.raw.len();
                    decode_onto(value, &mut self.memory.raw, &mut self.memory.folded, None);
                    Read::Units(start, self.memory.raw.len())
                }
            };
        }
        match self.memory.read[index] {
            Read::Units(start, end) => Some(start..end),
            _ => None,
        }
    }
}

impl<V> Drop for Row<'_, V> {
    fn drop(&mut self) {
        if self.has_memory && self.memory.raw.capacity() <= MOST_KEPT {
            MEMORY.set(std::mem::take(&mut self.memory));
        }
    }
}

/// Whether the pattern matches the row's value at `column`. A missing value is tested by a comparison only, as
/// empty. A value without the text the pattern requires is not decoded.
fn test_pattern<V: AsRef<[u8]>>(pattern: &Pattern, row: &mut Row<V>, column: usize) -> bool {
    if let Some(comparison) = &pattern.comparison {
        let units = row.units_at(column);
        return holds(comparison, units.map_or(&[], |units| &row.memory.raw[units]));
    }
    let plain = match row.value_at(column) {
        Some(value) if has_required(value, &pattern.required) => plain_in_bytes(pattern, value),
        _ => return false,
    };
    if plain == PlainIn::Missing {
        return false;
    }
    let Some(units) = row.units_at(column) else {
        return false;
    };
    let Memory { folded, scratch, .. } = &mut row.memory;
    if plain == PlainIn::InUnits && !has_plain_units(pattern, &folded[units.clone()]) {
        return false;
    }
    find(&pattern.elements, &folded[units], 0, pattern.remembers, scratch).is_some() != pattern.inverted
}

/// Where the row's value at `column` is the pattern's text with typos.
fn typos_at<V: AsRef<[u8]>>(pattern: &Pattern, row: &mut Row<V>, column: usize) -> Option<TypoMatch> {
    let units = row.units_at(column)?;
    let Memory { folded, typo_table, .. } = &mut row.memory;
    find_typos(&pattern.typo_text, &folded[units], typo_table)
}

/// Below the lowest similarity of any other match (0.3 times the default loose weight).
const TYPO_WEIGHT: f64 = 0.25;

/// How alike the value of these units and a match in it, from unit `start` up to `end`, are.
fn span_similarity(raw: &[i32], start: usize, end: usize, separators: bool) -> f64 {
    let length = raw.len() as f64;
    let matched = (end - start) as f64 / length;
    if start == 0 {
        0.9 + matched * 0.1
    } else if raw[start - 1] == 0x20 || (separators && is_separator(raw[start - 1])) {
        0.8 + matched * 0.2
    } else {
        let base = 0.7 + matched * 0.3;
        let penalty = (start as f64 / length) * 0.5;
        f64::max(0.3, base * (1.0 - penalty))
    }
}

/// How alike the value and what the pattern found in it are: 1 for the value itself, less the less of it matched and
/// the further in the match is. A match of exactly what was written (a direct match) counts in full; one found only
/// through an optional accent or spacing is multiplied by `loose_weight`.
fn similarity_of(pattern: &Pattern, raw: &[i32], folded: &[i32], loose_weight: f64, scratch: &mut Scratch) -> f64 {
    if pattern.comparison.is_some() {
        return 1.0;
    }
    let length = raw.len();
    let ratio = if length == 0 { 1.0 } else { f64::min(1.0, pattern.text.len() as f64 / length as f64) };
    if pattern.search_type == PatternType::NotEquals {
        return ratio;
    }
    let direct = find(&pattern.strict, folded, 0, pattern.remembers, scratch);
    let mut similarity = 1.0;
    match pattern.search_type {
        PatternType::StartsWith => similarity = 0.95 + ratio * 0.05,
        PatternType::EndsWith => similarity = 0.85 + ratio * 0.15,
        PatternType::Regex => similarity = 0.5 + ratio * 0.5,
        PatternType::Contains if folded != pattern.text => {
            // The direct match when there is one; else the first match that covers something. A match of nothing
            // (every written character was optional) ranks lowest.
            let mut span = direct;
            if span.is_none_or(|(start, end)| end == start) {
                span = find(&pattern.elements, folded, 0, pattern.remembers, scratch);
                while let Some((start, end)) = span {
                    if end != start {
                        break;
                    }
                    span = find(&pattern.elements, folded, start + 1, pattern.remembers, scratch);
                }
            }
            similarity = span.map_or(0.3, |(start, end)| span_similarity(raw, start, end, pattern.separators));
        }
        PatternType::Contains | PatternType::Equals | PatternType::NotEquals => {}
    }
    if direct.is_some() {
        similarity
    } else {
        similarity * loose_weight
    }
}

impl Query {
    /// The query in the search syntax. `columns` describes a row's values in order.
    pub fn compile(query: impl AsRef<[u8]>, columns: &[Column]) -> Query {
        Query::compile_with(query, columns, &Options::default())
    }

    /// As [`Query::compile`], with options for how the query ranks.
    pub fn compile_with(query: impl AsRef<[u8]>, columns: &[Column], options: &Options) -> Query {
        let text = decode(query.as_ref());
        let units = &text.raw[..];
        let separators = options.separators == Separators::Ignore;
        let parsed_columns = parse_columns(columns);
        let ranges = split_parts(units);
        let mut parts = Vec::new();
        let mut every_term_marks_only = false;
        for (index, range) in ranges.iter().enumerate() {
            let mut terms = Vec::new();
            for (source_index, source) in split_terms(units, range.clone()).into_iter().enumerate() {
                let (start, end) = trimmed_range(units, source.start, source.end);
                let trimmed = &units[start..end];
                // A leading "~" marks the term without filtering; "~~" at the start of the query does so for every term.
                let tildes = trimmed.iter().take_while(|&&unit| unit == 0x7e).count();
                if index == 0 && source_index == 0 && tildes >= 2 {
                    every_term_marks_only = true;
                }
                if let Some(mut term) = parse_term(trim_units(&trimmed[tildes..]), &parsed_columns, separators) {
                    term.mark_only = every_term_marks_only || tildes > 0;
                    term.source = text.offsets[start]..text.offsets[end];
                    terms.push(term);
                }
            }
            if !terms.is_empty() {
                parts.push(terms);
            }
        }
        Query {
            parts,
            columns: parsed_columns,
            column_keys: column_keys(columns),
            blank: ranges.is_empty(),
            loose_weight: options.loose_weight,
            typos: options.typos,
            finds_typos: options.typos == Typos::Always,
        }
    }

    /// The query as plain text: each "|" part is searched as it is written, by one search type (contains, equals,
    /// not equals, starts with or ends with) in the columns that are not `named_only`.
    pub fn compile_literal(query: impl AsRef<[u8]>, search_type: SearchType, columns: &[Column]) -> Query {
        Query::compile_literal_with(query, search_type, columns, &Options::default())
    }

    /// As [`Query::compile_literal`], with options for how the query ranks.
    pub fn compile_literal_with(
        query: impl AsRef<[u8]>,
        search_type: SearchType,
        columns: &[Column],
        options: &Options,
    ) -> Query {
        let separators = options.separators == Separators::Ignore;
        let text = decode(query.as_ref());
        let units = &text.raw[..];
        let ranges = split_parts(units);
        let at_start = matches!(search_type, SearchType::StartsWith | SearchType::Equals | SearchType::NotEquals);
        let at_end = matches!(search_type, SearchType::EndsWith | SearchType::Equals | SearchType::NotEquals);
        let mut parts = Vec::new();
        for range in &ranges {
            let written = &units[range.clone()];
            let mut pattern = Pattern::new(search_type.into(), None, separators);
            pattern.text = fold_all(written);
            pattern.inverted = search_type == SearchType::NotEquals;
            if at_start {
                pattern.push_both(Kind::Start);
            }
            pattern.elements.push_written(written, false, separators);
            pattern.strict.push_written(written, true, separators);
            if at_end {
                pattern.push_both(Kind::End);
            }
            pattern.begin_piece(0, false);
            pattern.finish();
            let source = text.offsets[range.start]..text.offsets[range.end];
            parts.push(vec![Term { source, ..Term::new(vec![pattern], false) }]);
        }
        Query {
            parts,
            columns: parse_columns(columns),
            column_keys: column_keys(columns),
            blank: ranges.is_empty(),
            loose_weight: options.loose_weight,
            typos: options.typos,
            finds_typos: options.typos == Typos::Always,
        }
    }

    /// Whether the query is nothing but whitespace and "|". A blank query matches every row and ranks none.
    pub fn is_blank(&self) -> bool {
        self.blank
    }

    /// Whether the query finds typos: compiled with [`Typos::Always`], or from [`Query::with_typos`].
    pub fn finds_typos(&self) -> bool {
        self.finds_typos
    }

    /// The query as it also finds typos; `None` when that would find nothing more: typos are off, the query finds
    /// them already, or no term of it can have one. For a caller that goes through a list itself: search with this
    /// when no row matched.
    pub fn with_typos(&self) -> Option<Query> {
        let can_have_typos =
            |term: &Term| !term.negated && term.patterns.iter().any(|pattern| pattern.typo_text.most > 0);
        if self.typos == Typos::Off || self.finds_typos || !self.parts.iter().flatten().any(can_have_typos) {
            return None;
        }
        Some(Query { finds_typos: true, ..self.clone() })
    }

    /// The query to search these rows with: itself, or [`Query::with_typos`]' when typos are the fallback and no row
    /// matches. Matches, scores, marks and explanations of the rows with it agree; [`Query::finds_typos`] says which
    /// one it is.
    pub fn for_rows<V: AsRef<[u8]>, R: AsRef<[Option<V>]>>(&self, rows: &[R]) -> Cow<'_, Query> {
        match self.with_typos() {
            Some(tolerant) if !rows.iter().any(|values| self.matches(values.as_ref())) => Cow::Owned(tolerant),
            _ => Cow::Borrowed(self),
        }
    }

    /// The query's terms as the search understood them, in order: the columns each searches, what it does with the
    /// rows, whether it names a column there is not. One that asks for nothing (yet), as "size:", is left out.
    pub fn describe(&self) -> Vec<TermDescription> {
        let columns = 0..self.columns.len();
        let terms = self.parts.iter().enumerate().flat_map(|(part, terms)| terms.iter().map(move |term| (part, term)));
        terms
            .map(|(part, term)| {
                let searches =
                    |column: &usize| term.patterns.iter().any(|pattern| self.searches_column(pattern, *column));
                let most_typos = term.patterns.iter().map(|pattern| pattern.typo_text.most).max().unwrap_or(0);
                TermDescription {
                    part,
                    range: term.source.clone(),
                    kind: match (term.mark_only, term.negated) {
                        (true, _) => TermKind::Mark,
                        (false, true) => TermKind::Exclude,
                        (false, false) => TermKind::Filter,
                    },
                    columns: columns.clone().filter(searches).collect(),
                    // Only a term's first pattern can be for named columns.
                    named_columns: term.patterns[0].columns.clone().unwrap_or_default(),
                    unknown_column: term.unknown_column,
                    typos: if self.finds_typos && !term.negated { most_typos } else { 0 },
                }
            })
            .collect()
    }

    /// Every column of the row that a term matches, by term and then by column; also for a row that does not match,
    /// and for the terms of a "|" part that does not. An excluded term has no hits. To explain the rows of a list that
    /// typos may have been needed for, use the query of [`Query::for_rows`].
    pub fn explain<V: AsRef<[u8]>>(&self, values: &[Option<V>]) -> Vec<Hit> {
        let mut row = Row::new(values);
        let mut hits = Vec::new();
        for (index, term) in self.parts.iter().flatten().enumerate().filter(|(_, term)| !term.negated) {
            for column in 0..self.columns.len() {
                if let Some(kind) = self.match_of(term, &mut row, column) {
                    hits.push(Hit { term: index, column, kind });
                }
            }
        }
        hits
    }

    /// How the term matches the row's value in this column: its first pattern that does.
    fn match_of<V: AsRef<[u8]>>(&self, term: &Term, row: &mut Row<V>, column: usize) -> Option<Match> {
        for pattern in term.patterns.iter().filter(|pattern| self.searches_column(pattern, column)) {
            if !test_pattern(pattern, row, column) {
                continue;
            }
            if pattern.comparison.is_some() || pattern.inverted {
                return Some(Match::Direct);
            }
            let units = row.units_at(column)?;
            let Memory { folded, scratch, .. } = &mut row.memory;
            let direct = find(&pattern.strict, &folded[units], 0, pattern.remembers, scratch);
            return Some(if direct.is_some() { Match::Direct } else { Match::Loose });
        }
        if !self.finds_typos {
            return None;
        }
        let mut searching = term.patterns.iter().filter(|pattern| self.searches_column(pattern, column));
        searching.find_map(|pattern| typos_at(pattern, row, column)).map(|found| Match::Typo(found.typos))
    }

    /// The first pattern and column, of this many, where a term that is not negated matches with typos.
    fn term_typos<'t, V: AsRef<[u8]>>(
        &self,
        term: &'t Term,
        row: &mut Row<V>,
        column_count: usize,
    ) -> Option<(&'t Pattern, usize, TypoMatch)> {
        for pattern in term.patterns.iter().filter(|pattern| pattern.typo_text.most > 0) {
            for column in (0..column_count).filter(|&column| self.searches_column(pattern, column)) {
                if let Some(found) = typos_at(pattern, row, column) {
                    return Some((pattern, column, found));
                }
            }
        }
        None
    }

    /// The texts of which an ASCII value at this index must contain one, in either case, for the query to tell it from
    /// a missing value: ASCII, in lower case. `None` when the query looks at every value there. A value with more than
    /// ASCII may have a letter of a text as any character beyond ASCII with any combining marks (U+0300–U+036F) after it;
    /// without that it is as good as missing too. An index beyond the columns stands for every value beyond them.
    ///
    /// For a caller to whom handing a value over is costly (the WebAssembly wrapper copies it): a value without
    /// any of these texts can be given as missing, and a row of only such values need not be searched at all; the
    /// answers are the same.
    pub fn required_at(&self, column: usize) -> Option<Vec<&[u8]>> {
        let mut required: Vec<&[u8]> = Vec::new();
        for pattern in self.parts.iter().flatten().flat_map(|term| &term.patterns) {
            if !self.searches_column(pattern, column) {
                continue;
            }
            // The longest text: with letters that also find accented ones, or without.
            let plain = pattern.plain.first().map_or(&[][..], |run| &run.letters[..]);
            let text = if plain.len() > pattern.required.len() { plain } else { &pattern.required[..] };
            let any = text.is_empty() || (self.finds_typos && pattern.typo_text.most > 0);
            if pattern.comparison.is_some() || any {
                return None;
            }
            if !required.contains(&text) {
                required.push(text);
            }
        }
        Some(required)
    }

    fn searches_column(&self, pattern: &Pattern, column: usize) -> bool {
        match &pattern.columns {
            Some(columns) => columns.contains(&column),
            None => self.columns.get(column).is_none_or(|column| !column.named_only),
        }
    }

    /// Whether the term matches the row. A row is read with its columns: one that has fewer values than there are
    /// columns has missing values for the rest.
    fn term_matches<V: AsRef<[u8]>>(&self, term: &Term, row: &mut Row<V>) -> bool {
        let count = row.values.len().max(self.columns.len());
        for pattern in &term.patterns {
            for column in 0..count {
                if self.searches_column(pattern, column) && test_pattern(pattern, row, column) {
                    return !term.negated;
                }
            }
        }
        term.negated || (self.finds_typos && self.term_typos(term, row, count).is_some())
    }

    /// Whether a row matches: any "|" part whose terms all match; a term that only marks ("~") is left out. `values` are the row's values in the columns'
    /// order, `None` for a missing one. Values are tested one by one, so a term never spans two values; a column
    /// without a value is missing. A query without terms matches everything.
    pub fn matches<V: AsRef<[u8]>>(&self, values: &[Option<V>]) -> bool {
        if self.parts.is_empty() {
            return true;
        }
        let mut row = Row::new(values);
        self.parts.iter().any(|terms| terms.iter().all(|term| term.mark_only || self.term_matches(term, &mut row)))
    }

    fn score_term<V: AsRef<[u8]>>(&self, term: &Term, row: &mut Row<V>) -> Option<Score> {
        let scored = self.score_filtering_term(term, row);
        if scored.is_none() && term.mark_only && !self.columns.is_empty() {
            // A term that only marks keeps the row, ranked below every row it found.
            return Some(Score { column: 0, similarity: 0.0 });
        }
        scored
    }

    fn score_filtering_term<V: AsRef<[u8]>>(&self, term: &Term, row: &mut Row<V>) -> Option<Score> {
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
                if test_pattern(pattern, row, column) {
                    // Only a comparison matches a missing value, and its similarity is 1.
                    let similarity = match row.units_at(column) {
                        Some(units) => {
                            let Memory { raw, folded, scratch, .. } = &mut row.memory;
                            similarity_of(pattern, &raw[units.clone()], &folded[units], self.loose_weight, scratch)
                        }
                        None => 1.0,
                    };
                    return Some(Score { column, similarity: similarity * parsed.weight });
                }
            }
        }
        if !self.finds_typos {
            return None;
        }
        // As another match at its place, less the larger a share of the text is typos.
        let (pattern, column, found) = self.term_typos(term, row, self.columns.len())?;
        let units = row.units_at(column)?;
        let right = 1.0 - found.typos as f64 / pattern.text.len() as f64;
        let similarity =
            span_similarity(&row.memory.raw[units], found.start, found.end, pattern.separators) * right * TYPO_WEIGHT;
        Some(Score { column, similarity: similarity * self.columns[column].weight })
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
        let mut row = Row::new(values);
        let mut best: Option<Score> = None;
        for terms in &self.parts {
            let mut weakest: Option<Score> = None;
            for term in terms {
                let Some(scored) = self.score_term(term, &mut row) else {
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

    /// The rows that match, best first: by similarity, highest first, rows of equal similarity in their given order.
    /// Each comes with its index and its score, as [`Query::score`] gives it; a blank query ranks nothing. When no row
    /// matches and typos are the fallback, the rows are searched again with typos ([`Query::for_rows`] gives the query
    /// used).
    pub fn rank<V: AsRef<[u8]>, R: AsRef<[Option<V>]>>(&self, rows: &[R]) -> Vec<Ranked> {
        let mut ranked: Vec<Ranked> = rows
            .iter()
            .enumerate()
            .filter_map(|(row, values)| {
                self.score(values.as_ref()).map(|scored| Ranked {
                    row,
                    column: scored.column,
                    similarity: scored.similarity,
                })
            })
            .collect();
        if ranked.is_empty() {
            return self.with_typos().map_or(ranked, |tolerant| tolerant.rank(rows));
        }
        // A stable sort: rows of equal similarity keep their order.
        ranked.sort_by(|a, b| b.similarity.partial_cmp(&a.similarity).unwrap_or(Ordering::Equal));
        ranked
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
        let mut marked = Highlight { patterns: Vec::new(), comparisons: Vec::new(), finds_typos: self.finds_typos };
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
    patterns: Vec<Arc<Pattern>>,
    comparisons: Vec<Comparison>,
    /// Whether a pattern that a text does not have is marked where the text has it with typos.
    finds_typos: bool,
}

impl Highlight {
    /// Marks the "|" parts of two or more characters as plain text, as a search without the syntax finds them;
    /// `None` when there are none.
    pub fn literal(query: impl AsRef<[u8]>) -> Option<Highlight> {
        let units = decode_text(query.as_ref()).raw;
        let mut marked = Highlight { patterns: Vec::new(), comparisons: Vec::new(), finds_typos: false };
        for range in split_parts(&units) {
            let written = &units[range];
            if written.len() < MIN_MARKED_LENGTH {
                continue;
            }
            let mut pattern = Pattern::new(PatternType::Contains, None, false);
            pattern.elements.push_written(written, false, false);
            pattern.strict.push_written(written, true, false);
            pattern.begin_piece(0, false);
            pattern.text = fold_all(written);
            pattern.finish();
            marked.patterns.push(Arc::new(pattern));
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
    /// the patterns, piece by piece, telling what a wildcard covered from the written text. With typos, also the place
    /// of each pattern that matches nowhere in the text but does with typos, unless something there is marked already.
    pub fn marks(&self, text: impl AsRef<[u8]>) -> Vec<Mark> {
        let value = text.as_ref();
        let mut found = self.exact_marks(value);
        if !self.finds_typos {
            return found;
        }
        let text = decode(value);
        let mut table = TypoTable::default();
        for pattern in &self.patterns {
            if find(&pattern.elements, &text.folded, 0, pattern.remembers, &mut Scratch::default()).is_some() {
                continue;
            }
            if let Some(place) = find_typos(&pattern.typo_text, &text.folded, &mut table) {
                let (start, end) = (text.offsets[place.start], text.offsets[place.end]);
                if found.iter().all(|mark| mark.end <= start || mark.start >= end) {
                    found.push(Mark { start, end, wildcard: false });
                }
            }
        }
        found.sort_by_key(|mark| mark.start);
        found
    }

    fn exact_marks(&self, value: &[u8]) -> Vec<Mark> {
        let mut found = Vec::new();
        // Only the patterns whose required text the value has can match it.
        let patterns: Vec<&Pattern> =
            self.patterns.iter().map(Arc::as_ref).filter(|pattern| has_required(value, &pattern.required)).collect();
        if patterns.is_empty() && self.comparisons.is_empty() {
            return found;
        }
        let text = decode(value);
        if !is_empty_text(&text.raw) && self.comparisons.iter().any(|comparison| holds(comparison, &text.raw)) {
            let (start, end) = trimmed_range(&text.raw, 0, text.raw.len());
            found.push(Mark { start: text.offsets[start], end: text.offsets[end], wildcard: false });
            return found;
        }
        let length = text.raw.len();
        let mut scratches: Vec<Scratch> = patterns.iter().map(|_| Scratch::default()).collect();
        for (pattern, scratch) in patterns.iter().zip(&mut scratches) {
            scratch.prepare(&pattern.elements, &text.folded, pattern.remembers);
        }
        let mut from = 0;
        while from <= length {
            // The leftmost match; at the same place, the first pattern's.
            let leftmost = (from..=length).find_map(|start| {
                patterns.iter().zip(&mut scratches).find_map(|(&pattern, scratch)| {
                    if !can_begin(&pattern.elements, &text.folded, start) {
                        return None;
                    }
                    Some((pattern, match_at(pattern, &text.folded, start, scratch)?))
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
/// first, then numbers by value, then letters a–z whatever their case and accents, then other letters.
pub fn compare_text(a: impl AsRef<[u8]>, b: impl AsRef<[u8]>) -> Ordering {
    compare_units(&decode_text(a.as_ref()).raw, &decode_text(b.as_ref()).raw)
}
