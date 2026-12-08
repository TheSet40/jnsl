/*
 * The C version's runner of the shared suite: jnsl_search_runner <cases.txt>
 * Prints one answer per check, which tests/compare.mjs compares with tests/compiled/expected.txt
 * (tests/README.md has the format). Checks about UTF-16 that is not Unicode ("u") are answered SKIP.
 */
#include <inttypes.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#ifdef _WIN32
#include <fcntl.h>
#include <io.h>
#endif

#include "jnsl/search.h"

static void fail(const char *message, const char *detail) {
  fprintf(stderr, "%s%s%s\n", message, detail[0] == '\0' ? "" : ": ", detail);
  exit(1);
}

/* --- Memory: what a group of cases needs is kept until the next group. */

static void **kept = NULL;
static size_t kept_count = 0;
static size_t kept_capacity = 0;

/* `items` with room for one more. */
static void *with_room(void *items, size_t length, size_t *capacity, size_t item_size) {
  if (length < *capacity) {
    return items;
  }
  *capacity = *capacity == 0 ? 16 : *capacity * 2;
  void *grown = realloc(items, *capacity * item_size);
  if (grown == NULL) {
    fail("Out of memory", "");
  }
  return grown;
}

/*
 * Exactly `size` bytes (one for none, so that an empty text is not a missing one), freed by forget_all. Every
 * text gets its own block of its exact size, so an address sanitizer sees a read past its end.
 */
static void *keep(size_t size) {
  void *block = malloc(size == 0 ? 1 : size);
  if (block == NULL) {
    fail("Out of memory", "");
  }
  kept = with_room(kept, kept_count, &kept_capacity, sizeof(void *));
  kept[kept_count] = block;
  kept_count++;
  return block;
}

static void forget_all(void) {
  for (size_t index = 0; index < kept_count; index++) {
    free(kept[index]);
  }
  kept_count = 0;
}

/* --- Tokens. */

/* A text of the cases: bytes that need not be UTF-8 and do not end with a NUL. NULL bytes: a missing value. */
typedef struct string {
  const char *bytes;
  size_t length;
} string;

static int hex_digit(char digit) {
  if (digit >= 'a' && digit <= 'f') {
    return digit - 'a' + 10;
  }
  if (digit < '0' || digit > '9') {
    fail("Not a hex digit in the cases", "");
  }
  return digit - '0';
}

/* A token as a text: "N" is missing, "S<hex>" bytes. "W<hex>" is UTF-16, which only skipped checks use: missing here. */
static string string_of(const char *token) {
  string decoded = { NULL, 0 };
  if (token[0] != 'S') {
    return decoded;
  }
  const size_t length = strlen(token + 1) / 2;
  char *bytes = keep(length);
  for (size_t index = 0; index < length; index++) {
    bytes[index] = (char)(unsigned char)(hex_digit(token[1 + index * 2]) * 16 + hex_digit(token[2 + index * 2]));
  }
  decoded.bytes = bytes;
  decoded.length = length;
  return decoded;
}

static void print_hex(const char *bytes, size_t length) {
  for (size_t index = 0; index < length; index++) {
    printf("%02x", (unsigned)(unsigned char)bytes[index]);
  }
}

/* A double from the 16 hex digits of its IEEE 754 bits. */
static double double_of(const char *token) {
  uint64_t bits = 0;
  for (size_t index = 0; index < 16; index++) {
    bits = bits * 16 + (uint64_t)hex_digit(token[index]);
  }
  double number;
  memcpy(&number, &bits, sizeof(number));
  return number;
}

static void print_bits(double number) {
  uint64_t bits;
  memcpy(&bits, &number, sizeof(bits));
  printf("%016" PRIx64, bits);
}

static jnsl_search_type search_type_of(const char *name) {
  if (strcmp(name, "equals") == 0) {
    return JNSL_SEARCH_EQUALS;
  }
  if (strcmp(name, "notEquals") == 0) {
    return JNSL_SEARCH_NOT_EQUALS;
  }
  if (strcmp(name, "startsWith") == 0) {
    return JNSL_SEARCH_STARTS_WITH;
  }
  if (strcmp(name, "endsWith") == 0) {
    return JNSL_SEARCH_ENDS_WITH;
  }
  if (strcmp(name, "contains") != 0) {
    fail("Unknown search type", name);
  }
  return JNSL_SEARCH_CONTAINS;
}

/* --- The group: its columns and rows. */

typedef struct row {
  const jnsl_search_value *values;
  size_t value_count;
} row;

static jnsl_search_column *columns = NULL;
static size_t column_count = 0;
static size_t column_capacity = 0;

static row *rows = NULL;
static size_t row_count = 0;
static size_t row_capacity = 0;

/* How the group's queries rank: the defaults, or what a "W" line says. */
static jnsl_search_options options = JNSL_SEARCH_DEFAULT_OPTIONS;

static void add_column(char **fields) {
  const string key = string_of(fields[1]);
  const string name = string_of(fields[2]);
  columns = with_room(columns, column_count, &column_capacity, sizeof(jnsl_search_column));
  jnsl_search_column *column = &columns[column_count];
  column->key = key.bytes;
  column->key_length = key.length;
  column->name = name.bytes;
  column->name_length = name.length;
  column->named_only = strcmp(fields[3], "1") == 0;
  column->weight = double_of(fields[4]);
  column_count++;
}

static void add_row(char **fields, size_t field_count) {
  const size_t value_count = field_count - 2;
  jnsl_search_value *values = keep(value_count * sizeof(jnsl_search_value));
  for (size_t index = 0; index < value_count; index++) {
    const string value = string_of(fields[2 + index]);
    values[index].text = value.bytes;
    values[index].length = value.length;
  }
  rows = with_room(rows, row_count, &row_capacity, sizeof(row));
  rows[row_count].values = values;
  rows[row_count].value_count = value_count;
  row_count++;
}

/* --- The checks. */

static jnsl_search_query *compiled(jnsl_search_query *query) {
  if (query == NULL) {
    fail("Out of memory", "");
  }
  return query;
}

static void answer_matches(const jnsl_search_query *query) {
  bool any = false;
  for (size_t index = 0; index < row_count; index++) {
    if (jnsl_search_matches(query, rows[index].values, rows[index].value_count)) {
      printf("%s%zu", any ? "," : "", index);
      any = true;
    }
  }
  if (!any) {
    printf("=");
  }
}

static void answer_scores(const jnsl_search_query *query) {
  bool any = false;
  for (size_t index = 0; index < row_count; index++) {
    size_t column = 0;
    double similarity = 0.0;
    if (jnsl_search_score(query, rows[index].values, rows[index].value_count, &column, &similarity)) {
      printf("%s%zu:%zu:", any ? "," : "", index, column);
      print_bits(similarity);
      any = true;
    }
  }
  if (!any) {
    printf("=");
  }
}

static void print_segment(bool *any, char kind, const char *bytes, size_t start, size_t end) {
  printf("%s%c:", *any ? "," : "", kind);
  print_hex(bytes + start, end - start);
  *any = true;
}

/* The text as plain (p), written (m) and wildcard (w) segments, each as the hex of its bytes. */
static void answer_segments(const struct jnsl_search_highlight *highlight, string marked) {
  if (highlight == NULL) {
    printf("-");
    return;
  }
  const size_t mark_count = jnsl_search_marks(highlight, marked.bytes, marked.length, NULL, 0);
  jnsl_search_mark *marks = keep(mark_count * sizeof(jnsl_search_mark));
  jnsl_search_marks(highlight, marked.bytes, marked.length, marks, mark_count);
  bool any = false;
  size_t at = 0;
  for (size_t index = 0; index < mark_count; index++) {
    if (marks[index].start > at) {
      print_segment(&any, 'p', marked.bytes, at, marks[index].start);
    }
    print_segment(&any, marks[index].wildcard ? 'w' : 'm', marked.bytes, marks[index].start, marks[index].end);
    at = marks[index].end;
  }
  if (at < marked.length) {
    print_segment(&any, 'p', marked.bytes, at, marked.length);
  }
  if (!any) {
    printf("=");
  }
}

static void answer_parts(string query) {
  const size_t part_count = jnsl_search_split_query(query.bytes, query.length, NULL, 0);
  jnsl_search_range *parts = keep(part_count * sizeof(jnsl_search_range));
  jnsl_search_split_query(query.bytes, query.length, parts, part_count);
  for (size_t index = 0; index < part_count; index++) {
    printf("%s", index > 0 ? "," : "");
    print_hex(query.bytes + parts[index].start, parts[index].end - parts[index].start);
  }
  if (part_count == 0) {
    printf("=");
  }
}

static void answer(char **fields, size_t field_count) {
  const char *kind = fields[0];
  const bool literal = strcmp(kind, "LM") == 0 || strcmp(kind, "LX") == 0;
  const bool matching = strcmp(kind, "M") == 0 || strcmp(kind, "LM") == 0;
  const bool scoring = strcmp(kind, "X") == 0 || strcmp(kind, "LX") == 0;
  const size_t needed = strcmp(kind, "H") == 0 ? 5 : literal || strcmp(kind, "I") == 0 || strcmp(kind, "O") == 0 ? 4 : 3;
  if (field_count < needed) {
    fail("Too few fields in a line", kind);
  }
  /* UTF-16 that is not Unicode cannot be a byte string. */
  if (strcmp(fields[1], "u") == 0) {
    printf("SKIP\n");
    return;
  }
  printf("%s ", kind);
  if (matching || scoring) {
    const string text = string_of(fields[literal ? 3 : 2]);
    jnsl_search_query *query = compiled(literal
      ? jnsl_search_compile_literal_with_options(text.bytes, text.length, columns, column_count, search_type_of(fields[2]), &options)
      : jnsl_search_compile_with_options(text.bytes, text.length, columns, column_count, &options));
    if (matching) {
      answer_matches(query);
    } else {
      answer_scores(query);
    }
    jnsl_search_query_free(query);
  } else if (strcmp(kind, "H") == 0) {
    const string text = string_of(fields[2]);
    const string column_key = string_of(fields[3]);
    jnsl_search_query *query = compiled(jnsl_search_compile(text.bytes, text.length, columns, column_count));
    struct jnsl_search_highlight *highlight = jnsl_search_highlight(query, column_key.bytes, column_key.length);
    jnsl_search_query_free(query);
    answer_segments(highlight, string_of(fields[4]));
    jnsl_search_highlight_free(highlight);
  } else if (strcmp(kind, "I") == 0) {
    const string text = string_of(fields[2]);
    struct jnsl_search_highlight *highlight = jnsl_search_literal_highlight(text.bytes, text.length);
    answer_segments(highlight, string_of(fields[3]));
    jnsl_search_highlight_free(highlight);
  } else if (strcmp(kind, "P") == 0) {
    answer_parts(string_of(fields[2]));
  } else if (strcmp(kind, "O") == 0) {
    const string a = string_of(fields[2]);
    const string b = string_of(fields[3]);
    printf("%d", jnsl_search_compare_text(a.bytes, a.length, b.bytes, b.length));
  } else {
    fail("Unknown line", kind);
  }
  printf("\n");
}

/* --- The cases. */

/* The whole file, ended with a NUL. */
static char *read_file(const char *path) {
  FILE *file = fopen(path, "rb");
  if (file == NULL) {
    fail("Cannot read", path);
  }
  char *content = NULL;
  size_t length = 0;
  size_t capacity = 0;
  for (;;) {
    if (capacity - length < 65536) {
      capacity = capacity == 0 ? 262144 : capacity * 2;
      content = realloc(content, capacity);
      if (content == NULL) {
        fail("Out of memory", "");
      }
    }
    const size_t read = fread(content + length, 1, capacity - length - 1, file);
    if (read == 0) {
      break;
    }
    length += read;
  }
  fclose(file);
  content[length] = '\0';
  return content;
}

int main(int argc, char **argv) {
  if (argc != 2) {
    fprintf(stderr, "Usage: %s <cases.txt>\n", argv[0]);
    return 2;
  }
#ifdef _WIN32
  /* Answers end with "\n" on every platform. */
  _setmode(_fileno(stdout), _O_BINARY);
#endif
  char *cases = read_file(argv[1]);
  char **fields = NULL;
  size_t field_capacity = 0;
  char *line = cases;
  while (*line != '\0') {
    char *line_end = line + strcspn(line, "\n");
    char *next_line = *line_end == '\n' ? line_end + 1 : line_end;
    *line_end = '\0';
    size_t field_count = 0;
    for (char *at = line; *at != '\0';) {
      if (*at == ' ' || *at == '\r') {
        *at = '\0';
        at++;
        continue;
      }
      fields = with_room(fields, field_count, &field_capacity, sizeof(char *));
      fields[field_count] = at;
      field_count++;
      at += strcspn(at, " \r");
    }
    line = next_line;
    if (field_count == 0) {
      continue;
    }
    if (strcmp(fields[0], "G") == 0) {
      forget_all();
      column_count = 0;
      row_count = 0;
      options.loose_weight = JNSL_SEARCH_LOOSE_WEIGHT;
    } else if (strcmp(fields[0], "W") == 0 && field_count >= 2 && strlen(fields[1]) == 16) {
      options.loose_weight = double_of(fields[1]);
    } else if (strcmp(fields[0], "C") == 0 && field_count >= 5) {
      add_column(fields);
    } else if (strcmp(fields[0], "R") == 0 && field_count >= 2) {
      add_row(fields, field_count);
    } else if (field_count >= 2) {
      answer(fields, field_count);
    } else {
      fail("Unknown line", fields[0]);
    }
  }
  forget_all();
  free(kept);
  free(columns);
  free(rows);
  free(fields);
  free(cases);
  return 0;
}
