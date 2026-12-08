//! The Rust API, beyond what the shared suite checks: text as `&str` and as bytes, missing values, byte positions.

use std::cmp::Ordering;
use std::time::{Duration, Instant};

use jnsl::search::{compare_text, split_query, Column, Highlight, Mark, Query, Score, SearchType};

fn columns() -> Vec<Column> {
    vec![Column::new("name").name("Namn"), Column::new("prio").name("Prioritet"), Column::new("t").name("Tid")]
}

fn rows() -> Vec<[Option<&'static str>; 3]> {
    vec![
        [Some("DHL Express Oslo"), Some("8"), Some("2026-12-01 08:30")],
        [Some("DHL Göteborg"), Some("18"), Some("2026-12-07")],
        [Some("PostNord Oslo"), Some("8"), None],
        [Some("Bring Export"), None, Some("2026-12-05 12:00")],
    ]
}

fn found(query: &str) -> Vec<usize> {
    let query = Query::compile(query, &columns());
    rows().iter().enumerate().filter(|(_, row)| query.matches(row.as_slice())).map(|(index, _)| index).collect()
}

fn marked<'a>(highlight: &Highlight, text: &'a str) -> Vec<(&'a str, bool)> {
    highlight.marks(text).iter().map(|mark| (&text[mark.start..mark.end], mark.wildcard)).collect()
}

#[test]
fn the_syntax_of_the_spec() {
    assert_eq!(found("goteborg"), [1], "accents are optional");
    assert_eq!(found("post nord"), [2], "spacing is optional");
    assert_eq!(found("postnord|bring"), [2, 3]);
    assert_eq!(found("dhl & oslo"), [0]);
    assert_eq!(found("dhl && oslo | bring"), [0, 3], "& binds tighter than |");
    assert_eq!(found("dhl*oslo"), [0]);
    assert_eq!(found("dhl%%oslo"), [0]);
    assert_eq!(found("dhl*!oslo"), [1]);
    assert_eq!(found("!oslo"), [1, 3]);
    assert_eq!(found("^dhl"), [0, 1]);
    assert_eq!(found("oslo$"), [0, 2]);
    assert_eq!(found("-dhl"), [0, 1], "a leading - is ^");
    assert_eq!(found("oslo@"), [0, 2], "a trailing @ is $");
    assert_eq!(found("^8$"), [0, 2]);
    assert_eq!(found("prio:8"), [0, 1, 2]);
    assert_eq!(found("\\prio:^8"), [0, 2]);
    assert_eq!(found("prio:!8"), [3]);
    assert_eq!(found("t < 2026-12-05"), [0, 2], "a missing value is before everything");
    assert_eq!(found("t: >= 2026-12-05"), [1, 3], "a date is compared at the operand's precision");
    assert_eq!(found("prio>8"), [1]);
    assert_eq!(found("tid =< 2026-12-01"), [0, 2], "a header names the column too");
}

#[test]
fn an_empty_query_matches_everything() {
    for text in ["", "  ", " | "] {
        let query = Query::compile(text, &columns());
        assert!(query.is_blank());
        assert!(query.matches(&[Some("anything")]));
        assert!(query.matches(&[None::<&str>]));
        assert!(query.matches(&[] as &[Option<&str>]));
        assert_eq!(query.score(&[Some("anything")]), None, "a blank query ranks nothing");
    }
    let without_terms = Query::compile("^", &columns());
    assert!(!without_terms.is_blank());
    assert!(without_terms.matches(&[None::<&str>]));
    assert_eq!(without_terms.score(&[Some("anything")]), Some(Score { column: 0, similarity: 1.0 }));
}

#[test]
fn text_is_str_or_bytes() {
    let from_str = Query::compile("göteborg", &columns());
    let from_bytes = Query::compile("göteborg".as_bytes(), &columns());
    let from_string = Query::compile(String::from("göteborg"), &columns());
    for query in [&from_str, &from_bytes, &from_string] {
        assert!(query.matches(&[Some("DHL Göteborg")]));
        assert!(query.matches(&[Some("DHL Göteborg".as_bytes())]));
        assert!(query.matches(&[Some(b"DHL Goteborg")]));
        assert!(query.matches(&[Some(String::from("DHL Goteborg"))]));
        assert!(query.matches(&[Some(b"DHL Goteborg".to_vec())]));
        assert!(!query.matches(&[Some("DHL Oslo")]));
    }
    assert_eq!(compare_text("a", b"b"), Ordering::Less);
    assert_eq!(split_query(b" a | b "), [1..2, 5..6]);
}

#[test]
fn a_missing_value_is_no_text() {
    let query = Query::compile("null|none", &columns());
    assert!(!query.matches(&[None::<&str>, None]));
    assert_eq!(query.score(&[None::<&str>, None, None]), None);

    let not_x = Query::compile_literal("x", SearchType::NotEquals, &columns());
    assert!(not_x.matches(&[None, Some("")]), "an empty text is a value");
    assert!(!not_x.matches(&[None::<&str>, None]));

    let excluding = Query::compile("!dhl", &columns());
    assert!(excluding.matches(&[None::<&str>]));
    assert_eq!(excluding.score(&[None::<&str>]), Some(Score { column: 0, similarity: 1.0 }));

    let comparing = Query::compile("prio < 5", &columns());
    assert!(comparing.matches(&[Some("DHL"), None]), "a comparison takes a missing value as an empty one");
    assert!(comparing.matches(&[Some("DHL")]), "a row with fewer values than columns has missing values for the rest");
    assert_eq!(comparing.score(&[Some("DHL")]), Some(Score { column: 1, similarity: 1.0 }));
    assert!(!Query::compile("dhl", &columns()).matches(&[] as &[Option<&str>]));
    assert_eq!(comparing.score(&[Some("DHL"), None]), Some(Score { column: 1, similarity: 1.0 }));
}

#[test]
fn ranking_names_the_column_and_weighs_it() {
    let columns = [Column::new("code"), Column::new("label").weight(0.5), Column::new("hidden").named_only(true)];
    let query = Query::compile("1037", &columns);
    assert_eq!(query.score(&[Some("1037"), Some("Delta")]), Some(Score { column: 0, similarity: 1.0 }));
    let in_label = query.score(&[Some("20"), Some("Delta Syd 1037")]).unwrap();
    assert_eq!(in_label.column, 1);
    assert_eq!(in_label.similarity, (0.8 + (4.0 / 14.0) * 0.2) * 0.5);
    assert_eq!(query.score(&[Some("20"), Some("Beta"), Some("1037")]), None, "a named_only column is not searched");
    assert!(Query::compile("hidden:1037", &columns).matches(&[Some("20"), Some("Beta"), Some("1037")]));
    assert_eq!(query.score(&[] as &[Option<&str>]), None);
}

#[test]
fn a_row_that_ranks_also_matches() {
    let columns = [Column::new("name")];
    let excluding = Query::compile("!oslo", &columns);
    assert_eq!(excluding.score(&[Some("DHL")]), Some(Score { column: 0, similarity: 1.0 }));
    assert!(!excluding.matches(&[Some("DHL"), Some("Oslo")]), "a value beyond the columns is searched");
    assert_eq!(excluding.score(&[Some("DHL"), Some("Oslo")]), None, "also when ranking an excluded term");
    assert_eq!(Query::compile("!oslo", &[]).score(&[Some("DHL")]), None, "without columns nothing ranks");
}

#[test]
fn a_query_of_any_length() {
    // Text that does not repeat: "0,1,2,…", 200 000 characters of it.
    let mut text = String::new();
    for number in 0.. {
        if text.len() >= 200_000 {
            break;
        }
        text.push_str(&format!("{number},"));
    }
    text.truncate(200_000);
    let columns = [Column::new("text")];
    let started = Instant::now();

    let query = Query::compile(&text, &columns);
    assert!(query.matches(&[Some(&text)]));
    assert_eq!(query.score(&[Some(&text)]), Some(Score { column: 0, similarity: 1.0 }));
    assert!(!query.matches(&[Some(&text[..text.len() - 1])]), "all but the last character is not the query");
    assert!(!query.matches(&[Some(&text[1..])]));
    let padded = format!("x {text} x");
    assert_eq!(
        query.highlight(Some("text")).unwrap().marks(&padded),
        [Mark { start: 2, end: 200_002, wildcard: false }]
    );

    let between = Query::compile(format!("^{}**{}$", &text[..100_000], &text[100_000..]), &columns);
    assert!(between.matches(&[Some(&padded[2..200_002])]));
    assert!(!between.matches(&[Some(&padded)]));
    let excluding = Query::compile(format!("^0,1*!{}", &text[100_000..]), &columns);
    assert!(!excluding.matches(&[Some(&text)]));
    assert!(excluding.matches(&[Some(&text[..150_000])]));

    // Generous for a debug build on a busy machine; a matcher that is quadratic in the length takes minutes.
    assert!(started.elapsed() < Duration::from_secs(30), "took {:?}", started.elapsed());
}

#[test]
fn plain_text_by_a_search_type() {
    let columns = [Column::new("name")];
    let found = |search_type| {
        let query = Query::compile_literal("a*|^b", search_type, &columns);
        ["a*", "xa*x", "^b", "A*b", "c"].map(|value| query.matches(&[Some(value)]))
    };
    assert_eq!(found(SearchType::Contains), [true, true, true, true, false]);
    assert_eq!(found(SearchType::Equals), [true, false, true, false, false]);
    assert_eq!(found(SearchType::NotEquals), [true, true, true, true, true], "each part is not some value");
    assert_eq!(found(SearchType::StartsWith), [true, false, true, true, false]);
    assert_eq!(found(SearchType::EndsWith), [true, false, true, false, false]);
    let not_equal = Query::compile_literal("c", SearchType::NotEquals, &columns);
    assert!(!not_equal.matches(&[Some("C")]));
    assert!(not_equal.matches(&[Some("cc")]));
}

#[test]
fn marks_are_byte_positions() {
    let highlight = Query::compile("truck", &[]).highlight(None::<&str>).unwrap();
    assert_eq!(highlight.marks("🚚 truck"), [Mark { start: 5, end: 10, wildcard: false }]);
    assert_eq!(highlight.marks(""), []);

    let wildcard = Query::compile("🚚*🚚", &[]).highlight_column(None).unwrap();
    assert_eq!(marked(&wildcard, "a 🚚 b 🚚 c"), [("🚚", false), (" b ", true), ("🚚", false)]);

    let composed = Query::compile("café", &[]).highlight_column(None).unwrap();
    assert_eq!(
        marked(&composed, "Cafe\u{301} au lait"),
        [("Cafe\u{301}", false)],
        "a letter and its mark are one unit"
    );
}

#[test]
fn marks_in_a_column() {
    let query = Query::compile("\\name:a | prio > 5", &columns());
    assert!(query.highlight(None::<&str>).is_none(), "a column term marks only its column");
    assert!(query.highlight(Some("other")).is_none());
    assert!(query.highlight_column(Some(7)).is_none(), "an index beyond the columns is no column");
    assert_eq!(marked(&query.highlight(Some("name")).unwrap(), "Banana"), [("a", false), ("a", false), ("a", false)]);
    assert_eq!(
        marked(&query.highlight(Some(b"prio")).unwrap(), " 8 "),
        [("8", false)],
        "a comparison that holds marks the value"
    );
    assert_eq!(marked(&query.highlight_column(Some(1)).unwrap(), "3"), []);
    assert!(Query::compile("!abc", &[]).highlight_column(None).is_none(), "an excluded term marks nothing");

    assert!(Highlight::literal("a").is_none());
    assert_eq!(marked(&Highlight::literal("a*|^b").unwrap(), "xa*x ^B"), [("a*", false), ("^B", false)]);
}

#[test]
fn bytes_that_are_not_utf8_are_one_unit_each() {
    // "a", a truncated three-byte sequence (two units), "b", a byte that never occurs in UTF-8, "c".
    let text = b"a\xe2\x82b\xffc";
    let marks = |query: &str| Query::compile(query, &[]).highlight_column(None).unwrap().marks(text);
    assert_eq!(marks("a\u{fffd}\u{fffd}b"), [Mark { start: 0, end: 4, wildcard: false }]);
    assert_eq!(marks("b\u{fffd}c"), [Mark { start: 3, end: 6, wildcard: false }]);
    assert_eq!(
        marks("a*c"),
        [
            Mark { start: 0, end: 1, wildcard: false },
            Mark { start: 1, end: 5, wildcard: true },
            Mark { start: 5, end: 6, wildcard: false }
        ]
    );
    assert!(Query::compile("^a\u{fffd}\u{fffd}b\u{fffd}c$", &[]).matches(&[Some(text)]));
    assert!(
        !Query::compile("^a\u{fffd}b\u{fffd}c$", &[]).matches(&[Some(text)]),
        "not one unit for the whole sequence"
    );

    // An overlong form, a surrogate and a code point beyond Unicode are not well-formed either.
    for (bytes, units) in [(&b"\xc0\xaf"[..], 2), (b"\xed\xa0\x80", 3), (b"\xf4\x90\x80\x80", 4), (b"\xf0\x9f\x9a", 3)]
    {
        let all = Query::compile_literal("\u{fffd}".repeat(units), SearchType::Equals, &[]);
        assert!(all.matches(&[Some(bytes)]), "{bytes:x?}");
    }

    // A query of bytes that are not UTF-8 is split between its units.
    assert_eq!(split_query(b"\xff | a\xe2\x82"), [0..1, 4..7]);
}

#[test]
fn the_parts_of_a_query() {
    let query = " a | b || Å ";
    let parts: Vec<&str> = split_query(query).into_iter().map(|part| &query[part]).collect();
    assert_eq!(parts, ["a", "b", "Å"]);
    assert!(split_query("").is_empty());
}

#[test]
fn alphabetical_order() {
    let mut texts = ["z", "Ö", "a10", "a9", "å", "Ä", "A", "b", "_", "10", "9", " "];
    texts.sort_by(|a, b| compare_text(a, b));
    assert_eq!(texts, [" ", "_", "9", "10", "A", "a9", "a10", "b", "z", "å", "Ä", "Ö"]);
    assert_eq!(compare_text("a", "A"), Ordering::Equal);
}

#[test]
fn compiled_searches_are_shared_between_threads() {
    fn assert_send_sync<T: Send + Sync>() {}
    assert_send_sync::<Query>();
    assert_send_sync::<Highlight>();

    let query = Query::compile("dhl & prio:8", &columns());
    let highlight = query.highlight(Some("name")).unwrap();
    std::thread::scope(|scope| {
        for _ in 0..4 {
            scope.spawn(|| {
                assert!(query.matches(&[Some("DHL Express"), Some("8")]));
                assert_eq!(highlight.marks("DHL Express").len(), 1);
            });
        }
    });
}
