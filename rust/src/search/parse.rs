//! Parsing: a query as the terms that must match.

use std::ops::Range;

use super::comparison::{skip_whitespace, Comparison, Operator};
use super::pattern::{Elements, Kind, Pattern, PatternType, Term};
use super::text::{decode_text, fold, is_whitespace, strip_accents, trim_units, trimmed_range, FIRST_MARK, LAST_MARK};
use super::Column;

#[derive(Debug, Clone)]
pub(crate) struct ParsedColumn {
    key: Vec<i32>,
    name: Vec<i32>,
    pub(crate) named_only: bool,
    pub(crate) weight: f64,
}

const MARK_LAZY: i32 = -1;
const MARK_GREEDY: i32 = -2;
const MARK_NOT_AFTER: i32 = -3;

/// A name as it is compared: trimmed, folded, without accents or lone combining marks.
fn normalize_name(units: &[i32]) -> Vec<i32> {
    trim_units(units)
        .iter()
        .map(|&unit| strip_accents(fold(unit)))
        .filter(|base| !(FIRST_MARK..=LAST_MARK).contains(base))
        .collect()
}

/// The columns with exactly this key or header; without any, the one column whose key or header begins with it.
/// A beginning that several columns share names none.
fn named_columns(name: &[i32], columns: &[ParsedColumn]) -> Vec<usize> {
    if name.iter().any(|&unit| unit < 0) {
        return Vec::new();
    }
    let wanted = normalize_name(name);
    if wanted.is_empty() {
        return Vec::new();
    }
    let mut exact = Vec::new();
    let mut beginning = Vec::new();
    for (index, column) in columns.iter().enumerate() {
        if column.key == wanted || column.name == wanted {
            exact.push(index);
        }
        if column.key.starts_with(&wanted) || column.name.starts_with(&wanted) {
            beginning.push(index);
        }
    }
    if !exact.is_empty() {
        return exact;
    }
    if beginning.len() == 1 {
        beginning
    } else {
        Vec::new()
    }
}

fn term_search_type(has_marker: bool, starts_with: bool, ends_with: bool) -> PatternType {
    if has_marker {
        return PatternType::Regex;
    }
    match (starts_with, ends_with) {
        (true, true) => PatternType::Equals,
        (true, false) => PatternType::StartsWith,
        (false, true) => PatternType::EndsWith,
        (false, false) => PatternType::Contains,
    }
}

impl Pattern {
    /// A piece of these elements, the same in a direct match.
    fn add_piece(&mut self, kinds: impl IntoIterator<Item = Kind>, wildcard: bool) {
        let first = self.elements.list.len();
        for kind in kinds {
            self.push_both(kind);
        }
        self.begin_piece(first, wildcard);
    }

    /// A piece of written text: its elements as the search matches them, and as a direct match has them.
    fn add_written(&mut self, written: &[i32]) {
        let separators = self.separators;
        let first = self.elements.list.len();
        self.elements.push_written(written, false, separators);
        if self.elements.list.len() == first {
            self.elements.push_nothing();
        }
        self.strict.push_written(written, true, separators);
        self.begin_piece(first, false);
        self.text.extend(written.iter().map(|&unit| fold(unit)));
    }
}

/// A term's text (code points and markers) as a pattern in `columns`.
fn build_pattern(
    text: &[i32],
    starts_with: bool,
    ends_with: bool,
    columns: Option<Vec<usize>>,
    separators: bool,
) -> Pattern {
    let mut pattern = Pattern::new(PatternType::Contains, columns, separators);

    // The text between the markers: parts[0], then one part after each marker.
    let parts: Vec<&[i32]> = text.split(|&unit| unit < 0).collect();
    let markers: Vec<i32> = text.iter().copied().filter(|&unit| unit < 0).collect();

    // An exclusion with nothing before it holds at the end of any value, so it is read from the value's start.
    if starts_with {
        pattern.add_piece([Kind::Start, Kind::Spaces], false);
    } else if markers.first() == Some(&MARK_NOT_AFTER) && parts[0].is_empty() {
        pattern.add_piece([Kind::Start], false);
    }
    pattern.add_written(parts[0]);
    for (index, &marker) in markers.iter().enumerate() {
        if marker == MARK_NOT_AFTER {
            // The text up to the next marker must not come after this point; it is not written text.
            let excluded = trim_units(parts[index + 1]);
            if !excluded.is_empty() {
                let mut elements = Elements::default();
                elements.push_written(excluded, false, separators);
                elements.finish();
                pattern.add_piece([Kind::NotAfter(elements)], false);
            }
        } else {
            pattern.add_piece([if marker == MARK_GREEDY { Kind::Greedy } else { Kind::Lazy }], true);
            pattern.add_written(parts[index + 1]);
        }
    }
    if ends_with {
        pattern.add_piece([Kind::Spaces, Kind::End], false);
    }
    pattern.search_type = term_search_type(!markers.is_empty(), starts_with, ends_with);
    pattern.finish();
    pattern
}

/// The operators as they are written and what they mean, in the order they are tried.
const OPERATORS: [(&[u8], Operator); 6] = [
    (b"<=", Operator::LessOrEqual),
    (b">=", Operator::GreaterOrEqual),
    (b"=<", Operator::LessOrEqual),
    (b"=>", Operator::GreaterOrEqual),
    (b"<", Operator::Less),
    (b">", Operator::Greater),
];

/// The operator written at `at`: its index in `OPERATORS`.
fn operator_at(body: &[i32], at: usize) -> Option<usize> {
    OPERATORS.iter().position(|(written, _)| {
        at + written.len() <= body.len()
            && written.iter().zip(&body[at..]).all(|(&character, &unit)| unit == i32::from(character))
    })
}

struct ComparisonTerm<'a> {
    name: &'a [i32],
    operator: Operator,
    operand: &'a [i32],
}

/// `name < value`, with or without a colon after the name, the name starting at `from`: the shortest name that fits.
fn comparison_from(body: &[i32], from: usize) -> Option<ComparisonTerm<'_>> {
    // Where the whitespace at or after the name's end stops: found once per run of whitespace, not once per name.
    let mut after_space = 0;
    for name_end in from + 1..=body.len() {
        let last = body[name_end - 1];
        if last == 0x3c || last == 0x3e || last == 0x3a {
            return None;
        }
        if name_end >= after_space {
            after_space = skip_whitespace(body, name_end);
        }
        let mut at = after_space;
        if at < body.len() && body[at] == 0x3a {
            at = skip_whitespace(body, at + 1);
        }
        if let Some(index) = operator_at(body, at) {
            let (written, operator) = OPERATORS[index];
            let operand = &body[skip_whitespace(body, at + written.len())..];
            return Some(ComparisonTerm { name: &body[from..name_end], operator, operand });
        }
    }
    None
}

/// Whether this can be the name of a column: text without markers that is more than whitespace.
fn can_name(name: &[i32]) -> bool {
    name.iter().all(|&unit| unit >= 0) && !normalize_name(name).is_empty()
}

/// `None` for a term that asks for nothing (yet), e.g. "^" or "prio:".
pub(crate) fn parse_term(source: &[i32], columns: &[ParsedColumn], separators: bool) -> Option<Term> {
    // A leading "-" is "^"; a trailing "@", "£" or "€" is "$".
    let mut starts_with = source.first() == Some(&0x2d);
    let mut ends_with = matches!(source.last(), Some(0x40 | 0xa3 | 0x20ac));
    let from = usize::from(starts_with);
    let to = from.max(if ends_with { source.len() - 1 } else { source.len() });
    let written = &source[from..to];

    // The markers. A "!" that begins the term, or the value after its first colon, is short for "*!":
    // nothing but whitespace and "^" may stand between it and the term's start or that colon.
    let mut text = Vec::new();
    let mut bang_may_exclude = true;
    let mut colon_seen = false;
    let mut index = 0;
    while index < written.len() {
        let code_point = written[index];
        let next = written.get(index + 1).copied();
        if code_point == 0x5c {
            if let Some(escaped @ (0x5e | 0x24 | 0x2a | 0x25 | 0x26 | 0x21 | 0x7e)) = next {
                text.push(escaped);
                bang_may_exclude = false;
                index += 2;
                continue;
            }
        }
        if code_point == 0x5e {
            starts_with = true;
            index += 1;
            continue;
        }
        if code_point == 0x24 {
            ends_with = true;
            bang_may_exclude = false;
            index += 1;
            continue;
        }
        if code_point == 0x2a || code_point == 0x25 {
            let mut end = index;
            while end < written.len() && (written[end] == 0x2a || written[end] == 0x25) {
                end += 1;
            }
            if written.get(end) == Some(&0x21) {
                text.push(MARK_NOT_AFTER);
                end += 1;
            } else {
                text.push(if end - index > 1 { MARK_GREEDY } else { MARK_LAZY });
            }
            bang_may_exclude = false;
            index = end;
            continue;
        }
        if code_point == 0x21 && bang_may_exclude {
            text.push(MARK_NOT_AFTER);
            bang_may_exclude = false;
            index += 1;
            continue;
        }
        text.push(code_point);
        if code_point == 0x3a && !colon_seen {
            colon_seen = true;
            bang_may_exclude = true;
        } else if !is_whitespace(code_point) {
            bang_may_exclude = false;
        }
        index += 1;
    }

    // A row may match a term in one column and not in another, so an exclusion at the start is read for the whole row.
    let trimmed = trim_marked(&text);
    let negated = trimmed.first() == Some(&MARK_NOT_AFTER);
    let body = trim_marked(if negated { &trimmed[1..] } else { trimmed });
    if body.is_empty() {
        return None;
    }

    // A comparison: only when the name before the operator is a column.
    let mut unknown_column = false;
    let has_marker = body.iter().any(|&unit| unit < 0);
    if !has_marker {
        let after_backslash = if body[0] == 0x5c { comparison_from(body, 1) } else { None };
        if let Some(comparison) = after_backslash.or_else(|| comparison_from(body, 0)) {
            let named = named_columns(comparison.name, columns);
            if !named.is_empty() {
                let operand = trim_units(comparison.operand);
                if operand.is_empty() {
                    return None;
                }
                let mut pattern = Pattern::new(PatternType::Equals, Some(named), separators);
                pattern.comparison = Some(Comparison::new(comparison.operator, operand));
                return Some(Term::new(vec![pattern], negated));
            }
            unknown_column = can_name(comparison.name);
        }
    }

    let anywhere = build_pattern(body, starts_with, ends_with, None, separators);
    let Some(colon) = body.iter().position(|&unit| unit == 0x3a) else {
        return Some(Term { unknown_column, ..Term::new(vec![anywhere], negated) });
    };
    let columns_only = body[0] == 0x5c;
    let name = &body[usize::from(columns_only)..colon];
    let named = named_columns(name, columns);
    if named.is_empty() {
        let unknown_column = unknown_column || can_name(name);
        return Some(Term { unknown_column, ..Term::new(vec![anywhere], negated) });
    }
    let value = trim_marked(&body[colon + 1..]);
    let value_negated = value.first() == Some(&MARK_NOT_AFTER);
    let excluded = trim_marked(if value_negated { &value[1..] } else { value });
    if excluded.is_empty() {
        return None;
    }
    let in_columns = build_pattern(excluded, starts_with, ends_with, Some(named), separators);
    if value_negated {
        return Some(Term::new(vec![in_columns], !negated));
    }
    Some(Term::new(if columns_only { vec![in_columns] } else { vec![in_columns, anywhere] }, negated))
}

/// Without the whitespace around it; a marker is not whitespace.
fn trim_marked(text: &[i32]) -> &[i32] {
    let (start, end) = trimmed_range(text, 0, text.len());
    &text[start..end]
}

/// `[start, end)` of the query's "|" parts, trimmed, without empty ones.
pub(crate) fn split_parts(units: &[i32]) -> Vec<Range<usize>> {
    let mut parts = Vec::new();
    let mut start = 0;
    for index in 0..=units.len() {
        if index == units.len() || units[index] == 0x7c {
            let (from, to) = trimmed_range(units, start, index);
            if from < to {
                parts.push(from..to);
            }
            start = index + 1;
        }
    }
    parts
}

/// `[start, end)` of the terms between unescaped "&" (so "&&" too) in a part, without empty ones; "\&" is the character.
pub(crate) fn split_terms(units: &[i32], part: Range<usize>) -> Vec<Range<usize>> {
    let mut terms = Vec::new();
    let mut start = part.start;
    let mut index = part.start;
    while index <= part.end {
        if index == part.end || units[index] == 0x26 {
            if start < index {
                terms.push(start..index);
            }
            start = index + 1;
            index += 1;
        } else if units[index] == 0x5c && index + 1 < part.end && units[index + 1] == 0x26 {
            index += 2;
        } else {
            index += 1;
        }
    }
    terms
}

pub(crate) fn parse_columns(columns: &[Column]) -> Vec<ParsedColumn> {
    columns
        .iter()
        .map(|column| ParsedColumn {
            key: normalize_name(&decode_text(&column.key).raw),
            name: normalize_name(&decode_text(column.name.as_deref().unwrap_or_default()).raw),
            named_only: column.named_only,
            weight: column.weight,
        })
        .collect()
}
