//! Patterns: what a term matches in one value.

use super::comparison::Comparison;
use super::tables::ACCENTS;
use super::text::{fold, is_whitespace, Text};
use super::SearchType;

/// In an alternative: one whitespace character.
const ANY_WHITESPACE: i32 = -1;

#[derive(Debug, Clone)]
pub(crate) enum Kind {
    /// The alternatives, tried in order; each is folded code points or `ANY_WHITESPACE`, and may be empty.
    Char(Vec<Vec<i32>>),
    Spaces,
    Lazy,
    Greedy,
    /// What must not match anywhere from here on.
    NotAfter(Vec<Element>),
    Start,
    End,
}

#[derive(Debug, Clone)]
pub(crate) struct Element {
    pub(crate) kind: Kind,
    /// The piece this element begins.
    pub(crate) piece: Option<usize>,
}

pub(crate) fn element(kind: Kind) -> Element {
    Element { kind, piece: None }
}

/// How a pattern's text stands in a value, which is how its match is ranked.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PatternType {
    Contains,
    Equals,
    NotEquals,
    StartsWith,
    EndsWith,
    /// A term with a marker.
    Regex,
}

impl From<SearchType> for PatternType {
    fn from(search_type: SearchType) -> Self {
        match search_type {
            SearchType::Contains => PatternType::Contains,
            SearchType::Equals => PatternType::Equals,
            SearchType::NotEquals => PatternType::NotEquals,
            SearchType::StartsWith => PatternType::StartsWith,
            SearchType::EndsWith => PatternType::EndsWith,
        }
    }
}

/// One way a term can match: in the given columns (`None`: every column that is not `named_only`).
#[derive(Debug, Clone)]
pub(crate) struct Pattern {
    pub(crate) elements: Vec<Element>,
    /// Whether each piece is the text a wildcard covers.
    pub(crate) wildcards: Vec<bool>,
    /// The written text, folded: what the term says without its markers.
    pub(crate) text: Vec<i32>,
    pub(crate) search_type: PatternType,
    pub(crate) columns: Option<Vec<usize>>,
    /// Tested instead of the elements.
    pub(crate) comparison: Option<Comparison>,
    /// A value matches when the elements do not (plain text by `NotEquals`).
    pub(crate) inverted: bool,
}

/// A term matches when any of its patterns matches one of its columns, or, `negated`, when none does.
#[derive(Debug, Clone)]
pub(crate) struct Term {
    pub(crate) patterns: Vec<Pattern>,
    pub(crate) negated: bool,
}

/// The alternatives a written character finds: itself, or what the accents table gives.
fn alternatives_of(folded: i32) -> Vec<Vec<i32>> {
    let mut index = 0;
    while index < ACCENTS.len() {
        let key = ACCENTS[index];
        let count = ACCENTS[index + 1];
        index += 2;
        let mut alternatives = Vec::new();
        for _ in 0..count {
            let length = ACCENTS[index] as usize;
            if key == folded {
                alternatives.push(ACCENTS[index + 1..index + 1 + length].to_vec());
            }
            index += 1 + length;
        }
        if key == folded {
            return alternatives;
        }
    }
    vec![vec![folded]]
}

fn is_lower_or_digit(code_point: i32) -> bool {
    (0x61..=0x7a).contains(&code_point) || (0x30..=0x39).contains(&code_point)
}

fn is_upper(code_point: i32) -> bool {
    (0x41..=0x5a).contains(&code_point)
}

/// Written text as elements: camel case counts as words ("orderVikt" is "order Vikt"), any whitespace is optional
/// whitespace, and every character finds its accent alternatives.
pub(crate) fn literal_elements(written: &[i32]) -> Vec<Element> {
    let mut elements = Vec::new();
    let mut spaced = false;
    for (index, &code_point) in written.iter().enumerate() {
        if is_whitespace(code_point) {
            if !spaced {
                elements.push(element(Kind::Spaces));
                spaced = true;
            }
            continue;
        }
        if index > 0 && is_upper(code_point) && is_lower_or_digit(written[index - 1]) {
            elements.push(element(Kind::Spaces));
        }
        spaced = false;
        elements.push(element(Kind::Char(alternatives_of(fold(code_point)))));
    }
    elements
}

/// The end of the match of `elements` that starts at `start`. `positions` gets where each element begins and,
/// last, where the match ends; `tried` is the matcher's own memory. Both need a place per element and one more.
///
/// The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
/// before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
/// when it has none left, the one before that does. So the first complete possibility in that order is found.
/// There is no recursion: how long a query is does not limit what can be searched.
fn run(elements: &[Element], text: &Text, start: usize, positions: &mut [usize], tried: &mut [usize]) -> Option<usize> {
    let count = elements.len();
    let length = text.folded.len();
    let mut index = 0;
    let mut entering = true;
    positions[0] = start;
    loop {
        if index == count {
            return Some(positions[count]);
        }
        let position = positions[index];
        let mut end = None;
        match &elements[index].kind {
            Kind::Char(alternatives) => {
                // tried: the next alternative.
                let mut alternative = if entering { 0 } else { tried[index] };
                while alternative < alternatives.len() && end.is_none() {
                    let mut at = position;
                    let mut matched = true;
                    for &item in &alternatives[alternative] {
                        let fits = at < length
                            && (if item == ANY_WHITESPACE {
                                is_whitespace(text.folded[at])
                            } else {
                                text.folded[at] == item
                            });
                        if !fits {
                            matched = false;
                            break;
                        }
                        at += 1;
                    }
                    if matched {
                        end = Some(at);
                    }
                    alternative += 1;
                }
                tried[index] = alternative;
            }
            Kind::Spaces => {
                // tried: one past the end to try next, from the most whitespace down to none.
                if entering {
                    let mut most = position;
                    while most < length && is_whitespace(text.folded[most]) {
                        most += 1;
                    }
                    tried[index] = most + 1;
                }
                if tried[index] > position {
                    tried[index] -= 1;
                    end = Some(tried[index]);
                }
            }
            Kind::Lazy => {
                // tried: the end to try next, from nothing up to the rest of the value.
                if entering {
                    tried[index] = position;
                }
                if tried[index] <= length {
                    end = Some(tried[index]);
                    tried[index] += 1;
                }
            }
            Kind::Greedy => {
                // tried: one past the end to try next, from the rest of the value down to nothing.
                if entering {
                    tried[index] = length + 1;
                }
                if tried[index] > position {
                    tried[index] -= 1;
                    end = Some(tried[index]);
                }
            }
            // One possibility each, covering nothing.
            Kind::NotAfter(excluded) => {
                if entering && !matches_from(excluded, text, position) {
                    end = Some(position);
                }
            }
            Kind::Start => {
                if entering && position == 0 {
                    end = Some(position);
                }
            }
            Kind::End => {
                if entering && position == length {
                    end = Some(position);
                }
            }
        }
        match end {
            Some(end) => {
                index += 1;
                positions[index] = end;
                entering = true;
            }
            None if index == 0 => return None,
            None => {
                index -= 1;
                entering = false;
            }
        }
    }
}

/// Whether the elements match at some position from `position` on.
fn matches_from(elements: &[Element], text: &Text, position: usize) -> bool {
    let mut positions = vec![0; elements.len() + 1];
    let mut tried = vec![0; elements.len() + 1];
    (position..=text.folded.len()).any(|at| run(elements, text, at, &mut positions, &mut tried).is_some())
}

/// The pattern's match that starts at `start`: where each piece starts and, last, where the match ends.
/// `positions` and `tried` are `run`'s.
pub(crate) fn match_at(
    pattern: &Pattern,
    text: &Text,
    start: usize,
    positions: &mut [usize],
    tried: &mut [usize],
) -> Option<Vec<usize>> {
    let end = run(&pattern.elements, text, start, positions, tried)?;
    let pieces = pattern.elements.iter().zip(positions.iter()).filter(|(element, _)| element.piece.is_some());
    let mut bounds: Vec<usize> = pieces.map(|(_, &position)| position).collect();
    bounds.push(end);
    Some(bounds)
}

/// The first match of the pattern at or after `from` (see `match_at`).
pub(crate) fn find(pattern: &Pattern, text: &Text, from: usize) -> Option<Vec<usize>> {
    let mut positions = vec![0; pattern.elements.len() + 1];
    let mut tried = vec![0; pattern.elements.len() + 1];
    (from..=text.folded.len()).find_map(|start| match_at(pattern, text, start, &mut positions, &mut tried))
}
