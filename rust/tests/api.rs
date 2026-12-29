//! The Rust API, beyond what the shared suite checks: text as `&str` and as bytes, missing values, byte positions.

use std::cmp::Ordering;
use std::time::{Duration, Instant};

use jnsl::search::{
    compare_text, split_query, Column, Highlight, Hit, Mark, Match, Options, Query, Ranked, Score, SearchType,
    Separators, TermKind, Typos,
};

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
    assert_eq!(found("-dhl"), [], "a leading - is a character");
    assert_eq!(found("oslo@"), [], "a trailing @ is a character");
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
fn rank_puts_the_best_first_and_ties_in_the_rows_order() {
    let query = Query::compile("oslo", &[Column::new("name")]);
    let rows = [[Some("Oslo terminal")], [Some("Oslo")], [Some("Bergen")], [Some("Oslo")]];
    let ranked = query.rank(&rows);
    assert_eq!(ranked.iter().map(|ranked| (ranked.row, ranked.column)).collect::<Vec<_>>(), [(1, 0), (3, 0), (0, 0)]);
    assert_eq!(ranked[0], Ranked { row: 1, column: 0, similarity: 1.0 });
    assert!(ranked[2].similarity < 1.0);
    let owned: Vec<Vec<Option<String>>> = vec![vec![Some("Oslo".to_string())]];
    assert_eq!(query.rank(&owned).len(), 1, "rows may be vectors of owned strings");
    assert!(Query::compile("", &[Column::new("name")]).rank(&rows).is_empty(), "a blank query ranks nothing");
}

#[test]
fn a_direct_match_ranks_before_a_looser_one() {
    let columns = [Column::new("name")];
    let similarity = |query: &Query, value: &str| query.score(&[Some(value)]).unwrap().similarity;

    let query = Query::compile("goteborg", &columns);
    assert_eq!(similarity(&query, "Goteborg"), 1.0, "exactly what was written, whatever the case");
    assert_eq!(similarity(&query, "Goteborg AB"), 0.9 + (8.0 / 11.0) * 0.1);
    assert_eq!(similarity(&query, "Göteborg"), 0.9, "found through an optional accent: times the loose weight");
    let spaced = Query::compile("gote borg", &columns);
    assert_eq!(similarity(&spaced, "Goteborg"), (0.9 + (8.0 / 8.0) * 0.1) * 0.9, "or through optional spacing");

    assert_eq!(
        Options::default(),
        Options { loose_weight: 0.9, typos: Typos::Fallback, separators: Separators::Literal }
    );
    let by_default = Query::compile_with("goteborg", &columns, &Options::default());
    assert_eq!(similarity(&by_default, "Göteborg"), similarity(&query, "Göteborg"));

    let same = Query::compile_with("goteborg", &columns, &Options { loose_weight: 1.0, ..Options::default() });
    assert_eq!(similarity(&same, "Göteborg"), 1.0, "with 1 a looser match ranks as a direct one");
    assert_eq!(similarity(&same, "Goteborg"), 1.0);
    let half = Query::compile_with("goteborg", &columns, &Options { loose_weight: 0.5, ..Options::default() });
    assert_eq!(similarity(&half, "Göteborg"), 0.5);
    assert_eq!(similarity(&half, "Goteborg"), 1.0, "a direct match is not weighed");
    assert!(half.matches(&[Some("Göteborg")]), "the weight ranks rows, it does not find them");

    let plain = Query::compile_literal("goteborg", SearchType::Equals, &columns);
    assert_eq!(similarity(&plain, "GOTEBORG"), 1.0);
    assert_eq!(similarity(&plain, "Göteborg"), 0.9);
    let plain_half = Query::compile_literal_with(
        "goteborg",
        SearchType::Equals,
        &columns,
        &Options { loose_weight: 0.5, ..Options::default() },
    );
    assert_eq!(similarity(&plain_half, "Göteborg"), 0.5);

    let weighed = [Column::new("name").weight(0.5)];
    assert_eq!(similarity(&Query::compile("goteborg", &weighed), "Göteborg"), 0.9 * 0.5, "then the column's weight");
}

#[test]
fn what_a_value_must_contain_to_be_looked_at() {
    let columns = [Column::new("name"), Column::new("prio"), Column::new("hidden").named_only(true)];
    let texts = |query: &str, column: usize| {
        let query = Query::compile(query, &columns);
        query
            .required_at(column)
            .map(|texts| texts.into_iter().map(|text| String::from_utf8_lossy(text).into_owned()).collect::<Vec<_>>())
    };
    assert_eq!(texts("DHL & prio:8", 0), Some(vec!["dhl".to_string(), "prio:8".to_string()]));
    assert_eq!(texts("DHL & prio:8", 1), Some(vec!["dhl".to_string(), "8".to_string(), "prio:8".to_string()]));
    assert_eq!(texts("DHL & prio:8", 2), Some(vec![]), "a named_only column that no term names is not looked at");
    assert_eq!(texts("DHL & prio:8", 7), Some(vec!["dhl".to_string(), "prio:8".to_string()]), "a value beyond the columns");
    assert_eq!(texts("prio > 5", 1), None, "a comparison looks at every value, also a missing one");
    assert_eq!(texts("prio > 5", 0), Some(vec![]));
    assert_eq!(texts("å", 0), None, "nothing is required where every character has alternatives");
    assert_eq!(texts("", 0), Some(vec![]));

    // A value without any of the texts is searched as a missing one is.
    let query = Query::compile("DHL & prio:8 | !express", &columns);
    for row in [[Some("DHL Express"), Some("8")], [Some("UPS"), Some("18")], [Some("Bring"), Some("8")]] {
        let handed: Vec<Option<&str>> = row
            .iter()
            .enumerate()
            .map(|(column, value)| {
                let required = query.required_at(column);
                let lower = value.unwrap().to_lowercase();
                let looked_at = required.is_none_or(|texts| {
                    texts.iter().any(|text| lower.as_bytes().windows(text.len()).any(|part| part == *text))
                });
                value.filter(|_| looked_at)
            })
            .collect();
        assert_eq!(query.matches(&handed), query.matches(&row));
        assert_eq!(query.score(&handed), query.score(&row));
    }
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
fn typos() {
    let columns = [Column::new("name")];
    let rows = [[Some("Lund")], [Some("Skellefteå")]];
    let query = Query::compile("skelelf", &columns);
    assert!(!query.finds_typos() && !query.matches(&rows[1]), "one row is matched as written");
    assert_eq!(query.rank(&rows).iter().map(|ranked| ranked.row).collect::<Vec<_>>(), [1]);
    let used = query.for_rows(&rows);
    assert!(used.finds_typos() && used.with_typos().is_none());
    assert!(!query.for_rows(&[[Some("skelelf")]]).finds_typos());
    assert_eq!(used.explain(&rows[1]), [Hit { term: 0, column: 0, kind: Match::Typo(1) }]);
    assert_eq!(
        used.highlight(Some("name")).unwrap().marks("i Skellefteå"),
        [Mark { start: 2, end: 9, wildcard: false }]
    );
    let with = |typos| Query::compile_with("skelelf", &columns, &Options { typos, ..Options::default() });
    assert!(with(Typos::Off).rank(&rows).is_empty());
    assert!(with(Typos::Always).matches(&rows[1]));
}

#[test]
fn separators() {
    let columns = [Column::new("name")];
    let rows = [[Some("X-wing")], [Some("X_Wing")], [Some("Lund")]];
    let ignore = Options { separators: Separators::Ignore, ..Options::default() };
    assert_eq!(Options::default().separators, Separators::Literal);
    let literal = Query::compile("xwing", &columns);
    assert!(!literal.matches(&rows[0]) && !literal.matches(&rows[1]), "literal: the hyphen and underscore count");
    for query in ["xwing", "x wing", "x-wing", "x_wing"] {
        let query = Query::compile_with(query, &columns, &ignore);
        assert!(query.matches(&rows[0]) && query.matches(&rows[1]) && !query.matches(&rows[2]), "{query:?}");
    }
    let literal = Query::compile_literal_with("xwing", SearchType::Contains, &columns, &ignore);
    assert!(literal.matches(&rows[0]) && literal.matches(&rows[1]));
    // Typos still fall back; a value's separator the query did not write is one of them (spec section 14).
    let rows = [[Some("Star_Wars")], [Some("Lund")]];
    let typo = Query::compile_with("starwarz", &columns, &ignore);
    assert!(!typo.matches(&rows[0]));
    assert_eq!(typo.rank(&rows).iter().map(|ranked| ranked.row).collect::<Vec<_>>(), [0]);
}

#[test]
fn what_a_query_searches() {
    let query = "å & cty:oslo | !name:x";
    let terms = Query::compile(query, &[Column::new("name"), Column::new("city")]).describe();
    assert_eq!(&query[terms[1].range.clone()], "cty:oslo");
    assert!(terms[1].unknown_column && terms[1].named_columns.is_empty());
    assert_eq!((terms[2].part, terms[2].kind, &terms[2].named_columns[..]), (1, TermKind::Exclude, &[0][..]));
    assert_eq!(terms[2].columns, [0, 1]);
}

#[test]
fn alphabetical_order() {
    let mut texts = ["z", "Ö", "a10", "a9", "å", "Ä", "A", "b", "_", "10", "9", " "];
    texts.sort_by(|a, b| compare_text(a, b));
    assert_eq!(texts, [" ", "_", "9", "10", "å", "Ä", "A", "a9", "a10", "b", "Ö", "z"]);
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

#[test]
fn syntax_tips_are_in_known_groups() {
    use jnsl::search::{SYNTAX_GROUPS, SYNTAX_TIPS};
    assert!(SYNTAX_TIPS.len() >= 15);
    for tip in SYNTAX_TIPS.iter() {
        assert!(SYNTAX_GROUPS.iter().any(|group| group.id == tip.group), "{}", tip.id);
        assert!(!tip.example.is_empty() && !tip.meaning.is_empty());
    }
}
