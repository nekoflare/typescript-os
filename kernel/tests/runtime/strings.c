// String runtime unit test (see gc.c's test for how this is linked).
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "../../runtime/src/jsstring.h"

static int failures;
#define CHECK(cond)                                                     \
  do {                                                                  \
    if (!(cond)) {                                                      \
      printf("FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond);            \
      failures++;                                                       \
    }                                                                   \
  } while (0)

JSOS_STATIC_STRING(s_static, "static");

static jsval lit(const char *s) { return jsos_string_latin1((const uint8_t *)s, (uint32_t)strlen(s)); }

static int utf8_is(jsval s, const char *want) {
  char buf[256];
  size_t n = jsos_string_to_utf8(s, 0);
  if (n >= sizeof buf || jsos_string_to_utf8(s, buf) != n) return 0;
  buf[n] = 0;
  return strcmp(buf, want) == 0;
}

static jsval holder = JS_UNDEFINED;

__attribute__((noinline)) static void churn(void) {
  jsval s = lit("");
  for (int i = 0; i < 20000; i++) {
    s = jsos_string_concat(lit("x"), jsos_to_string(js_from_double(i)));
  }
  CHECK(utf8_is(s, "x19999"));
}

void jsos_main(void) {
  jsos_gc_add_root(&holder);

  // A static string referenced from a heap cell survives collections, and
  // marking leaves it alone.
  jsos_cell *pair = jsos_gc_alloc(JSOS_CELL_VALUES, 2);
  jsos_cell_values(pair)[0] = JSOS_STR(s_static);
  jsos_cell_values(pair)[1] = lit("heap");
  holder = js_from_cell(pair);
  pair = 0;
  churn();
  jsos_gc_collect();
  jsos_cell *p = js_as_cell(holder);
  CHECK(utf8_is(jsos_cell_values(p)[0], "static"));
  CHECK(utf8_is(jsos_cell_values(p)[1], "heap"));

  // UTF-16 strings narrow to Latin-1 when they can, so equal strings share a kind.
  uint16_t narrow[] = {'a', 0xE9, 0xFF};
  uint16_t wide[] = {'a', 0x2603};
  jsval n = jsos_string_utf16(narrow, 3), w = jsos_string_utf16(wide, 2);
  CHECK(js_as_cell(n)->kind == JSOS_CELL_STR8);
  CHECK(js_as_cell(w)->kind == JSOS_CELL_STR16);
  CHECK(jsos_string_eq(n, jsos_string_latin1((const uint8_t *)"a\xE9\xFF", 3)));
  CHECK(utf8_is(n, "a\xC3\xA9\xC3\xBF"));
  CHECK(utf8_is(w, "a\xE2\x98\x83"));

  // Concatenation keeps the invariant.
  jsval nw = jsos_string_concat(n, w), nn = jsos_string_concat(n, n);
  CHECK(js_as_cell(nw)->kind == JSOS_CELL_STR16 && jsos_string_length(nw) == 5);
  CHECK(js_as_cell(nn)->kind == JSOS_CELL_STR8 && jsos_string_length(nn) == 6);
  CHECK(jsos_string_at(nw, 4) == 0x2603 && jsos_string_at(nw, 1) == 0xE9);
  CHECK(jsos_string_concat(lit(""), w) == w && jsos_string_concat(w, lit("")) == w);

  // Surrogates: a pair is one 4-byte sequence, lone ones become U+FFFD.
  uint16_t pairs[] = {0xD83D, 0xDE00, 0xDC00, 0xD800};
  CHECK(utf8_is(jsos_string_utf16(pairs, 4), "\xF0\x9F\x98\x80\xEF\xBF\xBD\xEF\xBF\xBD"));

  // Comparison by code units, then by length.
  CHECK(jsos_string_cmp(lit("a"), lit("b")) < 0);
  CHECK(jsos_string_cmp(lit("ab"), lit("a")) > 0);
  CHECK(jsos_string_cmp(lit("abc"), lit("abc")) == 0);
  CHECK(jsos_string_cmp(w, n) > 0);  // 0x2603 > 0xE9

  printf("%s\n", failures ? "FAILED" : "ok");
  if (failures) exit(1);
}
