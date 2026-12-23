// JS strings. Freestanding.
//
// A string is a cell holding its UTF-16 code units, either one byte each
// (JSOS_CELL_STR8, Latin-1: every unit <= 0xFF) or two (JSOS_CELL_STR16).
// Invariant: a STR16 string has at least one unit above 0xFF, so equal
// strings always have the same kind. String literals are static cells the
// compiler emits into the program image; everything else is on the GC heap.
// Strings are immutable.
#include "bigint.h"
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

// (Building a string with `+=` in a loop is quadratic: TODO.md. Natives that
// build one a piece at a time use a jsos_strbuf, below.)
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

// ---------------------------------------------------------------- builder

void jsos_strbuf_init(jsos_strbuf *b) {
  b->buf = 0;
  b->len = b->cap = 0;
  b->wide = 0;
}

// Room for `n` more units, as wide ones if `wide`.
static void strbuf_reserve(jsos_strbuf *b, uint32_t n, int wide) {
  uint64_t need = (uint64_t)b->len + n;
  if (need > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  if (need <= b->cap && wide <= b->wide) return;
  uint64_t cap = b->cap < 64 ? 64 : b->cap;
  while (cap < need) cap *= 2;
  if (cap > JSOS_STRING_MAX) cap = JSOS_STRING_MAX;
  int w = b->wide | wide;
  uint8_t *buf = jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)(cap << w)));
  if (w && !b->wide) {
    for (uint32_t i = 0; i < b->len; i++) ((uint16_t *)buf)[i] = b->buf[i];
  } else if (b->len) {
    __builtin_memcpy(buf, b->buf, (size_t)b->len << w);
  }
  b->buf = buf;
  b->cap = (uint32_t)cap;
  b->wide = w;
}

void jsos_strbuf_append_slice(jsos_strbuf *b, jsval s, uint32_t from, uint32_t to) {
  if (to <= from) return;
  uint32_t n = to - from;
  jsos_cell *c = js_as_cell(s);
  if (c->kind == JSOS_CELL_STR8) {
    strbuf_reserve(b, n, 0);
    const uint8_t *src = jsos_cell_bytes(c) + from;
    if (b->wide) {
      for (uint32_t i = 0; i < n; i++) ((uint16_t *)b->buf)[b->len + i] = src[i];
    } else {
      __builtin_memcpy(b->buf + b->len, src, n);
    }
  } else {
    const uint16_t *src = (const uint16_t *)jsos_cell_bytes(c) + from;
    // Widen only for a unit that needs it (a slice may have none).
    int wide = b->wide;
    for (uint32_t i = 0; i < n && !wide; i++) wide = src[i] > 0xFF;
    strbuf_reserve(b, n, wide);
    if (b->wide) {
      __builtin_memcpy((uint16_t *)b->buf + b->len, src, (size_t)n * 2);
    } else {
      for (uint32_t i = 0; i < n; i++) b->buf[b->len + i] = (uint8_t)src[i];
    }
  }
  b->len += n;
}

void jsos_strbuf_append(jsos_strbuf *b, jsval s) { jsos_strbuf_append_slice(b, s, 0, jsos_string_length(s)); }

JSOS_STATIC_STRING(s_strbuf_empty, "");

jsval jsos_strbuf_finish(jsos_strbuf *b) {
  if (!b->len) return JSOS_STR(s_strbuf_empty);
  jsos_cell *c = new_string(b->wide ? JSOS_CELL_STR16 : JSOS_CELL_STR8, b->len);
  __builtin_memcpy(jsos_cell_bytes(c), b->buf, (size_t)b->len << b->wide);
  return js_from_cell(c);
}

int jsos_string_eq(jsval a, jsval b) {
  if (a == b) return 1;
  jsos_cell *x = js_as_cell(a), *y = js_as_cell(b);
  if (x->flags & y->flags & JSOS_CELL_INTERNED) return 0;  // canonical strings differ
  if (x->count != y->count || x->kind != y->kind) return 0;
  size_t n = x->kind == JSOS_CELL_STR8 ? x->count : (size_t)x->count * 2;
  const uint8_t *p = jsos_cell_bytes(x), *q = jsos_cell_bytes(y);
  for (size_t i = 0; i < n; i++)
    if (p[i] != q[i]) return 0;
  return 1;
}

// ---------------------------------------------------------------- interning

// The canonical strings, by contents: open addressing with linear probing,
// at most half full, each with its hash so rebuilding never reads strings.
// Two tables. Static cells (the program's literals and the runtime's
// constants: in the image, shared by every agent) are flagged
// JSOS_CELL_INTERNED in all agents at once, so the canonical static ones
// are in one table that all agents share, filled by the first agent and
// frozen when a second one starts (jsos_intern_freeze); every agent has a
// table of its own for its heap strings (and for static ones interned after
// the freeze, which stay unflagged: canonical in that agent only). The own
// table is weak: jsos_intern_sweep (called by the collector after marking)
// drops the strings nothing else reached, in place.
typedef struct {
  jsos_cell *cell;
  uint64_t hash;
} intern_entry;
typedef struct {
  intern_entry *entries;
  size_t cap, count;
} intern_table;
static intern_table shared;
static int shared_frozen;
static JSOS_AGENT intern_table own;

static uint64_t string_hash(jsos_cell *c) {
  size_t n = c->kind == JSOS_CELL_STR8 ? c->count : (size_t)c->count * 2;
  const uint8_t *p = jsos_cell_bytes(c);
  uint64_t h = 0xcbf29ce484222325ull ^ c->kind;  // FNV-1a
  for (size_t i = 0; i < n; i++) h = (h ^ p[i]) * 0x100000001b3ull;
  return h;
}

// The slot holding c's contents (hash h), or the empty slot where they would go.
static size_t intern_slot(intern_table *t, jsos_cell *c, uint64_t h) {
  for (size_t i = h & (t->cap - 1);; i = (i + 1) & (t->cap - 1)) {
    intern_entry *e = &t->entries[i];
    if (!e->cell || (e->hash == h && jsos_string_eq(js_from_cell(e->cell), js_from_cell(c)))) return i;
  }
}

static void intern_grow(intern_table *t) {
  intern_entry *old = t->entries;
  size_t old_cap = t->cap, cap = old_cap ? old_cap * 2 : 1024;
  t->entries = jsos_platform_alloc(cap * sizeof *t->entries, 4096);
  if (!t->entries) jsos_out_of_memory("out of memory (intern table)");
  __builtin_memset(t->entries, 0, cap * sizeof *t->entries);
  t->cap = cap;
  for (size_t i = 0; i < old_cap; i++) {
    intern_entry e = old[i];
    if (!e.cell) continue;
    size_t j = e.hash & (cap - 1);  // entries are all different: the first empty slot
    while (t->entries[j].cell) j = (j + 1) & (cap - 1);
    t->entries[j] = e;
  }
  if (old) jsos_platform_free(old, old_cap * sizeof *old);
}

static jsos_cell *intern_find(intern_table *t, jsos_cell *c, uint64_t h) {
  return t->count ? t->entries[intern_slot(t, c, h)].cell : 0;
}

static void intern_add(intern_table *t, jsos_cell *c, uint64_t h) {
  if (2 * (t->count + 1) > t->cap) intern_grow(t);
  t->entries[intern_slot(t, c, h)] = (intern_entry){c, h};
  t->count++;
}

// Strings looked up that aren't canonical themselves (the runtime's own
// constants, say `next` while iterating, whose contents the program's
// literals interned first), by address: direct-mapped, emptied by each
// collection since heap strings may go. Only found ones: a string interned
// later would make a "none" stale.
#define SEEN_SLOTS 256
static JSOS_AGENT struct {
  jsos_cell *from, *to;
} seen[SEEN_SLOTS];

jsval jsos_interned(jsval s) {
  if (jsos_is_interned(s)) return s;
  jsos_cell *c = js_as_cell(s);
  size_t k = ((uintptr_t)c >> 4) & (SEEN_SLOTS - 1);
  if (seen[k].from == c) return js_from_cell(seen[k].to);
  uint64_t h = string_hash(c);
  jsos_cell *e = intern_find(&shared, c, h);
  if (!e) e = intern_find(&own, c, h);
  if (!e) return 0;
  seen[k].from = c;
  seen[k].to = e;
  return js_from_cell(e);
}

jsval jsos_interned_shared(jsval s) {
  jsos_cell *c = js_as_cell(s);
  jsos_cell *e = intern_find(&shared, c, string_hash(c));
  return e ? js_from_cell(e) : 0;
}

jsval jsos_intern(jsval s) {
  jsval found = jsos_interned(s);
  if (found) return found;
  jsos_cell *c = js_as_cell(s);
  uint64_t h = string_hash(c);
  if (!(c->flags & JSOS_CELL_STATIC)) {
    c->flags |= JSOS_CELL_INTERNED;
    intern_add(&own, c, h);
  } else if (!shared_frozen) {
    c->flags |= JSOS_CELL_INTERNED;
    intern_add(&shared, c, h);
  } else {
    intern_add(&own, c, h);
  }
  return s;
}

void jsos_intern_freeze(void) { shared_frozen = 1; }

// The compiled program's string literals ({count, cells...}, from jsosc),
// interned before anything else so that property names written in the
// program are the canonical strings, found by address.
void jsos_intern_literals(const uint64_t *table) {
  for (uint64_t i = 0; i < table[0]; i++) jsos_intern(js_from_cell((jsos_cell *)(uintptr_t)table[1 + i]));
}

void jsos_intern_teardown(void) {
  if (own.entries) jsos_platform_free(own.entries, own.cap * sizeof *own.entries);
  own = (intern_table){0};
}

void jsos_intern_sweep(void) {
  __builtin_memset(seen, 0, sizeof seen);
  if (!own.cap) return;
  // In place, allocating nothing, as object.c's jsos_shape_sweep does (see
  // there): from a slot that was empty, each entry taken out and, if
  // reached, put back where its probe first finds room.
  size_t mask = own.cap - 1, start = 0;
  while (own.entries[start].cell) start++;  // at most half full: there is one
  for (size_t n = 1; n < own.cap; n++) {
    size_t i = (start + n) & mask;
    intern_entry e = own.entries[i];
    if (!e.cell) continue;
    own.entries[i].cell = 0;
    if (!jsos_gc_marked(e.cell)) {
      own.count--;
      continue;
    }
    size_t j = e.hash & mask;
    while (own.entries[j].cell) j = (j + 1) & mask;
    own.entries[j] = e;
  }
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

// The strings of the integers 0 to 255, made by the compiler: numbers made
// strings are mostly small (keys built as `"n" + i`, indices, bytes), and
// these need no allocation.
#define SMALL_INT(i)                                                                           \
  {{JSOS_CELL_STR8, JSOS_CELL_STATIC, (i) < 10 ? 1 : (i) < 100 ? 2 : 3},                        \
   {(i) < 10 ? '0' + (i) : (i) < 100 ? '0' + (i) / 10 : '0' + (i) / 100,                       \
    (i) < 10 ? 0 : (i) < 100 ? '0' + (i) % 10 : '0' + (i) / 10 % 10, (i) < 100 ? 0 : '0' + (i) % 10}}
#define SMALL_INT4(i) SMALL_INT(i), SMALL_INT((i) + 1), SMALL_INT((i) + 2), SMALL_INT((i) + 3)
#define SMALL_INT16(i) SMALL_INT4(i), SMALL_INT4((i) + 4), SMALL_INT4((i) + 8), SMALL_INT4((i) + 12)
#define SMALL_INT64(i) SMALL_INT16(i), SMALL_INT16((i) + 16), SMALL_INT16((i) + 32), SMALL_INT16((i) + 48)
static struct {
  jsos_cell header;
  char units[3];
} __attribute__((aligned(16))) small_ints[256] = {SMALL_INT64(0), SMALL_INT64(64), SMALL_INT64(128), SMALL_INT64(192)};

jsval jsos_to_string(jsval v) {
  if (js_is_number(v)) {
    double d = js_as_double(v);
    // -0 too: its string is "0".
    if (d >= 0 && d < 256 && d == (double)(int)d) return js_from_cell(&small_ints[(int)d].header);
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
  if (js_is_bigint(v)) return jsos_bigint_to_string(v, 10);
  jsos_trap("ToString: unsupported value");
}
