//! Comparisons: `t < 2026-12-05`.

use std::cmp::Ordering;

use super::collation::compare_units;
use super::text::{is_empty_text, is_whitespace, trim_units};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Operator {
    Less,
    LessOrEqual,
    Greater,
    GreaterOrEqual,
}

/// A comparison with its operand read once: what kind of operand it is decides how every value is compared.
#[derive(Debug, Clone)]
pub(crate) struct Comparison {
    pub(crate) operator: Operator,
    /// What the value is compared with: the operand as written, without the "v" of a version.
    operand: Vec<i32>,
    kind: OperandKind,
}

#[derive(Debug, Clone)]
enum OperandKind {
    Date,
    Version,
    /// The operand's value, and whether it is neither negative nor with a decimal comma, so that a value that is a
    /// version is compared as one.
    Number(Decimal, bool),
    Text,
}

impl Comparison {
    pub(crate) fn new(operator: Operator, written: &[i32]) -> Comparison {
        // "v1.8" is the version 1.8: a "v" before a dotted number is not part of it.
        let mut operand = written;
        if written.first().is_some_and(|&first| is_version_letter(first)) {
            if let Some((end, groups)) = dotted_end(written, 1) {
                if end == written.len() && groups >= 1 {
                    operand = &written[1..];
                }
            }
        }
        let kind = if date_end(operand, 0) == Some(operand.len()) {
            OperandKind::Date
        } else if dotted_end(operand, 0).is_some_and(|(end, groups)| end == operand.len() && groups >= 2) {
            OperandKind::Version
        } else if operand_number_end(operand) == Some(operand.len()) {
            OperandKind::Number(parse_decimal(operand), !operand.iter().any(|&unit| unit == 0x2d || unit == 0x2c))
        } else {
            OperandKind::Text
        };
        Comparison { operator, operand: operand.to_vec(), kind }
    }
}

const DIGIT_0: i32 = 0x30;
const DIGIT_9: i32 = 0x39;

pub(crate) fn is_digit(code_point: i32) -> bool {
    (DIGIT_0..=DIGIT_9).contains(&code_point)
}

/// The position after `count` digits at `at`; `None` when there are fewer.
fn digits(units: &[i32], at: usize, count: usize) -> Option<usize> {
    let run = units.get(at..at + count)?;
    run.iter().all(|&unit| is_digit(unit)).then_some(at + count)
}

/// The end of a date and time at `at`, as far as it is written: YYYY-MM, then -DD, then "T" or a space and HH,
/// then :MM, then :SS. `None` without at least YYYY-MM.
fn date_end(units: &[i32], at: usize) -> Option<usize> {
    let year_end = digits(units, at, 4)?;
    if units.get(year_end) != Some(&0x2d) {
        return None;
    }
    let mut end = digits(units, year_end + 1, 2)?;
    let separators: [&[i32]; 4] = [&[0x2d], &[0x54, 0x20], &[0x3a], &[0x3a]];
    for fitting in separators {
        let Some(separator) = units.get(end) else {
            break;
        };
        let next = if fitting.contains(separator) { digits(units, end + 1, 2) } else { None };
        let Some(next) = next else {
            break;
        };
        end = next;
    }
    Some(end)
}

/// The end of digits and then any ".digits" groups at `at`, and the number of groups. `None` without a digit.
fn dotted_end(units: &[i32], at: usize) -> Option<(usize, usize)> {
    let mut end = at;
    while end < units.len() && is_digit(units[end]) {
        end += 1;
    }
    if end == at {
        return None;
    }
    let mut groups = 0;
    while end + 1 < units.len() && units[end] == 0x2e && is_digit(units[end + 1]) {
        end += 1;
        while end < units.len() && is_digit(units[end]) {
            end += 1;
        }
        groups += 1;
    }
    Some((end, groups))
}

pub(crate) fn skip_whitespace(units: &[i32], mut at: usize) -> usize {
    while at < units.len() && is_whitespace(units[at]) {
        at += 1;
    }
    at
}

/// Digits as a number: whether a is before, equal to or after b, whatever their length or leading zeros.
pub(crate) fn compare_digits(a: &[i32], b: &[i32]) -> Ordering {
    let mut start_a = 0;
    while start_a + 1 < a.len() && a[start_a] == DIGIT_0 {
        start_a += 1;
    }
    let mut start_b = 0;
    while start_b + 1 < b.len() && b[start_b] == DIGIT_0 {
        start_b += 1;
    }
    let a = &a[start_a..];
    let b = &b[start_b..];
    a.len().cmp(&b.len()).then_with(|| a.cmp(b))
}

/// Versions part by part, a missing part as 0: 1.8 is 1.8.0, before 1.8.7.
fn compare_versions(a: &[i32], b: &[i32]) -> Ordering {
    let parts_a = split_units(a, 0x2e);
    let parts_b = split_units(b, 0x2e);
    let zero: &[i32] = &[DIGIT_0];
    for index in 0..parts_a.len().max(parts_b.len()) {
        let order = compare_digits(parts_a.get(index).unwrap_or(&zero), parts_b.get(index).unwrap_or(&zero));
        if order != Ordering::Equal {
            return order;
        }
    }
    Ordering::Equal
}

fn split_units(units: &[i32], separator: i32) -> Vec<&[i32]> {
    units.split(|&unit| unit == separator).collect()
}

#[derive(Debug, Clone)]
struct Decimal {
    negative: bool,
    whole: Vec<i32>,
    fraction: Vec<i32>,
}

/// A number as written: "-", digits (whitespace between them ignored) and "." or "," with decimals.
fn parse_decimal(units: &[i32]) -> Decimal {
    let mut decimal = Decimal { negative: false, whole: Vec::new(), fraction: Vec::new() };
    let mut in_fraction = false;
    for &code_point in units {
        if code_point == 0x2d {
            decimal.negative = true;
        } else if code_point == 0x2e || code_point == 0x2c {
            in_fraction = true;
        } else if is_digit(code_point) {
            if in_fraction {
                decimal.fraction.push(code_point);
            } else {
                decimal.whole.push(code_point);
            }
        }
    }
    while decimal.fraction.last() == Some(&DIGIT_0) {
        decimal.fraction.pop();
    }
    let is_zero = decimal.fraction.is_empty() && decimal.whole.iter().all(|&digit| digit == DIGIT_0);
    if is_zero {
        decimal.negative = false;
    }
    decimal
}

/// Whether a is before, equal to or after b, exactly: no floating point.
fn compare_decimals(a: &Decimal, b: &Decimal) -> Ordering {
    if a.negative != b.negative {
        return if a.negative { Ordering::Less } else { Ordering::Greater };
    }
    let mut order = compare_digits(&a.whole, &b.whole);
    if order == Ordering::Equal {
        for index in 0..a.fraction.len().max(b.fraction.len()) {
            let digit_a = a.fraction.get(index).copied().unwrap_or(DIGIT_0);
            let digit_b = b.fraction.get(index).copied().unwrap_or(DIGIT_0);
            if digit_a != digit_b {
                order = digit_a.cmp(&digit_b);
                break;
            }
        }
    }
    if a.negative {
        order.reverse()
    } else {
        order
    }
}

fn is_version_letter(code_point: i32) -> bool {
    code_point == 0x76 || code_point == 0x56
}

/// How the value orders against the operand; `None` when they cannot be compared.
fn order_against(comparison: &Comparison, value: &[i32]) -> Option<Ordering> {
    if is_empty_text(value) {
        return Some(Ordering::Less);
    }
    let start = skip_whitespace(value, 0);
    let operand = &comparison.operand[..];
    let after_letter = if value.get(start).is_some_and(|&first| is_version_letter(first)) { start + 1 } else { start };
    match &comparison.kind {
        // A date, at the operand's precision.
        OperandKind::Date => {
            let end = date_end(value, start)?;
            let length = (end - start).min(operand.len());
            for index in 0..length {
                let a = if value[start + index] == 0x54 { 0x20 } else { value[start + index] };
                let b = if operand[index] == 0x54 { 0x20 } else { operand[index] };
                if a != b {
                    return Some(a.cmp(&b));
                }
            }
            Some(if end - start < operand.len() { Ordering::Less } else { Ordering::Equal })
        }
        // A version: two dots or more.
        OperandKind::Version => {
            let (end, _) = dotted_end(value, after_letter)?;
            Some(compare_versions(&value[after_letter..end], operand))
        }
        // A number; a value that is a version is compared as one, unless the operand is negative or has a decimal
        // comma.
        OperandKind::Number(number, plain) => {
            if *plain {
                if let Some((end, groups)) = dotted_end(value, after_letter) {
                    if groups >= 2 {
                        return Some(compare_versions(&value[after_letter..end], operand));
                    }
                }
            }
            let end = value_number_end(value, start)?;
            Some(compare_decimals(&parse_decimal(&value[start..end]), number))
        }
        // Text, by the collation.
        OperandKind::Text => Some(compare_units(trim_units(value), operand)),
    }
}

/// The end of an operand that is a number ("-"? digits, then "." or "," and digits).
fn operand_number_end(operand: &[i32]) -> Option<usize> {
    let first = usize::from(operand.first() == Some(&0x2d));
    let mut at = first;
    while at < operand.len() && is_digit(operand[at]) {
        at += 1;
    }
    if at == first {
        return None;
    }
    if at + 1 < operand.len() && (operand[at] == 0x2e || operand[at] == 0x2c) && is_digit(operand[at + 1]) {
        at += 1;
        while at < operand.len() && is_digit(operand[at]) {
            at += 1;
        }
    }
    Some(at)
}

/// The end of the number a value starts with at `at`: "-"? a digit, digits and whitespace, then "." or "," and digits.
fn value_number_end(value: &[i32], mut at: usize) -> Option<usize> {
    if value.get(at) == Some(&0x2d) {
        at += 1;
    }
    if !value.get(at).is_some_and(|&unit| is_digit(unit)) {
        return None;
    }
    while at < value.len() && (is_digit(value[at]) || is_whitespace(value[at])) {
        at += 1;
    }
    if at + 1 < value.len() && (value[at] == 0x2e || value[at] == 0x2c) && is_digit(value[at + 1]) {
        at += 1;
        while at < value.len() && is_digit(value[at]) {
            at += 1;
        }
    }
    Some(at)
}

/// Whether the comparison holds for a value, given as its units as written.
pub(crate) fn holds(comparison: &Comparison, value: &[i32]) -> bool {
    let Some(order) = order_against(comparison, value) else {
        return false;
    };
    match comparison.operator {
        Operator::Less => order == Ordering::Less,
        Operator::LessOrEqual => order != Ordering::Greater,
        Operator::Greater => order == Ordering::Greater,
        Operator::GreaterOrEqual => order != Ordering::Less,
    }
}
