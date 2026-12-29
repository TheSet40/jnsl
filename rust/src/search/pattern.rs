//! Patterns: what a term matches in one value.

use std::ops::Range;
use std::sync::Arc;

use super::comparison::Comparison;
use super::tables::{ACCENTS, ACCENT_PLACES};
use super::text::{fold, is_separator, is_whitespace, lookup_pair, strip_accents};
use super::typos::TypoText;
use super::SearchType;

#[derive(Debug, Clone)]
pub(crate) enum Kind {
    /// The alternatives, tried in order: where they are in the elements' `alternatives`.
    Char(usize, usize),
    Spaces,
    /// Like `Spaces`, but any run of separators: made only where separators are ignored.
    Separators,
    Lazy,
    Greedy,
    /// What must not match anywhere from here on.
    NotAfter(Elements),
    Start,
    End,
}

#[derive(Debug, Clone)]
pub(crate) struct Element {
    pub(crate) kind: Kind,
    /// The piece this element begins.
    pub(crate) piece: Option<usize>,
}

/// Elements to search a value for.
#[derive(Debug, Clone, Default)]
pub(crate) struct Elements {
    pub(crate) list: Vec<Element>,
    /// The alternatives of every `Kind::Char`, one after another, each as its length and then its items: folded
    /// code points. An alternative may be empty. They are in one list, as the accents table has
    /// them, so that a pattern is built and searched without a list per character.
    alternatives: Vec<i32>,
    /// What a match can begin with (see `first_units`).
    first: Option<First>,
    /// Whether a search for these should remember where it failed (see `remembers_failures`).
    remembers: bool,
}

/// The units a match can begin with.
#[derive(Debug, Clone, Default)]
struct First {
    /// The ASCII ones, a bit each: most units are ASCII, and this is asked of every position of a value.
    ascii: u128,
    others: Vec<i32>,
    whitespace: bool,
}

impl First {
    fn add(&mut self, unit: i32) {
        if (0..0x80).contains(&unit) {
            self.ascii |= 1 << unit;
        } else {
            self.others.push(unit);
        }
    }

    fn has(&self, unit: i32) -> bool {
        if (0..0x80).contains(&unit) {
            self.ascii >> unit & 1 == 1
        } else {
            self.others.contains(&unit) || (self.whitespace && is_whitespace(unit))
        }
    }
}

/// Whether a unit can only be the first of a character's alternatives (`encoded`): both are ASCII, and the accents
/// table gives an ASCII character no other ASCII alternative. Most units of most values are settled by this.
fn only_first_can_find(encoded: &[i32], unit: i32) -> bool {
    unit < 0x80 && matches!(encoded, &[1, 0..0x80, ..])
}

/// The alternatives in `encoded` (each its length and then its items), one at a time.
fn each_alternative(mut encoded: &[i32]) -> impl Iterator<Item = &[i32]> {
    std::iter::from_fn(move || {
        let (&length, rest) = encoded.split_first()?;
        let (items, rest) = rest.split_at(length as usize);
        encoded = rest;
        Some(items)
    })
}

impl Elements {
    pub(crate) fn push(&mut self, kind: Kind) {
        self.list.push(Element { kind, piece: None });
    }

    /// An element for one written character, with these alternatives (each its length and then its items).
    fn push_char(&mut self, alternatives: &[i32]) {
        let start = self.alternatives.len();
        self.alternatives.extend_from_slice(alternatives);
        self.push(Kind::Char(start, self.alternatives.len()));
    }

    /// An element that succeeds, covering nothing: a piece without text still counts, at its place.
    pub(crate) fn push_nothing(&mut self) {
        self.push_char(&[0]);
    }

    /// Written text as elements: camel case counts as words ("orderDate" is "order Date"), any whitespace is
    /// optional whitespace, and every character finds its accent alternatives. `strict`: every character as it is
    /// written, only its case is free.
    pub(crate) fn push_written(&mut self, written: &[i32], strict: bool, separators: bool) {
        let mut spaced = false;
        let first = self.list.len();
        for (index, &code_point) in written.iter().enumerate() {
            if strict {
                self.push_char(&[1, fold(code_point)]);
                continue;
            }
            if if separators { is_separator(code_point) } else { is_whitespace(code_point) } {
                if !spaced {
                    self.push(if separators { Kind::Separators } else { Kind::Spaces });
                    spaced = true;
                }
                continue;
            }
            if index > 0 && is_upper(code_point) && is_lower_or_digit(written[index - 1]) {
                if !spaced || !separators {
                    self.push(if separators { Kind::Separators } else { Kind::Spaces });
                }
            } else if separators && !spaced && self.list.len() > first {
                // Where separators are ignored, a value's may stand between any two written characters.
                self.push(Kind::Separators);
            }
            spaced = false;
            let folded = fold(code_point);
            match alternatives_of(folded) {
                Some(alternatives) => self.push_char(alternatives),
                None => self.push_char(&[1, folded]),
            }
        }
    }

    /// The alternatives of an element for a written character, each as its length and then its items.
    fn alternatives_of(&self, element: &Element) -> Option<&[i32]> {
        match element.kind {
            Kind::Char(start, end) => Some(&self.alternatives[start..end]),
            _ => None,
        }
    }

    /// What is derived from the elements, once they are all there.
    pub(crate) fn finish(&mut self) {
        self.first = first_units(self);
        self.remembers = remembers_failures(self);
    }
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
    pub(crate) elements: Elements,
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
    /// The elements with every written character standing only for itself, whatever its case: no accent
    /// alternatives, no optional or implied spacing. A match of these is a direct match.
    pub(crate) strict: Elements,
    /// ASCII text, folded, that every value the elements match must contain: the longest run of written characters
    /// that have no alternatives. A value without it is not searched further. Empty when there is none.
    pub(crate) required: Vec<u8>,
    /// The runs of elements that are one plain letter whatever their accent (`plain_runs`), longest first: their
    /// letters, and where they are in the elements. A value without one of them is not searched further.
    pub(crate) plain: Vec<PlainRun>,
    /// Whether a search remembers where it failed: as its elements say.
    pub(crate) remembers: bool,
    /// What a match with typos is found by.
    pub(crate) typo_text: TypoText,
    /// Separators are ignored (`Options::separators`): the elements have `Kind::Separators` between written characters.
    pub(crate) separators: bool,
}

/// A run of elements that are one plain letter each: what a value has, one unit for each, when they match.
#[derive(Debug, Clone)]
pub(crate) struct PlainRun {
    /// The letters, as an ASCII value has them (in lower case).
    pub(crate) letters: Vec<u8>,
    /// The elements: the first, and the one after the last.
    elements: std::ops::Range<usize>,
}

impl Pattern {
    pub(crate) fn new(search_type: PatternType, columns: Option<Vec<usize>>, separators: bool) -> Pattern {
        Pattern {
            elements: Elements::default(),
            wildcards: Vec::new(),
            text: Vec::new(),
            search_type,
            columns,
            comparison: None,
            inverted: false,
            strict: Elements::default(),
            required: Vec::new(),
            plain: Vec::new(),
            remembers: false,
            typo_text: TypoText::default(),
            separators,
        }
    }

    /// The same element in the pattern and in its strict form.
    pub(crate) fn push_both(&mut self, kind: Kind) {
        self.elements.push(kind.clone());
        self.strict.push(kind);
    }

    /// The elements from `first` on are a piece.
    pub(crate) fn begin_piece(&mut self, first: usize, wildcard: bool) {
        self.elements.list[first].piece = Some(self.wildcards.len());
        self.wildcards.push(wildcard);
    }

    /// What is derived from the elements, once they are all there.
    pub(crate) fn finish(&mut self) {
        self.elements.finish();
        self.strict.finish();
        self.remembers = self.elements.remembers;
        // A value without the text matches an inverted pattern, so nothing can be required of it.
        self.required = if self.inverted { Vec::new() } else { required_text(&self.elements) };
        self.plain = if self.inverted { Vec::new() } else { plain_runs(&self.elements, &self.required) };
        self.typo_text = TypoText::of(self);
    }
}

/// A term matches when any of its patterns matches one of its columns, or, `negated`, when none does.
#[derive(Debug, Clone)]
pub(crate) struct Term {
    pub(crate) patterns: Vec<Arc<Pattern>>,
    pub(crate) negated: bool,
    /// Written with a leading "~" (or in a query that begins with "~~"): marked and ranked, but never removes a row.
    pub(crate) mark_only: bool,
    /// Written with a name ("tste:mint", "tste < 5") that is not one of the columns, so searched as text.
    pub(crate) unknown_column: bool,
    /// Where the term is in the query, in bytes.
    pub(crate) source: Range<usize>,
}

impl Term {
    /// A term of these patterns; `mark_only` and `source` are set where the query is compiled.
    pub(crate) fn new(patterns: Vec<Pattern>, negated: bool) -> Term {
        let patterns = patterns.into_iter().map(Arc::new).collect();
        Term { patterns, negated, mark_only: false, unknown_column: false, source: 0..0 }
    }
}

/// The alternatives the accents table gives a written character, as the table has them: each its length and items.
fn alternatives_of(folded: i32) -> Option<&'static [i32]> {
    let place = lookup_pair(&ACCENT_PLACES, folded)? as usize;
    let start = place + 1;
    let mut end = start;
    for _ in 0..ACCENTS[place] {
        end += 1 + ACCENTS[end] as usize;
    }
    Some(&ACCENTS[start..end])
}

fn is_lower_or_digit(code_point: i32) -> bool {
    (0x61..=0x7a).contains(&code_point) || (0x30..=0x39).contains(&code_point)
}

fn is_upper(code_point: i32) -> bool {
    (0x41..=0x5a).contains(&code_point)
}

/// The most places a search remembers failures in: beyond it, it searches without remembering.
const MOST_REMEMBERED: usize = 1 << 22;

/// The matcher's memory for one search of a value, kept between searches so that it is allocated once.
#[derive(Default)]
pub(crate) struct Scratch {
    /// Where each element begins and, last, where the match ends.
    positions: Vec<usize>,
    /// What each element tries next.
    tried: Vec<usize>,
    /// Where the search has failed: a place per element and position. An element that could not be matched from a
    /// position cannot be matched from it later either, however the search got there, so it is not tried again.
    /// This changes no answer; without it, wildcards make a search try the same places over and over.
    failed: Vec<u8>,
    /// Whether this search remembers its failures.
    remembering: bool,
}

impl Scratch {
    /// Ready for a search of a value, given as its folded units, for `elements`, with nothing remembered.
    pub(crate) fn prepare(&mut self, elements: &Elements, folded: &[i32], remembers: bool) {
        let count = elements.list.len();
        self.positions.clear();
        self.positions.resize(count + 1, 0);
        self.tried.clear();
        self.tried.resize(count + 1, 0);
        let places = count * (folded.len() + 1);
        self.remembering = remembers && places <= MOST_REMEMBERED;
        self.failed.clear();
        if self.remembering {
            self.failed.resize(places, 0);
        }
    }

    /// The end of the match of `elements` that starts at `start` (see `run`).
    fn run(&mut self, elements: &Elements, folded: &[i32], start: usize) -> Option<usize> {
        let failed = if self.remembering { Some(&mut self.failed[..]) } else { None };
        run(elements, folded, start, &mut self.positions, &mut self.tried, failed)
    }
}

/// The end of the match of `elements` in a value, given as its folded units, that starts at `start`. `positions`
/// gets where each element begins and, last, where the match ends; `tried` is the matcher's own memory. Both need a
/// place per element and one more. `failed` is the failures remembered for this value, if they are.
///
/// The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
/// before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
/// when it has none left, the one before that does. So the first complete possibility in that order is found.
/// There is no recursion: how long a query is does not limit what can be searched.
fn run(
    elements: &Elements,
    folded: &[i32],
    start: usize,
    positions: &mut [usize],
    tried: &mut [usize],
    mut failed: Option<&mut [u8]>,
) -> Option<usize> {
    let count = elements.list.len();
    let length = folded.len();
    let width = length + 1;
    let mut index = 0;
    let mut entering = true;
    positions[0] = start;
    loop {
        if index == count {
            return Some(positions[count]);
        }
        let position = positions[index];
        let mut end = None;
        let known_to_fail = entering && failed.as_deref().is_some_and(|failed| failed[index * width + position] == 1);
        if !known_to_fail {
            match &elements.list[index].kind {
                &Kind::Char(first, last) => {
                    // tried: where the next alternative is.
                    let mut alternative = if entering { first } else { tried[index] };
                    if position < length && only_first_can_find(&elements.alternatives[first..last], folded[position]) {
                        if alternative == first && elements.alternatives[first + 1] == folded[position] {
                            end = Some(position + 1);
                        }
                        alternative = last;
                    }
                    while alternative < last && end.is_none() {
                        let items = alternative + 1..alternative + 1 + elements.alternatives[alternative] as usize;
                        alternative = items.end;
                        let mut at = position;
                        let mut matched = true;
                        for &item in &elements.alternatives[items] {
                            if at >= length || folded[at] != item {
                                matched = false;
                                break;
                            }
                            at += 1;
                        }
                        if matched {
                            end = Some(at);
                        }
                    }
                    tried[index] = alternative;
                }
                kind @ (Kind::Spaces | Kind::Separators) => {
                    // tried: one past the end to try next, from the most whitespace (or separators) down to none.
                    if entering {
                        let mut most = position;
                        while most < length
                            && (if matches!(kind, Kind::Spaces) {
                                is_whitespace(folded[most])
                            } else {
                                is_separator(folded[most])
                            })
                        {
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
                    if entering && !matches_from(excluded, folded, position) {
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
        }
        match end {
            Some(end) => {
                index += 1;
                positions[index] = end;
                entering = true;
            }
            None => {
                if let Some(failed) = failed.as_deref_mut() {
                    failed[index * width + position] = 1;
                }
                if index == 0 {
                    return None;
                }
                index -= 1;
                entering = false;
            }
        }
    }
}

/// Whether the elements match at some position from `position` on.
fn matches_from(elements: &Elements, folded: &[i32], position: usize) -> bool {
    let mut scratch = Scratch::default();
    scratch.prepare(elements, folded, elements.remembers);
    (position..=folded.len()).any(|at| scratch.run(elements, folded, at).is_some())
}

/// The most elements that may cover different lengths before a search remembers where it failed.
const MOST_VARYING: usize = 6;

/// Whether a search for these elements should remember where it failed: with a wildcard, or with enough elements that
/// may cover different lengths (optional spacing, `ö` as `ö`, `o` or `oe`), whose ways through a value that almost
/// matches multiply. Fewer such elements cannot take long, and remembering costs more than it saves.
fn remembers_failures(elements: &Elements) -> bool {
    let mut varying = 0;
    for element in &elements.list {
        let varies = match &element.kind {
            Kind::Lazy | Kind::Greedy => return true,
            Kind::Spaces | Kind::Separators => true,
            Kind::Char(..) => {
                let mut lengths =
                    elements.alternatives_of(element).into_iter().flat_map(each_alternative).map(<[i32]>::len);
                let first = lengths.next();
                lengths.any(|length| Some(length) != first)
            }
            _ => false,
        };
        if varies {
            varying += 1;
            if varying >= MOST_VARYING {
                return true;
            }
        }
    }
    false
}

/// The pattern's match that starts at `start`: where each piece starts and, last, where the match ends.
/// `scratch` is prepared for the pattern's elements and this value.
pub(crate) fn match_at(pattern: &Pattern, folded: &[i32], start: usize, scratch: &mut Scratch) -> Option<Vec<usize>> {
    let end = scratch.run(&pattern.elements, folded, start)?;
    let pieces = pattern.elements.list.iter().zip(&scratch.positions).filter(|(element, _)| element.piece.is_some());
    let mut bounds: Vec<usize> = pieces.map(|(_, &position)| position).collect();
    bounds.push(end);
    Some(bounds)
}

/// What a match of the elements can begin with; `None` when it can begin with anything (or cover nothing): a
/// position with another unit need not be tried. Elements that may cover nothing let the next one begin the match.
fn first_units(elements: &Elements) -> Option<First> {
    let mut first = First::default();
    for element in &elements.list {
        let mut optional = false;
        match &element.kind {
            Kind::Char(..) => {
                for alternative in elements.alternatives_of(element).into_iter().flat_map(each_alternative) {
                    match alternative.first() {
                        None => optional = true,
                        Some(&unit) => first.add(unit),
                    }
                }
            }
            Kind::Spaces => {
                first.whitespace = true;
                optional = true;
            }
            Kind::Separators => {
                first.whitespace = true;
                first.add(0x5f);
                first.add(0x2d);
                optional = true;
            }
            _ => return None,
        }
        if !optional {
            if first.whitespace {
                [0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x20].into_iter().for_each(|space| first.add(space));
            }
            return Some(first);
        }
    }
    None
}

/// Whether a match of the elements can begin at `start`, by what they can begin with.
pub(crate) fn can_begin(elements: &Elements, folded: &[i32], start: usize) -> bool {
    match &elements.first {
        None => true,
        Some(first) => folded.get(start).is_some_and(|&unit| first.has(unit)),
    }
}

/// The first match of the elements in a value, given as its folded units, at or after `from`: its start and end.
pub(crate) fn find(
    elements: &Elements,
    folded: &[i32],
    from: usize,
    remembers: bool,
    scratch: &mut Scratch,
) -> Option<(usize, usize)> {
    let Some(first) = &elements.first else {
        // A match can begin anywhere.
        scratch.prepare(elements, folded, remembers);
        return (from..=folded.len()).find_map(|start| Some((start, scratch.run(elements, folded, start)?)));
    };
    let mut prepared = false;
    let mut start = from;
    loop {
        // The next position that can begin a match; none at the value's end, where there is no unit.
        start += folded.get(start..)?.iter().position(|&unit| first.has(unit))?;
        if !prepared {
            scratch.prepare(elements, folded, remembers);
            prepared = true;
        }
        if let Some(end) = scratch.run(elements, folded, start) {
            return Some((start, end));
        }
        start += 1;
    }
}

/// Whether the value has the text every match needs (`Pattern::required`): checked on the value's bytes, before it
/// is decoded, so most values that cannot match cost one scan. An ASCII character is only ever its own unit or that
/// of its other case, so the units a match needs are in the value as these bytes, next to each other.
pub(crate) fn has_required(value: &[u8], required: &[u8]) -> bool {
    let Some((&first, rest)) = required.split_first() else {
        return true;
    };
    if value.len() < required.len() {
        return false;
    }
    let other_case = first.to_ascii_uppercase();
    let follows = |start: usize| {
        value.get(start + 1..start + 1 + rest.len()).is_some_and(|following| following.eq_ignore_ascii_case(rest))
    };
    // Eight bytes are looked at together: this scan is what a value that cannot match costs, and most values cannot.
    let (words, last) = value.as_chunks::<8>();
    for (index, word) in words.iter().enumerate() {
        let word = u64::from_le_bytes(*word);
        let mut found = zero_bytes(word ^ repeated(first)) | zero_bytes(word ^ repeated(other_case));
        while found != 0 {
            if follows(index * 8 + (found.trailing_zeros() / 8) as usize) {
                return true;
            }
            found &= found - 1;
        }
    }
    let rest_at = words.len() * 8;
    last.iter().enumerate().any(|(index, &byte)| (byte == first || byte == other_case) && follows(rest_at + index))
}

/// The byte in each of a word's eight bytes.
fn repeated(byte: u8) -> u64 {
    0x0101_0101_0101_0101 * u64::from(byte)
}

/// The high bit of every byte of the word that is zero. No carry leaves a byte, so no byte is taken for another.
fn zero_bytes(word: u64) -> u64 {
    const LOWS: u64 = 0x7f7f_7f7f_7f7f_7f7f;
    !(((word & LOWS) + LOWS) | word) & !LOWS
}

/// The longest run of elements that are one ASCII character without alternatives, as text.
fn required_text(elements: &Elements) -> Vec<u8> {
    let mut longest = Vec::new();
    let mut current = Vec::new();
    for element in &elements.list {
        if let Some(&[1, unit @ 0..=0x7f]) = elements.alternatives_of(element) {
            current.push(unit as u8);
        } else {
            keep_longer(&mut longest, &mut current);
        }
    }
    keep_longer(&mut longest, &mut current);
    longest
}

/// A run has ended: it is the longest if it is longer than the longest before it.
fn keep_longer(longest: &mut Vec<u8>, run: &mut Vec<u8>) {
    if run.len() > longest.len() {
        std::mem::swap(longest, run);
    }
    run.clear();
}

/// The ASCII letter this folded unit is a form of (å, ã and æ are "a"), whose written character so finds the unit; the
/// unit itself when it is ASCII.
fn plain_letter_of(unit: i32) -> Option<u8> {
    if (0..0x80).contains(&unit) {
        return Some(unit as u8);
    }
    let base = fold(strip_accents(unit));
    (0x61..=0x7a).contains(&base).then_some(base as u8)
}

/// The plain letter every alternative of the element is.
fn plain_letter_of_element(elements: &Elements, element: &Element) -> Option<u8> {
    let mut letter = None;
    for items in each_alternative(elements.alternatives_of(element)?) {
        let &[unit @ 0..=i32::MAX] = items else {
            return None;
        };
        let found = plain_letter_of(unit)?;
        if letter.is_some_and(|letter| letter != found) {
            return None;
        }
        letter = Some(found);
    }
    letter
}

/// `Pattern::plain`: each run of elements that are one plain letter, whatever their accent, longest first; a run with
/// the same letters as one before it, or as `required` (which is checked first), is left out.
fn plain_runs(elements: &Elements, required: &[u8]) -> Vec<PlainRun> {
    let mut runs: Vec<PlainRun> = Vec::new();
    let mut letters = Vec::new();
    for index in 0..=elements.list.len() {
        if let Some(letter) = elements.list.get(index).and_then(|element| plain_letter_of_element(elements, element)) {
            letters.push(letter);
            continue;
        }
        if letters.is_empty() || letters == required || runs.iter().any(|run| run.letters == letters) {
            letters.clear();
            continue;
        }
        // Longest first; a run as long as one before it after that one.
        let at = runs.partition_point(|run| run.letters.len() >= letters.len());
        let length = letters.len();
        runs.insert(at, PlainRun { letters: std::mem::take(&mut letters), elements: index - length..index });
    }
    runs
}

/// What the value's bytes tell of the plain runs (requiredIn after the text without alternatives).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PlainIn {
    Missing,
    Found,
    /// The value has more than ASCII, and a run was not in it as written: its units tell (`has_plain_units`).
    InUnits,
}

/// Whether the value may have a plain run, some of its letters with accents: somewhere, each letter is itself or some
/// character beyond ASCII, with any combining marks after it. Told from the bytes, so that few values are decoded in vain.
fn may_have_accented(value: &[u8], letters: &[u8]) -> bool {
    (0..value.len()).any(|start| {
        let mut at = start;
        letters.iter().all(|&letter| {
            match value.get(at) {
                Some(unit) if unit.is_ascii() => {
                    if unit.to_ascii_lowercase() != letter {
                        return false;
                    }
                    at += 1;
                }
                Some(_) if letter.is_ascii_lowercase() => {
                    at += 1;
                    while value.get(at).is_some_and(|unit| unit & 0xc0 == 0x80) {
                        at += 1;
                    }
                }
                _ => return false,
            }
            while matches!(value.get(at), Some(0xcc | 0xcd)) {
                at += 2;
            }
            true
        })
    })
}

/// Whether the value has the plain runs: a run with letters that also find accented units is only in an ASCII value
/// as written; in another, it may be written with those units.
pub(crate) fn plain_in_bytes(pattern: &Pattern, value: &[u8]) -> PlainIn {
    for run in &pattern.plain {
        if !has_required(value, &run.letters) {
            let missing = value.is_ascii() || !may_have_accented(value, &run.letters);
            return if missing { PlainIn::Missing } else { PlainIn::InUnits };
        }
    }
    PlainIn::Found
}

/// Whether the folded units have every plain run: units that the run's elements find, one each, next to each other.
pub(crate) fn has_plain_units(pattern: &Pattern, folded: &[i32]) -> bool {
    let elements = &pattern.elements;
    pattern.plain.iter().all(|run| {
        folded.windows(run.elements.len()).any(|units| {
            units.iter().zip(&elements.list[run.elements.clone()]).all(|(&unit, element)| {
                elements.alternatives_of(element).is_some_and(|encoded| {
                    if only_first_can_find(encoded, unit) {
                        encoded[1] == unit
                    } else {
                        each_alternative(encoded).any(|items| items == [unit])
                    }
                })
            })
        })
    })
}
