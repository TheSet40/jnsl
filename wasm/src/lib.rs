//! The search of the `jnsl` crate behind a C ABI over linear memory, for the JavaScript wrapper `js/index.mjs`.
//!
//! The wrapper writes a call's input into memory it got from [`alloc`] and passes its address and length. Numbers
//! are little-endian; a text is its length in bytes (a `u32`) and then its bytes, a missing text the length
//! [`MISSING`] alone. A compiled query or highlight is the address of a box that the wrapper frees. A list of
//! numbers is returned as the address of a buffer that the wrapper reads and then frees with [`dealloc`].
//!
//! The wrapper is the only caller, so its input is not validated; a text or a number that ends beyond the input traps.

#![deny(unsafe_op_in_unsafe_fn)]

use std::{ptr, slice};

use jnsl::search::{compare_text, split_query, Column, Highlight, Match, Options, Query, Separators, SearchType, TermKind, Typos};

const MISSING: u32 = u32::MAX;

/// Reads a call's input.
struct Reader<'a> {
    bytes: &'a [u8],
}

impl<'a> Reader<'a> {
    /// # Safety
    /// `pointer` is the address of `length` initialized bytes that are not written to while the reader is used.
    unsafe fn new(pointer: *const u8, length: usize) -> Self {
        // SAFETY: the caller's guarantee is that of `from_raw_parts`; bytes have no alignment or validity to break.
        Reader { bytes: unsafe { slice::from_raw_parts(pointer, length) } }
    }

    fn take<const N: usize>(&mut self) -> [u8; N] {
        let (taken, rest) = self.bytes.split_first_chunk().expect("input ends within a number");
        self.bytes = rest;
        *taken
    }

    fn u32(&mut self) -> u32 {
        u32::from_le_bytes(self.take())
    }

    fn f64(&mut self) -> f64 {
        f64::from_le_bytes(self.take())
    }

    fn text(&mut self) -> Option<&'a [u8]> {
        let length = self.u32();
        if length == MISSING {
            return None;
        }
        let (text, rest) = self.bytes.split_at(length as usize);
        self.bytes = rest;
        Some(text)
    }

    /// A count and then that many texts: a row's values.
    fn texts(&mut self) -> Vec<Option<&'a [u8]>> {
        (0..self.u32()).map(|_| self.text()).collect()
    }

    /// A query, a count and then that many columns (key, header, whether it is named only, weight), the loose weight
    /// when to find typos (0 as a fallback, 1 always, 2 never) and what separators are (0 as written, 1 ignored).
    fn query_and_columns(&mut self) -> (&'a [u8], Vec<Column>, Options) {
        let query = self.text().unwrap_or_default();
        let columns = (0..self.u32())
            .map(|_| {
                let key = self.text().unwrap_or_default().to_vec();
                let name = self.text().map(<[u8]>::to_vec);
                let named_only = self.u32() != 0;
                let weight = self.f64();
                Column { key, name, named_only, weight }
            })
            .collect();
        let loose_weight = self.f64();
        let typos = match self.u32() {
            0 => Typos::Fallback,
            1 => Typos::Always,
            2 => Typos::Off,
            _ => panic!("not a way to find typos"),
        };
        let separators = match self.u32() {
            0 => Separators::Literal,
            1 => Separators::Ignore,
            _ => panic!("not a way to treat separators"),
        };
        (query, columns, Options { loose_weight, typos, separators })
    }
}

/// The address of a box that holds the value, for the wrapper to keep until it frees it.
fn handle<T>(value: T) -> *mut T {
    Box::into_raw(Box::new(value))
}

/// The address of a buffer with the numbers' count and then the numbers, for the wrapper to free with `dealloc`.
fn returned(numbers: &[usize]) -> *mut u8 {
    let mut bytes = Vec::with_capacity(4 + numbers.len() * 4);
    bytes.extend_from_slice(&(numbers.len() as u32).to_le_bytes());
    for &number in numbers {
        bytes.extend_from_slice(&(number as u32).to_le_bytes());
    }
    Box::into_raw(bytes.into_boxed_slice()).cast()
}

/// The address of `length` bytes for the wrapper to write to.
#[no_mangle]
pub extern "C" fn alloc(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
}

/// # Safety
/// `pointer` and `length` are those of a buffer that `alloc` or a function that returns a list gave out, and that
/// has not been freed.
#[no_mangle]
pub unsafe extern "C" fn dealloc(pointer: *mut u8, length: usize) {
    // SAFETY: every such buffer is a leaked `Box<[u8]>` of exactly this length, and the caller frees it once.
    drop(unsafe { Box::from_raw(ptr::slice_from_raw_parts_mut(pointer, length)) });
}

/// # Safety
/// `input` and `length` are those of an input with a query and columns.
#[no_mangle]
pub unsafe extern "C" fn query_compile(input: *const u8, length: usize) -> *mut Query {
    // SAFETY: the caller's guarantee is that of `Reader::new`; the reader is dropped before this function returns.
    let (query, columns, options) = unsafe { Reader::new(input, length) }.query_and_columns();
    handle(Query::compile_with(query, &columns, &options))
}

/// `search_type`: 0 contains, 1 equals, 2 not equals, 3 starts with, 4 ends with.
///
/// # Safety
/// `input` and `length` are those of an input with a query and columns.
#[no_mangle]
pub unsafe extern "C" fn query_compile_literal(input: *const u8, length: usize, search_type: u32) -> *mut Query {
    let search_type = match search_type {
        0 => SearchType::Contains,
        1 => SearchType::Equals,
        2 => SearchType::NotEquals,
        3 => SearchType::StartsWith,
        4 => SearchType::EndsWith,
        _ => panic!("not a search type for plain text"),
    };
    // SAFETY: the caller's guarantee is that of `Reader::new`; the reader is dropped before this function returns.
    let (query, columns, options) = unsafe { Reader::new(input, length) }.query_and_columns();
    handle(Query::compile_literal_with(query, search_type, &columns, &options))
}

/// # Safety
/// `query` is a compiled query that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn query_is_blank(query: *const Query) -> u32 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    u32::from(unsafe { &*query }.is_blank())
}

/// The query as it also finds typos (`Query::with_typos`), a query of its own; null when there is none.
///
/// # Safety
/// `query` is a compiled query that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn query_with_typos(query: *const Query) -> *mut Query {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    unsafe { &*query }.with_typos().map_or(ptr::null_mut(), handle)
}

/// The query's terms as a list: for each term its part, its start and its end (in bytes), its kind (0 filter,
/// 1 exclude, 2 mark), 1 for an unknown column, how many typos it may have, the count of the columns it searches and
/// each of them, the count of those it names and each of them.
///
/// # Safety
/// `query` is a compiled query that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn query_describe(query: *const Query) -> *mut u8 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let query = unsafe { &*query };
    let mut numbers = Vec::new();
    for term in query.describe() {
        let kind = match term.kind {
            TermKind::Filter => 0,
            TermKind::Exclude => 1,
            TermKind::Mark => 2,
        };
        numbers.extend([term.part, term.range.start, term.range.end, kind, term.unknown_column.into(), term.typos]);
        for columns in [term.columns, term.named_columns] {
            numbers.push(columns.len());
            numbers.extend(columns);
        }
    }
    returned(&numbers)
}

/// What in a row the query's terms match, as a list: for each hit its term, its column, how it matches (0 direct,
/// 1 loose, 2 with typos) and how many typos.
///
/// # Safety
/// `query` is a compiled query that has not been freed; `row` and `length` are those of an input with a row's values.
#[no_mangle]
pub unsafe extern "C" fn query_explain(query: *const Query, row: *const u8, length: usize) -> *mut u8 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let query = unsafe { &*query };
    // SAFETY: the caller's guarantee is that of `Reader::new`; the values are dropped before this function returns.
    let values = unsafe { Reader::new(row, length) }.texts();
    let hits = query.explain(&values).into_iter().flat_map(|hit| {
        let (kind, typos) = match hit.kind {
            Match::Direct => (0, 0),
            Match::Loose => (1, 0),
            Match::Typo(typos) => (2, typos),
        };
        [hit.term, hit.column, kind, typos]
    });
    returned(&hits.collect::<Vec<_>>())
}

/// What a value must contain for the query to look at it (`Query::required_at`), for each of the `columns` and
/// then for the values beyond them: a buffer of its own length after these four bytes and then, per index, a count
/// and that many texts, or `MISSING` alone when every value there is looked at. The wrapper frees it with `dealloc`.
///
/// # Safety
/// `query` is a compiled query that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn query_required(query: *const Query, columns: usize) -> *mut u8 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let query = unsafe { &*query };
    let mut bytes = vec![0; 4];
    for column in 0..=columns {
        match query.required_at(column) {
            None => bytes.extend_from_slice(&MISSING.to_le_bytes()),
            Some(texts) => {
                bytes.extend_from_slice(&(texts.len() as u32).to_le_bytes());
                for text in texts {
                    bytes.extend_from_slice(&(text.len() as u32).to_le_bytes());
                    bytes.extend_from_slice(text);
                }
            }
        }
    }
    let length = (bytes.len() - 4) as u32;
    bytes[..4].copy_from_slice(&length.to_le_bytes());
    Box::into_raw(bytes.into_boxed_slice()).cast()
}

/// # Safety
/// `query` is a compiled query that has not been freed; `row` and `length` are those of an input with a row's values.
#[no_mangle]
pub unsafe extern "C" fn query_matches(query: *const Query, row: *const u8, length: usize) -> u32 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let query = unsafe { &*query };
    // SAFETY: the caller's guarantee is that of `Reader::new`; the values are dropped before this function returns.
    let values = unsafe { Reader::new(row, length) }.texts();
    u32::from(query.matches(&values))
}

/// The index of the column that matched, with its similarity written to `similarity`; -1 when the row does not match.
///
/// # Safety
/// `query` is a compiled query that has not been freed; `row` and `length` are those of an input with a row's values;
/// `similarity` is the address of 8 writable bytes outside that input.
#[no_mangle]
pub unsafe extern "C" fn query_score(query: *const Query, row: *const u8, length: usize, similarity: *mut f64) -> i32 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let query = unsafe { &*query };
    // SAFETY: the caller's guarantee is that of `Reader::new`; the values are dropped before `similarity` is written.
    let values = unsafe { Reader::new(row, length) }.texts();
    match query.score(&values) {
        Some(score) => {
            // SAFETY: the caller guarantees 8 writable bytes; unaligned, as the wrapper's buffers have no alignment.
            unsafe { similarity.write_unaligned(score.similarity) };
            score.column as i32
        }
        None => -1,
    }
}

/// What the query marks in the text of the column at index `column` (negative: in a text of no column); null when
/// there is nothing to mark.
///
/// # Safety
/// `query` is a compiled query that has not been freed.
#[no_mangle]
pub unsafe extern "C" fn query_highlight(query: *const Query, column: i32) -> *mut Highlight {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let query = unsafe { &*query };
    query.highlight_column(usize::try_from(column).ok()).map_or(ptr::null_mut(), handle)
}

/// # Safety
/// `query` is a compiled query that has not been freed. It is freed by this call.
#[no_mangle]
pub unsafe extern "C" fn query_free(query: *mut Query) {
    // SAFETY: the address is that of a box from `handle`, which the caller gives up here.
    drop(unsafe { Box::from_raw(query) });
}

/// What the query marks as plain text; null when there is nothing to mark.
///
/// # Safety
/// `query` is the address of `length` initialized bytes.
#[no_mangle]
pub unsafe extern "C" fn highlight_literal(query: *const u8, length: usize) -> *mut Highlight {
    // SAFETY: the caller's guarantee is that of `from_raw_parts`; the slice is not kept.
    let query = unsafe { slice::from_raw_parts(query, length) };
    Highlight::literal(query).map_or(ptr::null_mut(), handle)
}

/// The marks of the text as a list: for each mark its start, its end (in bytes) and 1 for a wildcard's, else 0.
///
/// # Safety
/// `highlight` is a highlight that has not been freed; `text` is the address of `length` initialized bytes.
#[no_mangle]
pub unsafe extern "C" fn highlight_marks(highlight: *const Highlight, text: *const u8, length: usize) -> *mut u8 {
    // SAFETY: the address is that of a live box from `handle`, which nothing mutates.
    let highlight = unsafe { &*highlight };
    // SAFETY: the caller's guarantee is that of `from_raw_parts`; the slice is not kept.
    let text = unsafe { slice::from_raw_parts(text, length) };
    let marks = highlight.marks(text);
    returned(&marks.iter().flat_map(|mark| [mark.start, mark.end, usize::from(mark.wildcard)]).collect::<Vec<_>>())
}

/// # Safety
/// `highlight` is a highlight that has not been freed. It is freed by this call.
#[no_mangle]
pub unsafe extern "C" fn highlight_free(highlight: *mut Highlight) {
    // SAFETY: the address is that of a box from `handle`, which the caller gives up here.
    drop(unsafe { Box::from_raw(highlight) });
}

/// The query's "|" parts as a list: for each part its start and its end, in bytes.
///
/// # Safety
/// `query` is the address of `length` initialized bytes.
#[no_mangle]
pub unsafe extern "C" fn split_query_parts(query: *const u8, length: usize) -> *mut u8 {
    // SAFETY: the caller's guarantee is that of `from_raw_parts`; the slice is not kept.
    let query = unsafe { slice::from_raw_parts(query, length) };
    returned(&split_query(query).iter().flat_map(|part| [part.start, part.end]).collect::<Vec<_>>())
}

/// -1, 0 or 1 for a before, equal to or after b in alphabetical order.
///
/// # Safety
/// `a` is the address of `a_length` initialized bytes, `b` that of `b_length`.
#[no_mangle]
pub unsafe extern "C" fn compare_texts(a: *const u8, a_length: usize, b: *const u8, b_length: usize) -> i32 {
    // SAFETY: the caller's guarantee is that of `from_raw_parts`, for each; the slices are not kept.
    let (a, b) = unsafe { (slice::from_raw_parts(a, a_length), slice::from_raw_parts(b, b_length)) };
    compare_text(a, b) as i32
}
