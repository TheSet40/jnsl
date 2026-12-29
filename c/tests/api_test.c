/*
 * What is particular to the C API: lengths instead of NUL terminators, missing values, bytes that are not UTF-8,
 * counting with a capacity of 0, freeing, queries as long as values. What the search answers is the shared suite's
 * business (runner.c).
 */
#include <stdbool.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "jnsl/search.h"

static int checks = 0;
static int failures = 0;

static void check(bool passed, const char *what, int line) {
  checks++;
  if (!passed) {
    failures++;
    fprintf(stderr, "FAIL line %d: %s\n", line, what);
  }
}

#define CHECK(condition) check((condition), #condition, __LINE__)

/*
 * The long queries take well under a second, also with a sanitizer; they would take minutes if a match that fails
 * late were tried again from every start.
 */
#define SLOW_SECONDS 30.0

/* --- Texts: each in a block of its exact size, without a NUL after it, so a sanitizer sees a read past its end. */

typedef struct string {
  const char *bytes;
  size_t length;
} string;

static void *kept[1024];
static size_t kept_count = 0;

static string exact(const char *bytes, size_t length) {
  char *copy = malloc(length == 0 ? 1 : length);
  if (copy == NULL || kept_count == sizeof(kept) / sizeof(kept[0])) {
    fprintf(stderr, "Out of memory\n");
    exit(1);
  }
  if (length > 0) {
    memcpy(copy, bytes, length);
  }
  kept[kept_count] = copy;
  kept_count++;
  string text = { copy, length };
  return text;
}

/* A string literal as a text: its bytes (embedded NULs too) without the NUL that ends it. */
#define TEXT(literal) exact(literal, sizeof(literal) - 1)

static jnsl_search_value present(string text) {
  jnsl_search_value value = { text.bytes, text.length };
  return value;
}

static const jnsl_search_value MISSING = { NULL, 0 };

/* No text at all: a column without a header, or an empty text given as a NULL pointer. */
static const string NO_TEXT = { NULL, 0 };

static jnsl_search_column column(string key, string name, bool named_only, double weight) {
  jnsl_search_column described = { key.bytes, key.length, name.bytes, name.length, named_only, weight };
  return described;
}

static jnsl_search_query *compile(string query, const jnsl_search_column *columns, size_t column_count) {
  jnsl_search_query *compiled = jnsl_search_compile(query.bytes, query.length, columns, column_count);
  if (compiled == NULL) {
    fprintf(stderr, "Out of memory\n");
    exit(1);
  }
  return compiled;
}

/* Whether the query, without columns, finds the one value. */
static bool finds(string query, string text) {
  jnsl_search_query *compiled = compile(query, NULL, 0);
  const jnsl_search_value value = present(text);
  const bool found = jnsl_search_matches(compiled, &value, 1);
  jnsl_search_query_free(compiled);
  return found;
}

/* Whether the query, for these columns, matches the row of two values. */
static bool matches_row(string query, const jnsl_search_column *columns, size_t column_count, jnsl_search_value first, jnsl_search_value second) {
  jnsl_search_query *compiled = compile(query, columns, column_count);
  const jnsl_search_value values[] = { first, second };
  const bool matched = jnsl_search_matches(compiled, values, 2);
  jnsl_search_query_free(compiled);
  return matched;
}

static bool is_mark(jnsl_search_mark mark, size_t start, size_t end, bool wildcard) {
  return mark.start == start && mark.end == end && mark.wildcard == wildcard;
}

/* The marks of the query as plain text in the text: how many, with the first `capacity` in `marks`. */
static size_t literal_marks(string query, string text, jnsl_search_mark *marks, size_t capacity) {
  struct jnsl_search_highlight *highlight = jnsl_search_literal_highlight(query.bytes, query.length);
  const size_t count = jnsl_search_marks(highlight, text.bytes, text.length, marks, capacity);
  jnsl_search_highlight_free(highlight);
  return count;
}

/* --- The checks. */

static void test_syntax_examples(void) {
  /* spec/search.md, section 1. */
  CHECK(finds(TEXT("goteborg"), TEXT("G\xc3\xb6teborg")));
  CHECK(finds(TEXT("post nord"), TEXT("PostNord")));
  CHECK(finds(TEXT("dhl|ups"), TEXT("UPS")));
  CHECK(!finds(TEXT("dhl|ups"), TEXT("Bring")));
  CHECK(finds(TEXT("dhl*oslo"), TEXT("DHL to Oslo")));
  CHECK(finds(TEXT("dhl%oslo"), TEXT("DHL to Oslo")));
  CHECK(!finds(TEXT("dhl*oslo"), TEXT("Oslo to DHL")));
  CHECK(finds(TEXT("dhl**oslo"), TEXT("DHL to Oslo")));
  CHECK(finds(TEXT("dhl*!oslo"), TEXT("DHL Bergen")));
  CHECK(!finds(TEXT("dhl*!oslo"), TEXT("DHL Oslo")));
  CHECK(finds(TEXT("^dhl"), TEXT("DHL Express")));
  CHECK(!finds(TEXT("^dhl"), TEXT("My DHL")));
  CHECK(!finds(TEXT("-dhl"), TEXT("DHL Express")));
  CHECK(finds(TEXT("dhl$"), TEXT("My DHL")));
  CHECK(!finds(TEXT("dhl@"), TEXT("My DHL")));
  CHECK(!finds(TEXT("dhl$"), TEXT("DHL Express")));
  CHECK(finds(TEXT("^dhl$"), TEXT("dhl")));
  CHECK(!finds(TEXT("^dhl$"), TEXT("dhl 2")));
  CHECK(finds(TEXT("a\\*b"), TEXT("a*b")));
  CHECK(!finds(TEXT("a\\*b"), TEXT("axb")));

  const jnsl_search_column columns[] = {
    column(TEXT("name"), TEXT("Namn"), false, 1.0),
    column(TEXT("prio"), TEXT("Prioritet"), false, 1.0),
  };
  CHECK(matches_row(TEXT("dhl & oslo"), columns, 2, present(TEXT("DHL")), present(TEXT("Oslo"))));
  CHECK(matches_row(TEXT("dhl && oslo"), columns, 2, present(TEXT("DHL")), present(TEXT("Oslo"))));
  CHECK(!matches_row(TEXT("dhl & oslo"), columns, 2, present(TEXT("DHL")), present(TEXT("Bergen"))));
  CHECK(matches_row(TEXT("!oslo"), columns, 2, present(TEXT("DHL")), present(TEXT("Bergen"))));
  CHECK(!matches_row(TEXT("!oslo"), columns, 2, present(TEXT("DHL")), present(TEXT("Oslo"))));
  CHECK(!matches_row(TEXT("*!oslo"), columns, 2, present(TEXT("DHL")), present(TEXT("Oslo"))));
  CHECK(matches_row(TEXT("prio:8"), columns, 2, present(TEXT("DHL")), present(TEXT("8"))));
  CHECK(matches_row(TEXT("prioritet:8"), columns, 2, present(TEXT("DHL")), present(TEXT("8"))));
  CHECK(matches_row(TEXT("pri:8"), columns, 2, present(TEXT("DHL")), present(TEXT("8"))));
  CHECK(!matches_row(TEXT("prio:8"), columns, 2, present(TEXT("8")), present(TEXT("1"))));
  CHECK(matches_row(TEXT("prio:8"), columns, 2, present(TEXT("see prio:8")), present(TEXT("1"))));
  CHECK(!matches_row(TEXT("\\prio:8"), columns, 2, present(TEXT("see prio:8")), present(TEXT("1"))));
  CHECK(matches_row(TEXT("prio:!8"), columns, 2, present(TEXT("DHL")), present(TEXT("7"))));
  CHECK(!matches_row(TEXT("prio:!8"), columns, 2, present(TEXT("DHL")), present(TEXT("8"))));

  const jnsl_search_column compared[] = {
    column(TEXT("name"), TEXT("Namn"), false, 1.0),
    column(TEXT("t"), TEXT("Tid"), false, 1.0),
  };
  CHECK(matches_row(TEXT("t < 2026-12-05"), compared, 2, present(TEXT("DHL")), present(TEXT("2026-12-04 23:59"))));
  CHECK(!matches_row(TEXT("t < 2026-12-05"), compared, 2, present(TEXT("DHL")), present(TEXT("2026-12-05 10:00"))));
  CHECK(matches_row(TEXT("t: <= 5"), compared, 2, present(TEXT("DHL")), present(TEXT("5"))));
  CHECK(!matches_row(TEXT("t: <= 5"), compared, 2, present(TEXT("DHL")), present(TEXT("5.1"))));
  CHECK(matches_row(TEXT("t>1.8"), compared, 2, present(TEXT("DHL")), present(TEXT("1.8.7"))));
  CHECK(!matches_row(TEXT("t>1.8"), compared, 2, present(TEXT("DHL")), present(TEXT("1.8"))));
  CHECK(matches_row(TEXT("t=>1.8"), compared, 2, present(TEXT("DHL")), present(TEXT("1.8"))));
}

static void test_lengths(void) {
  /* Only `length` bytes are the text, whatever follows them. */
  const char buffer[] = "dhlups";
  jnsl_search_query *query = jnsl_search_compile(buffer, 3, NULL, 0);
  const jnsl_search_value dhl = { buffer, 3 };
  const jnsl_search_value ups = { buffer + 3, 3 };
  const jnsl_search_value both = { buffer, 6 };
  CHECK(query != NULL);
  CHECK(jnsl_search_matches(query, &dhl, 1));
  CHECK(!jnsl_search_matches(query, &ups, 1));
  CHECK(jnsl_search_matches(query, &both, 1));
  jnsl_search_query_free(query);

  jnsl_search_query *exactly = jnsl_search_compile_literal(buffer, 3, NULL, 0, JNSL_SEARCH_EQUALS);
  CHECK(exactly != NULL);
  CHECK(jnsl_search_matches(exactly, &dhl, 1));
  CHECK(!jnsl_search_matches(exactly, &both, 1));
  jnsl_search_query_free(exactly);

  /* A NUL is a character like any other. */
  CHECK(finds(TEXT("a\0b"), TEXT("xa\0by")));
  CHECK(!finds(TEXT("a\0b"), TEXT("xaby")));
  CHECK(!finds(TEXT("a\0b"), TEXT("xa")));
  CHECK(finds(TEXT("y"), TEXT("xa\0by")));
  jnsl_search_mark marks[2];
  CHECK(literal_marks(TEXT("a\0b"), TEXT("xa\0by"), marks, 2) == 1);
  CHECK(is_mark(marks[0], 1, 4, false));
  CHECK(jnsl_search_compare_text("a\0b", 3, "a\0c", 3) == -1);
  CHECK(jnsl_search_compare_text("a\0b", 3, "a\0b", 3) == 0);

  /* An empty text may be a NULL pointer, except a value's, where NULL is a missing value. */
  CHECK(jnsl_search_compare_text(NULL, 0, NULL, 0) == 0);
  CHECK(jnsl_search_compare_text(NULL, 0, "a", 1) == -1);
  CHECK(jnsl_search_split_query(NULL, 0, NULL, 0) == 0);
  CHECK(jnsl_search_literal_highlight(NULL, 0) == NULL);
  CHECK(literal_marks(TEXT("dhl"), NO_TEXT, NULL, 0) == 0);
  CHECK(literal_marks(TEXT("dhl"), TEXT(""), NULL, 0) == 0);
}

static void test_missing_values(void) {
  const jnsl_search_column columns[] = {
    column(TEXT("name"), TEXT("Namn"), false, 1.0),
    column(TEXT("t"), TEXT("Tid"), false, 1.0),
  };
  const jnsl_search_value empty = present(TEXT(""));
  const jnsl_search_value missing_with_length = { NULL, 5 };

  /* A missing value has no text to find; an empty one has: "*" finds any text. */
  CHECK(!matches_row(TEXT("dhl"), columns, 2, MISSING, MISSING));
  CHECK(matches_row(TEXT("!dhl"), columns, 2, MISSING, MISSING));
  CHECK(!matches_row(TEXT("*"), columns, 2, MISSING, MISSING));
  CHECK(matches_row(TEXT("*"), columns, 2, MISSING, empty));
  CHECK(!matches_row(TEXT("*"), columns, 2, missing_with_length, missing_with_length));

  /* Only a comparison matches a missing value, as an empty one: before everything. */
  CHECK(matches_row(TEXT("t < 5"), columns, 2, present(TEXT("DHL")), MISSING));
  CHECK(matches_row(TEXT("t < 5"), columns, 2, present(TEXT("DHL")), empty));
  CHECK(!matches_row(TEXT("t > 5"), columns, 2, present(TEXT("DHL")), MISSING));

  /* A row is read with its columns: one with fewer values than there are columns has missing values for the rest. */
  jnsl_search_query *query = compile(TEXT("t < 5"), columns, 2);
  const jnsl_search_value values[] = { present(TEXT("DHL")), present(TEXT("9")), present(TEXT("1")) };
  size_t matched_column = 99;
  double similarity = -1.0;
  CHECK(jnsl_search_matches(query, values, 1));
  CHECK(jnsl_search_matches(query, NULL, 0));
  CHECK(jnsl_search_score(query, values, 1, &matched_column, &similarity));
  CHECK(matched_column == 1 && similarity == 1.0);
  CHECK(!jnsl_search_matches(query, values, 3));
  CHECK(!jnsl_search_score(query, values, 3, &matched_column, &similarity));
  jnsl_search_query_free(query);

  /* A value beyond the columns is searched, but does not rank. */
  jnsl_search_query *anywhere = compile(TEXT("1"), columns, 2);
  CHECK(jnsl_search_matches(anywhere, values, 3));
  CHECK(!jnsl_search_score(anywhere, values, 3, &matched_column, &similarity));
  jnsl_search_query_free(anywhere);

  /* An excluded term looks at every value, also for ranking: a row that has a score also matches. */
  jnsl_search_query *excluding = compile(TEXT("!1"), columns, 2);
  CHECK(jnsl_search_matches(excluding, values, 2));
  CHECK(jnsl_search_score(excluding, values, 2, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 1.0);
  CHECK(!jnsl_search_matches(excluding, values, 3));
  CHECK(!jnsl_search_score(excluding, values, 3, &matched_column, &similarity));
  jnsl_search_query_free(excluding);
}

/* "0,1,2,3," and so on, `length` bytes of it: text that does not repeat. `first` and `last` replace its ends. */
static string counting(size_t length, char first, char last) {
  char *text = malloc(length + 32);
  if (text == NULL) {
    fprintf(stderr, "Out of memory\n");
    exit(1);
  }
  size_t written = 0;
  for (unsigned number = 0; written < length; number++) {
    written += (size_t)sprintf(text + written, "%u,", number);
  }
  text[0] = first;
  text[length - 1] = last;
  const string counted = exact(text, length);
  free(text);
  return counted;
}

static string joined(string first, string second) {
  char *text = malloc(first.length + second.length);
  if (text == NULL) {
    fprintf(stderr, "Out of memory\n");
    exit(1);
  }
  memcpy(text, first.bytes, first.length);
  memcpy(text + first.length, second.bytes, second.length);
  const string both = exact(text, first.length + second.length);
  free(text);
  return both;
}

static void test_long_queries(void) {
  /* The matcher does not recurse and takes no more steps than there is text: a query may be as long as a value. */
  const size_t length = 200000;
  const clock_t started = clock();
  const string text = counting(length, '0', '9');
  const jnsl_search_value same = present(text);
  const jnsl_search_value other_end = present(counting(length, '0', 'x'));
  const jnsl_search_value other_start = present(counting(length, 'x', '9'));
  jnsl_search_mark marks[2];
  size_t matched_column = 99;
  double similarity = -1.0;

  const jnsl_search_column columns[] = { column(TEXT("text"), NO_TEXT, false, 1.0) };
  jnsl_search_query *query = compile(text, columns, 1);
  CHECK(jnsl_search_matches(query, &same, 1));
  CHECK(!jnsl_search_matches(query, &other_end, 1));
  CHECK(!jnsl_search_matches(query, &other_start, 1));
  CHECK(jnsl_search_score(query, &same, 1, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 1.0);
  struct jnsl_search_highlight *highlight = jnsl_search_highlight(query, NULL, 0);
  jnsl_search_query_free(query);
  CHECK(jnsl_search_marks(highlight, same.text, same.length, marks, 2) == 1);
  CHECK(is_mark(marks[0], 0, length, false));
  CHECK(jnsl_search_marks(highlight, other_end.text, other_end.length, marks, 2) == 0);
  jnsl_search_highlight_free(highlight);

  /* The same for the text of an exclusion, which is looked for at every position after the "a". */
  const jnsl_search_value followed = present(joined(TEXT("a"), text));
  const jnsl_search_value not_followed = present(joined(TEXT("a"), counting(length, '0', 'x')));
  jnsl_search_query *excluding = compile(joined(TEXT("a*!"), text), NULL, 0);
  CHECK(!jnsl_search_matches(excluding, &followed, 1));
  CHECK(jnsl_search_matches(excluding, &not_followed, 1));
  jnsl_search_query_free(excluding);

  /* And as plain text. */
  jnsl_search_query *plain = jnsl_search_compile_literal(text.bytes, text.length, NULL, 0, JNSL_SEARCH_EQUALS);
  CHECK(plain != NULL);
  CHECK(jnsl_search_matches(plain, &same, 1));
  CHECK(!jnsl_search_matches(plain, &other_end, 1));
  jnsl_search_query_free(plain);
  CHECK(literal_marks(text, text, marks, 2) == 1);

  const double seconds = (double)(clock() - started) / CLOCKS_PER_SEC;
  if (seconds >= SLOW_SECONDS) {
    fprintf(stderr, "The long queries took %.1f s\n", seconds);
  }
  CHECK(seconds < SLOW_SECONDS);
}

static void test_invalid_utf8(void) {
  jnsl_search_mark marks[4];

  /* Every byte that is not part of a well-formed sequence is one U+FFFD; positions stay byte offsets. */
  CHECK(literal_marks(TEXT("dhl"), TEXT("\xff" "DHL\xc3"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 1, 4, false));
  CHECK(literal_marks(TEXT("\xef\xbf\xbd" "d"), TEXT("\xff" "DHL\xc3"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 0, 2, false));
  CHECK(literal_marks(TEXT("\xff" "d"), TEXT("\xff" "DHL\xc3"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 0, 2, false));
  CHECK(literal_marks(TEXT("l\xef\xbf\xbd"), TEXT("\xff" "DHL\xc3"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 3, 5, false));

  /* A truncated sequence, an overlong form, a surrogate and a code point above U+10FFFF: one unit per byte. */
  CHECK(literal_marks(TEXT("\xef\xbf\xbd\xef\xbf\xbd"), TEXT("a\xe2\x82"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 1, 3, false));
  CHECK(literal_marks(TEXT("\xef\xbf\xbd\xef\xbf\xbd"), TEXT("\xc0\xaf"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 0, 2, false));
  CHECK(literal_marks(TEXT("\xef\xbf\xbd\xef\xbf\xbd\xef\xbf\xbd"), TEXT("\xed\xa0\x80"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 0, 3, false));
  CHECK(literal_marks(TEXT("\xef\xbf\xbd\xef\xbf\xbd"), TEXT("\xf4\x90\x80\x80"), marks, 4) == 2);
  CHECK(is_mark(marks[0], 0, 2, false) && is_mark(marks[1], 2, 4, false));
  CHECK(literal_marks(TEXT("\xef\xbf\xbd\xef\xbf\xbd"), TEXT("\xf0\x9f\x9a"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 0, 2, false));

  /* Well-formed sequences are one unit each, whatever their length; a letter and its combining mark are one too. */
  jnsl_search_query *query = compile(TEXT("a*b"), NULL, 0);
  struct jnsl_search_highlight *highlight = jnsl_search_highlight(query, NULL, 0);
  jnsl_search_query_free(query);
  const string truck = TEXT("a\xf0\x9f\x9a\x9a" "b");
  CHECK(jnsl_search_marks(highlight, truck.bytes, truck.length, marks, 4) == 3);
  CHECK(is_mark(marks[0], 0, 1, false) && is_mark(marks[1], 1, 5, true) && is_mark(marks[2], 5, 6, false));
  jnsl_search_highlight_free(highlight);
  CHECK(literal_marks(TEXT("goteborg"), TEXT("Go\xcc\x88teborg"), marks, 4) == 1);
  CHECK(is_mark(marks[0], 0, 10, false));

  /* The parts of a query keep their bytes. */
  jnsl_search_range parts[2];
  const string split = TEXT(" \xff\xc3\xa5 | b\xe2 ");
  CHECK(jnsl_search_split_query(split.bytes, split.length, parts, 2) == 2);
  CHECK(parts[0].start == 1 && parts[0].end == 4 && parts[1].start == 7 && parts[1].end == 9);
}

static void test_marks(void) {
  const jnsl_search_column columns[] = {
    column(TEXT("name"), TEXT("Namn"), false, 1.0),
    column(TEXT("prio"), TEXT("Prioritet"), false, 1.0),
    column(TEXT("hidden"), NO_TEXT, true, 1.0),
  };
  const string route = TEXT("DHL to Oslo");
  jnsl_search_query *query = compile(TEXT("dhl*oslo"), columns, 3);
  struct jnsl_search_highlight *highlight = jnsl_search_highlight(query, NULL, 0);
  /* The highlight does not need the query. */
  jnsl_search_query_free(query);
  CHECK(highlight != NULL);

  /* A capacity of 0 counts; a smaller capacity than the count fills what there is room for. */
  CHECK(jnsl_search_marks(highlight, route.bytes, route.length, NULL, 0) == 3);
  jnsl_search_mark marks[4] = { { 77, 77, true }, { 77, 77, true }, { 77, 77, true }, { 77, 77, true } };
  CHECK(jnsl_search_marks(highlight, route.bytes, route.length, marks, 2) == 3);
  CHECK(is_mark(marks[0], 0, 3, false) && is_mark(marks[1], 3, 7, true) && is_mark(marks[2], 77, 77, true));
  CHECK(jnsl_search_marks(highlight, route.bytes, route.length, marks, 4) == 3);
  CHECK(is_mark(marks[2], 7, 11, false) && is_mark(marks[3], 77, 77, true));
  CHECK(jnsl_search_marks(highlight, "Bring", 5, marks, 4) == 0);
  jnsl_search_highlight_free(highlight);

  /* A NULL highlight is what there is when nothing is to be marked. */
  CHECK(jnsl_search_marks(NULL, route.bytes, route.length, marks, 4) == 0);
  jnsl_search_query *excluding = compile(TEXT("!dhl | d"), columns, 3);
  CHECK(jnsl_search_highlight(excluding, NULL, 0) == NULL);
  CHECK(jnsl_search_highlight(excluding, "name", 4) == NULL);
  jnsl_search_query_free(excluding);
  CHECK(jnsl_search_literal_highlight("d | |", 5) == NULL);

  /* A column term marks in its column; the term as text marks in the columns that are not named-only. */
  jnsl_search_query *by_column = compile(TEXT("prio:8"), columns, 3);
  struct jnsl_search_highlight *in_prio = jnsl_search_highlight(by_column, "prio", 4);
  struct jnsl_search_highlight *in_name = jnsl_search_highlight(by_column, "name", 4);
  struct jnsl_search_highlight *in_hidden = jnsl_search_highlight(by_column, "hidden", 6);
  struct jnsl_search_highlight *in_unknown = jnsl_search_highlight(by_column, "prio\0", 5);
  CHECK(jnsl_search_marks(in_prio, "8", 1, marks, 4) == 1 && is_mark(marks[0], 0, 1, false));
  CHECK(jnsl_search_marks(in_name, "8", 1, marks, 4) == 0);
  CHECK(jnsl_search_marks(in_name, "a prio:8", 8, marks, 4) == 1 && is_mark(marks[0], 2, 8, false));
  CHECK(in_hidden == NULL);
  CHECK(jnsl_search_marks(in_unknown, "8", 1, marks, 4) == 0);
  CHECK(jnsl_search_marks(in_unknown, "a prio:8", 8, marks, 4) == 1);
  jnsl_search_highlight_free(in_prio);
  jnsl_search_highlight_free(in_name);
  jnsl_search_highlight_free(in_hidden);
  jnsl_search_highlight_free(in_unknown);
  jnsl_search_query_free(by_column);

  /* A comparison that holds marks the value, without the whitespace around it. */
  jnsl_search_query *comparing = compile(TEXT("prio < 5"), columns, 3);
  struct jnsl_search_highlight *compared = jnsl_search_highlight(comparing, "prio", 4);
  jnsl_search_query_free(comparing);
  CHECK(jnsl_search_marks(compared, " 3 ", 3, marks, 4) == 1 && is_mark(marks[0], 1, 2, false));
  CHECK(jnsl_search_marks(compared, "7", 1, marks, 4) == 0);
  CHECK(jnsl_search_marks(compared, " ", 1, marks, 4) == 0);
  jnsl_search_highlight_free(compared);

  /* Plain text: every character is itself. */
  CHECK(literal_marks(TEXT("a*b"), TEXT("xa*b a b"), marks, 4) == 1 && is_mark(marks[0], 1, 4, false));
}

/* jnsl_search_rank: the best first, rows of equal similarity in their order, rows that do not match left out. */
static void test_rank(void) {
  const jnsl_search_column columns[] = { column(TEXT("name"), NO_TEXT, false, 1.0) };
  const jnsl_search_value rows[] = { present(TEXT("Oslo terminal")), present(TEXT("Oslo")), present(TEXT("Bergen")), present(TEXT("Oslo")) };
  jnsl_search_ranked ranked[4];
  jnsl_search_query *oslo = compile(TEXT("oslo"), columns, 1);
  CHECK(jnsl_search_rank(oslo, rows, 4, 1, ranked) == 3);
  CHECK(ranked[0].row == 1 && ranked[1].row == 3 && ranked[2].row == 0);
  CHECK(ranked[0].column == 0 && ranked[0].similarity == 1.0 && ranked[2].similarity < 1.0);
  CHECK(jnsl_search_rank(oslo, NULL, 0, 1, ranked) == 0);
  jnsl_search_query_free(oslo);
  jnsl_search_query *blank = compile(TEXT(""), columns, 1);
  CHECK(jnsl_search_rank(blank, rows, 4, 1, ranked) == 0);
  jnsl_search_query_free(blank);
}

static void test_ranking(void) {
  const jnsl_search_column columns[] = {
    column(TEXT("name"), TEXT("Namn"), false, 1.0),
    column(TEXT("city"), TEXT("Ort"), false, 0.5),
    column(TEXT("hidden"), NO_TEXT, true, 1.0),
  };
  const jnsl_search_value values[] = { present(TEXT("DHL Express")), present(TEXT("Oslo")), present(TEXT("secret")) };
  size_t matched_column = 99;
  double similarity = -1.0;

  jnsl_search_query *oslo = compile(TEXT("oslo"), columns, 3);
  CHECK(jnsl_search_score(oslo, values, 3, &matched_column, &similarity));
  CHECK(matched_column == 1 && similarity == 0.5);
  jnsl_search_query_free(oslo);

  jnsl_search_query *dhl = compile(TEXT("dhl"), columns, 3);
  CHECK(jnsl_search_score(dhl, values, 3, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 0.9 + (3.0 / 11.0) * 0.1);
  jnsl_search_query_free(dhl);

  jnsl_search_query *starting = compile(TEXT("^dhl"), columns, 3);
  CHECK(jnsl_search_score(starting, values, 3, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 0.95 + (3.0 / 11.0) * 0.05);
  jnsl_search_query_free(starting);

  /* Nothing is written for a row without a score. */
  jnsl_search_query *bring = compile(TEXT("bring"), columns, 3);
  matched_column = 99;
  similarity = -1.0;
  CHECK(!jnsl_search_score(bring, values, 3, &matched_column, &similarity));
  CHECK(matched_column == 99 && similarity == -1.0);
  jnsl_search_query_free(bring);

  jnsl_search_query *excluding = compile(TEXT("!bring"), columns, 3);
  CHECK(jnsl_search_score(excluding, values, 3, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 1.0);
  jnsl_search_query_free(excluding);

  /* A named-only column is searched only by a term that names it. */
  jnsl_search_query *secret = compile(TEXT("secret"), columns, 3);
  CHECK(!jnsl_search_matches(secret, values, 3));
  jnsl_search_query_free(secret);
  jnsl_search_query *named = compile(TEXT("hidden:secret"), columns, 3);
  CHECK(jnsl_search_matches(named, values, 3));
  CHECK(jnsl_search_score(named, values, 3, &matched_column, &similarity));
  CHECK(matched_column == 2 && similarity == 1.0);
  jnsl_search_query_free(named);
}

/* The similarity of the one value for the query, compiled with these options (NULL: the defaults); -1 without a score. */
static double similarity_of(string query, string text, const jnsl_search_options *options) {
  const jnsl_search_column columns[] = { column(TEXT("name"), NO_TEXT, false, 1.0) };
  jnsl_search_query *compiled = jnsl_search_compile_with_options(query.bytes, query.length, columns, 1, options);
  if (compiled == NULL) {
    fprintf(stderr, "Out of memory\n");
    exit(1);
  }
  const jnsl_search_value value = present(text);
  size_t matched_column = 99;
  double similarity = -1.0;
  const bool scored = jnsl_search_score(compiled, &value, 1, &matched_column, &similarity);
  jnsl_search_query_free(compiled);
  return scored ? similarity : -1.0;
}

static void test_direct_matches(void) {
  const jnsl_search_options defaults = JNSL_SEARCH_DEFAULT_OPTIONS;
  const jnsl_search_options as_direct = { 1.0, JNSL_SEARCH_TYPOS_FALLBACK };
  const jnsl_search_options half = { 0.5, JNSL_SEARCH_TYPOS_FALLBACK };
  CHECK(defaults.loose_weight == 0.9 && JNSL_SEARCH_LOOSE_WEIGHT == 0.9);

  /* A match of exactly what was written, whatever its case, ranks in full; one found through an accent or spacing less. */
  CHECK(similarity_of(TEXT("goteborg"), TEXT("Goteborg"), NULL) == 1.0);
  CHECK(similarity_of(TEXT("g\xc3\xb6teborg"), TEXT("G\xc3\x96TEBORG"), NULL) == 1.0);
  CHECK(similarity_of(TEXT("goteborg"), TEXT("G\xc3\xb6teborg"), NULL) == (0.9 + 1.0 * 0.1) * 0.9);
  CHECK(similarity_of(TEXT("post nord"), TEXT("PostNord"), NULL) == (0.9 + 1.0 * 0.1) * 0.9);
  CHECK(similarity_of(TEXT("goteborg"), TEXT("Goteborg"), NULL) > similarity_of(TEXT("goteborg"), TEXT("G\xc3\xb6teborg"), NULL));
  CHECK(similarity_of(TEXT("^gote"), TEXT("Goteborg"), NULL) == 0.95 + (4.0 / 8.0) * 0.05);
  CHECK(similarity_of(TEXT("^gote"), TEXT("G\xc3\xb6teborg"), NULL) == (0.95 + (4.0 / 8.0) * 0.05) * 0.9);
  CHECK(similarity_of(TEXT("g*borg"), TEXT("G\xc3\xb6teborg"), NULL) == 0.5 + (5.0 / 8.0) * 0.5);

  /* The loose weight is an option of compiling; NULL options and the default options are the same. */
  CHECK(similarity_of(TEXT("goteborg"), TEXT("G\xc3\xb6teborg"), &defaults) == (0.9 + 1.0 * 0.1) * 0.9);
  CHECK(similarity_of(TEXT("goteborg"), TEXT("G\xc3\xb6teborg"), &as_direct) == 0.9 + 1.0 * 0.1);
  CHECK(similarity_of(TEXT("goteborg"), TEXT("G\xc3\xb6teborg"), &half) == (0.9 + 1.0 * 0.1) * 0.5);
  CHECK(similarity_of(TEXT("goteborg"), TEXT("Goteborg"), &half) == 1.0);

  /* It does not change which rows are found, and plain text has it too. */
  CHECK(finds(TEXT("goteborg"), TEXT("G\xc3\xb6teborg")));
  const jnsl_search_column columns[] = { column(TEXT("name"), NO_TEXT, false, 1.0) };
  const jnsl_search_value accented = present(TEXT("G\xc3\xb6teborg"));
  size_t matched_column = 99;
  double similarity = -1.0;
  jnsl_search_query *plain = jnsl_search_compile_literal_with_options("goteborg", 8, columns, 1, JNSL_SEARCH_EQUALS, &half);
  CHECK(plain != NULL);
  CHECK(jnsl_search_score(plain, &accented, 1, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 0.5);
  jnsl_search_query_free(plain);
  jnsl_search_query *plain_default = jnsl_search_compile_literal("goteborg", 8, columns, 1, JNSL_SEARCH_EQUALS);
  CHECK(jnsl_search_score(plain_default, &accented, 1, &matched_column, &similarity));
  CHECK(similarity == 0.9);
  jnsl_search_query_free(plain_default);
}

static void test_empty_queries_and_columns(void) {
  const jnsl_search_value value = present(TEXT("DHL"));
  const jnsl_search_column columns[] = { column(TEXT("name"), NO_TEXT, false, 1.0) };
  size_t matched_column = 99;
  double similarity = -1.0;

  /* An empty or blank query matches every row, also one without values, and scores none. */
  jnsl_search_query *empty = jnsl_search_compile(NULL, 0, NULL, 0);
  CHECK(empty != NULL);
  CHECK(jnsl_search_matches(empty, &value, 1));
  CHECK(jnsl_search_matches(empty, &MISSING, 1));
  CHECK(jnsl_search_matches(empty, NULL, 0));
  CHECK(!jnsl_search_score(empty, &value, 1, &matched_column, &similarity));
  CHECK(jnsl_search_highlight(empty, NULL, 0) == NULL);
  jnsl_search_query_free(empty);

  jnsl_search_query *blank = compile(TEXT("  | "), columns, 1);
  CHECK(jnsl_search_matches(blank, &value, 1));
  CHECK(!jnsl_search_score(blank, &value, 1, &matched_column, &similarity));
  jnsl_search_query_free(blank);

  jnsl_search_query *empty_literal = jnsl_search_compile_literal(NULL, 0, columns, 1, JNSL_SEARCH_NOT_EQUALS);
  CHECK(empty_literal != NULL);
  CHECK(jnsl_search_matches(empty_literal, &value, 1));
  jnsl_search_query_free(empty_literal);

  /* A query without terms that is not blank scores every row, when there is a column to score. */
  jnsl_search_query *asks_nothing = compile(TEXT("^"), columns, 1);
  CHECK(jnsl_search_matches(asks_nothing, &value, 1));
  CHECK(jnsl_search_score(asks_nothing, &value, 1, &matched_column, &similarity));
  CHECK(matched_column == 0 && similarity == 1.0);
  jnsl_search_query_free(asks_nothing);

  /* Without columns a query still matches, column terms are text, and nothing is ranked. */
  jnsl_search_query *without_columns = compile(TEXT("dhl"), NULL, 0);
  CHECK(jnsl_search_matches(without_columns, &value, 1));
  CHECK(!jnsl_search_matches(without_columns, NULL, 0));
  CHECK(!jnsl_search_score(without_columns, &value, 1, &matched_column, &similarity));
  struct jnsl_search_highlight *highlight = jnsl_search_highlight(without_columns, "name", 4);
  CHECK(jnsl_search_marks(highlight, value.text, value.length, NULL, 0) == 1);
  jnsl_search_highlight_free(highlight);
  jnsl_search_query_free(without_columns);

  jnsl_search_query *nothing_without_columns = compile(TEXT("^"), NULL, 0);
  CHECK(!jnsl_search_score(nothing_without_columns, &value, 1, &matched_column, &similarity));
  jnsl_search_query_free(nothing_without_columns);
  CHECK(finds(TEXT("name:dhl"), TEXT("name:DHL")));
  CHECK(!finds(TEXT("name:dhl"), TEXT("DHL")));
  CHECK(!finds(TEXT("name < x"), TEXT("DHL")));

  /* Freeing nothing is allowed. */
  jnsl_search_query_free(NULL);
  jnsl_search_highlight_free(NULL);
}

static void test_literal_types(void) {
  const jnsl_search_value dhl = present(TEXT("DHL"));
  const jnsl_search_value express = present(TEXT("DHL Express"));
  const jnsl_search_value starred = present(TEXT("xa*b"));
  const struct {
    jnsl_search_type type;
    bool finds_dhl;
    bool finds_express;
  } expected[] = {
    { JNSL_SEARCH_CONTAINS, true, true },
    { JNSL_SEARCH_EQUALS, true, false },
    { JNSL_SEARCH_NOT_EQUALS, false, true },
    { JNSL_SEARCH_STARTS_WITH, true, true },
    { JNSL_SEARCH_ENDS_WITH, true, false },
  };
  for (size_t index = 0; index < sizeof(expected) / sizeof(expected[0]); index++) {
    jnsl_search_query *query = jnsl_search_compile_literal("dhl", 3, NULL, 0, expected[index].type);
    CHECK(query != NULL);
    CHECK(jnsl_search_matches(query, &dhl, 1) == expected[index].finds_dhl);
    CHECK(jnsl_search_matches(query, &express, 1) == expected[index].finds_express);
    jnsl_search_query_free(query);
  }
  jnsl_search_query *plain = jnsl_search_compile_literal("a*b|^dhl", 8, NULL, 0, JNSL_SEARCH_CONTAINS);
  CHECK(jnsl_search_matches(plain, &starred, 1));
  CHECK(!jnsl_search_matches(plain, &dhl, 1));
  jnsl_search_query_free(plain);
  /* A type that is none of the five is refused. */
  CHECK(jnsl_search_compile_literal("dhl", 3, NULL, 0, (jnsl_search_type)5) == NULL);
  CHECK(jnsl_search_compile_literal("dhl", 3, NULL, 0, (jnsl_search_type)-1) == NULL);
}

static void test_typos(void) {
  static const jnsl_search_column columns[] = { { "name", 4, NULL, 0, false, 1.0 }, { "city", 4, NULL, 0, false, 1.0 } };
  static const jnsl_search_value values[] = { { "Lund", 4 }, { NULL, 0 }, { "i Skellefte\xc3\xa5", 13 }, { "x", 1 } };
  jnsl_search_query *query = jnsl_search_compile("skelelf", 7, columns, 2);
  const jnsl_search_query *tolerant = jnsl_search_with_typos(query);
  CHECK(tolerant != NULL && jnsl_search_with_typos(tolerant) == NULL);
  CHECK(!jnsl_search_finds_typos(query) && jnsl_search_finds_typos(tolerant));
  CHECK(!jnsl_search_matches(query, values + 2, 2) && jnsl_search_matches(tolerant, values + 2, 2));
  CHECK(jnsl_search_for_rows(query, values, 2, 2) == tolerant);
  jnsl_search_ranked ranked[2];
  CHECK(jnsl_search_rank(query, values, 2, 2, ranked) == 1 && ranked[0].row == 1 && ranked[0].column == 0);
  jnsl_search_hit hits[2] = { { 77, 77, JNSL_SEARCH_DIRECT, 77 }, { 77, 77, JNSL_SEARCH_DIRECT, 77 } };
  CHECK(jnsl_search_explain(tolerant, values + 2, 2, NULL, 0) == 1);
  CHECK(jnsl_search_explain(tolerant, values + 2, 2, hits, 2) == 1 && hits[0].term == 0 && hits[0].column == 0 && hits[0].match == JNSL_SEARCH_TYPO && hits[0].typos == 1 && hits[1].term == 77);
  struct jnsl_search_highlight *highlight = jnsl_search_highlight(tolerant, "name", 4);
  jnsl_search_query_free(query);
  jnsl_search_mark mark = { 77, 77, true };
  CHECK(jnsl_search_marks(highlight, values[2].text, values[2].length, NULL, 0) == 1);
  CHECK(jnsl_search_marks(highlight, values[2].text, values[2].length, &mark, 1) == 1 && mark.start == 2 && mark.end == 9 && !mark.wildcard);
  jnsl_search_highlight_free(highlight);

  jnsl_search_options options = JNSL_SEARCH_DEFAULT_OPTIONS;
  options.typos = JNSL_SEARCH_TYPOS_OFF;
  query = jnsl_search_compile_with_options("skelelf", 7, columns, 2, &options);
  CHECK(jnsl_search_with_typos(query) == NULL && jnsl_search_rank(query, values, 2, 2, ranked) == 0);
  jnsl_search_query_free(query);
  options.typos = JNSL_SEARCH_TYPOS_ALWAYS;
  query = jnsl_search_compile_with_options("skelelf", 7, columns, 2, &options);
  CHECK(jnsl_search_with_typos(query) == NULL && jnsl_search_matches(query, values + 2, 2));
  jnsl_search_query_free(query);
  options.typos = (jnsl_search_typos)3;
  CHECK(jnsl_search_compile_with_options("skelelf", 7, columns, 2, &options) == NULL);
}

static void test_separators(void) {
  static const jnsl_search_value wing[] = { { "X-wing", 6 }, { "X_Wing", 6 }, { "xwing", 5 } };
  jnsl_search_options options = JNSL_SEARCH_DEFAULT_OPTIONS;
  CHECK(options.separators == JNSL_SEARCH_SEPARATORS_LITERAL);
  jnsl_search_query *query = jnsl_search_compile("xwing", 5, NULL, 0);
  CHECK(!jnsl_search_matches(query, wing, 1) && !jnsl_search_matches(query, wing + 1, 1) && jnsl_search_matches(query, wing + 2, 1));
  jnsl_search_query_free(query);
  options.separators = JNSL_SEARCH_SEPARATORS_IGNORE;
  query = jnsl_search_compile_with_options("xwing", 5, NULL, 0, &options);
  CHECK(jnsl_search_matches(query, wing, 1) && jnsl_search_matches(query, wing + 1, 1) && jnsl_search_matches(query, wing + 2, 1));
  jnsl_search_query_free(query);
  query = jnsl_search_compile_literal_with_options("x wing", 6, NULL, 0, JNSL_SEARCH_CONTAINS, &options);
  CHECK(jnsl_search_matches(query, wing, 1) && jnsl_search_matches(query, wing + 1, 1) && jnsl_search_matches(query, wing + 2, 1));
  jnsl_search_query_free(query);
  /* The query that also finds typos keeps the option. */
  static const jnsl_search_value typo[] = { { "Xwong", 5 } };
  query = jnsl_search_compile_with_options("xwing", 5, NULL, 0, &options);
  const jnsl_search_query *tolerant = jnsl_search_with_typos(query);
  CHECK(tolerant != NULL && !jnsl_search_matches(query, typo, 1) && jnsl_search_matches(tolerant, typo, 1));
  CHECK(jnsl_search_matches(tolerant, wing, 1) && jnsl_search_matches(tolerant, wing + 1, 1));
  jnsl_search_query_free(query);
  options.separators = (jnsl_search_separators)2;
  CHECK(jnsl_search_compile_with_options("xwing", 5, NULL, 0, &options) == NULL);
}

static void test_describe(void) {
  static const jnsl_search_column columns[] = { { "name", 4, NULL, 0, false, 1.0 }, { "city", 4, NULL, 0, false, 1.0 } };
  jnsl_search_query *query = jnsl_search_compile("city:x & cty:oslo|!y", 20, columns, 2);
  jnsl_search_term terms[3];
  CHECK(jnsl_search_describe(query, NULL, 0) == 3 && jnsl_search_describe(query, terms, 3) == 3);
  CHECK(terms[1].part == 0 && terms[1].text.start == 9 && terms[1].text.end == 17 && terms[1].unknown_column && terms[1].kind == JNSL_SEARCH_FILTER);
  CHECK(terms[2].part == 1 && terms[2].kind == JNSL_SEARCH_EXCLUDE && !terms[2].unknown_column);
  size_t searched[2] = { 77, 77 };
  CHECK(jnsl_search_term_columns(query, 0, false, searched, 2) == 2 && searched[0] == 0 && searched[1] == 1);
  CHECK(jnsl_search_term_columns(query, 0, true, searched, 2) == 1 && searched[0] == 1);
  CHECK(jnsl_search_term_columns(query, 2, true, searched, 2) == 0);
  CHECK(jnsl_search_term_columns(query, 3, false, searched, 2) == 0);
  jnsl_search_query_free(query);
}

static void test_parts_and_order(void) {
  const string query = TEXT(" dhl | ups ||x");
  jnsl_search_range parts[4] = { { 77, 77 }, { 77, 77 }, { 77, 77 }, { 77, 77 } };
  CHECK(jnsl_search_split_query(query.bytes, query.length, NULL, 0) == 3);
  CHECK(jnsl_search_split_query(query.bytes, query.length, parts, 2) == 3);
  CHECK(parts[0].start == 1 && parts[0].end == 4 && parts[1].start == 7 && parts[1].end == 10 && parts[2].start == 77);
  CHECK(jnsl_search_split_query(query.bytes, query.length, parts, 4) == 3);
  CHECK(parts[2].start == 13 && parts[2].end == 14 && parts[3].start == 77);

  CHECK(jnsl_search_compare_text("a", 1, "b", 1) == -1);
  CHECK(jnsl_search_compare_text("b", 1, "a", 1) == 1);
  CHECK(jnsl_search_compare_text("A", 1, "a", 1) == 0);
  CHECK(jnsl_search_compare_text("item 2", 6, "item 10", 7) == -1);
  CHECK(jnsl_search_compare_text("z", 1, "\xc3\xa5", 2) == 1);
  CHECK(jnsl_search_compare_text("\xc3\xa4", 2, "\xc3\xb6", 2) == -1);
  CHECK(jnsl_search_compare_text("ab", 2, "a", 1) == 1);
}

int main(void) {
  test_syntax_examples();
  test_lengths();
  test_missing_values();
  test_invalid_utf8();
  test_marks();
  test_ranking();
  test_rank();
  test_direct_matches();
  test_empty_queries_and_columns();
  test_long_queries();
  test_literal_types();
  test_typos();
  test_separators();
  test_describe();
  test_parts_and_order();
  for (size_t index = 0; index < kept_count; index++) {
    free(kept[index]);
  }
  if (failures > 0) {
    fprintf(stderr, "%d of %d checks failed.\n", failures, checks);
    return 1;
  }
  printf("%d checks passed.\n", checks);
  return 0;
}
