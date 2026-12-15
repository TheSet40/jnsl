/*
 * What happens when memory runs out: whichever allocation of a function is the one that fails, the function gives
 * its answer for that (NULL, 0 or false), frees everything it had allocated and does not crash.
 * This file is the library itself (src/search.c), built with an allocator that can be told to fail.
 */
#include <stdbool.h>
#include <stddef.h>
#include <stdio.h>
#include <stdlib.h>

#define UNLIMITED ((size_t)-1)

static size_t allocations_allowed = UNLIMITED;
static bool refused = false;
static size_t blocks_in_use = 0;

static void *counted_allocate(size_t size) {
  if (allocations_allowed == 0) {
    refused = true;
    return NULL;
  }
  allocations_allowed--;
  void *block = malloc(size);
  if (block != NULL) {
    blocks_in_use++;
  }
  return block;
}

static void counted_release(void *block) {
  blocks_in_use--;
  free(block);
}

#define JNSL_SEARCH_ALLOCATE counted_allocate
#define JNSL_SEARCH_RELEASE counted_release
/* Nothing shares a chunk and no call has room of its own: everything the library needs is an allocation that can fail. */
#define JNSL_SEARCH_CHUNK 1
#define JNSL_SEARCH_CALL_ROOM 1
#include "../src/search.c"

static int checks = 0;
static int failures = 0;

static const char QUERY[] = "\\prio:8 & name:*!pall | weight < 1000,50 | a*b**c$ | -x@ | !y & prio:7 | bri | ng*!z";
static const char PLAIN[] = "bring | a*b | x";
static const jnsl_search_column COLUMNS[] = {
  { "name", 4, "Namn", 4, false, 1.0 },
  { "prio", 4, NULL, 0, false, 0.5 },
  { "weight", 6, "Vikt", 4, false, 1.0 },
};
static const jnsl_search_value VALUES[] = { { "Bring", 5 }, { "9", 1 }, { "999,5", 5 } };

static jnsl_search_query *query = NULL;
static jnsl_search_query *loose_query = NULL;
static struct jnsl_search_highlight *highlight = NULL;

/* Each operation tells whether it gave its real answer; false is what it answers when memory has run out. */

/* "dhl" as written, and a typo. */
static jnsl_search_query *typo_query;
static struct jnsl_search_highlight *typo_highlight;

static bool compiles(void) {
  jnsl_search_query *compiled = jnsl_search_compile(QUERY, sizeof(QUERY) - 1, COLUMNS, 3);
  jnsl_search_query_free(compiled);
  return compiled != NULL;
}

static bool compiles_literal(void) {
  jnsl_search_query *compiled = jnsl_search_compile_literal(PLAIN, sizeof(PLAIN) - 1, COLUMNS, 3, JNSL_SEARCH_NOT_EQUALS);
  jnsl_search_query_free(compiled);
  return compiled != NULL;
}

static bool matches(void) {
  return jnsl_search_matches(query, VALUES, 3);
}

static bool scores(void) {
  size_t column = 99;
  double similarity = -1.0;
  return jnsl_search_score(query, VALUES, 3, &column, &similarity) && column == 2 && similarity == 1.0;
}

/* A match that is not direct, of a pattern with a wildcard: every kind of memory a search has. */
static bool scores_loosely(void) {
  static const jnsl_search_value accented[] = { { "Br\xc3\xa5ng", 6 }, { "9", 1 }, { "x", 1 } };
  size_t column = 99;
  double similarity = -1.0;
  return jnsl_search_score(loose_query, accented, 3, &column, &similarity) && column == 0 && similarity == (0.5 + (4.0 / 5.0) * 0.5) * 0.5;
}

static bool compiles_with_options(void) {
  const jnsl_search_options options = { 0.5, JNSL_SEARCH_TYPOS_FALLBACK };
  jnsl_search_query *compiled = jnsl_search_compile_with_options("b*ang*!q w e r t y u", 20, COLUMNS, 3, &options);
  jnsl_search_query_free(compiled);
  return compiled != NULL;
}

static bool highlights(void) {
  struct jnsl_search_highlight *marked = jnsl_search_highlight(query, "weight", 6);
  jnsl_search_highlight_free(marked);
  return marked != NULL;
}

static bool highlights_literal(void) {
  struct jnsl_search_highlight *marked = jnsl_search_literal_highlight(PLAIN, sizeof(PLAIN) - 1);
  jnsl_search_highlight_free(marked);
  return marked != NULL;
}

static bool marks_comparison(void) {
  jnsl_search_mark marks[4];
  return jnsl_search_marks(highlight, " 999,5 ", 7, marks, 4) == 1;
}

static bool marks_patterns(void) {
  jnsl_search_mark marks[4];
  return jnsl_search_marks(highlight, "1001 a to b or c", 16, marks, 4) == 5;
}

static bool splits(void) {
  jnsl_search_range parts[4];
  return jnsl_search_split_query(PLAIN, sizeof(PLAIN) - 1, parts, 4) == 3;
}

static bool compares(void) {
  return jnsl_search_compare_text("item 2", 6, "item 10", 7) == -1;
}

static const jnsl_search_value ALMOST[] = { { "dhl i Skellefte\xc3\xa5", 17 }, { "9", 1 }, { "x", 1 } };

static bool matches_typos(void) {
  return jnsl_search_matches(jnsl_search_with_typos(typo_query), ALMOST, 3);
}

static bool ranks_typos(void) {
  jnsl_search_ranked ranked;
  return jnsl_search_rank(typo_query, ALMOST, 1, 3, &ranked) == 1;
}

static bool explains(void) {
  jnsl_search_hit hits[4];
  return jnsl_search_explain(jnsl_search_with_typos(typo_query), ALMOST, 3, hits, 4) == 2;
}

static bool highlights_typos(void) {
  struct jnsl_search_highlight *marked = jnsl_search_highlight(jnsl_search_with_typos(typo_query), NULL, 0);
  jnsl_search_highlight_free(marked);
  return marked != NULL;
}

static bool marks_typos(void) {
  jnsl_search_mark marks[4];
  return jnsl_search_marks(typo_highlight, ALMOST[0].text, ALMOST[0].length, marks, 4) == 2;
}

/* Runs the operation with room for 0, 1, 2 ... allocations, until it has enough. */
static void exhaust(const char *name, bool (*operation)(void)) {
  const size_t blocks_before = blocks_in_use;
  for (size_t allowed = 0;; allowed++) {
    allocations_allowed = allowed;
    refused = false;
    const bool answered = operation();
    allocations_allowed = UNLIMITED;
    checks++;
    if (answered == refused || blocks_in_use != blocks_before) {
      failures++;
      fprintf(stderr, "FAIL %s with room for %zu allocations: %s, %zu blocks not freed\n", name, allowed,
        answered ? "answered although memory ran out" : refused ? "no answer" : "no answer although memory did not run out",
        blocks_in_use - blocks_before);
      return;
    }
    if (!refused) {
      break;
    }
  }
}

int main(void) {
  query = jnsl_search_compile(QUERY, sizeof(QUERY) - 1, COLUMNS, 3);
  highlight = query == NULL ? NULL : jnsl_search_highlight(query, "weight", 6);
  const jnsl_search_options options = { 0.5, JNSL_SEARCH_TYPOS_FALLBACK };
  loose_query = jnsl_search_compile_with_options("b*ang*!q w e r t y u", 20, COLUMNS, 3, &options);
  typo_query = jnsl_search_compile("dhl & skelelf", 13, COLUMNS, 3);
  typo_highlight = typo_query == NULL ? NULL : jnsl_search_highlight(jnsl_search_with_typos(typo_query), NULL, 0);
  if (highlight == NULL || loose_query == NULL || typo_highlight == NULL) {
    fprintf(stderr, "Out of memory\n");
    return 1;
  }
  exhaust("compile", compiles);
  exhaust("compile_literal", compiles_literal);
  exhaust("matches", matches);
  exhaust("score", scores);
  exhaust("score of a loose match", scores_loosely);
  exhaust("compile_with_options", compiles_with_options);
  exhaust("highlight", highlights);
  exhaust("literal_highlight", highlights_literal);
  exhaust("marks of a comparison", marks_comparison);
  exhaust("marks of patterns", marks_patterns);
  exhaust("matches with typos", matches_typos);
  exhaust("rank with typos", ranks_typos);
  exhaust("explain", explains);
  exhaust("highlight of typos", highlights_typos);
  exhaust("marks of typos", marks_typos);
  exhaust("split_query", splits);
  exhaust("compare_text", compares);
  jnsl_search_highlight_free(highlight);
  jnsl_search_query_free(query);
  jnsl_search_query_free(loose_query);
  jnsl_search_highlight_free(typo_highlight);
  jnsl_search_query_free(typo_query);
  checks++;
  if (blocks_in_use != 0) {
    failures++;
    fprintf(stderr, "FAIL %zu blocks not freed at the end\n", blocks_in_use);
  }
  if (failures > 0) {
    fprintf(stderr, "%d of %d checks failed.\n", failures, checks);
    return 1;
  }
  printf("%d checks passed.\n", checks);
  return 0;
}
