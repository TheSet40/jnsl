//! Collation: text in alphabetical order.

use std::cmp::Ordering;

use super::comparison::{compare_digits, is_digit};
use super::tables::{COLLATION, LETTERS, PUNCTUATION};
use super::text::{fold, is_whitespace, strip_accents};

/// What a unit, or a run of digits, is; in the order the classes sort.
#[derive(PartialEq, Eq, PartialOrd, Ord)]
enum Class {
    Other,
    Number,
    Letter,
}

/// A unit's weight among letters; `None` when it is no letter. å ä ö follow z; other accents do not count.
fn letter_weight(code_point: i32) -> Option<i32> {
    let folded = fold(code_point);
    for index in (0..COLLATION.len()).step_by(2) {
        if COLLATION[index] == folded {
            return Some(COLLATION[index + 1]);
        }
    }
    let base = fold(strip_accents(folded));
    if (0x61..=0x7a).contains(&base) {
        return Some(base - 0x60);
    }
    if base >= 0x80 && is_letter(base) {
        return Some(1000 + base);
    }
    None
}

/// Whether a code point outside ASCII is a letter.
fn is_letter(code_point: i32) -> bool {
    let mut low = 0;
    let mut high = LETTERS.len() / 2;
    while low < high {
        let middle = (low + high) / 2;
        if code_point < LETTERS[middle * 2] {
            high = middle;
        } else if code_point > LETTERS[middle * 2 + 1] {
            low = middle + 1;
        } else {
            return true;
        }
    }
    false
}

/// The weight of a unit that is no letter or digit: whitespace first, then ASCII punctuation in its order, then the rest by code point.
fn other_weight(code_point: i32) -> i32 {
    if is_whitespace(code_point) {
        return 0;
    }
    match PUNCTUATION.iter().position(|&punctuation| punctuation == code_point) {
        Some(index) => 1 + index as i32,
        None => 1000 + fold(code_point),
    }
}

fn digits_end(units: &[i32], mut at: usize) -> usize {
    while at < units.len() && is_digit(units[at]) {
        at += 1;
    }
    at
}

/// Whether a is before, equal to or after b: whitespace, punctuation and symbols first, then numbers by value,
/// then letters a–z å ä ö whatever their case and accents, then other letters; text that begins another comes first.
pub(crate) fn compare_units(a: &[i32], b: &[i32]) -> Ordering {
    let mut index_a = 0;
    let mut index_b = 0;
    while index_a < a.len() && index_b < b.len() {
        let digit_a = is_digit(a[index_a]);
        let digit_b = is_digit(b[index_b]);
        let weight_a = if digit_a { None } else { letter_weight(a[index_a]) };
        let weight_b = if digit_b { None } else { letter_weight(b[index_b]) };
        let class_a = if digit_a {
            Class::Number
        } else if weight_a.is_some() {
            Class::Letter
        } else {
            Class::Other
        };
        let class_b = if digit_b {
            Class::Number
        } else if weight_b.is_some() {
            Class::Letter
        } else {
            Class::Other
        };
        if class_a != class_b {
            return class_a.cmp(&class_b);
        }
        if class_a == Class::Number {
            let end_a = digits_end(a, index_a);
            let end_b = digits_end(b, index_b);
            let order = compare_digits(&a[index_a..end_a], &b[index_b..end_b]);
            if order != Ordering::Equal {
                return order;
            }
            index_a = end_a;
            index_b = end_b;
            continue;
        }
        let key_a = weight_a.unwrap_or_else(|| other_weight(a[index_a]));
        let key_b = weight_b.unwrap_or_else(|| other_weight(b[index_b]));
        if key_a != key_b {
            return key_a.cmp(&key_b);
        }
        index_a += 1;
        index_b += 1;
    }
    if index_a < a.len() {
        return Ordering::Greater;
    }
    if index_b < b.len() {
        Ordering::Less
    } else {
        Ordering::Equal
    }
}
