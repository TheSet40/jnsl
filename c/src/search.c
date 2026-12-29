/*
 * The search, as spec/search.md defines it: the reference js/src/search/core.ts, ported function by function.
 * All work is done on units (code points, a letter and its combining marks composed), never on bytes.
 */
#include "jnsl/search.h"

#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "search_tables.h"
#include "search_syntax.h"

/*
 * Similarities are compared bit for bit between the languages, so a multiplication and an addition must stay two
 * operations. GCC has no pragma for that: it needs -ffp-contract=off (CMakeLists.txt sets it).
 */
#if defined(__clang__)
#pragma STDC FP_CONTRACT OFF
#elif defined(_MSC_VER)
#pragma fp_contract(off)
#endif

/* The allocation test replaces these, to make memory run out and to see that all of it is freed. */
#ifndef JNSL_SEARCH_ALLOCATE
#define JNSL_SEARCH_ALLOCATE malloc
#define JNSL_SEARCH_RELEASE free
#endif

/*
 * The bytes that are asked of the allocator at a time (what is smaller shares a chunk), and the bytes a call that
 * reads a row or a text has on the stack to begin with, so that most calls allocate nothing (a fixed amount: what
 * a long query or value needs beyond it is allocated). The allocation test makes both next to nothing, so that
 * everything is allocated on its own.
 */
#ifndef JNSL_SEARCH_CHUNK
#define JNSL_SEARCH_CHUNK 4096
#define JNSL_SEARCH_CALL_ROOM 16384
#endif

/* --------------------------------------------------------------------------------------------------------------------
 * Memory: everything a query, a highlight or one call allocates, freed together. */

typedef union block {
  union block *next;
  /* What follows a block is aligned for any of these. */
  double real;
  size_t size;
  void *pointer;
} block;

typedef struct memory {
  block *blocks;
  /* Room that is not used yet: in the newest chunk, or what the call began with. */
  char *room;
  size_t room_left;
  /* Memory ran out: what was built with it is incomplete and its answer must not be used. */
  bool failed;
} memory;

static const memory NO_MEMORY = { NULL, NULL, 0, false };

/* The room a call has on its stack to begin with. */
#define CALL_ROOM_BLOCKS ((JNSL_SEARCH_CALL_ROOM + sizeof(block) - 1) / sizeof(block))

/* Memory that begins with the given room, which is not freed with it. */
static memory memory_in(block *room, size_t block_count) {
  memory owner = NO_MEMORY;
  owner.room = (char *)room;
  owner.room_left = block_count * sizeof(block);
  return owner;
}

/* Room for `count` items (possibly none), or NULL when memory has run out. */
static void *memory_allocate(memory *owner, size_t count, size_t item_size) {
  if (owner->failed || count > (SIZE_MAX - 2 * sizeof(block)) / item_size) {
    owner->failed = true;
    return NULL;
  }
  /* Whole blocks, and at least one: what is handed out is aligned, and never NULL. */
  const size_t size = (count * item_size / sizeof(block) + 1) * sizeof(block);
  if (size <= owner->room_left) {
    void *items = owner->room;
    owner->room += size;
    owner->room_left -= size;
    return items;
  }
  const bool shared = size < JNSL_SEARCH_CHUNK;
  const size_t chunk = shared ? JNSL_SEARCH_CHUNK : size;
  block *allocated = (block *)JNSL_SEARCH_ALLOCATE(sizeof(block) + chunk);
  if (allocated == NULL) {
    owner->failed = true;
    return NULL;
  }
  allocated->next = owner->blocks;
  owner->blocks = allocated;
  if (shared) {
    owner->room = (char *)(allocated + 1) + size;
    owner->room_left = chunk - size;
  }
  return allocated + 1;
}

static void memory_release(memory *owner) {
  block *current = owner->blocks;
  while (current != NULL) {
    block *next = current->next;
    JNSL_SEARCH_RELEASE(current);
    current = next;
  }
  owner->blocks = NULL;
}

/* A copy of `count` items, or NULL when memory has run out. */
static void *copy_items(memory *owner, const void *items, size_t count, size_t item_size) {
  void *copy = memory_allocate(owner, count, item_size);
  if (copy != NULL && count > 0) {
    memcpy(copy, items, count * item_size);
  }
  return copy;
}

/* `items` with room for one more: itself, or a larger copy. NULL when memory has run out. */
static void *with_room(memory *owner, void *items, size_t length, size_t *capacity, size_t item_size) {
  if (length < *capacity) {
    return items;
  }
  const size_t grown = *capacity == 0 ? 8 : *capacity * 2;
  void *copy = memory_allocate(owner, grown, item_size);
  if (copy == NULL) {
    return NULL;
  }
  if (length > 0) {
    memcpy(copy, items, length * item_size);
  }
  *capacity = grown;
  return copy;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Text: a string as units, each with its place in the string. */

/* No position: what the reference writes as -1. */
#define NONE ((size_t)-1)

#define REPLACEMENT 0xfffd
#define FIRST_MARK 0x300
#define LAST_MARK 0x36f

/* Units that are only read. In a term's text a negative unit is a marker (MARK_LAZY and the others). */
typedef struct span {
  const int32_t *items;
  size_t length;
} span;

typedef jnsl_search_range range;

typedef struct text {
  /* The units as written. */
  const int32_t *raw;
  /* The units folded (case). */
  const int32_t *folded;
  /* The byte at which each unit starts in the string; one more entry for the end. */
  const size_t *offsets;
  size_t length;
} text;

static const size_t EMPTY_OFFSETS[] = { 0 };
static const text EMPTY = { NULL, NULL, EMPTY_OFFSETS, 0 };

static span slice(span units, size_t start, size_t end) {
  span part = { NULL, end - start };
  /* An empty list may have no items at all: then there is nothing to point into. */
  if (units.items != NULL) {
    part.items = units.items + start;
  }
  return part;
}

static span raw_of(const text *decoded) {
  span units = { decoded->raw, decoded->length };
  return units;
}

static span folded_of(const text *decoded) {
  span units = { decoded->folded, decoded->length };
  return units;
}

/* The second value of the sorted pairs' entry for `key`, or -1. */
static int32_t lookup_pair(const int32_t *table, size_t count, int32_t key) {
  size_t low = 0;
  size_t high = count / 2;
  while (low < high) {
    const size_t middle = low + (high - low) / 2;
    const int32_t found = table[middle * 2];
    if (found == key) {
      return table[middle * 2 + 1];
    }
    if (found < key) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return -1;
}

static int32_t fold(int32_t code_point) {
  if (code_point < 0x80) {
    return code_point >= 0x41 && code_point <= 0x5a ? code_point + 0x20 : code_point;
  }
  const int32_t folded = lookup_pair(JNSL_FOLD, JNSL_FOLD_COUNT, code_point);
  return folded < 0 ? code_point : folded;
}

static bool is_whitespace(int32_t code_point);

/* A separator: whitespace, "_" or "-". Where separators are ignored, a value's may be skipped and a query's are optional. */
static bool is_separator(int32_t code_point) {
  return code_point == 0x5f || code_point == 0x2d || is_whitespace(code_point);
}

static bool is_whitespace(int32_t code_point) {
  /* The table's ASCII entries, without looking them up: most units are ASCII. */
  if (code_point < 0x80) {
    return code_point == 0x20 || (code_point >= 0x09 && code_point <= 0x0d);
  }
  for (size_t index = 0; index < JNSL_WHITESPACE_COUNT; index++) {
    if (JNSL_WHITESPACE[index] == code_point) {
      return true;
    }
  }
  return false;
}

/* What `base` and the combining `mark` compose to, or -1. */
static int32_t compose(int32_t base, int32_t mark) {
  size_t low = 0;
  size_t high = JNSL_COMPOSE_COUNT / 3;
  while (low < high) {
    const size_t middle = low + (high - low) / 2;
    const int32_t found_base = JNSL_COMPOSE[middle * 3];
    const int32_t found_mark = JNSL_COMPOSE[middle * 3 + 1];
    if (found_base == base && found_mark == mark) {
      return JNSL_COMPOSE[middle * 3 + 2];
    }
    if (found_base < base || (found_base == base && found_mark < mark)) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return -1;
}

/*
 * The number of bytes of the well-formed UTF-8 sequence at `at`, with its code point; 0 when the byte there does
 * not begin one (an overlong form, a surrogate, above U+10FFFF, a truncated sequence, a stray byte).
 */
static size_t utf8_sequence(const unsigned char *bytes, size_t byte_count, size_t at, int32_t *code_point) {
  const unsigned char lead = bytes[at];
  size_t length;
  int32_t smallest;
  int32_t decoded;
  if (lead < 0x80) {
    *code_point = lead;
    return 1;
  }
  if ((lead & 0xe0) == 0xc0) {
    length = 2;
    smallest = 0x80;
    decoded = lead & 0x1f;
  } else if ((lead & 0xf0) == 0xe0) {
    length = 3;
    smallest = 0x800;
    decoded = lead & 0x0f;
  } else if ((lead & 0xf8) == 0xf0) {
    length = 4;
    smallest = 0x10000;
    decoded = lead & 0x07;
  } else {
    return 0;
  }
  if (byte_count - at < length) {
    return 0;
  }
  for (size_t index = 1; index < length; index++) {
    const unsigned char continuation = bytes[at + index];
    if ((continuation & 0xc0) != 0x80) {
      return 0;
    }
    decoded = (decoded << 6) | (continuation & 0x3f);
  }
  if (decoded < smallest || decoded > 0x10ffff || (decoded >= 0xd800 && decoded <= 0xdfff)) {
    return 0;
  }
  *code_point = decoded;
  return length;
}

/*
 * A byte string as units. A byte that is not part of a well-formed UTF-8 sequence is U+FFFD. A combining mark
 * (U+0300-U+036F) composes with the unit before it when the two have a composed form, so "o" + U+0308 is the
 * one unit o-umlaut. Where each unit starts is kept only when asked for (`with_offsets`): matching does not need it.
 */
static text decode(memory *owner, const char *string, size_t byte_count, bool with_offsets) {
  const unsigned char *bytes = (const unsigned char *)string;
  /* No text has more units than bytes. The units as written, then the units folded. */
  int32_t *raw = memory_allocate(owner, byte_count, 2 * sizeof(int32_t));
  size_t *offsets = with_offsets ? memory_allocate(owner, byte_count + 1, sizeof(size_t)) : NULL;
  if (raw == NULL || (with_offsets && offsets == NULL)) {
    return EMPTY;
  }
  int32_t *folded = raw + byte_count;
  size_t length = 0;
  size_t index = 0;
  while (index < byte_count) {
    const size_t start = index;
    if (bytes[index] < 0x80) {
      /* Most text: one byte, nothing to compose, and the fold is the other case. */
      const int32_t ascii = bytes[index];
      raw[length] = ascii;
      folded[length] = ascii >= 0x41 && ascii <= 0x5a ? ascii + 0x20 : ascii;
      if (offsets != NULL) {
        offsets[length] = start;
      }
      length++;
      index++;
      continue;
    }
    int32_t code_point = REPLACEMENT;
    const size_t sequence = utf8_sequence(bytes, byte_count, index, &code_point);
    index += sequence == 0 ? 1 : sequence;
    if (code_point >= FIRST_MARK && code_point <= LAST_MARK && length > 0) {
      const int32_t composed = compose(raw[length - 1], code_point);
      if (composed >= 0) {
        raw[length - 1] = composed;
        folded[length - 1] = fold(composed);
        continue;
      }
    }
    raw[length] = code_point;
    folded[length] = fold(code_point);
    if (offsets != NULL) {
      offsets[length] = start;
    }
    length++;
  }
  if (offsets != NULL) {
    offsets[length] = byte_count;
  }
  text decoded = { raw, folded, offsets, length };
  return decoded;
}

/* [start, end) of the units without the whitespace around them. */
static range trimmed_range(span units, size_t start, size_t end) {
  while (start < end && is_whitespace(units.items[start])) {
    start++;
  }
  while (end > start && is_whitespace(units.items[end - 1])) {
    end--;
  }
  range trimmed = { start, end };
  return trimmed;
}

static span trim_units(span units) {
  const range trimmed = trimmed_range(units, 0, units.length);
  return slice(units, trimmed.start, trimmed.end);
}

/* Nothing, or only whitespace. */
static bool is_empty_text(const text *value) {
  const range trimmed = trimmed_range(raw_of(value), 0, value->length);
  return trimmed.start == trimmed.end;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Patterns: what a term matches in one value. */

typedef enum element_kind {
  KIND_CHAR,
  KIND_SPACES,
  KIND_LAZY,
  KIND_GREEDY,
  KIND_NOT_AFTER,
  KIND_START,
  KIND_END,
  /* Like KIND_SPACES, but any run of separators: made only where separators are ignored. */
  KIND_SEPARATORS
} element_kind;

typedef struct element {
  element_kind kind;
  /*
   * KIND_CHAR: the alternatives, tried in order, laid out as in the accents table: each as its length and then
   * its items (folded code points; possibly none). NULL: the one alternative in `own`.
   */
  const int32_t *alternatives;
  size_t alternative_count;
  int32_t own[2];
  /* KIND_NOT_AFTER: what must not match anywhere from here on. */
  const struct element *excluded;
  size_t excluded_count;
  /* KIND_NOT_AFTER: whether a search for what is excluded remembers where it failed (remembers_failures). */
  bool excluded_remembers;
  /* The piece this element begins, or NONE. */
  size_t piece;
} element;

typedef struct element_list {
  element *items;
  size_t length;
  size_t capacity;
} element_list;

typedef struct unit_list {
  int32_t *items;
  size_t length;
  size_t capacity;
} unit_list;

typedef struct flag_list {
  bool *items;
  size_t length;
  size_t capacity;
} flag_list;

typedef enum search_type {
  TYPE_CONTAINS,
  TYPE_EQUALS,
  TYPE_NOT_EQUALS,
  TYPE_STARTS_WITH,
  TYPE_ENDS_WITH,
  TYPE_REGEX
} search_type;

/* "<", "<=", ">" and ">=". */
typedef enum relation {
  RELATION_BEFORE,
  RELATION_NOT_AFTER,
  RELATION_AFTER,
  RELATION_NOT_BEFORE
} relation;

typedef struct decimal {
  bool negative;
  span whole;
  span fraction;
} decimal;

/* How an operand compares (comparison_of). */
typedef enum operand_kind {
  OPERAND_DATE,
  OPERAND_VERSION,
  OPERAND_NUMBER,
  OPERAND_TEXT
} operand_kind;

/* A comparison with its operand read once (comparisonOf in the reference). */
typedef struct comparison {
  relation relation;
  /* What the value is compared with: the operand as written, without the "v" of a version. */
  span operand;
  operand_kind kind;
  /* OPERAND_NUMBER: the operand's value. */
  decimal number;
  /* OPERAND_NUMBER: neither negative nor with a decimal comma, so a value that is a version is compared as one. */
  bool plain_number;
} comparison;

/* One way a term can match: in the given columns (none: every column that is not `named_only`). */
typedef struct pattern {
  const element *elements;
  size_t element_count;
  /* The number of elements of its longest exclusion. */
  size_t longest_exclusion;
  /* Whether each piece is the text a wildcard covers. */
  const bool *wildcards;
  size_t piece_count;
  /* The written text, folded: what the term says without its markers. */
  span text;
  search_type type;
  const size_t *columns;
  size_t column_count;
  /* Tested instead of the elements. */
  bool compares;
  comparison comparison;
  /* A value matches when the elements do not (the literal notEquals). */
  bool inverted;
  /* Separators are ignored (jnsl_search_options.separators): the elements have KIND_SEPARATORS between written characters. */
  bool separators;
  /*
   * The elements with every written character standing only for itself, whatever its case: no accent
   * alternatives, no optional or implied spacing. A match of these is a direct match.
   */
  const element *strict;
  size_t strict_count;
  /*
   * ASCII text, folded, that every value the elements match must contain: the longest run of written characters
   * that have no alternatives. A value without it is not searched further. Empty when there is none.
   */
  const char *required;
  size_t required_length;
  /*
   * The runs of elements that are one plain letter whatever their accent (set_plain), longest first: `plain_runs`
   * has each run's first element and the one after its last, `plain` their letters, one run after another. A value
   * without one of them is not searched further.
   */
  const char *plain;
  const size_t *plain_runs;
  size_t plain_count;
  /* Whether a search remembers where it failed (remembers_failures). */
  bool remembers;
  /* What a typo match compares (set_typos): the plain form of each written character, and OPTIONAL_SPACE. */
  const int32_t *typo_units;
  size_t typo_unit_count;
  /* The most typos a match may have; 0 for a pattern that is only matched as written. */
  size_t most_typos;
} pattern;

/* A term matches when any of its patterns matches one of its columns, or, `negated`, when none does. */
typedef struct term {
  pattern patterns[2];
  size_t pattern_count;
  bool negated;
  /* Written with a leading "~" (or in a query that begins with "~~"): marked and ranked, but never removes a row. */
  bool mark_only;
  /* Written with a name ("tste:mint", "tste < 5") that is not one of the columns, so searched as text. */
  bool unknown_column;
  /* Where the term is in the query text. */
  range source;
} term;

static const bool NOT_A_WILDCARD[] = { false };

/* One alternative without items: it matches at its place and covers nothing. */
static const int32_t NO_ITEMS[] = { 0 };

static void push_unit(memory *owner, unit_list *list, int32_t unit) {
  int32_t *items = with_room(owner, list->items, list->length, &list->capacity, sizeof(int32_t));
  if (items != NULL) {
    list->items = items;
    items[list->length] = unit;
    list->length++;
  }
}

static void push_element(memory *owner, element_list *list, element added) {
  element *items = with_room(owner, list->items, list->length, &list->capacity, sizeof(element));
  if (items != NULL) {
    list->items = items;
    items[list->length] = added;
    list->length++;
  }
}

static void push_flag(memory *owner, flag_list *list, bool flag) {
  bool *items = with_room(owner, list->items, list->length, &list->capacity, sizeof(bool));
  if (items != NULL) {
    list->items = items;
    items[list->length] = flag;
    list->length++;
  }
}

static element element_of(element_kind kind) {
  element created;
  created.kind = kind;
  created.alternatives = NULL;
  created.alternative_count = 0;
  created.own[0] = 0;
  created.own[1] = 0;
  created.excluded = NULL;
  created.excluded_count = 0;
  created.excluded_remembers = false;
  created.piece = NONE;
  return created;
}

/* A written character with the alternatives it finds: what the accents table gives, or itself. */
static element char_element(int32_t folded) {
  element written = element_of(KIND_CHAR);
  const int32_t place = lookup_pair(JNSL_ACCENT_PLACES, JNSL_ACCENT_PLACES_COUNT, folded);
  if (place >= 0) {
    written.alternatives = &JNSL_ACCENTS[place + 1];
    written.alternative_count = (size_t)JNSL_ACCENTS[place];
    return written;
  }
  written.own[0] = 1;
  written.own[1] = folded;
  written.alternative_count = 1;
  return written;
}

/*
 * Whether a unit can only be the first alternative of a character, given that one's items: both are ASCII, and the
 * accents table gives an ASCII character no other ASCII alternative. Most units of most values are settled by this.
 */
static bool only_first_can_find(const int32_t *items, int32_t unit) {
  return unit < 0x80 && items[0] == 1 && items[1] < 0x80;
}

static bool is_lower_or_digit(int32_t code_point) {
  return (code_point >= 0x61 && code_point <= 0x7a) || (code_point >= 0x30 && code_point <= 0x39);
}

static bool is_upper(int32_t code_point) {
  return code_point >= 0x41 && code_point <= 0x5a;
}

/*
 * Adds written text as elements: camel case counts as words ("orderDate" is "order Date"), any whitespace is
 * optional whitespace, and every character finds its accent alternatives. `strict`: every character as it is
 * written, only its case is free.
 */
static void literal_elements(memory *owner, span written, bool strict, bool separators, element_list *elements) {
  bool spaced = false;
  /* The list may hold elements of other pieces: only this call's count. */
  const size_t first = elements->length;
  for (size_t index = 0; index < written.length; index++) {
    const int32_t code_point = written.items[index];
    if (strict) {
      element itself = element_of(KIND_CHAR);
      itself.own[0] = 1;
      itself.own[1] = fold(code_point);
      itself.alternative_count = 1;
      push_element(owner, elements, itself);
      continue;
    }
    if (separators ? is_separator(code_point) : is_whitespace(code_point)) {
      if (!spaced) {
        push_element(owner, elements, element_of(separators ? KIND_SEPARATORS : KIND_SPACES));
        spaced = true;
      }
      continue;
    }
    if (index > 0 && is_upper(code_point) && is_lower_or_digit(written.items[index - 1])) {
      if (!spaced || !separators) {
        push_element(owner, elements, element_of(separators ? KIND_SEPARATORS : KIND_SPACES));
      }
    } else if (separators && !spaced && elements->length > first) {
      /* Where separators are ignored, a value's may stand between any two written characters. */
      push_element(owner, elements, element_of(KIND_SEPARATORS));
    }
    spaced = false;
    push_element(owner, elements, char_element(fold(code_point)));
  }
}

/* The matcher's memory for a list of elements: a place per element and one more in each. */
typedef struct places {
  /* Where each element begins and, last, where the match ends. */
  size_t *positions;
  /* What each element tries next. */
  size_t *tried;
} places;

static const places NO_PLACES = { NULL, NULL };

/* The most places a search remembers failures in: beyond it, it searches without remembering. */
#define MOST_REMEMBERED ((size_t)1 << 22)

/* As many elements that can cover more or less of a value make remembering failures worth it. */
#define MOST_VARYING 6

/*
 * Whether a search for the elements remembers where it failed: when they have a wildcard, or enough elements that
 * can cover more or less (optional whitespace, a character with alternatives of different lengths) for the same
 * places to be reached in many ways.
 */
static bool remembers_failures(const element *elements, size_t count) {
  size_t varying = 0;
  for (size_t index = 0; index < count; index++) {
    const element *current = &elements[index];
    if (current->kind == KIND_LAZY || current->kind == KIND_GREEDY) {
      return true;
    }
    bool varies = current->kind == KIND_SPACES || current->kind == KIND_SEPARATORS;
    if (current->kind == KIND_CHAR && current->alternatives != NULL) {
      const int32_t *items = current->alternatives;
      const int32_t first_length = items[0];
      for (size_t alternative = 0; alternative < current->alternative_count; alternative++) {
        if (items[0] != first_length) {
          varies = true;
        }
        items += 1 + (size_t)items[0];
      }
    }
    if (varies) {
      varying++;
      if (varying >= MOST_VARYING) {
        return true;
      }
    }
  }
  return false;
}

static bool matches_from(const element *elements, size_t count, const text *value, size_t position, places scratch, unsigned char *failed);

/*
 * The end of the match of the elements that starts at `start`, or NONE. `own` is the matcher's memory for these
 * elements, `for_excluded` that for the elements of their exclusions, and `excluded_failed` (or NULL) has, for each
 * element that is an exclusion, where the search for what it excludes has failed. `failed` (or NULL) is where this search of
 * the value has failed: a place per element and position. An element that could not be matched from a position
 * cannot be matched from it later either, however the search got there, so it is not tried again. That changes no
 * answer; without it, wildcards make a search try the same places over and over.
 *
 * The elements are matched one after another. Each remembers what it tries next: when a later element fails, the one
 * before it tries its next possibility (the next alternative; less whitespace; more, or less, of a wildcard), and
 * when it has none left, the one before that does. So the first complete possibility in that order is found.
 * There is no recursion: how long a query is does not limit what can be searched.
 */
static size_t run(const element *elements, size_t count, const text *value, size_t start, places own, places for_excluded, unsigned char *const *excluded_failed, unsigned char *failed) {
  size_t *positions = own.positions;
  size_t *tried = own.tried;
  const int32_t *folded = value->folded;
  const size_t length = value->length;
  const size_t width = length + 1;
  size_t index = 0;
  bool entering = true;
  positions[0] = start;
  for (;;) {
    if (index == count) {
      return positions[count];
    }
    const element *current = &elements[index];
    const size_t position = positions[index];
    size_t end = NONE;
    if (entering && failed != NULL && failed[index * width + position] != 0) {
      /* Known to fail from here. */
    } else if (current->kind == KIND_CHAR) {
      /* tried: the next alternative. */
      size_t alternative = entering ? 0 : tried[index];
      const int32_t *items = current->alternatives != NULL ? current->alternatives : current->own;
      if (current->alternative_count > 0 && position < length && only_first_can_find(items, folded[position])) {
        end = alternative == 0 && items[1] == folded[position] ? position + 1 : NONE;
        alternative = current->alternative_count;
      }
      for (size_t skipped = 0; skipped < alternative && alternative < current->alternative_count; skipped++) {
        items += 1 + (size_t)items[0];
      }
      while (alternative < current->alternative_count && end == NONE) {
        const size_t item_count = (size_t)items[0];
        size_t at = position;
        bool matched = true;
        for (size_t item = 1; item <= item_count; item++) {
          if (at >= length || folded[at] != items[item]) {
            matched = false;
            break;
          }
          at++;
        }
        if (matched) {
          end = at;
        }
        items += 1 + item_count;
        alternative++;
      }
      tried[index] = alternative;
    } else if (current->kind == KIND_SPACES || current->kind == KIND_SEPARATORS) {
      /* tried: one more than the end to try next, from the most whitespace (or separators) down to none. */
      if (entering) {
        size_t most = position;
        while (most < length && (current->kind == KIND_SPACES ? is_whitespace(folded[most]) : is_separator(folded[most]))) {
          most++;
        }
        tried[index] = most + 1;
      }
      if (tried[index] > position) {
        tried[index]--;
        end = tried[index];
      }
    } else if (current->kind == KIND_LAZY) {
      /* tried: the end to try next, from nothing up to the rest of the value. */
      if (entering) {
        tried[index] = position;
      }
      if (tried[index] <= length) {
        end = tried[index];
        tried[index]++;
      }
    } else if (current->kind == KIND_GREEDY) {
      /* tried: one more than the end to try next, from the rest of the value down to nothing. */
      if (entering) {
        tried[index] = length + 1;
      }
      if (tried[index] > position) {
        tried[index]--;
        end = tried[index];
      }
    } else if (entering) {
      /* One possibility each, covering nothing. */
      if (current->kind == KIND_NOT_AFTER) {
        unsigned char *remembered = excluded_failed != NULL ? excluded_failed[index] : NULL;
        end = matches_from(current->excluded, current->excluded_count, value, position, for_excluded, remembered) ? NONE : position;
      } else if (current->kind == KIND_START) {
        end = position == 0 ? position : NONE;
      } else {
        end = position == length ? position : NONE;
      }
    }
    if (end != NONE) {
      index++;
      positions[index] = end;
      entering = true;
    } else {
      if (failed != NULL) {
        failed[index * width + position] = 1;
      }
      if (index == 0) {
        return NONE;
      }
      index--;
      entering = false;
    }
  }
}

/*
 * Whether the elements, which have no exclusions of their own, match at some position from `position` on. `failed`
 * (or NULL) is where the search for them has failed in this value. (The reference begins it anew for every position
 * asked about; what failed stays failed, so here it is kept for the whole search of the value.)
 */
static bool matches_from(const element *elements, size_t count, const text *value, size_t position, places scratch, unsigned char *failed) {
  for (size_t at = position; at <= value->length; at++) {
    if (run(elements, count, value, at, scratch, NO_PLACES, NULL, failed) != NONE) {
      return true;
    }
  }
  return false;
}

/* No written character has more alternatives than this; one that had would only make every start be tried. */
#define MOST_FIRST_UNITS 64

/*
 * A search of one value for a list of elements, with the memory it needs, which is allocated when the first start
 * is tried (so a value in which no match can begin costs nothing) and used for every start after it. The reference
 * allocates in find; here one search serves every find of the same elements in the same value: what failed stays
 * failed.
 */
typedef struct matcher {
  memory *owner;
  const element *elements;
  size_t count;
  size_t longest_exclusion;
  bool remembers;
  const text *value;
  /* The units a match can begin with: a position with another unit need not be tried. */
  int32_t first[MOST_FIRST_UNITS];
  size_t first_count;
  /* A match can begin with anything, or with nothing. */
  bool begins_anywhere;
  /* run's memory, once it is allocated (`ready`). */
  bool ready;
  places own;
  places excluded;
  unsigned char *failed;
  /* For each element that is an exclusion whose search remembers: where that search has failed. NULL without any. */
  unsigned char **excluded_failed;
} matcher;

/*
 * The units a match of the elements can begin with (firstUnits in the reference); `begins_anywhere` when it can
 * begin with anything, or with nothing.
 */
static void first_units(matcher *search) {
  search->first_count = 0;
  search->begins_anywhere = true;
  if (search->count == 0 || search->elements[0].kind != KIND_CHAR || search->elements[0].alternative_count > MOST_FIRST_UNITS) {
    return;
  }
  const element *beginning = &search->elements[0];
  const int32_t *items = beginning->alternatives != NULL ? beginning->alternatives : beginning->own;
  for (size_t alternative = 0; alternative < beginning->alternative_count; alternative++) {
    if (items[0] == 0) {
      return;
    }
    search->first[alternative] = items[1];
    items += 1 + (size_t)items[0];
  }
  search->first_count = beginning->alternative_count;
  search->begins_anywhere = false;
}

static matcher matcher_of(memory *owner, const element *elements, size_t count, size_t longest_exclusion, bool remembers, const text *value) {
  matcher search;
  search.owner = owner;
  search.elements = elements;
  search.count = count;
  search.longest_exclusion = longest_exclusion;
  search.remembers = remembers;
  search.value = value;
  search.ready = false;
  search.own = NO_PLACES;
  search.excluded = NO_PLACES;
  search.failed = NULL;
  search.excluded_failed = NULL;
  first_units(&search);
  return search;
}

/* Whether a match can begin at `start`, by its first units. */
static bool can_begin(const matcher *search, size_t start) {
  if (search->begins_anywhere) {
    return true;
  }
  if (start >= search->value->length) {
    return false;
  }
  const int32_t unit = search->value->folded[start];
  if (unit < 0x80 && search->first[0] < 0x80) {
    /* only_first_can_find */
    return search->first[0] == unit;
  }
  for (size_t index = 0; index < search->first_count; index++) {
    if (search->first[index] == unit) {
      return true;
    }
  }
  return false;
}

/* Room to remember failures in for `count` elements in a value of `width` positions; NULL when that is too much, or memory has run out. */
static unsigned char *new_failures(memory *owner, size_t count, size_t width) {
  if (count == 0 || width > MOST_REMEMBERED / count) {
    return NULL;
  }
  unsigned char *failed = memory_allocate(owner, count * width, sizeof(unsigned char));
  if (failed != NULL) {
    memset(failed, 0, count * width);
  }
  return failed;
}

/* Allocates the search's memory, if it is not there yet; false when memory has run out. */
static bool prepare(matcher *search) {
  if (search->ready) {
    return true;
  }
  const size_t count = search->count + 1;
  const size_t excluded_count = search->longest_exclusion + 1;
  size_t *all = memory_allocate(search->owner, 2 * count + 2 * excluded_count, sizeof(size_t));
  if (all == NULL) {
    return false;
  }
  search->own.positions = all;
  search->own.tried = all + count;
  search->excluded.positions = all + 2 * count;
  search->excluded.tried = all + 2 * count + excluded_count;
  /* Where the search has failed (failures in the reference): a place per element and position. */
  const size_t width = search->value->length + 1;
  if (search->remembers) {
    search->failed = new_failures(search->owner, search->count, width);
  }
  for (size_t index = 0; index < search->count; index++) {
    const element *current = &search->elements[index];
    if (!current->excluded_remembers) {
      continue;
    }
    if (search->excluded_failed == NULL) {
      search->excluded_failed = memory_allocate(search->owner, search->count, sizeof(unsigned char *));
      for (size_t each = 0; search->excluded_failed != NULL && each < search->count; each++) {
        search->excluded_failed[each] = NULL;
      }
    }
    if (search->excluded_failed != NULL) {
      search->excluded_failed[index] = new_failures(search->owner, current->excluded_count, width);
    }
  }
  if (search->owner->failed) {
    return false;
  }
  search->ready = true;
  return true;
}

/*
 * The end of the match that starts at `start`, or NONE. `bounds` (or NULL) gets where each piece starts and, last,
 * where the match ends.
 */
static size_t match_at(matcher *search, size_t start, size_t *bounds) {
  if (!prepare(search)) {
    return NONE;
  }
  const size_t end = run(search->elements, search->count, search->value, start, search->own, search->excluded, search->excluded_failed, search->failed);
  if (end != NONE && bounds != NULL) {
    size_t piece = 0;
    for (size_t index = 0; index < search->count; index++) {
      if (search->elements[index].piece != NONE) {
        bounds[piece] = search->own.positions[index];
        piece++;
      }
    }
    bounds[piece] = end;
  }
  return end;
}

/* Where the first match at or after `from` starts, with its end; NONE without one. */
static size_t find(matcher *search, size_t from, size_t *end) {
  for (size_t start = from; start <= search->value->length; start++) {
    if (!can_begin(search, start)) {
      continue;
    }
    *end = match_at(search, start, NULL);
    if (*end != NONE) {
      return start;
    }
    if (search->owner->failed) {
      break;
    }
  }
  return NONE;
}

/*
 * Whether the value has the text every match needs (the pattern's `required`): checked on the value's bytes,
 * before it is decoded, so most values that cannot match cost one scan. An ASCII character is only ever its own
 * unit or that of its other case, so the units a match needs are in the value as these bytes, next to each other.
 */
static bool has_required(const char *bytes, size_t length, const char *required, size_t required_length) {
  if (required_length == 0) {
    return true;
  }
  if (length < required_length) {
    return false;
  }
  const char first = required[0];
  const char other_case = first >= 'a' && first <= 'z' ? (char)(first - 0x20) : first;
  const size_t last = length - required_length;
  for (size_t start = 0; start <= last; start++) {
    if (bytes[start] != first && bytes[start] != other_case) {
      continue;
    }
    size_t same = 1;
    while (same < required_length) {
      const char byte = bytes[start + same];
      const char folded = byte >= 'A' && byte <= 'Z' ? (char)(byte + 0x20) : byte;
      if (folded != required[same]) {
        break;
      }
      same++;
    }
    if (same == required_length) {
      return true;
    }
  }
  return false;
}

/*
 * The longest run of elements that are one ASCII character without alternatives, as text; `length` gets its
 * length.
 */
static const char *required_text(memory *owner, const element *elements, size_t count, size_t *length) {
  size_t longest_start = 0;
  size_t longest = 0;
  size_t current = 0;
  for (size_t index = 0; index < count; index++) {
    const element *written = &elements[index];
    if (written->kind == KIND_CHAR && written->alternatives == NULL && written->alternative_count == 1 && written->own[1] >= 0 && written->own[1] < 0x80) {
      current++;
      if (current > longest) {
        longest = current;
        longest_start = index + 1 - current;
      }
    } else {
      current = 0;
    }
  }
  *length = 0;
  if (longest == 0) {
    return NULL;
  }
  char *required = memory_allocate(owner, longest, sizeof(char));
  if (required == NULL) {
    return NULL;
  }
  for (size_t index = 0; index < longest; index++) {
    required[index] = (char)elements[longest_start + index].own[1];
  }
  *length = longest;
  return required;
}

/* The base letter of a folded code point: without its accents. */
static int32_t strip_accents(int32_t folded) {
  const int32_t base = lookup_pair(JNSL_STRIP, JNSL_STRIP_COUNT, folded);
  return base < 0 ? folded : base;
}

/*
 * The ASCII letter this folded unit is a form of (å, ã and æ are "a"), whose written character so finds the unit; the
 * unit itself when it is ASCII; else -1 (plainLetterOf).
 */
static int32_t plain_letter_of(int32_t unit) {
  if (unit < 0x80) {
    return unit;
  }
  const int32_t base = fold(strip_accents(unit));
  return base >= 0x61 && base <= 0x7a ? base : -1;
}

/* The plain letter every alternative of the element is, or -1. */
static int32_t plain_letter_of_element(const element *written) {
  if (written->kind != KIND_CHAR) {
    return -1;
  }
  const int32_t *items = written->alternatives != NULL ? written->alternatives : written->own;
  int32_t letter = -1;
  for (size_t alternative = 0; alternative < written->alternative_count; alternative++) {
    const int32_t found = items[0] == 1 && items[1] >= 0 ? plain_letter_of(items[1]) : -1;
    if (found < 0 || (alternative > 0 && found != letter)) {
      return -1;
    }
    letter = found;
    items += 1 + (size_t)items[0];
  }
  return letter;
}

/*
 * The pattern's plain runs (setPlain): each run of elements that are one plain letter, whatever their accent,
 * longest first; a run with the same letters as one before it, or as `required`, is left out.
 */
static void set_plain(memory *owner, pattern *built) {
  const size_t count = built->element_count;
  char *letters = memory_allocate(owner, count + 1, sizeof(char));
  size_t *runs = memory_allocate(owner, 2 * (count + 1), sizeof(size_t));
  if (letters == NULL || runs == NULL) {
    return;
  }
  size_t run_count = 0;
  size_t total = 0;
  size_t start = NONE;
  for (size_t index = 0; index <= count; index++) {
    const int32_t letter = index < count ? plain_letter_of_element(&built->elements[index]) : -1;
    if (letter >= 0) {
      letters[index] = (char)letter;
      if (start == NONE) {
        start = index;
      }
      continue;
    }
    if (start == NONE) {
      continue;
    }
    const size_t length = index - start;
    /* The text without alternatives is checked first, on its own. */
    bool seen = length == built->required_length && memcmp(&letters[start], built->required, length) == 0;
    for (size_t run = 0; run < run_count && !seen; run++) {
      seen = runs[2 * run + 1] - runs[2 * run] == length && memcmp(&letters[runs[2 * run]], &letters[start], length) == 0;
    }
    if (!seen) {
      /* Longest first; a run as long as one before it after that one. */
      size_t at = run_count;
      while (at > 0 && runs[2 * at - 1] - runs[2 * at - 2] < length) {
        runs[2 * at] = runs[2 * at - 2];
        runs[2 * at + 1] = runs[2 * at - 1];
        at--;
      }
      runs[2 * at] = start;
      runs[2 * at + 1] = index;
      run_count++;
      total += length;
    }
    start = NONE;
  }
  char *plain = memory_allocate(owner, total, sizeof(char));
  if (plain == NULL) {
    return;
  }
  size_t written = 0;
  for (size_t run = 0; run < run_count; run++) {
    memcpy(&plain[written], &letters[runs[2 * run]], runs[2 * run + 1] - runs[2 * run]);
    written += runs[2 * run + 1] - runs[2 * run];
  }
  built->plain = plain;
  built->plain_runs = runs;
  built->plain_count = run_count;
}

static bool is_ascii(const char *bytes, size_t length) {
  for (size_t index = 0; index < length; index++) {
    if ((unsigned char)bytes[index] >= 0x80) {
      return false;
    }
  }
  return true;
}

#define REQUIRED_MISSING 0
#define REQUIRED_FOUND 1
/* The value has more than ASCII, and a plain run was not in it as written: its units tell (has_plain_units). */
#define REQUIRED_IN_UNITS 2

/*
 * Whether the value may have a plain run, some of its letters with accents: somewhere, each letter is itself or some
 * character beyond ASCII, with any combining marks after it. Told from the bytes, so that few values are decoded in vain.
 */
static bool may_have_accented(const char *bytes, size_t length, const char *letters, size_t count) {
  const unsigned char *units = (const unsigned char *)bytes;
  for (size_t start = 0; start < length; start++) {
    size_t at = start;
    size_t letter = 0;
    while (letter < count && at < length) {
      const unsigned char wanted = (unsigned char)letters[letter];
      const bool is_letter = wanted >= 0x61 && wanted <= 0x7a;
      if (units[at] < 0x80) {
        if ((is_letter ? units[at] | 0x20 : units[at]) != wanted) {
          break;
        }
        at++;
      } else {
        if (!is_letter) {
          break;
        }
        at++;
        while (at < length && (units[at] & 0xc0) == 0x80) {
          at++;
        }
      }
      while (at + 1 < length && (units[at] == 0xcc || units[at] == 0xcd)) {
        at += 2;
      }
      letter++;
    }
    if (letter == count) {
      return true;
    }
  }
  return false;
}

/*
 * Whether the value has the plain runs (requiredIn after the text without alternatives): a run with letters that
 * also find accented units is only in an ASCII value as written; in another, it may be written with those units.
 */
static int plain_in_bytes(const pattern *tested, const char *bytes, size_t length) {
  const char *letters = tested->plain;
  for (size_t run = 0; run < tested->plain_count; run++) {
    const size_t run_length = tested->plain_runs[2 * run + 1] - tested->plain_runs[2 * run];
    if (!has_required(bytes, length, letters, run_length)) {
      return is_ascii(bytes, length) || !may_have_accented(bytes, length, letters, run_length) ? REQUIRED_MISSING : REQUIRED_IN_UNITS;
    }
    letters += run_length;
  }
  return REQUIRED_FOUND;
}

/* Whether an element of a plain run, whose alternatives are single units, finds this one. */
static bool finds_unit(const element *written, int32_t unit) {
  const int32_t *items = written->alternatives != NULL ? written->alternatives : written->own;
  if (only_first_can_find(items, unit)) {
    return items[1] == unit;
  }
  for (size_t alternative = 0; alternative < written->alternative_count; alternative++) {
    if (items[1] == unit) {
      return true;
    }
    items += 1 + (size_t)items[0];
  }
  return false;
}

/* Whether the value's units have every plain run: units that the run's elements find, one each, next to each other. */
static bool has_plain_units(const pattern *tested, const text *value) {
  for (size_t run = 0; run < tested->plain_count; run++) {
    const size_t first = tested->plain_runs[2 * run];
    const size_t length = tested->plain_runs[2 * run + 1] - first;
    bool found = false;
    for (size_t start = 0; start + length <= value->length && !found; start++) {
      size_t at = 0;
      while (at < length && finds_unit(&tested->elements[first + at], value->folded[start + at])) {
        at++;
      }
      found = at == length;
    }
    if (!found) {
      return false;
    }
  }
  return true;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Comparisons: `t < 2026-12-05`. */

#define DIGIT_0 0x30
#define DIGIT_9 0x39

static bool is_digit(int32_t code_point) {
  return code_point >= DIGIT_0 && code_point <= DIGIT_9;
}

/* The position after `count` digits at `at`, or NONE when there are fewer. */
static size_t digits(span units, size_t at, size_t count) {
  for (size_t index = 0; index < count; index++) {
    if (at + index >= units.length || !is_digit(units.items[at + index])) {
      return NONE;
    }
  }
  return at + count;
}

/*
 * The end of a date and time at `at`, as far as it is written: YYYY-MM, then -DD, then "T" or a space and HH,
 * then :MM, then :SS. NONE without at least YYYY-MM.
 */
static size_t date_end(span units, size_t at) {
  static const int32_t separators[] = { 0x2d, -1, 0x3a, 0x3a };
  size_t end = digits(units, at, 4);
  if (end == NONE || end >= units.length || units.items[end] != 0x2d) {
    return NONE;
  }
  end = digits(units, end + 1, 2);
  if (end == NONE) {
    return NONE;
  }
  for (size_t part = 0; part < sizeof(separators) / sizeof(separators[0]); part++) {
    if (end >= units.length) {
      break;
    }
    const int32_t separator = units.items[end];
    const bool fits = part == 1 ? separator == 0x54 || separator == 0x20 : separator == separators[part];
    const size_t next = fits ? digits(units, end + 1, 2) : NONE;
    if (next == NONE) {
      break;
    }
    end = next;
  }
  return end;
}

/*
 * The end of digits and then any ".digits" groups at `at`; `groups` (or NULL) gets the number of groups.
 * NONE without a digit.
 */
static size_t dotted_end(span units, size_t at, size_t *groups) {
  size_t end = at;
  while (end < units.length && is_digit(units.items[end])) {
    end++;
  }
  if (end == at) {
    return NONE;
  }
  size_t count = 0;
  while (end + 1 < units.length && units.items[end] == 0x2e && is_digit(units.items[end + 1])) {
    end++;
    while (end < units.length && is_digit(units.items[end])) {
      end++;
    }
    count++;
  }
  if (groups != NULL) {
    *groups = count;
  }
  return end;
}

static size_t skip_whitespace(span units, size_t at) {
  while (at < units.length && is_whitespace(units.items[at])) {
    at++;
  }
  return at;
}

/* "v" or "V", which may stand before a version. */
static bool is_version_letter(int32_t code_point) {
  return code_point == 0x76 || code_point == 0x56;
}

/* Digits as a number: -1, 0 or 1 for a before, equal to or after b, whatever their length or leading zeros. */
static int compare_digits(span a, span b) {
  size_t start_a = 0;
  while (start_a + 1 < a.length && a.items[start_a] == DIGIT_0) {
    start_a++;
  }
  size_t start_b = 0;
  while (start_b + 1 < b.length && b.items[start_b] == DIGIT_0) {
    start_b++;
  }
  const size_t length_a = a.length - start_a;
  const size_t length_b = b.length - start_b;
  if (length_a != length_b) {
    return length_a < length_b ? -1 : 1;
  }
  for (size_t index = 0; index < length_a; index++) {
    const int32_t digit_a = a.items[start_a + index];
    const int32_t digit_b = b.items[start_b + index];
    if (digit_a != digit_b) {
      return digit_a < digit_b ? -1 : 1;
    }
  }
  return 0;
}

/*
 * The part of `units` that begins at `*at`, up to the next separator or the end; `*at` moves past it.
 * False when there are no more parts. (The reference's splitUnits, one part at a time.)
 */
static bool next_part(span units, int32_t separator, size_t *at, span *part) {
  if (*at > units.length) {
    return false;
  }
  size_t end = *at;
  while (end < units.length && units.items[end] != separator) {
    end++;
  }
  *part = slice(units, *at, end);
  *at = end + 1;
  return true;
}

/* Versions part by part, a missing part as 0: 1.8 is 1.8.0, before 1.8.7. */
static int compare_versions(span a, span b) {
  static const int32_t zero_digit[] = { DIGIT_0 };
  const span zero = { zero_digit, 1 };
  size_t at_a = 0;
  size_t at_b = 0;
  for (;;) {
    span part_a = zero;
    span part_b = zero;
    const bool more_a = next_part(a, 0x2e, &at_a, &part_a);
    const bool more_b = next_part(b, 0x2e, &at_b, &part_b);
    if (!more_a && !more_b) {
      return 0;
    }
    const int order = compare_digits(part_a, part_b);
    if (order != 0) {
      return order;
    }
  }
}

/* A number as written: "-", digits (whitespace between them ignored) and "." or "," with decimals. */
static decimal parse_decimal(memory *owner, span units) {
  decimal parsed = { false, { NULL, 0 }, { NULL, 0 } };
  /* One list for both: every digit of the whole part is written before those of the fraction. */
  int32_t *found = memory_allocate(owner, units.length, sizeof(int32_t));
  if (found == NULL) {
    return parsed;
  }
  size_t whole = 0;
  size_t fraction = 0;
  bool in_fraction = false;
  for (size_t index = 0; index < units.length; index++) {
    const int32_t code_point = units.items[index];
    if (code_point == 0x2d) {
      parsed.negative = true;
    } else if (code_point == 0x2e || code_point == 0x2c) {
      in_fraction = true;
    } else if (is_digit(code_point)) {
      found[whole + fraction] = code_point;
      if (in_fraction) {
        fraction++;
      } else {
        whole++;
      }
    }
  }
  while (fraction > 0 && found[whole + fraction - 1] == DIGIT_0) {
    fraction--;
  }
  bool is_zero = fraction == 0;
  for (size_t index = 0; index < whole; index++) {
    if (found[index] != DIGIT_0) {
      is_zero = false;
    }
  }
  if (is_zero) {
    parsed.negative = false;
  }
  parsed.whole.items = found;
  parsed.whole.length = whole;
  parsed.fraction.items = found + whole;
  parsed.fraction.length = fraction;
  return parsed;
}

/* -1, 0 or 1 for a before, equal to or after b, exactly: no floating point. */
static int compare_decimals(decimal a, decimal b) {
  if (a.negative != b.negative) {
    return a.negative ? -1 : 1;
  }
  int order = compare_digits(a.whole, b.whole);
  if (order == 0) {
    for (size_t index = 0; index < a.fraction.length || index < b.fraction.length; index++) {
      const int32_t digit_a = index < a.fraction.length ? a.fraction.items[index] : DIGIT_0;
      const int32_t digit_b = index < b.fraction.length ? b.fraction.items[index] : DIGIT_0;
      if (digit_a != digit_b) {
        order = digit_a < digit_b ? -1 : 1;
        break;
      }
    }
  }
  return a.negative ? -order : order;
}

/* The end of an operand that is a number ("-"? digits, then "." or "," and digits), or NONE. */
static size_t operand_number_end(span operand) {
  size_t at = operand.length > 0 && operand.items[0] == 0x2d ? 1 : 0;
  const size_t first = at;
  while (at < operand.length && is_digit(operand.items[at])) {
    at++;
  }
  if (at == first) {
    return NONE;
  }
  if (at + 1 < operand.length && (operand.items[at] == 0x2e || operand.items[at] == 0x2c) && is_digit(operand.items[at + 1])) {
    at++;
    while (at < operand.length && is_digit(operand.items[at])) {
      at++;
    }
  }
  return at;
}

/*
 * The end of the number a value starts with at `at`: "-"? a digit, digits and whitespace, then "." or "," and
 * digits. NONE without one.
 */
static size_t value_number_end(span value, size_t at) {
  if (at < value.length && value.items[at] == 0x2d) {
    at++;
  }
  if (at >= value.length || !is_digit(value.items[at])) {
    return NONE;
  }
  while (at < value.length && (is_digit(value.items[at]) || is_whitespace(value.items[at]))) {
    at++;
  }
  if (at + 1 < value.length && (value.items[at] == 0x2e || value.items[at] == 0x2c) && is_digit(value.items[at + 1])) {
    at++;
    while (at < value.length && is_digit(value.items[at])) {
      at++;
    }
  }
  return at;
}

static int compare_units(span a, span b);

#define ORDER_NONE 2

/* A comparison with its operand read once: what kind of operand it is decides how every value is compared. */
static comparison comparison_of(memory *owner, relation meaning, span written) {
  /* "v1.8" is the version 1.8: a "v" before a dotted number is not part of it. */
  span operand = written;
  if (written.length > 0 && is_version_letter(written.items[0])) {
    size_t groups = 0;
    if (dotted_end(written, 1, &groups) == written.length && groups >= 1) {
      operand = slice(written, 1, written.length);
    }
  }
  const decimal no_number = { false, { NULL, 0 }, { NULL, 0 } };
  comparison made = { meaning, operand, OPERAND_TEXT, no_number, false };
  size_t operand_groups = 0;
  if (date_end(operand, 0) == operand.length) {
    made.kind = OPERAND_DATE;
  } else if (dotted_end(operand, 0, &operand_groups) == operand.length && operand_groups >= 2) {
    made.kind = OPERAND_VERSION;
  } else if (operand_number_end(operand) == operand.length) {
    made.kind = OPERAND_NUMBER;
    made.number = parse_decimal(owner, operand);
    made.plain_number = true;
    for (size_t index = 0; index < operand.length; index++) {
      if (operand.items[index] == 0x2d || operand.items[index] == 0x2c) {
        made.plain_number = false;
      }
    }
  }
  return made;
}

/* How the value orders against the operand: -1 before, 0 equal, 1 after; ORDER_NONE when they cannot be compared. */
static int order_against(memory *owner, const comparison *compared, const text *value_text) {
  if (is_empty_text(value_text)) {
    return -1;
  }
  const span value = raw_of(value_text);
  const size_t start = skip_whitespace(value, 0);
  const span operand = compared->operand;

  /* A date, at the operand's precision. */
  if (compared->kind == OPERAND_DATE) {
    const size_t end = date_end(value, start);
    if (end == NONE) {
      return ORDER_NONE;
    }
    const size_t length = end - start < operand.length ? end - start : operand.length;
    for (size_t index = 0; index < length; index++) {
      const int32_t a = value.items[start + index] == 0x54 ? 0x20 : value.items[start + index];
      const int32_t b = operand.items[index] == 0x54 ? 0x20 : operand.items[index];
      if (a != b) {
        return a < b ? -1 : 1;
      }
    }
    return end - start < operand.length ? -1 : 0;
  }

  /* A version: two dots or more. */
  if (compared->kind == OPERAND_VERSION) {
    const size_t at = start < value.length && is_version_letter(value.items[start]) ? start + 1 : start;
    const size_t end = dotted_end(value, at, NULL);
    return end == NONE ? ORDER_NONE : compare_versions(slice(value, at, end), operand);
  }

  /* A number; a value that is a version is compared as one, unless the operand is negative or has a decimal comma. */
  if (compared->kind == OPERAND_NUMBER) {
    if (compared->plain_number) {
      const size_t at = start < value.length && is_version_letter(value.items[start]) ? start + 1 : start;
      size_t groups = 0;
      const size_t end = dotted_end(value, at, &groups);
      if (end != NONE && groups >= 2) {
        return compare_versions(slice(value, at, end), operand);
      }
    }
    const size_t end = value_number_end(value, start);
    if (end == NONE) {
      return ORDER_NONE;
    }
    return compare_decimals(parse_decimal(owner, slice(value, start, end)), compared->number);
  }

  /* Text, by the collation. */
  return compare_units(trim_units(value), operand);
}

static bool holds(memory *owner, const comparison *compared, const text *value) {
  const int order = order_against(owner, compared, value);
  if (order == ORDER_NONE) {
    return false;
  }
  if (compared->relation == RELATION_BEFORE) {
    return order < 0;
  }
  if (compared->relation == RELATION_NOT_AFTER) {
    return order <= 0;
  }
  if (compared->relation == RELATION_AFTER) {
    return order > 0;
  }
  return order >= 0;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Collation: text in alphabetical order. */

#define CLASS_OTHER 0
#define CLASS_NUMBER 1
#define CLASS_LETTER 2

/* Whether a code point outside ASCII is a letter. */
static bool is_letter(int32_t code_point) {
  size_t low = 0;
  size_t high = JNSL_LETTERS_COUNT / 2;
  while (low < high) {
    const size_t middle = low + (high - low) / 2;
    if (code_point < JNSL_LETTERS[middle * 2]) {
      high = middle;
    } else if (code_point > JNSL_LETTERS[middle * 2 + 1]) {
      low = middle + 1;
    } else {
      return true;
    }
  }
  return false;
}

/*
 * A unit's weight among letters, or -1 when it is no letter: that of its base letter, accents do not count.
 */
static int32_t letter_weight(int32_t code_point) {
  const int32_t folded = fold(code_point);
  const int32_t base = fold(strip_accents(folded));
  if (base >= 0x61 && base <= 0x7a) {
    return base - 0x60;
  }
  if (base >= 0x80 && is_letter(base)) {
    return 1000 + base;
  }
  return -1;
}

/*
 * The weight of a unit that is no letter or digit: whitespace first, then ASCII punctuation in its order, then
 * the rest by code point.
 */
static int32_t other_weight(int32_t code_point) {
  if (is_whitespace(code_point)) {
    return 0;
  }
  for (size_t index = 0; index < JNSL_PUNCTUATION_COUNT; index++) {
    if (JNSL_PUNCTUATION[index] == code_point) {
      return 1 + (int32_t)index;
    }
  }
  return 1000 + fold(code_point);
}

/*
 * -1, 0 or 1 for a before, equal to or after b: whitespace, punctuation and symbols first, then numbers by value,
 * then letters whatever their case and accents (a-z), then other letters;
 * text that begins another comes first.
 */
static int compare_units(span a, span b) {
  size_t index_a = 0;
  size_t index_b = 0;
  while (index_a < a.length && index_b < b.length) {
    const bool digit_a = is_digit(a.items[index_a]);
    const bool digit_b = is_digit(b.items[index_b]);
    const int32_t weight_a = digit_a ? -1 : letter_weight(a.items[index_a]);
    const int32_t weight_b = digit_b ? -1 : letter_weight(b.items[index_b]);
    const int class_a = digit_a ? CLASS_NUMBER : weight_a >= 0 ? CLASS_LETTER : CLASS_OTHER;
    const int class_b = digit_b ? CLASS_NUMBER : weight_b >= 0 ? CLASS_LETTER : CLASS_OTHER;
    if (class_a != class_b) {
      return class_a < class_b ? -1 : 1;
    }
    if (class_a == CLASS_NUMBER) {
      size_t end_a = index_a;
      while (end_a < a.length && is_digit(a.items[end_a])) {
        end_a++;
      }
      size_t end_b = index_b;
      while (end_b < b.length && is_digit(b.items[end_b])) {
        end_b++;
      }
      const int order = compare_digits(slice(a, index_a, end_a), slice(b, index_b, end_b));
      if (order != 0) {
        return order;
      }
      index_a = end_a;
      index_b = end_b;
      continue;
    }
    const int32_t key_a = class_a == CLASS_LETTER ? weight_a : other_weight(a.items[index_a]);
    const int32_t key_b = class_b == CLASS_LETTER ? weight_b : other_weight(b.items[index_b]);
    if (key_a != key_b) {
      return key_a < key_b ? -1 : 1;
    }
    index_a++;
    index_b++;
  }
  if (index_a < a.length) {
    return 1;
  }
  return index_b < b.length ? -1 : 0;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Parsing: a query as the terms that must match. */

typedef struct parsed_column {
  span key;
  span name;
  /* The key as it was given: a highlight is asked for by it. */
  const char *written_key;
  size_t written_key_length;
  bool named_only;
  double weight;
} parsed_column;

typedef struct column_list {
  const size_t *items;
  size_t length;
} column_list;

static const column_list EVERY_COLUMN = { NULL, 0 };

#define MARK_LAZY (-1)
#define MARK_GREEDY (-2)
#define MARK_NOT_AFTER (-3)

/* A name as it is compared: trimmed, folded, without accents or lone combining marks. */
static span normalize_name(memory *owner, span units) {
  const span trimmed = trim_units(units);
  span name = { NULL, 0 };
  int32_t *normalized = memory_allocate(owner, trimmed.length, sizeof(int32_t));
  if (normalized == NULL) {
    return name;
  }
  for (size_t index = 0; index < trimmed.length; index++) {
    const int32_t base = strip_accents(fold(trimmed.items[index]));
    if (base < FIRST_MARK || base > LAST_MARK) {
      normalized[name.length] = base;
      name.length++;
    }
  }
  name.items = normalized;
  return name;
}

static bool same_units(span a, span b) {
  if (a.length != b.length) {
    return false;
  }
  for (size_t index = 0; index < a.length; index++) {
    if (a.items[index] != b.items[index]) {
      return false;
    }
  }
  return true;
}

static bool begins_with(span units, span beginning) {
  if (units.length < beginning.length) {
    return false;
  }
  for (size_t index = 0; index < beginning.length; index++) {
    if (units.items[index] != beginning.items[index]) {
      return false;
    }
  }
  return true;
}

/*
 * The columns with exactly this key or header; without any, the one column whose key or header begins with it.
 * A beginning that several columns share names none.
 */
static column_list named_columns(memory *owner, span name, const parsed_column *columns, size_t column_count) {
  column_list named = { NULL, 0 };
  for (size_t index = 0; index < name.length; index++) {
    if (name.items[index] < 0) {
      return named;
    }
  }
  const span wanted = normalize_name(owner, name);
  if (wanted.length == 0) {
    return named;
  }
  size_t *exact = memory_allocate(owner, column_count, sizeof(size_t));
  if (exact == NULL) {
    return named;
  }
  size_t exact_count = 0;
  size_t beginning_count = 0;
  size_t beginning = 0;
  for (size_t index = 0; index < column_count; index++) {
    const parsed_column *column = &columns[index];
    if (same_units(column->key, wanted) || same_units(column->name, wanted)) {
      exact[exact_count] = index;
      exact_count++;
    }
    if (begins_with(column->key, wanted) || begins_with(column->name, wanted)) {
      beginning = index;
      beginning_count++;
    }
  }
  if (exact_count == 0 && beginning_count == 1) {
    exact[0] = beginning;
    exact_count = 1;
  }
  named.items = exact;
  named.length = exact_count;
  return named;
}

static search_type term_search_type(bool has_marker, bool starts_with, bool ends_with) {
  if (has_marker) {
    return TYPE_REGEX;
  }
  if (starts_with && ends_with) {
    return TYPE_EQUALS;
  }
  if (starts_with) {
    return TYPE_STARTS_WITH;
  }
  return ends_with ? TYPE_ENDS_WITH : TYPE_CONTAINS;
}

static span fold_all(memory *owner, span units) {
  span folded = { NULL, 0 };
  int32_t *items = memory_allocate(owner, units.length, sizeof(int32_t));
  if (items == NULL) {
    return folded;
  }
  for (size_t index = 0; index < units.length; index++) {
    items[index] = fold(units.items[index]);
  }
  folded.items = items;
  folded.length = units.length;
  return folded;
}

/* A pattern of this search type in `columns`, still without elements. */
static pattern pattern_of(search_type type, column_list columns) {
  pattern created;
  created.elements = NULL;
  created.element_count = 0;
  created.longest_exclusion = 0;
  created.wildcards = NULL;
  created.piece_count = 0;
  created.text.items = NULL;
  created.text.length = 0;
  created.type = type;
  created.columns = columns.items;
  created.column_count = columns.length;
  created.compares = false;
  created.comparison.relation = RELATION_BEFORE;
  created.comparison.operand.items = NULL;
  created.comparison.operand.length = 0;
  created.comparison.kind = OPERAND_TEXT;
  created.comparison.number.negative = false;
  created.comparison.number.whole = created.comparison.operand;
  created.comparison.number.fraction = created.comparison.operand;
  created.comparison.plain_number = false;
  created.inverted = false;
  created.separators = false;
  created.strict = NULL;
  created.strict_count = 0;
  created.required = NULL;
  created.required_length = 0;
  created.plain = NULL;
  created.plain_runs = NULL;
  created.plain_count = 0;
  created.remembers = false;
  created.typo_units = NULL;
  created.typo_unit_count = 0;
  created.most_typos = 0;
  return created;
}

/* In a pattern's `typo_units`: whitespace the value may have here, or not. */
#define OPTIONAL_SPACE (-1)
/* The fewest written characters a match may have one typo in, and two. */
#define ONE_TYPO_FROM 4
#define TWO_TYPOS_FROM 8

/* A unit as typos are counted: without case and accent. */
static int32_t plain_unit(int32_t folded) {
  return folded < 0x80 ? folded : fold(strip_accents(folded));
}

/*
 * The pattern's `typo_units` and `most_typos`. Only plain text has typos: an anchor, a wildcard or a search type
 * asks for exactly what is written, and one digit more or less is another number.
 */
static void set_typos(memory *owner, pattern *built) {
  if (built->type != TYPE_CONTAINS) {
    return;
  }
  /* The text's characters, with the optional spaces of the elements between them. */
  int32_t *units = memory_allocate(owner, built->element_count, sizeof(int32_t));
  if (units == NULL) {
    return;
  }
  size_t written = 0;
  size_t count = 0;
  size_t at = 0;
  for (size_t index = 0; index < built->element_count; index++) {
    if (built->elements[index].kind == KIND_SPACES) {
      units[count++] = OPTIONAL_SPACE;
      continue;
    }
    if (built->elements[index].kind == KIND_SEPARATORS) {
      /* Between written characters only a value's separators may stand; what was written as one is optional space. */
      if (at < built->text.length && is_separator(built->text.items[at])) {
        units[count++] = OPTIONAL_SPACE;
      }
      continue;
    }
    while (at < built->text.length && (built->separators ? is_separator(built->text.items[at]) : is_whitespace(built->text.items[at]))) {
      at++;
    }
    if (at == built->text.length || (built->text.items[at] >= 0x30 && built->text.items[at] <= 0x39)) {
      return;
    }
    units[count++] = plain_unit(built->text.items[at]);
    written++;
    at++;
  }
  built->typo_units = units;
  built->typo_unit_count = count;
  built->most_typos = written >= TWO_TYPOS_FROM ? 2 : written >= ONE_TYPO_FROM ? 1 : 0;
}

/* A pattern as it is put together, piece by piece:
 * its elements as the search matches them, and as a direct match has them. */
typedef struct pattern_builder {
  memory *owner;
  element_list elements;
  element_list strict;
  flag_list wildcards;
  unit_list text;
  bool separators;
} pattern_builder;

/* The elements added since there were `first` of them are one piece. */
static void add_piece(pattern_builder *builder, size_t first, bool wildcard) {
  if (first < builder->elements.length) {
    builder->elements.items[first].piece = builder->wildcards.length;
    push_flag(builder->owner, &builder->wildcards, wildcard);
  }
}

/* Adds an element that is the same in the pattern and in its strict form. */
static void push_same(pattern_builder *builder, element same) {
  push_element(builder->owner, &builder->elements, same);
  push_element(builder->owner, &builder->strict, same);
}

static void add_piece_of(pattern_builder *builder, element only, bool wildcard) {
  const size_t first = builder->elements.length;
  push_same(builder, only);
  add_piece(builder, first, wildcard);
}

static void add_written(pattern_builder *builder, span written) {
  const size_t first = builder->elements.length;
  literal_elements(builder->owner, written, false, builder->separators, &builder->elements);
  if (builder->elements.length == first) {
    /* A piece without text still counts: it matches nothing, at its place. */
    element nothing = element_of(KIND_CHAR);
    nothing.alternatives = NO_ITEMS;
    nothing.alternative_count = 1;
    push_element(builder->owner, &builder->elements, nothing);
  }
  add_piece(builder, first, false);
  literal_elements(builder->owner, written, true, builder->separators, &builder->strict);
  for (size_t index = 0; index < written.length; index++) {
    push_unit(builder->owner, &builder->text, fold(written.items[index]));
  }
}

/* Where the next marker at or after `start` is; the end of the text without one. */
static size_t marker_from(span marked, size_t start) {
  size_t at = start;
  while (at < marked.length && marked.items[at] >= 0) {
    at++;
  }
  return at;
}

/* A term's text (code points and markers) as a pattern in `columns`. */
static pattern build_pattern(memory *owner, span marked, bool starts_with, bool ends_with, column_list columns, bool separators) {
  pattern_builder builder = { owner, { NULL, 0, 0 }, { NULL, 0, 0 }, { NULL, 0, 0 }, { NULL, 0, 0 }, separators };
  size_t longest_exclusion = 0;
  /* The text between the markers: what stands before the first marker, then one part after each marker. */
  const size_t first_marker = marker_from(marked, 0);
  const bool has_marker = first_marker < marked.length;

  /* An exclusion with nothing before it holds at the end of any value, so it is read from the value's start. */
  if (starts_with) {
    const size_t first = builder.elements.length;
    push_same(&builder, element_of(KIND_START));
    push_same(&builder, element_of(KIND_SPACES));
    add_piece(&builder, first, false);
  } else if (has_marker && marked.items[first_marker] == MARK_NOT_AFTER && first_marker == 0) {
    add_piece_of(&builder, element_of(KIND_START), false);
  }
  add_written(&builder, slice(marked, 0, first_marker));
  size_t marker = first_marker;
  while (marker < marked.length) {
    const size_t next_marker = marker_from(marked, marker + 1);
    const span part = slice(marked, marker + 1, next_marker);
    if (marked.items[marker] == MARK_NOT_AFTER) {
      /* The text up to the next marker must not come after this point; it is not written text. */
      const span excluded = trim_units(part);
      if (excluded.length > 0) {
        element_list excluded_elements = { NULL, 0, 0 };
        literal_elements(owner, excluded, false, separators, &excluded_elements);
        element not_after = element_of(KIND_NOT_AFTER);
        not_after.excluded = excluded_elements.items;
        not_after.excluded_count = excluded_elements.length;
        not_after.excluded_remembers = remembers_failures(excluded_elements.items, excluded_elements.length);
        add_piece_of(&builder, not_after, false);
        if (excluded_elements.length > longest_exclusion) {
          longest_exclusion = excluded_elements.length;
        }
      }
    } else {
      add_piece_of(&builder, element_of(marked.items[marker] == MARK_GREEDY ? KIND_GREEDY : KIND_LAZY), true);
      add_written(&builder, part);
    }
    marker = next_marker;
  }
  if (ends_with) {
    const size_t first = builder.elements.length;
    push_same(&builder, element_of(KIND_SPACES));
    push_same(&builder, element_of(KIND_END));
    add_piece(&builder, first, false);
  }

  pattern built = pattern_of(term_search_type(has_marker, starts_with, ends_with), columns);
  built.separators = separators;
  built.elements = builder.elements.items;
  built.element_count = builder.elements.length;
  built.longest_exclusion = longest_exclusion;
  built.wildcards = builder.wildcards.items;
  built.piece_count = builder.wildcards.length;
  built.text.items = builder.text.items;
  built.text.length = builder.text.length;
  built.strict = builder.strict.items;
  built.strict_count = builder.strict.length;
  built.required = required_text(owner, built.elements, built.element_count, &built.required_length);
  set_plain(owner, &built);
  built.remembers = remembers_failures(built.elements, built.element_count);
  set_typos(owner, &built);
  return built;
}

typedef struct operator_form {
  int32_t written[2];
  size_t length;
  relation meaning;
} operator_form;

/* "<=", ">=", "=<", "=>", "<" and ">", in the order they are tried. */
static const operator_form OPERATORS[] = {
  { { 0x3c, 0x3d }, 2, RELATION_NOT_AFTER },
  { { 0x3e, 0x3d }, 2, RELATION_NOT_BEFORE },
  { { 0x3d, 0x3c }, 2, RELATION_NOT_AFTER },
  { { 0x3d, 0x3e }, 2, RELATION_NOT_BEFORE },
  { { 0x3c, 0 }, 1, RELATION_BEFORE },
  { { 0x3e, 0 }, 1, RELATION_AFTER }
};

/* The operator written at `at`, or NULL. */
static const operator_form *operator_at(span body, size_t at) {
  for (size_t index = 0; index < sizeof(OPERATORS) / sizeof(OPERATORS[0]); index++) {
    const operator_form *form = &OPERATORS[index];
    bool fits = at + form->length <= body.length;
    for (size_t offset = 0; fits && offset < form->length; offset++) {
      if (body.items[at + offset] != form->written[offset]) {
        fits = false;
      }
    }
    if (fits) {
      return form;
    }
  }
  return NULL;
}

typedef struct comparison_term {
  span name;
  relation relation;
  span operand;
} comparison_term;

/* Whether this can be the name of a column: text without markers that is more than whitespace. */
static bool can_name(memory *owner, span name) {
  for (size_t index = 0; index < name.length; index++) {
    if (name.items[index] < 0) {
      return false;
    }
  }
  return normalize_name(owner, name).length > 0;
}

/* `name < value`, with or without a colon after the name, the name starting at `from`: the shortest name that fits. */
static bool comparison_from(span body, size_t from, comparison_term *found) {
  /* Where the whitespace at or after the name's end stops: found once per run of whitespace, not once per name. */
  size_t after_space = 0;
  for (size_t name_end = from + 1; name_end <= body.length; name_end++) {
    const int32_t last = body.items[name_end - 1];
    if (last == 0x3c || last == 0x3e || last == 0x3a) {
      return false;
    }
    if (name_end >= after_space) {
      after_space = skip_whitespace(body, name_end);
    }
    size_t at = after_space;
    if (at < body.length && body.items[at] == 0x3a) {
      at = skip_whitespace(body, at + 1);
    }
    const operator_form *form = operator_at(body, at);
    if (form != NULL) {
      found->name = slice(body, from, name_end);
      found->relation = form->meaning;
      found->operand = slice(body, skip_whitespace(body, at + form->length), body.length);
      return true;
    }
  }
  return false;
}

/* Without the whitespace around it; a marker is not whitespace. */
static span trim_marked(span marked) {
  size_t start = 0;
  size_t end = marked.length;
  while (start < end && marked.items[start] >= 0 && is_whitespace(marked.items[start])) {
    start++;
  }
  while (end > start && marked.items[end - 1] >= 0 && is_whitespace(marked.items[end - 1])) {
    end--;
  }
  return slice(marked, start, end);
}

/* False for a term that asks for nothing (yet), e.g. "^" or "size:". */
static bool parse_term(memory *owner, span source, const parsed_column *columns, size_t column_count, bool separators, term *parsed) {
  bool starts_with = false;
  bool ends_with = false;

  /*
   * The markers. A "!" that begins the term, or the value after its first colon, is short for "*!":
   * nothing but whitespace and "^" may stand between it and the term's start or that colon.
   */
  unit_list marked = { NULL, 0, 0 };
  bool bang_may_exclude = true;
  bool colon_seen = false;
  size_t index = 0;
  while (index < source.length) {
    const int32_t code_point = source.items[index];
    const int32_t next = index + 1 < source.length ? source.items[index + 1] : -1;
    if (code_point == 0x5c && (next == 0x5e || next == 0x24 || next == 0x2a || next == 0x25 || next == 0x26 || next == 0x21 || next == 0x7e)) {
      push_unit(owner, &marked, next);
      bang_may_exclude = false;
      index += 2;
      continue;
    }
    if (code_point == 0x5e) {
      starts_with = true;
      index++;
      continue;
    }
    if (code_point == 0x24) {
      ends_with = true;
      bang_may_exclude = false;
      index++;
      continue;
    }
    if (code_point == 0x2a || code_point == 0x25) {
      size_t end = index;
      while (end < source.length && (source.items[end] == 0x2a || source.items[end] == 0x25)) {
        end++;
      }
      if (end < source.length && source.items[end] == 0x21) {
        push_unit(owner, &marked, MARK_NOT_AFTER);
        end++;
      } else {
        push_unit(owner, &marked, end - index > 1 ? MARK_GREEDY : MARK_LAZY);
      }
      bang_may_exclude = false;
      index = end;
      continue;
    }
    if (code_point == 0x21 && bang_may_exclude) {
      push_unit(owner, &marked, MARK_NOT_AFTER);
      bang_may_exclude = false;
      index++;
      continue;
    }
    push_unit(owner, &marked, code_point);
    if (code_point == 0x3a && !colon_seen) {
      colon_seen = true;
      bang_may_exclude = true;
    } else if (!is_whitespace(code_point)) {
      bang_may_exclude = false;
    }
    index++;
  }

  /* A row may match a term in one column and not in another, so an exclusion at the start is read for the whole row. */
  const span all = { marked.items, marked.length };
  const span trimmed = trim_marked(all);
  const bool negated = trimmed.length > 0 && trimmed.items[0] == MARK_NOT_AFTER;
  const span body = trim_marked(negated ? slice(trimmed, 1, trimmed.length) : trimmed);
  if (body.length == 0) {
    return false;
  }
  parsed->negated = negated;
  parsed->pattern_count = 1;
  parsed->unknown_column = false;

  /* A comparison: only when the name before the operator is a column. */
  bool has_marker = false;
  for (size_t unit = 0; unit < body.length; unit++) {
    if (body.items[unit] < 0) {
      has_marker = true;
    }
  }
  if (!has_marker) {
    comparison_term compared = { { NULL, 0 }, RELATION_BEFORE, { NULL, 0 } };
    bool is_comparison = body.items[0] == 0x5c && comparison_from(body, 1, &compared);
    if (!is_comparison) {
      is_comparison = comparison_from(body, 0, &compared);
    }
    if (is_comparison) {
      const column_list named = named_columns(owner, compared.name, columns, column_count);
      if (named.length > 0) {
        const span operand = trim_units(compared.operand);
        if (operand.length == 0) {
          return false;
        }
        parsed->patterns[0] = pattern_of(TYPE_EQUALS, named);
        parsed->patterns[0].compares = true;
        parsed->patterns[0].comparison = comparison_of(owner, compared.relation, operand);
        return true;
      }
      parsed->unknown_column = can_name(owner, compared.name);
    }
  }

  const pattern anywhere = build_pattern(owner, body, starts_with, ends_with, EVERY_COLUMN, separators);
  parsed->patterns[0] = anywhere;
  size_t colon = NONE;
  for (size_t unit = 0; unit < body.length && colon == NONE; unit++) {
    if (body.items[unit] == 0x3a) {
      colon = unit;
    }
  }
  if (colon == NONE) {
    return true;
  }
  const bool columns_only = body.items[0] == 0x5c;
  const span name = slice(body, columns_only ? 1 : 0, colon);
  const column_list named = named_columns(owner, name, columns, column_count);
  if (named.length == 0) {
    parsed->unknown_column = parsed->unknown_column || can_name(owner, name);
    return true;
  }
  const span value = trim_marked(slice(body, colon + 1, body.length));
  const bool value_negated = value.length > 0 && value.items[0] == MARK_NOT_AFTER;
  const span excluded = trim_marked(value_negated ? slice(value, 1, value.length) : value);
  if (excluded.length == 0) {
    return false;
  }
  parsed->patterns[0] = build_pattern(owner, excluded, starts_with, ends_with, named, separators);
  if (value_negated) {
    parsed->negated = !negated;
  } else if (!columns_only) {
    parsed->patterns[1] = anywhere;
    parsed->pattern_count = 2;
  }
  return true;
}

/*
 * [start, end) of the query's "|" parts, trimmed, without empty ones: the first `capacity` of them are written
 * to `parts`. Returns how many there are.
 */
static size_t split_parts(span units, range *parts, size_t capacity) {
  size_t count = 0;
  size_t start = 0;
  for (size_t index = 0; index <= units.length; index++) {
    if (index == units.length || units.items[index] == 0x7c) {
      const range trimmed = trimmed_range(units, start, index);
      if (trimmed.start < trimmed.end) {
        if (count < capacity) {
          parts[count] = trimmed;
        }
        count++;
      }
      start = index + 1;
    }
  }
  return count;
}

/*
 * [start, end) of the terms between unescaped "&" (so "&&" too), without empty ones; "\&" is the character.
 * The first `capacity` of them are written to `terms`. Returns how many there are.
 */
static size_t split_terms(span part, range *terms, size_t capacity) {
  size_t count = 0;
  size_t start = 0;
  size_t index = 0;
  while (index <= part.length) {
    if (index + 1 < part.length && part.items[index] == 0x5c && part.items[index + 1] == 0x26) {
      index += 2;
      continue;
    }
    if (index == part.length || part.items[index] == 0x26) {
      if (index > start) {
        if (count < capacity) {
          terms[count].start = start;
          terms[count].end = index;
        }
        count++;
      }
      start = index + 1;
    }
    index++;
  }
  return count;
}

typedef struct part {
  const term *terms;
  size_t term_count;
} part;

/* A compiled query: the "|" parts, each as the terms that must all match. */
struct jnsl_search_query {
  memory memory;
  const part *parts;
  size_t part_count;
  const parsed_column *columns;
  size_t column_count;
  /* Nothing but whitespace and "|". */
  bool blank;
  /* See jnsl_search_options. */
  double loose_weight;
  bool finds_typos;
  /* Separators are ignored (options.separators). */
  bool separators;
  /* The same query finding typos, in this one's memory; NULL when there is none (jnsl_search_with_typos). */
  const jnsl_search_query *with_typos;
};

static const parsed_column *parse_columns(memory *owner, const jnsl_search_column *columns, size_t column_count) {
  parsed_column *parsed = memory_allocate(owner, column_count, sizeof(parsed_column));
  if (parsed == NULL) {
    return NULL;
  }
  for (size_t index = 0; index < column_count; index++) {
    const jnsl_search_column *column = &columns[index];
    const text key = decode(owner, column->key, column->key_length, false);
    const text name = decode(owner, column->name, column->name == NULL ? 0 : column->name_length, false);
    parsed[index].key = normalize_name(owner, raw_of(&key));
    parsed[index].name = normalize_name(owner, raw_of(&name));
    parsed[index].written_key = copy_items(owner, column->key, column->key_length, sizeof(char));
    parsed[index].written_key_length = column->key_length;
    parsed[index].named_only = column->named_only;
    parsed[index].weight = column->weight;
  }
  return parsed;
}

/* A query for these columns, still without parts; NULL for options that are none, and when memory has run out. */
static jnsl_search_query *new_query(memory *owner, const jnsl_search_column *columns, size_t column_count, const jnsl_search_options *options) {
  if (options != NULL && (((int)options->typos < (int)JNSL_SEARCH_TYPOS_FALLBACK || (int)options->typos > (int)JNSL_SEARCH_TYPOS_OFF) || ((int)options->separators < (int)JNSL_SEARCH_SEPARATORS_LITERAL || (int)options->separators > (int)JNSL_SEARCH_SEPARATORS_IGNORE))) {
    return NULL;
  }
  jnsl_search_query *query = memory_allocate(owner, 1, sizeof(jnsl_search_query));
  const parsed_column *parsed = parse_columns(owner, columns, column_count);
  if (query == NULL || parsed == NULL) {
    return NULL;
  }
  query->parts = NULL;
  query->part_count = 0;
  query->columns = parsed;
  query->column_count = column_count;
  query->blank = true;
  query->loose_weight = options == NULL ? JNSL_SEARCH_LOOSE_WEIGHT : options->loose_weight;
  query->finds_typos = options != NULL && options->typos == JNSL_SEARCH_TYPOS_ALWAYS;
  query->with_typos = NULL;
  query->separators = options != NULL && options->separators == JNSL_SEARCH_SEPARATORS_IGNORE;
  return query;
}

/* Whether a term of the query may match with typos. */
static bool can_have_typos(const jnsl_search_query *query) {
  for (size_t index = 0; index < query->part_count; index++) {
    for (size_t tested = 0; tested < query->parts[index].term_count; tested++) {
      const term *current = &query->parts[index].terms[tested];
      for (size_t each = 0; !current->negated && each < current->pattern_count; each++) {
        if (current->patterns[each].most_typos > 0) {
          return true;
        }
      }
    }
  }
  return false;
}

/* Gives a finished query whose fallback is typos the one that finds them. */
static void set_with_typos(memory *owner, jnsl_search_query *query, const jnsl_search_options *options) {
  const bool falls_back = options == NULL || options->typos == JNSL_SEARCH_TYPOS_FALLBACK;
  if (!falls_back || !can_have_typos(query)) {
    return;
  }
  jnsl_search_query *tolerant = memory_allocate(owner, 1, sizeof(jnsl_search_query));
  if (tolerant != NULL) {
    *tolerant = *query;
    tolerant->memory = NO_MEMORY;
    tolerant->finds_typos = true;
    query->with_typos = tolerant;
  }
}

/* The query as the owner of everything that was allocated for it; NULL, with nothing kept, when memory ran out. */
static jnsl_search_query *finished_query(memory *owner, jnsl_search_query *query) {
  if (owner->failed || query == NULL) {
    memory_release(owner);
    return NULL;
  }
  query->memory = *owner;
  return query;
}

jnsl_search_query *jnsl_search_compile(const char *query_text, size_t length, const jnsl_search_column *columns, size_t column_count) {
  return jnsl_search_compile_with_options(query_text, length, columns, column_count, NULL);
}

jnsl_search_query *jnsl_search_compile_with_options(const char *query_text, size_t length, const jnsl_search_column *columns, size_t column_count, const jnsl_search_options *options) {
  memory owner = NO_MEMORY;
  jnsl_search_query *query = new_query(&owner, columns, column_count, options);
  const text decoded = decode(&owner, query_text, length, true);
  const span units = raw_of(&decoded);
  const size_t range_count = split_parts(units, NULL, 0);
  range *ranges = memory_allocate(&owner, range_count, sizeof(range));
  part *parts = memory_allocate(&owner, range_count, sizeof(part));
  if (query == NULL || ranges == NULL || parts == NULL) {
    return finished_query(&owner, NULL);
  }
  split_parts(units, ranges, range_count);
  size_t part_count = 0;
  bool every_term_marks_only = false;
  for (size_t index = 0; index < range_count; index++) {
    const span part_units = slice(units, ranges[index].start, ranges[index].end);
    const size_t source_count = split_terms(part_units, NULL, 0);
    range *sources = memory_allocate(&owner, source_count, sizeof(range));
    term *terms = memory_allocate(&owner, source_count, sizeof(term));
    if (sources == NULL || terms == NULL) {
      break;
    }
    split_terms(part_units, sources, source_count);
    size_t term_count = 0;
    for (size_t source = 0; source < source_count; source++) {
      const range place = trimmed_range(part_units, sources[source].start, sources[source].end);
      const span trimmed = slice(part_units, place.start, place.end);
      /* A leading "~" marks the term without filtering; "~~" at the start of the query does so for every term. */
      size_t tildes = 0;
      while (tildes < trimmed.length && trimmed.items[tildes] == 0x7e) {
        tildes++;
      }
      if (index == 0 && source == 0 && tildes >= 2) {
        every_term_marks_only = true;
      }
      const span source_units = trim_units(slice(trimmed, tildes, trimmed.length));
      if (parse_term(&owner, source_units, query->columns, query->column_count, query->separators, &terms[term_count])) {
        terms[term_count].mark_only = every_term_marks_only || tildes > 0;
        terms[term_count].source.start = decoded.offsets[ranges[index].start + place.start];
        terms[term_count].source.end = decoded.offsets[ranges[index].start + place.end];
        term_count++;
      }
    }
    if (term_count > 0) {
      parts[part_count].terms = terms;
      parts[part_count].term_count = term_count;
      part_count++;
    }
  }
  query->parts = parts;
  query->part_count = part_count;
  query->blank = range_count == 0;
  if (!owner.failed) {
    set_with_typos(&owner, query, options);
  }
  return finished_query(&owner, query);
}

static search_type literal_search_type(jnsl_search_type type) {
  switch (type) {
    case JNSL_SEARCH_EQUALS:
      return TYPE_EQUALS;
    case JNSL_SEARCH_NOT_EQUALS:
      return TYPE_NOT_EQUALS;
    case JNSL_SEARCH_STARTS_WITH:
      return TYPE_STARTS_WITH;
    case JNSL_SEARCH_ENDS_WITH:
      return TYPE_ENDS_WITH;
    case JNSL_SEARCH_CONTAINS:
    default:
      return TYPE_CONTAINS;
  }
}

jnsl_search_query *jnsl_search_compile_literal(const char *query_text, size_t length, const jnsl_search_column *columns, size_t column_count, jnsl_search_type type) {
  return jnsl_search_compile_literal_with_options(query_text, length, columns, column_count, type, NULL);
}

jnsl_search_query *jnsl_search_compile_literal_with_options(const char *query_text, size_t length, const jnsl_search_column *columns, size_t column_count, jnsl_search_type type, const jnsl_search_options *options) {
  /* The five types are all there is: a number that is none of them is refused, as the other versions refuse it. */
  if ((int)type < (int)JNSL_SEARCH_CONTAINS || (int)type > (int)JNSL_SEARCH_ENDS_WITH) {
    return NULL;
  }
  memory owner = NO_MEMORY;
  jnsl_search_query *query = new_query(&owner, columns, column_count, options);
  const text decoded = decode(&owner, query_text, length, true);
  const span units = raw_of(&decoded);
  const size_t range_count = split_parts(units, NULL, 0);
  range *ranges = memory_allocate(&owner, range_count, sizeof(range));
  part *parts = memory_allocate(&owner, range_count, sizeof(part));
  term *terms = memory_allocate(&owner, range_count, sizeof(term));
  if (query == NULL || ranges == NULL || parts == NULL || terms == NULL) {
    return finished_query(&owner, NULL);
  }
  split_parts(units, ranges, range_count);
  const search_type searched = literal_search_type(type);
  const bool from_start = searched == TYPE_STARTS_WITH || searched == TYPE_EQUALS || searched == TYPE_NOT_EQUALS;
  const bool to_end = searched == TYPE_ENDS_WITH || searched == TYPE_EQUALS || searched == TYPE_NOT_EQUALS;
  for (size_t index = 0; index < range_count; index++) {
    const span written = slice(units, ranges[index].start, ranges[index].end);
    element_list elements = { NULL, 0, 0 };
    element_list strict = { NULL, 0, 0 };
    if (from_start) {
      push_element(&owner, &elements, element_of(KIND_START));
      push_element(&owner, &strict, element_of(KIND_START));
    }
    literal_elements(&owner, written, false, query->separators, &elements);
    literal_elements(&owner, written, true, query->separators, &strict);
    if (to_end) {
      push_element(&owner, &elements, element_of(KIND_END));
      push_element(&owner, &strict, element_of(KIND_END));
    }
    if (elements.length > 0) {
      elements.items[0].piece = 0;
    }
    pattern plain = pattern_of(searched, EVERY_COLUMN);
    plain.elements = elements.items;
    plain.element_count = elements.length;
    plain.wildcards = NOT_A_WILDCARD;
    plain.piece_count = 1;
    plain.text = fold_all(&owner, written);
    plain.inverted = searched == TYPE_NOT_EQUALS;
    plain.separators = query->separators;
    plain.strict = strict.items;
    plain.strict_count = strict.length;
    /* A value without the text matches a notEquals pattern, so nothing can be required of it. */
    if (!plain.inverted) {
      plain.required = required_text(&owner, plain.elements, plain.element_count, &plain.required_length);
      set_plain(&owner, &plain);
    }
    plain.remembers = remembers_failures(plain.elements, plain.element_count);
    set_typos(&owner, &plain);
    terms[index].patterns[0] = plain;
    terms[index].pattern_count = 1;
    terms[index].negated = false;
    terms[index].mark_only = false;
    terms[index].unknown_column = false;
    terms[index].source.start = decoded.offsets[ranges[index].start];
    terms[index].source.end = decoded.offsets[ranges[index].end];
    parts[index].terms = &terms[index];
    parts[index].term_count = 1;
  }
  query->parts = parts;
  query->part_count = range_count;
  query->blank = range_count == 0;
  if (!owner.failed) {
    set_with_typos(&owner, query, options);
  }
  return finished_query(&owner, query);
}

void jnsl_search_query_free(jnsl_search_query *query) {
  if (query != NULL) {
    /* The query itself is in the memory it owns. */
    memory owner = query->memory;
    memory_release(&owner);
  }
}

size_t jnsl_search_split_query(const char *query, size_t length, jnsl_search_range *parts, size_t capacity) {
  memory owner = NO_MEMORY;
  const text decoded = decode(&owner, query, length, true);
  size_t count = 0;
  if (!owner.failed) {
    count = split_parts(raw_of(&decoded), parts, capacity);
    for (size_t index = 0; index < count && index < capacity; index++) {
      parts[index].start = decoded.offsets[parts[index].start];
      parts[index].end = decoded.offsets[parts[index].end];
    }
  }
  memory_release(&owner);
  return count;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Typos: a value that has almost what was written. */

/* A bit for each letter a-z; 0 for any other unit. */
static uint32_t letter_bit(int32_t unit) {
  return unit >= 0x61 && unit <= 0x7a ? (uint32_t)1 << (unit - 0x61) : 0;
}

static size_t least(size_t a, size_t b) {
  return a < b ? a : b;
}

typedef struct typo_match {
  size_t typos;
  size_t start;
  size_t end;
} typo_match;

/*
 * The part of the value that is the pattern's text with the fewest typos, at most `most_typos`; false without one.
 * Of those with as few, the one that starts first, and of those the longest. A typo is a character missing, added,
 * replaced by another that is not whitespace, or swapped with the one after it.
 *
 * A table with a row per written character and a column per position: the fewest typos, then the first start, of the
 * text so far ending there. Both are one number, typos * width + start, so the lower number is the better match.
 */
static bool find_typos(memory *owner, const pattern *searching, const text *value, typo_match *found_match) {
  const size_t most = searching->most_typos;
  const size_t length = value->length;
  const size_t width = length + 1;
  if (most == 0 || width > SIZE_MAX / (most + 3)) {
    return false;
  }
  /* Every written letter that the value does not have anywhere is a typo of its own: this rules most values out. */
  uint32_t letters = 0;
  for (size_t index = 0; index < length; index++) {
    letters |= letter_bit(plain_unit(value->folded[index]));
  }
  size_t missing = 0;
  for (size_t index = 0; index < searching->typo_unit_count; index++) {
    if ((letter_bit(searching->typo_units[index]) & ~letters) != 0) {
      missing++;
    }
  }
  if (missing > most) {
    return false;
  }
  int32_t *plain = memory_allocate(owner, length, sizeof(int32_t));
  size_t *before_last = memory_allocate(owner, width, sizeof(size_t));
  size_t *last = memory_allocate(owner, width, sizeof(size_t));
  size_t *current = memory_allocate(owner, width, sizeof(size_t));
  if (plain == NULL || before_last == NULL || last == NULL || current == NULL) {
    return false;
  }
  for (size_t index = 0; index < length; index++) {
    plain[index] = plain_unit(value->folded[index]);
  }
  for (size_t position = 0; position <= length; position++) {
    last[position] = position;
  }
  const size_t too_many = (most + 1) * width;
  /* Where separators are ignored, a value's cost nothing between the characters matched. */
  const bool skips_separators = searching->separators;
  bool last_fits = true;
  int32_t before = OPTIONAL_SPACE;
  for (size_t index = 0; index < searching->typo_unit_count; index++) {
    const int32_t unit = searching->typo_units[index];
    /* What is too many stays it, so no number grows past too_many + width. */
    current[0] = least(unit == OPTIONAL_SPACE ? last[0] : last[0] + width, too_many);
    bool fits = current[0] < too_many;
    for (size_t position = 1; position <= length; position++) {
      const int32_t unit_there = plain[position - 1];
      size_t best = last[position];
      if (unit == OPTIONAL_SPACE) {
        if (current[position - 1] < best && (skips_separators ? is_separator(unit_there) : is_whitespace(unit_there))) {
          best = current[position - 1];
        }
      } else {
        /* The character missing in the value, or one added there. */
        best = least(best, current[position - 1]) + width;
        if (unit_there == unit) {
          best = least(best, last[position - 1]);
        } else if (last[position - 1] + width < best && !is_whitespace(unit_there)) {
          best = last[position - 1] + width;
        }
        if (position > 1 && unit_there == before && plain[position - 2] == unit) {
          best = least(best, before_last[position - 2] + width);
        }
        if (skips_separators && current[position - 1] < best && is_separator(unit_there)) {
          best = current[position - 1];
        }
      }
      current[position] = least(best, too_many);
      fits = fits || best < too_many;
    }
    /* A row comes from the two before it, so nothing fits after two that do not. */
    if (!fits && !last_fits) {
      return false;
    }
    last_fits = fits;
    size_t *reused = before_last;
    before_last = last;
    last = current;
    current = reused;
    before = unit;
  }
  size_t best = too_many;
  for (size_t position = 0; position <= length; position++) {
    if (last[position] < too_many && last[position] <= best) {
      best = last[position];
      found_match->end = position;
    }
  }
  found_match->typos = best / width;
  found_match->start = best % width;
  return best < too_many;
}

const jnsl_search_query *jnsl_search_with_typos(const jnsl_search_query *query) {
  return query->with_typos;
}

bool jnsl_search_finds_typos(const jnsl_search_query *query) {
  return query->finds_typos;
}

/* The values of the row at `index` of rows that follow one another. */
static const jnsl_search_value *row_values_at(const jnsl_search_value *values, size_t value_count, size_t index) {
  return value_count == 0 ? NULL : values + index * value_count;
}

const jnsl_search_query *jnsl_search_for_rows(const jnsl_search_query *query, const jnsl_search_value *values, size_t row_count, size_t value_count) {
  if (query->with_typos == NULL) {
    return query;
  }
  for (size_t index = 0; index < row_count; index++) {
    if (jnsl_search_matches(query, row_values_at(values, value_count, index), value_count)) {
      return query;
    }
  }
  return query->with_typos;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Matching and ranking a row. */

typedef struct cell {
  bool decoded;
  bool missing;
  text value;
} cell;

/* A row's values, each decoded once and only when a term needs it. */
typedef struct row {
  memory memory;
  const jnsl_search_value *values;
  size_t value_count;
  cell *cells;
} row;

static row row_of(memory owner, const jnsl_search_value *values, size_t value_count) {
  row created = { owner, values, value_count, NULL };
  created.cells = memory_allocate(&created.memory, value_count, sizeof(cell));
  for (size_t index = 0; created.cells != NULL && index < value_count; index++) {
    created.cells[index].decoded = false;
  }
  return created;
}

/* The value at `index` as text, or NULL for a missing one. */
static const text *text_at(row *searched, size_t index) {
  if (index >= searched->value_count || searched->cells == NULL) {
    return NULL;
  }
  cell *found = &searched->cells[index];
  if (!found->decoded) {
    const jnsl_search_value *value = &searched->values[index];
    found->decoded = true;
    found->missing = value->text == NULL;
    if (!found->missing) {
      found->value = decode(&searched->memory, value->text, value->length, false);
    }
  }
  return found->missing ? NULL : &found->value;
}

static bool searches_column(const pattern *searching, const jnsl_search_query *query, size_t column) {
  if (searching->columns != NULL) {
    for (size_t index = 0; index < searching->column_count; index++) {
      if (searching->columns[index] == column) {
        return true;
      }
    }
    return false;
  }
  return column >= query->column_count || !query->columns[column].named_only;
}

/*
 * Whether the pattern matches the row's value at `column`. A missing value is tested by a comparison only, as
 * empty. A value without the text the pattern requires is not decoded.
 */
static bool test_pattern(const pattern *tested, row *searched, size_t column) {
  if (tested->compares) {
    const text *value = text_at(searched, column);
    return holds(&searched->memory, &tested->comparison, value == NULL ? &EMPTY : value);
  }
  if (column >= searched->value_count) {
    return false;
  }
  const jnsl_search_value *written = &searched->values[column];
  if (written->text == NULL || !has_required(written->text, written->length, tested->required, tested->required_length)) {
    return false;
  }
  const int required = plain_in_bytes(tested, written->text, written->length);
  if (required == REQUIRED_MISSING) {
    return false;
  }
  const text *value = text_at(searched, column);
  if (value == NULL || (required == REQUIRED_IN_UNITS && !has_plain_units(tested, value))) {
    return false;
  }
  matcher search = matcher_of(&searched->memory, tested->elements, tested->element_count, tested->longest_exclusion, tested->remembers, value);
  size_t end = NONE;
  return (find(&search, 0, &end) != NONE) != tested->inverted;
}

/*
 * The first pattern and column where a term that is not negated matches with typos; NULL without one.
 */
static const pattern *find_term_typos(const term *tested, const jnsl_search_query *query, row *searched, size_t column_count, size_t *column, typo_match *match) {
  for (size_t index = 0; index < tested->pattern_count; index++) {
    const pattern *current = &tested->patterns[index];
    for (size_t each = 0; current->most_typos > 0 && each < column_count; each++) {
      const text *value = searches_column(current, query, each) ? text_at(searched, each) : NULL;
      if (value != NULL && find_typos(&searched->memory, current, value, match)) {
        *column = each;
        return current;
      }
    }
  }
  return NULL;
}

/*
 * Whether the term matches the row. A row is read with its columns: one that has fewer values than there are columns
 * has missing values for the rest.
 */
static bool term_matches(const term *tested, const jnsl_search_query *query, row *searched) {
  const size_t count = searched->value_count > query->column_count ? searched->value_count : query->column_count;
  for (size_t index = 0; index < tested->pattern_count; index++) {
    const pattern *current = &tested->patterns[index];
    for (size_t column = 0; column < count; column++) {
      if (searches_column(current, query, column) && test_pattern(current, searched, column)) {
        return !tested->negated;
      }
    }
  }
  size_t typo_column = 0;
  typo_match typos = { 0, 0, 0 };
  return tested->negated || (query->finds_typos && find_term_typos(tested, query, searched, count, &typo_column, &typos) != NULL);
}

bool jnsl_search_matches(const jnsl_search_query *query, const jnsl_search_value *values, size_t value_count) {
  if (query->part_count == 0) {
    return true;
  }
  block room[CALL_ROOM_BLOCKS];
  row searched = row_of(memory_in(room, CALL_ROOM_BLOCKS), values, value_count);
  bool matched = false;
  for (size_t index = 0; index < query->part_count && !matched; index++) {
    const part *current = &query->parts[index];
    bool all = true;
    for (size_t tested = 0; tested < current->term_count && all; tested++) {
      all = current->terms[tested].mark_only || term_matches(&current->terms[tested], query, &searched);
    }
    matched = all;
  }
  const bool answered = !searched.memory.failed;
  memory_release(&searched.memory);
  return answered && matched;
}

typedef struct score {
  /* The index of the column that matched. */
  size_t column;
  double similarity;
} score;

/* How alike the value and a match in it, from unit `start` up to `end`, are. */
static double span_similarity(const text *value, size_t start, size_t end, bool separators) {
  const double length = (double)value->length;
  const double matched = (double)(end - start) / length;
  if (start == 0) {
    return 0.9 + matched * 0.1;
  }
  if (value->raw[start - 1] == 0x20 || (separators && is_separator(value->raw[start - 1]))) {
    return 0.8 + matched * 0.2;
  }
  const double base = 0.7 + matched * 0.3;
  const double penalty = ((double)start / length) * 0.5;
  const double lowered = base * (1.0 - penalty);
  return lowered > 0.3 ? lowered : 0.3;
}

/* Below the lowest similarity of any other match (0.3 times the default loose weight). */
#define TYPO_WEIGHT 0.25

/*
 * How alike the value and what the pattern found in it are: 1 for the value itself, less the less of it matched and
 * the further in the match is. A match of exactly what was written (a direct match) counts in full; one found only
 * through an optional accent or spacing is multiplied by `loose_weight`.
 */
static double similarity_of(memory *owner, const pattern *matching, const text *value, double loose_weight) {
  if (matching->compares) {
    return 1.0;
  }
  const double length = (double)value->length;
  double ratio = 1.0;
  if (value->length != 0) {
    const double share = (double)matching->text.length / length;
    ratio = share < 1.0 ? share : 1.0;
  }
  if (matching->type == TYPE_NOT_EQUALS) {
    return ratio;
  }
  matcher strict = matcher_of(owner, matching->strict, matching->strict_count, matching->longest_exclusion, matching->remembers, value);
  size_t direct_end = NONE;
  const size_t direct_start = find(&strict, 0, &direct_end);
  double similarity = 1.0;
  if (matching->type == TYPE_STARTS_WITH) {
    similarity = 0.95 + ratio * 0.05;
  } else if (matching->type == TYPE_ENDS_WITH) {
    similarity = 0.85 + ratio * 0.15;
  } else if (matching->type == TYPE_REGEX) {
    similarity = 0.5 + ratio * 0.5;
  } else if (matching->type == TYPE_CONTAINS && !same_units(folded_of(value), matching->text)) {
    /*
     * The direct match when there is one; else the first match that covers something. A match of nothing (every
     * written character was optional) ranks lowest.
     */
    size_t start = direct_start;
    size_t end = direct_end;
    if (start == NONE || end == start) {
      matcher loose = matcher_of(owner, matching->elements, matching->element_count, matching->longest_exclusion, matching->remembers, value);
      start = find(&loose, 0, &end);
      while (start != NONE && end == start) {
        start = find(&loose, start + 1, &end);
      }
    }
    similarity = start == NONE ? 0.3 : span_similarity(value, start, end, matching->separators);
  }
  return direct_start != NONE ? similarity : similarity * loose_weight;
}

static bool score_filtering_term(const term *scored, const jnsl_search_query *query, row *searched, score *found) {
  if (scored->negated) {
    /* As in matching: no value of the row may match, also those beyond the columns. */
    if (!term_matches(scored, query, searched) || query->column_count == 0) {
      return false;
    }
    found->column = 0;
    found->similarity = 1.0;
    return true;
  }
  for (size_t index = 0; index < scored->pattern_count; index++) {
    const pattern *current = &scored->patterns[index];
    for (size_t column = 0; column < query->column_count; column++) {
      if (!searches_column(current, query, column)) {
        continue;
      }
      if (test_pattern(current, searched, column)) {
        const text *value = text_at(searched, column);
        found->column = column;
        found->similarity = similarity_of(&searched->memory, current, value == NULL ? &EMPTY : value, query->loose_weight) * query->columns[column].weight;
        return true;
      }
    }
  }
  typo_match typos = { 0, 0, 0 };
  size_t column = 0;
  const pattern *almost = query->finds_typos ? find_term_typos(scored, query, searched, query->column_count, &column, &typos) : NULL;
  if (almost != NULL) {
    /* As another match at its place, less the larger a share of the text is typos. */
    const double right = 1.0 - (double)typos.typos / (double)almost->text.length;
    const double similarity = span_similarity(text_at(searched, column), typos.start, typos.end, almost->separators) * right * TYPO_WEIGHT;
    found->column = column;
    found->similarity = similarity * query->columns[column].weight;
    return true;
  }
  return false;
}

static bool score_term(const term *scored, const jnsl_search_query *query, row *searched, score *found) {
  if (score_filtering_term(scored, query, searched, found)) {
    return true;
  }
  if (!scored->mark_only || query->column_count == 0) {
    return false;
  }
  /* A term that only marks keeps the row, ranked below every row it found. */
  found->column = 0;
  found->similarity = 0.0;
  return true;
}

bool jnsl_search_score(const jnsl_search_query *query, const jnsl_search_value *values, size_t value_count, size_t *column, double *similarity) {
  if (query->part_count == 0) {
    if (query->blank || query->column_count == 0) {
      return false;
    }
    *column = 0;
    *similarity = 1.0;
    return true;
  }
  block room[CALL_ROOM_BLOCKS];
  row searched = row_of(memory_in(room, CALL_ROOM_BLOCKS), values, value_count);
  bool has_best = false;
  score best = { 0, 0.0 };
  for (size_t index = 0; index < query->part_count; index++) {
    const part *current = &query->parts[index];
    bool has_weakest = false;
    score weakest = { 0, 0.0 };
    for (size_t scored = 0; scored < current->term_count; scored++) {
      score found = { 0, 0.0 };
      if (!score_term(&current->terms[scored], query, &searched, &found)) {
        has_weakest = false;
        break;
      }
      if (!has_weakest || found.similarity < weakest.similarity) {
        weakest = found;
        has_weakest = true;
      }
    }
    if (has_weakest && (!has_best || weakest.similarity > best.similarity)) {
      best = weakest;
      has_best = true;
    }
  }
  const bool answered = !searched.memory.failed;
  memory_release(&searched.memory);
  if (!answered || !has_best) {
    return false;
  }
  *column = best.column;
  *similarity = best.similarity;
  return true;
}

/* Best first: the higher similarity, then the earlier row, so that the order is the one a stable sort gives. */
static int compare_ranked(const void *a, const void *b) {
  const jnsl_search_ranked *left = a;
  const jnsl_search_ranked *right = b;
  if (left->similarity != right->similarity) {
    return left->similarity > right->similarity ? -1 : 1;
  }
  return left->row < right->row ? -1 : (left->row > right->row ? 1 : 0);
}

size_t jnsl_search_rank(const jnsl_search_query *query, const jnsl_search_value *values, size_t row_count, size_t value_count, jnsl_search_ranked *ranked) {
  size_t count = 0;
  for (size_t row = 0; row < row_count; row++) {
    const jnsl_search_value *row_values = row_values_at(values, value_count, row);
    jnsl_search_ranked *found = &ranked[count];
    if (jnsl_search_score(query, row_values, value_count, &found->column, &found->similarity)) {
      found->row = row;
      count++;
    }
  }
  if (count == 0 && query->with_typos != NULL) {
    return jnsl_search_rank(query->with_typos, values, row_count, value_count, ranked);
  }
  if (count > 1) {
    qsort(ranked, count, sizeof *ranked, compare_ranked);
  }
  return count;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Telling what a query searches, and what it found in a row. */

size_t jnsl_search_describe(const jnsl_search_query *query, jnsl_search_term *terms, size_t capacity) {
  size_t count = 0;
  for (size_t index = 0; index < query->part_count; index++) {
    for (size_t each = 0; each < query->parts[index].term_count; each++) {
      const term *current = &query->parts[index].terms[each];
      if (count < capacity) {
        jnsl_search_term *described = &terms[count];
        described->part = index;
        described->text = current->source;
        described->kind = current->mark_only ? JNSL_SEARCH_MARK : current->negated ? JNSL_SEARCH_EXCLUDE : JNSL_SEARCH_FILTER;
        described->unknown_column = current->unknown_column;
        described->typos = 0;
        for (size_t tried = 0; query->finds_typos && !current->negated && tried < current->pattern_count; tried++) {
          if (current->patterns[tried].most_typos > described->typos) {
            described->typos = current->patterns[tried].most_typos;
          }
        }
      }
      count++;
    }
  }
  return count;
}

size_t jnsl_search_term_columns(const jnsl_search_query *query, size_t described, bool named, size_t *columns, size_t capacity) {
  size_t first = 0;
  for (size_t index = 0; index < query->part_count; index++) {
    const part *current = &query->parts[index];
    if (described - first >= current->term_count) {
      first += current->term_count;
      continue;
    }
    const term *asked = &current->terms[described - first];
    size_t count = 0;
    for (size_t column = 0; column < query->column_count; column++) {
      /* Only a term's first pattern can be for named columns. */
      bool searched = searches_column(&asked->patterns[0], query, column) && (!named || asked->patterns[0].columns != NULL);
      if (!searched && !named && asked->pattern_count > 1) {
        searched = searches_column(&asked->patterns[1], query, column);
      }
      if (searched) {
        if (count < capacity) {
          columns[count] = column;
        }
        count++;
      }
    }
    return count;
  }
  return 0;
}

/* How the term matches the row's value in this column, by its first pattern that does; false when none does. */
static bool hit_of(const term *tested, const jnsl_search_query *query, row *searched, size_t column, jnsl_search_hit *hit) {
  hit->column = column;
  hit->typos = 0;
  for (size_t index = 0; index < tested->pattern_count; index++) {
    const pattern *current = &tested->patterns[index];
    if (!searches_column(current, query, column) || !test_pattern(current, searched, column)) {
      continue;
    }
    hit->match = JNSL_SEARCH_DIRECT;
    if (!current->compares && !current->inverted) {
      matcher strict = matcher_of(&searched->memory, current->strict, current->strict_count, current->longest_exclusion, current->remembers, text_at(searched, column));
      size_t end = NONE;
      if (find(&strict, 0, &end) == NONE) {
        hit->match = JNSL_SEARCH_LOOSE;
      }
    }
    return true;
  }
  const text *value = query->finds_typos ? text_at(searched, column) : NULL;
  for (size_t index = 0; value != NULL && index < tested->pattern_count; index++) {
    typo_match typos = { 0, 0, 0 };
    if (searches_column(&tested->patterns[index], query, column) && find_typos(&searched->memory, &tested->patterns[index], value, &typos)) {
      hit->match = JNSL_SEARCH_TYPO;
      hit->typos = typos.typos;
      return true;
    }
  }
  return false;
}

size_t jnsl_search_explain(const jnsl_search_query *query, const jnsl_search_value *values, size_t value_count, jnsl_search_hit *hits, size_t capacity) {
  block room[CALL_ROOM_BLOCKS];
  row searched = row_of(memory_in(room, CALL_ROOM_BLOCKS), values, value_count);
  size_t count = 0;
  size_t described = 0;
  for (size_t index = 0; index < query->part_count; index++) {
    for (size_t each = 0; each < query->parts[index].term_count; each++) {
      const term *current = &query->parts[index].terms[each];
      for (size_t column = 0; !current->negated && column < query->column_count; column++) {
        jnsl_search_hit hit;
        hit.term = described;
        if (hit_of(current, query, &searched, column, &hit)) {
          if (count < capacity) {
            hits[count] = hit;
          }
          count++;
        }
      }
      described++;
    }
  }
  const bool answered = !searched.memory.failed;
  memory_release(&searched.memory);
  return answered ? count : 0;
}

/* --------------------------------------------------------------------------------------------------------------------
 * Marks: what a search matched in a text. */

/* What a search marks in a text. It has its own copies of the query's patterns, so it does not need the query. */
struct jnsl_search_highlight {
  memory memory;
  pattern *patterns;
  size_t pattern_count;
  comparison *comparisons;
  size_t comparison_count;
  /* Whether a pattern that a text does not have is marked where the text has it with typos. */
  bool finds_typos;
};

#define MIN_MARKED_LENGTH 2

static span copy_units(memory *owner, span units) {
  span copy = { copy_items(owner, units.items, units.length, sizeof(int32_t)), units.length };
  return copy;
}

static const element *copy_elements(memory *owner, const element *elements, size_t count) {
  element *copies = copy_items(owner, elements, count, sizeof(element));
  for (size_t index = 0; copies != NULL && index < count; index++) {
    if (copies[index].excluded_count > 0) {
      /* The elements of an exclusion are written text: they have no exclusions of their own to copy. */
      copies[index].excluded = copy_items(owner, elements[index].excluded, elements[index].excluded_count, sizeof(element));
    }
  }
  return copies;
}

/* A copy of what marking needs of a pattern: everything but its strict form, which only ranking reads. */
static pattern copy_pattern(memory *owner, const pattern *copied) {
  pattern copy = *copied;
  copy.strict = NULL;
  copy.strict_count = 0;
  /* Marking checks only `required` before it decodes a text. */
  copy.plain = NULL;
  copy.plain_runs = NULL;
  copy.plain_count = 0;
  copy.required = copy_items(owner, copied->required, copied->required_length, sizeof(char));
  copy.elements = copy_elements(owner, copied->elements, copied->element_count);
  copy.wildcards = copy_items(owner, copied->wildcards, copied->piece_count, sizeof(bool));
  copy.text = copy_units(owner, copied->text);
  copy.typo_units = copy_items(owner, copied->typo_units, copied->typo_unit_count, sizeof(int32_t));
  if (copied->columns != NULL) {
    copy.columns = copy_items(owner, copied->columns, copied->column_count, sizeof(size_t));
  }
  return copy;
}

/* A highlight with room for this many patterns and comparisons; NULL when memory has run out. */
static struct jnsl_search_highlight *new_highlight(memory *owner, size_t capacity) {
  struct jnsl_search_highlight *marked = memory_allocate(owner, 1, sizeof(struct jnsl_search_highlight));
  pattern *patterns = memory_allocate(owner, capacity, sizeof(pattern));
  comparison *comparisons = memory_allocate(owner, capacity, sizeof(comparison));
  if (marked == NULL || patterns == NULL || comparisons == NULL) {
    return NULL;
  }
  marked->patterns = patterns;
  marked->pattern_count = 0;
  marked->comparisons = comparisons;
  marked->comparison_count = 0;
  marked->finds_typos = false;
  return marked;
}

/*
 * The highlight as the owner of everything that was allocated for it; NULL, with nothing kept, when it marks
 * nothing or memory ran out.
 */
static struct jnsl_search_highlight *finished_highlight(memory *owner, struct jnsl_search_highlight *marked) {
  if (owner->failed || marked == NULL || (marked->pattern_count == 0 && marked->comparison_count == 0)) {
    memory_release(owner);
    return NULL;
  }
  marked->memory = *owner;
  return marked;
}

struct jnsl_search_highlight *jnsl_search_highlight(const jnsl_search_query *query, const char *column_key, size_t key_length) {
  size_t column = NONE;
  for (size_t index = 0; column_key != NULL && index < query->column_count && column == NONE; index++) {
    const parsed_column *candidate = &query->columns[index];
    if (candidate->written_key_length == key_length && (key_length == 0 || memcmp(candidate->written_key, column_key, key_length) == 0)) {
      column = index;
    }
  }
  size_t capacity = 0;
  for (size_t index = 0; index < query->part_count; index++) {
    for (size_t marking = 0; marking < query->parts[index].term_count; marking++) {
      capacity += query->parts[index].terms[marking].pattern_count;
    }
  }
  memory owner = NO_MEMORY;
  struct jnsl_search_highlight *marked = new_highlight(&owner, capacity);
  if (marked == NULL) {
    return finished_highlight(&owner, NULL);
  }
  marked->finds_typos = query->finds_typos;
  for (size_t index = 0; index < query->part_count; index++) {
    for (size_t marking = 0; marking < query->parts[index].term_count; marking++) {
      const term *current = &query->parts[index].terms[marking];
      if (current->negated) {
        continue;
      }
      for (size_t tried = 0; tried < current->pattern_count; tried++) {
        const pattern *candidate = &current->patterns[tried];
        const bool searched = candidate->columns != NULL
          ? column != NONE && searches_column(candidate, query, column)
          : column == NONE || !query->columns[column].named_only;
        if (!searched) {
          continue;
        }
        const size_t least = candidate->columns != NULL ? 1 : MIN_MARKED_LENGTH;
        if (candidate->compares) {
          /* Read again from its own copy: the operand without a "v" reads as itself. */
          const span operand = copy_units(&owner, candidate->comparison.operand);
          if (owner.failed) {
            return finished_highlight(&owner, NULL);
          }
          marked->comparisons[marked->comparison_count] = comparison_of(&owner, candidate->comparison.relation, operand);
          marked->comparison_count++;
        } else if (candidate->text.length >= least) {
          marked->patterns[marked->pattern_count] = copy_pattern(&owner, candidate);
          marked->pattern_count++;
        }
      }
    }
  }
  return finished_highlight(&owner, marked);
}

struct jnsl_search_highlight *jnsl_search_literal_highlight(const char *query, size_t length) {
  memory owner = NO_MEMORY;
  const text decoded = decode(&owner, query, length, false);
  const span units = raw_of(&decoded);
  const size_t range_count = split_parts(units, NULL, 0);
  range *ranges = memory_allocate(&owner, range_count, sizeof(range));
  struct jnsl_search_highlight *marked = new_highlight(&owner, range_count);
  if (ranges == NULL || marked == NULL) {
    return finished_highlight(&owner, NULL);
  }
  split_parts(units, ranges, range_count);
  for (size_t index = 0; index < range_count; index++) {
    const span written = slice(units, ranges[index].start, ranges[index].end);
    if (written.length < MIN_MARKED_LENGTH) {
      continue;
    }
    element_list elements = { NULL, 0, 0 };
    literal_elements(&owner, written, false, false, &elements);
    if (elements.length > 0) {
      elements.items[0].piece = 0;
    }
    /* Without the strict form the reference gives it: marking does not read it. */
    pattern plain = pattern_of(TYPE_CONTAINS, EVERY_COLUMN);
    plain.elements = elements.items;
    plain.element_count = elements.length;
    plain.wildcards = NOT_A_WILDCARD;
    plain.piece_count = 1;
    plain.text = fold_all(&owner, written);
    plain.required = required_text(&owner, plain.elements, plain.element_count, &plain.required_length);
    plain.remembers = remembers_failures(plain.elements, plain.element_count);
    marked->patterns[marked->pattern_count] = plain;
    marked->pattern_count++;
  }
  return finished_highlight(&owner, marked);
}

void jnsl_search_highlight_free(struct jnsl_search_highlight *highlight) {
  if (highlight != NULL) {
    /* The highlight itself is in the memory it owns. */
    memory owner = highlight->memory;
    memory_release(&owner);
  }
}

/* The marks found: `count` of them, of which the first `capacity` are written to `items`. */
typedef struct mark_list {
  jnsl_search_mark *items;
  size_t capacity;
  size_t count;
} mark_list;

static void add_mark(mark_list *found, size_t start, size_t end, bool wildcard) {
  if (found->count < found->capacity) {
    found->items[found->count].start = start;
    found->items[found->count].end = end;
    found->items[found->count].wildcard = wildcard;
  }
  found->count++;
}

/* A pattern of a highlight that the text can match, with its search of the text. */
typedef struct marking {
  const pattern *marked;
  matcher search;
} marking;

/*
 * A comparison that holds marks the whole value; otherwise every match of the patterns, piece by piece, telling
 * what a wildcard covered from the written text. `bounds` has room for where every piece of any one of the patterns
 * starts, and for where the match ends.
 */
static void find_marks(memory *owner, const struct jnsl_search_highlight *marked, const text *value, marking *markings, size_t marking_count, size_t *bounds, mark_list *found) {
  if (!is_empty_text(value)) {
    for (size_t index = 0; index < marked->comparison_count; index++) {
      if (holds(owner, &marked->comparisons[index], value)) {
        const range trimmed = trimmed_range(raw_of(value), 0, value->length);
        add_mark(found, value->offsets[trimmed.start], value->offsets[trimmed.end], false);
        return;
      }
    }
  }
  const size_t length = value->length;
  size_t from = 0;
  while (from <= length && marking_count > 0) {
    /* The leftmost match; at the same place, the first pattern's. */
    const pattern *matched = NULL;
    size_t end = NONE;
    for (size_t start = from; start <= length && matched == NULL && !owner->failed; start++) {
      for (size_t index = 0; index < marking_count && matched == NULL; index++) {
        if (can_begin(&markings[index].search, start)) {
          end = match_at(&markings[index].search, start, bounds);
          if (end != NONE) {
            matched = markings[index].marked;
          }
        }
      }
    }
    if (matched == NULL) {
      break;
    }
    for (size_t piece = 0; piece < matched->piece_count; piece++) {
      if (bounds[piece + 1] > bounds[piece]) {
        add_mark(found, value->offsets[bounds[piece]], value->offsets[bounds[piece + 1]], matched->wildcards[piece]);
      }
    }
    from = end > bounds[0] ? end : end + 1;
  }
}

/* In the text's order: no two marks overlap. */
static int compare_marks(const void *a, const void *b) {
  const jnsl_search_mark *left = a;
  const jnsl_search_mark *right = b;
  return left->start < right->start ? -1 : (left->start > right->start ? 1 : 0);
}

/*
 * Adds the place of each pattern that matches nowhere in the text but does with typos, unless something there is
 * marked already. `found` has every mark so far, and room for one more per pattern.
 */
static void add_typo_marks(memory *owner, const struct jnsl_search_highlight *marked, const text *value, mark_list *found) {
  for (size_t index = 0; index < marked->pattern_count; index++) {
    const pattern *candidate = &marked->patterns[index];
    if (candidate->most_typos == 0) {
      continue;
    }
    matcher search = matcher_of(owner, candidate->elements, candidate->element_count, candidate->longest_exclusion, candidate->remembers, value);
    size_t match_end = NONE;
    typo_match typos = { 0, 0, 0 };
    if (find(&search, 0, &match_end) != NONE || !find_typos(owner, candidate, value, &typos)) {
      continue;
    }
    const size_t start = value->offsets[typos.start];
    const size_t end = value->offsets[typos.end];
    bool is_free = true;
    for (size_t each = 0; each < found->count; each++) {
      is_free = is_free && (found->items[each].end <= start || found->items[each].start >= end);
    }
    if (is_free) {
      add_mark(found, start, end, false);
    }
  }
  if (found->count > 1) {
    qsort(found->items, found->count, sizeof(jnsl_search_mark), compare_marks);
  }
}

size_t jnsl_search_marks(const struct jnsl_search_highlight *highlight, const char *marked_text, size_t length, jnsl_search_mark *marks, size_t capacity) {
  if (highlight == NULL) {
    return 0;
  }
  block room[CALL_ROOM_BLOCKS];
  memory owner = memory_in(room, CALL_ROOM_BLOCKS);
  /* Only the patterns whose required text the text has can match it; without any, the text is not even decoded. */
  marking *markings = memory_allocate(&owner, highlight->pattern_count, sizeof(marking));
  size_t marking_count = 0;
  size_t most_pieces = 0;
  for (size_t index = 0; markings != NULL && index < highlight->pattern_count; index++) {
    const pattern *candidate = &highlight->patterns[index];
    if (has_required(marked_text, length, candidate->required, candidate->required_length)) {
      markings[marking_count].marked = candidate;
      marking_count++;
      if (candidate->piece_count > most_pieces) {
        most_pieces = candidate->piece_count;
      }
    }
  }
  mark_list found = { marks, capacity, 0 };
  if (!owner.failed && (marking_count > 0 || highlight->comparison_count > 0 || highlight->finds_typos)) {
    const text value = decode(&owner, marked_text, length, true);
    size_t *bounds = memory_allocate(&owner, most_pieces + 1, sizeof(size_t));
    for (size_t index = 0; index < marking_count; index++) {
      const pattern *candidate = markings[index].marked;
      markings[index].search = matcher_of(&owner, candidate->elements, candidate->element_count, candidate->longest_exclusion, candidate->remembers, &value);
    }
    if (!owner.failed) {
      find_marks(&owner, highlight, &value, markings, marking_count, bounds, &found);
    }
    if (!owner.failed && highlight->finds_typos) {
      /* Every mark is needed to add to them: found again, with room for all. */
      const size_t most = found.count + highlight->pattern_count;
      mark_list all = { memory_allocate(&owner, most, sizeof(jnsl_search_mark)), most, 0 };
      if (all.items != NULL) {
        find_marks(&owner, highlight, &value, markings, marking_count, bounds, &all);
        add_typo_marks(&owner, highlight, &value, &all);
        found.count = all.count;
        if (least(all.count, capacity) > 0) {
          memcpy(marks, all.items, least(all.count, capacity) * sizeof(jnsl_search_mark));
        }
      }
    }
  }
  const bool answered = !owner.failed;
  memory_release(&owner);
  return answered ? found.count : 0;
}

int jnsl_search_compare_text(const char *a, size_t a_length, const char *b, size_t b_length) {
  block room[CALL_ROOM_BLOCKS];
  memory owner = memory_in(room, CALL_ROOM_BLOCKS);
  const text decoded_a = decode(&owner, a, a_length, false);
  const text decoded_b = decode(&owner, b, b_length, false);
  const int order = owner.failed ? 0 : compare_units(raw_of(&decoded_a), raw_of(&decoded_b));
  memory_release(&owner);
  return order;
}

const jnsl_search_syntax_group *jnsl_search_syntax_groups(size_t *count) {
  *count = sizeof JNSL_SYNTAX_GROUPS / sizeof JNSL_SYNTAX_GROUPS[0];
  return JNSL_SYNTAX_GROUPS;
}

const jnsl_search_syntax_tip *jnsl_search_syntax_tips(size_t *count) {
  *count = sizeof JNSL_SYNTAX_TIPS / sizeof JNSL_SYNTAX_TIPS[0];
  return JNSL_SYNTAX_TIPS;
}
