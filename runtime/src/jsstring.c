// JS strings. Freestanding.
//
// A string is a cell holding its UTF-16 code units, either one byte each
// (JSOS_CELL_STR8, Latin-1: every unit <= 0xFF) or two (JSOS_CELL_STR16).
// Invariant: a STR16 string has at least one unit above 0xFF, so equal
// strings always have the same kind. String literals are static cells the
// compiler emits into the program image; everything else is on the GC heap.
// Strings are immutable.
#include "jsstring.h"
#include "number.h"
#include "object.h"
#include "platform.h"

static jsos_cell *new_string(uint32_t kind, uint64_t len) {
  if (len > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  return jsos_gc_alloc(kind, (uint32_t)len);
}

jsval jsos_string_latin1(const uint8_t *units, uint32_t len) {
  jsos_cell *c = new_string(JSOS_CELL_STR8, len);
  __builtin_memcpy(jsos_cell_bytes(c), units, len);
  return js_from_cell(c);
}

jsval jsos_string_utf16(const uint16_t *units, uint32_t len) {
  int wide = 0;
  for (uint32_t i = 0; i < len; i++) wide |= units[i] > 0xFF;
  if (wide) {
    jsos_cell *c = new_string(JSOS_CELL_STR16, len);
    __builtin_memcpy(jsos_cell_bytes(c), units, (size_t)len * 2);
    return js_from_cell(c);
  }
  jsos_cell *c = new_string(JSOS_CELL_STR8, len);
  for (uint32_t i = 0; i < len; i++) jsos_cell_bytes(c)[i] = (uint8_t)units[i];
  return js_from_cell(c);
}

// Copy all of string `s` into a STR16 buffer.
static void widen_into(uint16_t *dst, jsos_cell *s) {
  if (s->kind == JSOS_CELL_STR16) {
    __builtin_memcpy(dst, jsos_cell_bytes(s), (size_t)s->count * 2);
  } else {
    for (uint32_t i = 0; i < s->count; i++) dst[i] = jsos_cell_bytes(s)[i];
  }
}

// TODO: ropes, so that building a string with `+=` in a loop isn't quadratic.
jsval jsos_string_concat(jsval a, jsval b) {
  jsos_cell *x = js_as_cell(a), *y = js_as_cell(b);
  if (y->count == 0) return a;
  if (x->count == 0) return b;
  uint64_t len = (uint64_t)x->count + y->count;
  if (x->kind == JSOS_CELL_STR8 && y->kind == JSOS_CELL_STR8) {
    jsos_cell *c = new_string(JSOS_CELL_STR8, len);
    __builtin_memcpy(jsos_cell_bytes(c), jsos_cell_bytes(x), x->count);
    __builtin_memcpy(jsos_cell_bytes(c) + x->count, jsos_cell_bytes(y), y->count);
    return js_from_cell(c);
  }
  jsos_cell *c = new_string(JSOS_CELL_STR16, len);
  uint16_t *dst = (uint16_t *)jsos_cell_bytes(c);
  widen_into(dst, x);
  widen_into(dst + x->count, y);
  return js_from_cell(c);
}

int jsos_string_eq(jsval a, jsval b) {
  if (a == b) return 1;
  jsos_cell *x = js_as_cell(a), *y = js_as_cell(b);
  if (x->count != y->count || x->kind != y->kind) return 0;
  size_t n = x->kind == JSOS_CELL_STR8 ? x->count : (size_t)x->count * 2;
  const uint8_t *p = jsos_cell_bytes(x), *q = jsos_cell_bytes(y);
  for (size_t i = 0; i < n; i++)
    if (p[i] != q[i]) return 0;
  return 1;
}

int jsos_string_cmp(jsval a, jsval b) {
  uint32_t la = jsos_string_length(a), lb = jsos_string_length(b);
  uint32_t n = la < lb ? la : lb;
  for (uint32_t i = 0; i < n; i++) {
    uint16_t x = jsos_string_at(a, i), y = jsos_string_at(b, i);
    if (x != y) return x < y ? -1 : 1;
  }
  return la < lb ? -1 : la > lb;
}

static size_t put_utf8(char *out, uint32_t cp) {
  if (cp < 0x80) {
    if (out) out[0] = (char)cp;
    return 1;
  }
  if (cp < 0x800) {
    if (out) {
      out[0] = (char)(0xC0 | cp >> 6);
      out[1] = (char)(0x80 | (cp & 0x3F));
    }
    return 2;
  }
  if (cp < 0x10000) {
    if (out) {
      out[0] = (char)(0xE0 | cp >> 12);
      out[1] = (char)(0x80 | (cp >> 6 & 0x3F));
      out[2] = (char)(0x80 | (cp & 0x3F));
    }
    return 3;
  }
  if (out) {
    out[0] = (char)(0xF0 | cp >> 18);
    out[1] = (char)(0x80 | (cp >> 12 & 0x3F));
    out[2] = (char)(0x80 | (cp >> 6 & 0x3F));
    out[3] = (char)(0x80 | (cp & 0x3F));
  }
  return 4;
}

size_t jsos_string_to_utf8(jsval s, char *out) {
  uint32_t len = jsos_string_length(s);
  size_t n = 0;
  for (uint32_t i = 0; i < len; i++) {
    uint32_t cp = jsos_string_at(s, i);
    if (cp >= 0xD800 && cp <= 0xDFFF) {
      uint16_t next = i + 1 < len ? jsos_string_at(s, i + 1) : 0;
      if (cp <= 0xDBFF && next >= 0xDC00 && next <= 0xDFFF) {
        cp = 0x10000 + ((cp - 0xD800) << 10) + (next - 0xDC00);
        i++;
      } else {
        cp = 0xFFFD;
      }
    }
    n += put_utf8(out ? out + n : 0, cp);
  }
  return n;
}

double jsos_string_to_number(jsval s) {
  jsos_cell *c = js_as_cell(s);
  return jsos_number_parse(jsos_cell_bytes(c), c->count, c->kind == JSOS_CELL_STR16);
}

JSOS_STATIC_STRING(s_undefined, "undefined");
JSOS_STATIC_STRING(s_null, "null");
JSOS_STATIC_STRING(s_true, "true");
JSOS_STATIC_STRING(s_false, "false");

jsval jsos_to_string(jsval v) {
  if (js_is_number(v)) {
    char buf[JSOS_NUMBER_BUF];
    size_t n = jsos_number_to_string(js_as_double(v), buf);
    return jsos_string_latin1((const uint8_t *)buf, (uint32_t)n);
  }
  switch (v) {
  case JS_UNDEFINED: return JSOS_STR(s_undefined);
  case JS_NULL: return JSOS_STR(s_null);
  case JS_TRUE: return JSOS_STR(s_true);
  case JS_FALSE: return JSOS_STR(s_false);
  }
  if (js_is_string(v)) return v;
  if (js_is_object(v)) return jsos_to_string(jsos_to_primitive(v, 1));
  if (js_is_symbol(v)) jsos_throw_message("TypeError: Cannot convert a Symbol value to a string");
  jsos_trap("ToString: unsupported value");
}
