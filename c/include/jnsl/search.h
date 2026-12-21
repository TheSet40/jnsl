/*
 * jnsl: the list search. One syntax, ranked results and marked matches; accents, case and spacing are optional.
 *
 *   a|b                  either
 *   a & b, a && b        both, each in any column; & binds tighter than |
 *   dhl*oslo, dhl%oslo   any text between, as little as possible; doubled (**), as much as possible
 *   dhl*!oslo            dhl without oslo anywhere after it; *!oslo or !oslo: rows where no searched column has oslo
 *   ^dhl, dhl$, ^dhl$    the value starts with, ends with, is exactly (a leading - is ^; a trailing @, pound or euro sign is $)
 *   prio:8               8 in the column whose key or header is "prio" (else the only column beginning with it),
 *                        and the text "prio:8" anywhere; \prio:8 only in the column; prio:!8 rows without it there
 *   t < 2026-12-05       compares the column t (<, <=, >, >=, =<, =>): a date at the precision written, a version
 *                        part by part, a number by value, else alphabetically; an empty value is before everything
 *   ~oslo                marks oslo without filtering (prio:8 & ~oslo: the prio 8 rows, oslo marked; the rows
 *                        with oslo rank first); ~~ at the start of the query: every term only marks
 *   \^ \$ \* \% \& \! \~ the characters themselves
 *
 * spec/search.md defines every answer; every other language of the library gives the same ones.
 *
 * Text is bytes with a length: it need not end with a NUL (and may contain them) and need not be valid UTF-8
 * (every byte that is not part of a well-formed sequence counts as one U+FFFD). Where a text may be empty, its
 * pointer may be NULL when its length is 0. Positions are byte offsets.
 *
 * Nothing here keeps state between calls. A compiled query and a highlight are never changed by the functions
 * that read them, so several threads may use the same one at once.
 *
 * When memory runs out, a function that returns a pointer returns NULL, one that returns a count 0 and one that
 * returns a truth value false.
 */
#ifndef JNSL_SEARCH_H
#define JNSL_SEARCH_H

#include <stdbool.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* A column of the list: describes the value at the same index of every row. */
typedef struct jnsl_search_column {
  const char *key;
  size_t key_length;
  /* The header shown to the user, which a column term (name:) can use as well as the key. NULL: none. */
  const char *name;
  size_t name_length;
  /* Searched only by a term that names it, e.g. a hidden column. */
  bool named_only;
  /* Multiplies the similarity of a match in this column: 1 to leave it as it is. */
  double weight;
} jnsl_search_column;

/* A row's value. A NULL text is a missing value, which only a comparison matches; an empty text is a value. */
typedef struct jnsl_search_value {
  const char *text;
  size_t length;
} jnsl_search_value;

/* How jnsl_search_compile_literal searches plain text. */
typedef enum jnsl_search_type {
  JNSL_SEARCH_CONTAINS,
  JNSL_SEARCH_EQUALS,
  JNSL_SEARCH_NOT_EQUALS,
  JNSL_SEARCH_STARTS_WITH,
  JNSL_SEARCH_ENDS_WITH
} jnsl_search_type;

/* A piece of a text, from the byte at `start` up to the one at `end`. */
typedef struct jnsl_search_range {
  size_t start;
  size_t end;
} jnsl_search_range;

/* A marked piece of a text. */
typedef struct jnsl_search_mark {
  size_t start;
  size_t end;
  /* Covered by a wildcard, rather than written in the query. */
  bool wildcard;
} jnsl_search_mark;

/* When a search also finds values that are written almost as the query ("skelelf" for Skelleftea). */
typedef enum jnsl_search_typos {
  /* When no row of a list matches (jnsl_search_rank, jnsl_search_for_rows). A search of one row finds no typos. */
  JNSL_SEARCH_TYPOS_FALLBACK,
  /* In every search; such matches rank below the others. */
  JNSL_SEARCH_TYPOS_ALWAYS,
  /* Never. */
  JNSL_SEARCH_TYPOS_OFF
} jnsl_search_typos;

/*
 * What a query does with the separators of a value and of what was written: whitespace, "_" and "-". A value
 * that is not text, or a query given as a regular expression, is not affected.
 */
typedef enum jnsl_search_separators {
  /* As written: only whitespace is optional ("post nord" finds PostNord, "x-wing" needs the hyphen). */
  JNSL_SEARCH_SEPARATORS_LITERAL,
  /* Optional between any two written characters: "xwing", "x wing" and "x-wing" all find "X_Wing" and "X-wing". */
  JNSL_SEARCH_SEPARATORS_IGNORE
} jnsl_search_separators;

/*
 * How a query searches and ranks. Begin with the defaults and change what you want:
 *
 *   jnsl_search_options options = JNSL_SEARCH_DEFAULT_OPTIONS;
 *   options.loose_weight = 1.0;
 *
 * (A structure that is all zero bytes is not the defaults: its loose weight is 0.)
 */
typedef struct jnsl_search_options {
  /*
   * Multiplies the similarity of a match that is not direct: found only through an optional accent, optional
   * spacing or another alternative of what was written. 1 ranks such matches as direct ones.
   */
  double loose_weight;
  jnsl_search_typos typos;
  /* Last, so that a structure of zero bytes but the loose weight is literal. NULL from a value that is not one of the enum's. */
  jnsl_search_separators separators;
} jnsl_search_options;

/* The loose weight of a query that is compiled without options. */
#define JNSL_SEARCH_LOOSE_WEIGHT 0.9

/* The options of a query that is compiled without them, as an initializer. */
#define JNSL_SEARCH_DEFAULT_OPTIONS { JNSL_SEARCH_LOOSE_WEIGHT, JNSL_SEARCH_TYPOS_FALLBACK, JNSL_SEARCH_SEPARATORS_LITERAL }

/* A compiled query. It keeps nothing of the query text or the columns it was compiled from. */
typedef struct jnsl_search_query jnsl_search_query;

/*
 * What a search marks in a text. It shares its name with the function that makes it, so the type is written
 * with its tag: struct jnsl_search_highlight.
 */
struct jnsl_search_highlight;

/*
 * The query in the search syntax, for rows whose values `columns` describes in order (needed for column terms,
 * comparisons and ranking; `columns` may be NULL when `column_count` is 0). An empty query matches every row.
 * Compile once per search, not per row. Free with jnsl_search_query_free.
 */
jnsl_search_query *jnsl_search_compile(const char *query, size_t length, const jnsl_search_column *columns, size_t column_count);

/*
 * The query as plain text, without the syntax, for a search box with its own "contains / equals / ..." choice:
 * each | part is searched as it is written, by `type`, in the columns that are not `named_only`.
 * NULL for a `type` that is not one of jnsl_search_type's (and when memory runs out).
 */
jnsl_search_query *jnsl_search_compile_literal(const char *query, size_t length, const jnsl_search_column *columns, size_t column_count, jnsl_search_type type);

/*
 * The same two with options; NULL `options` are the defaults. NULL also for `typos` that is not one of
 * jnsl_search_typos's.
 */
jnsl_search_query *jnsl_search_compile_with_options(const char *query, size_t length, const jnsl_search_column *columns, size_t column_count, const jnsl_search_options *options);
jnsl_search_query *jnsl_search_compile_literal_with_options(const char *query, size_t length, const jnsl_search_column *columns, size_t column_count, jnsl_search_type type, const jnsl_search_options *options);

/* Frees a compiled query; NULL is allowed. */
void jnsl_search_query_free(jnsl_search_query *query);

/*
 * The query as it also finds typos; NULL when that would find nothing more: typos are off, the query finds them
 * already, or no term of it can have one. For a caller that goes through a list itself: search with this when no
 * row matched. It is a part of `query`: do not free it, nor use it after `query` is freed.
 */
const jnsl_search_query *jnsl_search_with_typos(const jnsl_search_query *query);

/*
 * The query to search these rows with (given as to jnsl_search_rank): `query` itself, or jnsl_search_with_typos'
 * when typos are the fallback and no row matches. Matches, scores, marks and explanations of the rows with it agree.
 */
const jnsl_search_query *jnsl_search_for_rows(const jnsl_search_query *query, const jnsl_search_value *values, size_t row_count, size_t value_count);

/* Whether the query finds typos: compiled with JNSL_SEARCH_TYPOS_ALWAYS, or from jnsl_search_with_typos. */
bool jnsl_search_finds_typos(const jnsl_search_query *query);

/*
 * Whether a row matches: some | part whose terms all match. Values are tested one by one, so a term never spans
 * two values. A row is read with its columns: one with fewer values than there are columns has missing values for
 * the rest. `values` may be NULL when `value_count` is 0.
 */
bool jnsl_search_matches(const jnsl_search_query *query, const jnsl_search_value *values, size_t value_count);

/*
 * Whether a row matches, with `column` set to the index of the column that matched and `similarity` to how alike
 * the value and what was searched for are (1 for the value itself; a match that is not of exactly what was
 * written, whatever its case, times the query's loose weight), times the column's weight: of the first
 * matching column, the weakest of a part's & terms, the best of the | parts. Only the values of the query's
 * columns rank (an excluded term still looks at every value, as matching does, so a row that has a score also
 * matches). A blank query scores nothing; one without any terms (e.g. "^") every row, as column 0.
 * Nothing is written when the row has no score.
 */
bool jnsl_search_score(const jnsl_search_query *query, const jnsl_search_value *values, size_t value_count, size_t *column, double *similarity);

/* A row's match in jnsl_search_rank: its index, the column that matched and the similarity, as jnsl_search_score gives them. */
typedef struct jnsl_search_ranked {
  size_t row;
  size_t column;
  double similarity;
} jnsl_search_ranked;

/*
 * The rows that match, best first: by similarity, highest first, rows of equal similarity in their given order.
 * `values` holds `row_count` rows of `value_count` values each, one row after another (a row with fewer values has
 * missing ones, NULL texts, for the rest). `ranked` has room for `row_count`; returns how many rows matched, the
 * first entries of `ranked`. `values` may be NULL when `row_count` or `value_count` is 0. When no row matches and
 * typos are the fallback, the rows are searched again with typos (jnsl_search_for_rows gives the query used).
 */
size_t jnsl_search_rank(const jnsl_search_query *query, const jnsl_search_value *values, size_t row_count, size_t value_count, jnsl_search_ranked *ranked);

/* What a term does with the rows. */
typedef enum jnsl_search_term_kind {
  /* Rows need it. */
  JNSL_SEARCH_FILTER,
  /* Rows must not have it. */
  JNSL_SEARCH_EXCLUDE,
  /* Rows are only marked and ranked by it. */
  JNSL_SEARCH_MARK
} jnsl_search_term_kind;

/* A term of a query, as the search understood it. */
typedef struct jnsl_search_term {
  /* Which | part it is in, counted without the parts that ask for nothing. */
  size_t part;
  /* Where the term is in the query text. */
  jnsl_search_range text;
  jnsl_search_term_kind kind;
  /*
   * It is written with a name before ":" or a comparison that no column has (or several begin with), so it is
   * searched as text.
   */
  bool unknown_column;
  /* How many typos a match may have with this query; 0 for none. */
  size_t typos;
} jnsl_search_term;

/*
 * The query's terms, in order, without those that ask for nothing (yet), as "prio:": the first `capacity` of them
 * are written to `terms`. Returns how many there are, as jnsl_search_marks does.
 */
size_t jnsl_search_describe(const jnsl_search_query *query, jnsl_search_term *terms, size_t capacity);

/*
 * The indexes of the columns that the term at this index of jnsl_search_describe's searches; with `named`, only
 * those it names ("prio:8"): the first `capacity` of them are written to `columns`. Returns how many there are.
 */
size_t jnsl_search_term_columns(const jnsl_search_query *query, size_t term, bool named, size_t *columns, size_t capacity);

/* How a value matches. */
typedef enum jnsl_search_match {
  /* As written, whatever the case. */
  JNSL_SEARCH_DIRECT,
  /* By an optional accent or spacing. */
  JNSL_SEARCH_LOOSE,
  JNSL_SEARCH_TYPO
} jnsl_search_match;

/* A column of a row that a term matches. */
typedef struct jnsl_search_hit {
  /* The term's index in jnsl_search_describe's. */
  size_t term;
  size_t column;
  jnsl_search_match match;
  /* How many typos: 0 unless `match` is JNSL_SEARCH_TYPO. */
  size_t typos;
} jnsl_search_hit;

/*
 * Every column of the row that a term matches, by term and then by column; also for a row that does not match, and
 * for the terms of a | part that does not. An excluded term has no hits. To explain the rows of a list that typos
 * may have been needed for, use the query of jnsl_search_for_rows. The first `capacity` hits are written to
 * `hits`. Returns how many there are.
 */
size_t jnsl_search_explain(const jnsl_search_query *query, const jnsl_search_value *values, size_t value_count, jnsl_search_hit *hits, size_t capacity);

/*
 * What the query marks in a text, or in the text of the first column with exactly this key (`column_key` NULL:
 * no column). NULL when there is nothing to mark. Excluded terms mark nothing; a term over every column needs
 * two characters of text, a column term one. The highlight does not depend on the query afterwards.
 * Free with jnsl_search_highlight_free.
 */
struct jnsl_search_highlight *jnsl_search_highlight(const jnsl_search_query *query, const char *column_key, size_t key_length);

/*
 * Marks the | parts of two or more characters as plain text, as a search without the syntax finds them.
 * NULL when there are none.
 */
struct jnsl_search_highlight *jnsl_search_literal_highlight(const char *query, size_t length);

/* Frees a highlight; NULL is allowed. */
void jnsl_search_highlight_free(struct jnsl_search_highlight *highlight);

/*
 * The marked pieces of a text, in order and without overlap: the first `capacity` of them are written to `marks`.
 * Returns how many there are, which can be more than `capacity`: call it with a capacity of 0 (and `marks` NULL)
 * to count them. A NULL highlight marks nothing.
 */
size_t jnsl_search_marks(const struct jnsl_search_highlight *highlight, const char *text, size_t length, jnsl_search_mark *marks, size_t capacity);

/*
 * The query's | parts, trimmed, without empty ones: the first `capacity` of them are written to `parts`.
 * Returns how many there are, as jnsl_search_marks does.
 */
size_t jnsl_search_split_query(const char *query, size_t length, jnsl_search_range *parts, size_t capacity);

/*
 * -1, 0 or 1 for a before, equal to or after b in the search's alphabetical order: whitespace and punctuation,
 * then numbers by value, then letters whatever their case and accents, with the Swedish letters after z.
 */
int jnsl_search_compare_text(const char *a, size_t a_length, const char *b, size_t b_length);

/* A kind of syntax tip, to show the tips under. All text is NUL-terminated UTF-8, owned by the library. */
typedef struct jnsl_search_syntax_group {
  const char *id;
  const char *title;
} jnsl_search_syntax_group;

/*
 * One thing the search syntax can do: `example` is what to write, `meaning` what it finds (`backticked` parts are code),
 * `group` the id of its jnsl_search_syntax_group. From spec/syntax.json; `id` is stable, for an application's own
 * translations.
 */
typedef struct jnsl_search_syntax_tip {
  const char *id;
  const char *group;
  const char *example;
  const char *meaning;
} jnsl_search_syntax_tip;

/* The groups and the tips, in the order to show them: a pointer to the first and how many there are. */
const jnsl_search_syntax_group *jnsl_search_syntax_groups(size_t *count);
const jnsl_search_syntax_tip *jnsl_search_syntax_tips(size_t *count);

#ifdef __cplusplus
}
#endif

#endif
