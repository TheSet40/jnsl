//! Text: a string as units (code points, a letter and its combining marks composed), each with its place in the string.

use super::tables::{COMPOSE, EMPTY_TEXT, FOLD, STRIP, WHITESPACE};

#[derive(Debug)]
pub(crate) struct Text {
    /// The units as written.
    pub(crate) raw: Vec<i32>,
    /// The units folded (case).
    pub(crate) folded: Vec<i32>,
    /// Where each unit starts in the string, in bytes; one more entry for the end.
    pub(crate) offsets: Vec<usize>,
}

const REPLACEMENT: i32 = 0xfffd;
pub(crate) const FIRST_MARK: i32 = 0x300;
pub(crate) const LAST_MARK: i32 = 0x36f;

/// The second value of the sorted pairs' entry for `key`.
fn lookup_pair(table: &[i32], key: i32) -> Option<i32> {
    let mut low = 0;
    let mut high = table.len() / 2;
    while low < high {
        let middle = (low + high) / 2;
        let found = table[middle * 2];
        if found == key {
            return Some(table[middle * 2 + 1]);
        }
        if found < key {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    None
}

pub(crate) fn fold(code_point: i32) -> i32 {
    if code_point < 0x80 {
        return if (0x41..=0x5a).contains(&code_point) { code_point + 0x20 } else { code_point };
    }
    lookup_pair(&FOLD, code_point).unwrap_or(code_point)
}

/// The base letter of a folded code point: without its accents.
pub(crate) fn strip_accents(folded: i32) -> i32 {
    lookup_pair(&STRIP, folded).unwrap_or(folded)
}

pub(crate) fn is_whitespace(code_point: i32) -> bool {
    WHITESPACE.contains(&code_point)
}

/// What `base` and the combining `mark` compose to.
fn compose(base: i32, mark: i32) -> Option<i32> {
    let mut low = 0;
    let mut high = COMPOSE.len() / 3;
    while low < high {
        let middle = (low + high) / 2;
        let found = (COMPOSE[middle * 3], COMPOSE[middle * 3 + 1]);
        if found == (base, mark) {
            return Some(COMPOSE[middle * 3 + 2]);
        }
        if found < (base, mark) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    None
}

/// The code point of the well-formed UTF-8 sequence that begins at `at`, and its length in bytes.
fn sequence_at(bytes: &[u8], at: usize) -> Option<(i32, usize)> {
    let first = bytes[at];
    let (length, smallest) = match first {
        0x00..=0x7f => return Some((i32::from(first), 1)),
        0xc0..=0xdf => (2, 0x80),
        0xe0..=0xef => (3, 0x800),
        0xf0..=0xf7 => (4, 0x10000),
        _ => return None,
    };
    let continuation = bytes.get(at + 1..at + length)?;
    let mut code_point = i32::from(first) & (0x7f >> length);
    for &byte in continuation {
        if byte & 0xc0 != 0x80 {
            return None;
        }
        code_point = (code_point << 6) | i32::from(byte & 0x3f);
    }
    // Overlong forms, surrogates and what lies beyond Unicode are not well-formed.
    let well_formed = code_point >= smallest && !(0xd800..=0xdfff).contains(&code_point) && code_point <= 0x10ffff;
    well_formed.then_some((code_point, length))
}

/// Bytes (UTF-8) as units. Every byte that is not part of a well-formed sequence is U+FFFD. A combining mark
/// (U+0300–U+036F) composes with the unit before it when the two have a composed form, so "o" + U+0308 is the one unit "ö".
pub(crate) fn decode(bytes: &[u8]) -> Text {
    let mut raw: Vec<i32> = Vec::new();
    let mut offsets = Vec::new();
    let mut index = 0;
    while index < bytes.len() {
        let start = index;
        let (code_point, length) = sequence_at(bytes, index).unwrap_or((REPLACEMENT, 1));
        index += length;
        if (FIRST_MARK..=LAST_MARK).contains(&code_point) {
            if let Some(last) = raw.last_mut() {
                if let Some(composed) = compose(*last, code_point) {
                    *last = composed;
                    continue;
                }
            }
        }
        raw.push(code_point);
        offsets.push(start);
    }
    offsets.push(bytes.len());
    let folded = fold_all(&raw);
    Text { raw, folded, offsets }
}

pub(crate) fn fold_all(units: &[i32]) -> Vec<i32> {
    units.iter().map(|&unit| fold(unit)).collect()
}

/// `[start, end)` of the units without the whitespace around them.
pub(crate) fn trimmed_range(units: &[i32], mut start: usize, mut end: usize) -> (usize, usize) {
    while start < end && is_whitespace(units[start]) {
        start += 1;
    }
    while end > start && is_whitespace(units[end - 1]) {
        end -= 1;
    }
    (start, end)
}

pub(crate) fn trim_units(units: &[i32]) -> &[i32] {
    let (start, end) = trimmed_range(units, 0, units.len());
    &units[start..end]
}

/// Nothing, only whitespace, or the dash lists show for a missing value.
pub(crate) fn is_empty_text(units: &[i32]) -> bool {
    let trimmed = trim_units(units);
    trimmed.is_empty() || trimmed == [EMPTY_TEXT]
}
