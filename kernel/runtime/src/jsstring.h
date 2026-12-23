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

// Builds a string out of pieces in time linear in its length (concatenating
// in a loop copies everything before each piece again): a buffer that
// doubles, Latin-1 until a unit that isn't. Kept on the C stack, where the
// collector finds the buffer. Past JSOS_STRING_MAX units, a RangeError.
typedef struct {
  uint8_t *buf;  // in a JSOS_CELL_BYTES cell
  uint32_t len, cap;
  int wide;      // buf holds UTF-16 units
} jsos_strbuf;
void jsos_strbuf_init(jsos_strbuf *b);
void jsos_strbuf_append(jsos_strbuf *b, jsval s);  // a string
void jsos_strbuf_append_slice(jsos_strbuf *b, jsval s, uint32_t from, uint32_t to);
jsval jsos_strbuf_finish(jsos_strbuf *b);
int jsos_string_eq(jsval a, jsval b);        // both strings: same code units
int jsos_string_cmp(jsval a, jsval b);       // both strings: <0, 0, >0 by code units

// Interning (property keys). jsos_intern returns the canonical string with
// s's contents, making s canonical if none is yet; jsos_interned returns it
// without making one (0 when there is none, so no object has such a key).
// Canonical strings carry JSOS_CELL_INTERNED, so equal canonical strings are
// the same cell.
jsval jsos_intern(jsval s);
jsval jsos_interned(jsval s);
// The static string with s's contents that's canonical in every agent, or 0
// if there is none: for a library's literals (library.h).
jsval jsos_interned_shared(jsval s);
static inline int jsos_is_interned(jsval s) { return js_as_cell(s)->flags & JSOS_CELL_INTERNED; }
// jsosc's table of the program's literals ({count, cells...}), interned at
// startup before the runtime's own strings.
void jsos_intern_literals(const uint64_t *table);
// For the collector, after marking: drops the strings nothing else reached.
void jsos_intern_sweep(void);
// Once a second agent exists: static strings interned from then on are
// canonical only in the agent that interned them (jsstring.c, "interning").
void jsos_intern_freeze(void);
// The agent's own table goes back to the platform (jsos_runtime_teardown).
void jsos_intern_teardown(void);

// UTF-8 for output, without a NUL; lone surrogates become U+FFFD. Returns the
// byte count; with out == 0 it only counts.
size_t jsos_string_to_utf8(jsval s, char *out);

// ECMAScript StringToNumber.
double jsos_string_to_number(jsval s);

// ECMAScript ToString.
jsval jsos_to_string(jsval v);

// A string constant in C, for the runtime's own use (typeof results, ...):
//   JSOS_STATIC_STRING(s_undefined, "undefined");  ... JSOS_STR(s_undefined)
// The literal must be Latin-1 (in practice ASCII). Not const: interning may
// flag it (JSOS_CELL_INTERNED).
#define JSOS_STATIC_STRING(name, lit)                                         \
  static struct {                                                       \
    jsos_cell header;                                                         \
    char units[sizeof(lit)];                                                  \
  } __attribute__((aligned(16))) name = {                                     \
      {JSOS_CELL_STR8, JSOS_CELL_STATIC, sizeof(lit) - 1}, lit}
#define JSOS_STR(name) js_from_cell((jsos_cell *)&(name).header)

#endif
