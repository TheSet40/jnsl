//! The Rust version's runner of the shared suite: runner <cases.txt>
//! Prints one answer per check, which tests/run-all.mjs compares with tests/compiled/expected.txt.

use std::fmt::Write;

use jnsl::search::{compare_text, split_query, Column, Highlight, Options, Query, SearchType};

/// A token as bytes: "N" is missing, "S<hex>" bytes that should be UTF-8.
fn value(token: &str) -> Option<Vec<u8>> {
    // Text as UTF-16 units ("W<hex>") is only used by checks this runner skips.
    if !token.starts_with('S') {
        return None;
    }
    let digits = &token.as_bytes()[1..];
    Some(digits.as_chunks().0.iter().map(|[high, low]| (hex_digit(*high) << 4) | hex_digit(*low)).collect())
}

fn hex_digit(digit: u8) -> u8 {
    match digit {
        b'0'..=b'9' => digit - b'0',
        b'a'..=b'f' => digit - b'a' + 10,
        _ => panic!("Not a hex digit: {}", char::from(digit)),
    }
}

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|byte| format!("{byte:02x}")).collect()
}

fn text(token: &str) -> Vec<u8> {
    value(token).unwrap_or_default()
}

fn search_type(name: &str) -> SearchType {
    match name {
        "contains" => SearchType::Contains,
        "equals" => SearchType::Equals,
        "notEquals" => SearchType::NotEquals,
        "startsWith" => SearchType::StartsWith,
        "endsWith" => SearchType::EndsWith,
        _ => panic!("Unknown search type: {name}"),
    }
}

/// The text as plain (p), written (m) and wildcard (w) segments, each as the hex of its bytes.
fn segments(text: &[u8], highlight: Option<Highlight>) -> String {
    let Some(highlight) = highlight else {
        return "-".to_string();
    };
    let mut parts = Vec::new();
    let mut at = 0;
    for mark in highlight.marks(text) {
        if mark.start > at {
            parts.push(format!("p:{}", hex(&text[at..mark.start])));
        }
        parts.push(format!("{}:{}", if mark.wildcard { "w" } else { "m" }, hex(&text[mark.start..mark.end])));
        at = mark.end;
    }
    if at < text.len() {
        parts.push(format!("p:{}", hex(&text[at..])));
    }
    list(parts)
}

fn list(items: Vec<String>) -> String {
    if items.is_empty() {
        "=".to_string()
    } else {
        items.join(",")
    }
}

fn main() {
    let cases_path = std::env::args().nth(1).expect("Usage: runner <cases.txt>");
    let cases = std::fs::read_to_string(&cases_path).unwrap_or_else(|error| panic!("{cases_path}: {error}"));
    let mut columns: Vec<Column> = Vec::new();
    let mut rows: Vec<Vec<Option<Vec<u8>>>> = Vec::new();
    let mut options = Options::default();
    let mut output = String::new();
    for line in cases.lines() {
        let fields: Vec<&str> = line.trim().split(' ').collect();
        let kind = fields[0];
        match kind {
            "" => continue,
            "G" => {
                columns.clear();
                rows.clear();
                options = Options::default();
                continue;
            }
            "W" => {
                options.loose_weight =
                    f64::from_bits(u64::from_str_radix(fields[1], 16).expect("a weight as 16 hex digits"));
                continue;
            }
            "C" => {
                let weight = f64::from_bits(u64::from_str_radix(fields[4], 16).expect("a weight as 16 hex digits"));
                columns.push(Column {
                    key: text(fields[1]),
                    name: value(fields[2]),
                    named_only: fields[3] == "1",
                    weight,
                });
                continue;
            }
            "R" => {
                rows.push(fields[2..].iter().map(|field| value(field)).collect());
                continue;
            }
            _ => {}
        }
        // UTF-16 that is not Unicode cannot be bytes.
        if fields[1] == "u" {
            output.push_str("SKIP\n");
            continue;
        }
        let answer = match kind {
            "M" | "LM" | "X" | "LX" => {
                let query = if kind.starts_with('L') {
                    Query::compile_literal_with(text(fields[3]), search_type(fields[2]), &columns, &options)
                } else {
                    Query::compile_with(text(fields[2]), &columns, &options)
                };
                let found = rows.iter().enumerate().filter_map(|(index, row)| {
                    if kind.ends_with('M') {
                        query.matches(row).then(|| index.to_string())
                    } else {
                        query
                            .score(row)
                            .map(|scored| format!("{index}:{}:{:016x}", scored.column, scored.similarity.to_bits()))
                    }
                });
                list(found.collect())
            }
            "H" => segments(&text(fields[4]), Query::compile(text(fields[2]), &columns).highlight(value(fields[3]))),
            "I" => segments(&text(fields[3]), Highlight::literal(text(fields[2]))),
            "P" => {
                let query = text(fields[2]);
                list(split_query(&query).into_iter().map(|part| hex(&query[part])).collect())
            }
            "O" => (compare_text(text(fields[2]), text(fields[3])) as i32).to_string(),
            _ => panic!("Unknown line: {line}"),
        };
        writeln!(output, "{kind} {answer}").expect("writing to a string");
    }
    print!("{output}");
}
