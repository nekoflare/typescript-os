// JS strings. See jsstring.c.
#ifndef JSOS_JSSTRING_H
#define JSOS_JSSTRING_H

#include <stddef.h>
#include <stdint.h>
#include "gc.h"

// Longest string in code units; longer ones are a RangeError (V8's limit on
// 64-bit, so the same programs fail).
#define JSOS_STRING_MAX ((1u << 29) - 24)

static inline int js_is_string(jsval v) {
  if (!js_is_cell(v)) return 0;
  uint16_t k = js_as_cell(v)->kind;
  return k == JSOS_CELL_STR8 || k == JSOS_CELL_STR16;
}

// Length in UTF-16 code units (JS `length`).
static inline uint32_t jsos_string_length(jsval s) { return js_as_cell(s)->count; }

static inline uint16_t jsos_string_at(jsval s, uint32_t i) {
  jsos_cell *c = js_as_cell(s);
  return c->kind == JSOS_CELL_STR8 ? jsos_cell_bytes(c)[i] : ((uint16_t *)jsos_cell_bytes(c))[i];
}

// New strings. jsos_string_utf16 stores Latin-1 when every unit fits.
jsval jsos_string_latin1(const uint8_t *units, uint32_t len);
jsval jsos_string_utf16(const uint16_t *units, uint32_t len);

jsval jsos_string_concat(jsval a, jsval b);  // both strings
int jsos_string_eq(jsval a, jsval b);        // both strings: same code units
int jsos_string_cmp(jsval a, jsval b);       // both strings: <0, 0, >0 by code units

// UTF-8 for output, without a NUL; lone surrogates become U+FFFD. Returns the
// byte count; with out == 0 it only counts.
size_t jsos_string_to_utf8(jsval s, char *out);

// ECMAScript StringToNumber.
double jsos_string_to_number(jsval s);

// ECMAScript ToString of a primitive.
jsval jsos_to_string(jsval v);

// A string constant in C, for the runtime's own use (typeof results, ...):
//   JSOS_STATIC_STRING(s_undefined, "undefined");  ... JSOS_STR(s_undefined)
// The literal must be Latin-1 (in practice ASCII).
#define JSOS_STATIC_STRING(name, lit)                                         \
  static const struct {                                                       \
    jsos_cell header;                                                         \
    char units[sizeof(lit)];                                                  \
  } __attribute__((aligned(16))) name = {                                     \
      {JSOS_CELL_STR8, JSOS_CELL_STATIC, sizeof(lit) - 1}, lit}
#define JSOS_STR(name) js_from_cell((jsos_cell *)&(name).header)

#endif
