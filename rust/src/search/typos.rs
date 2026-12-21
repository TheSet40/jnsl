//! Typos: a value that has almost what was written.

use super::pattern::{Kind, Pattern, PatternType};
use super::text::{fold, is_separator, is_whitespace, strip_accents};

/// In `TypoText::units`: whitespace the value may have here, or not.
const OPTIONAL_SPACE: i32 = -1;
/// The fewest written characters a match may have one typo in, and two.
const ONE_TYPO_FROM: usize = 4;
const TWO_TYPOS_FROM: usize = 8;

/// What a typo match compares with a value.
#[derive(Debug, Clone, Default)]
pub(crate) struct TypoText {
    /// The plain form of each written character, and `OPTIONAL_SPACE`.
    units: Vec<i32>,
    /// The most typos a match may have; 0 for a pattern that is only matched as written.
    pub(crate) most: usize,
    /// Separators are ignored: a value's cost nothing between the characters matched.
    separators: bool,
}

/// A unit as typos are counted: without case and accent.
fn plain_unit(folded: i32) -> i32 {
    if folded < 0x80 {
        folded
    } else {
        fold(strip_accents(folded))
    }
}

/// A bit for each letter a–z; 0 for any other unit.
fn letter_bit(unit: i32) -> u32 {
    if (0x61..=0x7a).contains(&unit) {
        1 << (unit - 0x61)
    } else {
        0
    }
}

impl TypoText {
    /// Only plain text has typos: an anchor, a wildcard or a search type asks for exactly what is written, and one
    /// digit more or less is another number.
    pub(crate) fn of(pattern: &Pattern) -> TypoText {
        if pattern.search_type != PatternType::Contains {
            return TypoText::default();
        }
        // The text's characters, with the optional spaces of the elements between them.
        let mut units = Vec::with_capacity(pattern.elements.list.len());
        let skipped = |unit: i32| if pattern.separators { is_separator(unit) } else { is_whitespace(unit) };
        let text = &pattern.text;
        // Where the next written character is.
        let mut at = 0;
        let mut written = 0;
        for element in &pattern.elements.list {
            if matches!(element.kind, Kind::Spaces) {
                units.push(OPTIONAL_SPACE);
                continue;
            }
            if matches!(element.kind, Kind::Separators) {
                // Between written characters only a value's separators may stand; what was written as one is optional space.
                if at < text.len() && is_separator(text[at]) {
                    units.push(OPTIONAL_SPACE);
                }
                continue;
            }
            while at < text.len() && skipped(text[at]) {
                at += 1;
            }
            if at == text.len() || (0x30..=0x39).contains(&text[at]) {
                return TypoText::default();
            }
            units.push(plain_unit(text[at]));
            written += 1;
            at += 1;
        }
        let most = match written {
            TWO_TYPOS_FROM.. => 2,
            ONE_TYPO_FROM.. => 1,
            _ => 0,
        };
        TypoText { units, most, separators: pattern.separators }
    }
}

#[derive(Debug, Clone, Copy)]
pub(crate) struct TypoMatch {
    pub(crate) typos: usize,
    pub(crate) start: usize,
    pub(crate) end: usize,
}

/// The lists a search for typos fills, kept from one value to the next.
#[derive(Default)]
pub(crate) struct TypoTable {
    value: Vec<i32>,
    before_last: Vec<usize>,
    last: Vec<usize>,
    current: Vec<usize>,
}

/// The part of the value that is the pattern's text with the fewest typos, at most `most`; `None` without one. Of
/// those with as few, the one that starts first, and of those the longest. A typo is a character missing, added,
/// replaced by another that is not whitespace, or swapped with the one after it.
///
/// A table with a row per written character and a column per position: the fewest typos, then the first start, of the
/// text so far ending there. Both are one number, typos * width + start, so the lower number is the better match.
pub(crate) fn find_typos(text: &TypoText, folded: &[i32], table: &mut TypoTable) -> Option<TypoMatch> {
    if text.most == 0 {
        return None;
    }
    let TypoTable { value, before_last, last, current } = table;
    value.clear();
    value.extend(folded.iter().map(|&unit| plain_unit(unit)));
    // Every written letter that the value does not have anywhere is a typo of its own: this rules most values out.
    let letters = value.iter().fold(0, |letters, &unit| letters | letter_bit(unit));
    if text.units.iter().filter(|&&unit| letter_bit(unit) & !letters != 0).count() > text.most {
        return None;
    }
    let length = value.len();
    let width = length + 1;
    let too_many = (text.most + 1) * width;
    last.clear();
    last.extend(0..width);
    for row in [&mut *before_last, &mut *current] {
        row.clear();
        row.resize(width, too_many);
    }
    let skips_separators = text.separators;
    let mut last_fits = true;
    let mut before = OPTIONAL_SPACE;
    for &unit in &text.units {
        let mut previous = if unit == OPTIONAL_SPACE { last[0] } else { last[0] + width };
        current[0] = previous;
        let mut fits = previous < too_many;
        for position in 1..=length {
            let found = value[position - 1];
            let mut best = last[position];
            if unit == OPTIONAL_SPACE {
                if previous < best && (if skips_separators { is_separator(found) } else { is_whitespace(found) }) {
                    best = previous;
                }
            } else {
                // The character missing in the value, or one added there.
                best = best.min(previous) + width;
                let replaced = last[position - 1];
                if found == unit {
                    best = best.min(replaced);
                } else if replaced + width < best && !is_whitespace(found) {
                    best = replaced + width;
                }
                if position > 1 && found == before && value[position - 2] == unit {
                    best = best.min(before_last[position - 2] + width);
                }
                if skips_separators && previous < best && is_separator(found) {
                    best = previous;
                }
            }
            current[position] = best;
            previous = best;
            fits = fits || best < too_many;
        }
        // A row comes from the two before it, so nothing fits after two that do not.
        if !fits && !last_fits {
            return None;
        }
        last_fits = fits;
        std::mem::swap(before_last, last);
        std::mem::swap(last, current);
        before = unit;
    }
    let mut best = too_many;
    let mut end = None;
    for (position, &found) in last.iter().enumerate() {
        if found < too_many && found <= best {
            best = found;
            end = Some(position);
        }
    }
    end.map(|end| TypoMatch { typos: best / width, start: best % width, end })
}
