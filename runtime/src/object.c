// JS objects. Freestanding.
//
// An object is a JSOS_CELL_OBJECT cell of OBJ_SLOTS jsvals:
//   OBJ_CLASS   raw jsos_object_class
//   OBJ_PROPS   VALUES cell [key0, value0, key1, value1, ...] in insertion
//               order (keys are strings), or undefined while there are none
//   OBJ_NPROPS  raw: properties in use
//   OBJ_ELEMS   arrays and arguments objects: VALUES cell holding elements
//               0..count-1, JS_HOLE for a missing one; indices at or past
//               its end are holes too. Undefined until the first element
//   OBJ_LENGTH  raw: arrays and arguments objects: `length`
// Raw slots hold small integers, which are never cell pointers, so the GC
// can trace every slot.
//
// There are no prototypes, accessors or property attributes yet: every
// property is an own, writable, enumerable, configurable data property. An
// array's `length` and its elements live outside OBJ_PROPS. Lookup is a
// linear scan (TODO: shapes or hash tables).
#include "object.h"
#include "jsstring.h"
#include "platform.h"

enum { OBJ_CLASS, OBJ_PROPS, OBJ_NPROPS, OBJ_ELEMS, OBJ_LENGTH, OBJ_SLOTS };

// Longest element storage; a write past it traps (no sparse arrays yet).
#define MAX_DENSE (1u << 24)

static inline jsval *slots(jsval o) { return jsos_cell_values(js_as_cell(o)); }
static inline uint64_t class_of(jsval o) { return slots(o)[OBJ_CLASS]; }

static jsval new_object(uint64_t cls) {
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_OBJECT, OBJ_SLOTS);
  jsval *s = jsos_cell_values(c);
  s[OBJ_CLASS] = cls;
  s[OBJ_NPROPS] = 0;
  s[OBJ_LENGTH] = 0;
  return js_from_cell(c);
}

jsval jsos_object_new(void) { return new_object(JSOS_CLASS_OBJECT); }

jsval jsos_array_new(uint64_t len) {
  jsval a = new_object(JSOS_CLASS_ARRAY);
  slots(a)[OBJ_LENGTH] = len;
  return a;
}

jsval jsos_arguments_new(uint64_t len) {
  jsval a = new_object(JSOS_CLASS_ARGUMENTS);
  slots(a)[OBJ_LENGTH] = len;
  return a;
}

// ---------------------------------------------------------------- keys

JSOS_STATIC_STRING(s_length, "length");

// Whether `key` is an array index (a uint32 below 2^32 - 1): a number with
// that value, or a string that is its canonical decimal form.
static int array_index(jsval key, uint32_t *out) {
  if (js_is_number(key)) {
    double d = js_as_double(key);
    if (!(d >= 0 && d < 4294967295.0) || d != (double)(uint32_t)d) return 0;
    *out = (uint32_t)d;
    return 1;
  }
  if (!js_is_string(key)) return 0;
  uint32_t len = jsos_string_length(key);
  if (len == 0 || len > 10 || (len > 1 && jsos_string_at(key, 0) == '0')) return 0;
  uint64_t n = 0;
  for (uint32_t i = 0; i < len; i++) {
    uint16_t c = jsos_string_at(key, i);
    if (c < '0' || c > '9') return 0;
    n = n * 10 + (c - '0');
  }
  if (n >= 4294967295u) return 0;
  *out = (uint32_t)n;
  return 1;
}

static int is_length(jsval key) { return js_is_string(key) && jsos_string_eq(key, JSOS_STR(s_length)); }

// ToPropertyKey (no symbols yet): always a string.
static jsval property_key(jsval key) { return js_is_string(key) ? key : jsos_to_string(key); }

static jsval index_string(uint32_t i) { return jsos_to_string(js_from_double(i)); }

// ---------------------------------------------------------------- errors

static char msg_buf[256];

// Append the UTF-8 of string `s` at msg_buf[n], truncated to fit.
static size_t msg_append_string(size_t n, jsval s) {
  size_t len = jsos_string_to_utf8(s, 0);
  if (n + len >= sizeof msg_buf - 8) return n;  // too long: leave it out
  jsos_string_to_utf8(s, msg_buf + n);
  return n + len;
}

static size_t msg_append(size_t n, const char *s) {
  while (*s && n < sizeof msg_buf - 1) msg_buf[n++] = *s++;
  return n;
}

// TODO: throw a catchable TypeError once exceptions exist.
// "TypeError: Cannot read properties of undefined (reading 'x')" (V8's wording).
_Noreturn static void nullish_error(const char *what, const char *verb, jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot ");
  n = msg_append(n, what);
  n = msg_append(n, " properties of ");
  n = msg_append(n, o == JS_NULL ? "null" : "undefined");
  n = msg_append(n, " (");
  n = msg_append(n, verb);
  n = msg_append(n, " '");
  n = msg_append_string(n, jsos_to_string(key));
  n = msg_append(n, "')");
  msg_buf[n] = 0;
  jsos_trap(msg_buf);
}

// ---------------------------------------------------------------- named properties

// Index of `key` (a string) in OBJ_PROPS, or -1.
static int64_t find_prop(jsval o, jsval key) {
  jsval *s = slots(o);
  if (s[OBJ_NPROPS] == 0) return -1;
  jsval *p = jsos_cell_values(js_as_cell(s[OBJ_PROPS]));
  for (uint64_t i = 0; i < s[OBJ_NPROPS]; i++)
    if (jsos_string_eq(p[2 * i], key)) return (int64_t)i;
  return -1;
}

static void put_prop(jsval o, jsval key, jsval v) {
  int64_t i = find_prop(o, key);
  jsval *s = slots(o);
  if (i >= 0) {
    jsos_cell_values(js_as_cell(s[OBJ_PROPS]))[2 * i + 1] = v;
    return;
  }
  uint64_t n = s[OBJ_NPROPS];
  uint32_t cap = n ? js_as_cell(s[OBJ_PROPS])->count / 2 : 0;
  if (n == cap) {
    uint32_t new_cap = cap ? cap * 2 : 4;
    jsos_cell *p = jsos_gc_alloc(JSOS_CELL_VALUES, new_cap * 2);
    s = slots(o);  // non-moving GC, but reload for clarity
    if (n) __builtin_memcpy(jsos_cell_values(p), jsos_cell_values(js_as_cell(s[OBJ_PROPS])), n * 2 * sizeof(jsval));
    s[OBJ_PROPS] = js_from_cell(p);
  }
  jsval *p = jsos_cell_values(js_as_cell(s[OBJ_PROPS]));
  p[2 * n] = key;
  p[2 * n + 1] = v;
  s[OBJ_NPROPS] = n + 1;
}

// ---------------------------------------------------------------- elements

static uint32_t elems_cap(jsval o) {
  jsval e = slots(o)[OBJ_ELEMS];
  return js_is_cell(e) ? js_as_cell(e)->count : 0;
}

static jsval elem_raw(jsval o, uint64_t i) {
  if (i >= elems_cap(o)) return JS_HOLE;
  return jsos_cell_values(js_as_cell(slots(o)[OBJ_ELEMS]))[i];
}

static void elem_put(jsval o, uint32_t i, jsval v) {
  uint32_t cap = elems_cap(o);
  if (i >= cap) {
    if (i >= MAX_DENSE) jsos_trap("RangeError: sparse arrays (an element past 2^24) are not supported yet");
    uint32_t new_cap = cap < 8 ? 8 : cap * 2;
    if (new_cap <= i) new_cap = i + 1;
    if (new_cap > MAX_DENSE) new_cap = MAX_DENSE;
    jsos_cell *e = jsos_gc_alloc(JSOS_CELL_VALUES, new_cap);
    jsval *dst = jsos_cell_values(e);
    if (cap) __builtin_memcpy(dst, jsos_cell_values(js_as_cell(slots(o)[OBJ_ELEMS])), cap * sizeof(jsval));
    for (uint32_t k = cap; k < new_cap; k++) dst[k] = JS_HOLE;
    slots(o)[OBJ_ELEMS] = js_from_cell(e);
  }
  jsos_cell_values(js_as_cell(slots(o)[OBJ_ELEMS]))[i] = v;
  if (i >= slots(o)[OBJ_LENGTH]) slots(o)[OBJ_LENGTH] = (uint64_t)i + 1;
}

void jsos_array_init(jsval a, uint64_t i, jsval v) { elem_put(a, (uint32_t)i, v); }

uint64_t jsos_array_length_raw(jsval a) { return slots(a)[OBJ_LENGTH]; }

jsval jsos_array_at_raw(jsval a, uint64_t i) {
  jsval v = elem_raw(a, i);
  return v == JS_HOLE ? JS_UNDEFINED : v;
}

// ArraySetLength.
static void set_array_length(jsval a, jsval v) {
  double d = js_to_number(v);
  if (!(d >= 0 && d <= 4294967295.0) || d != (double)(uint32_t)d)
    jsos_trap("RangeError: Invalid array length");  // TODO: throw
  uint64_t len = (uint32_t)d, old = slots(a)[OBJ_LENGTH];
  uint32_t cap = elems_cap(a);
  for (uint64_t i = len; i < old && i < cap; i++)
    jsos_cell_values(js_as_cell(slots(a)[OBJ_ELEMS]))[i] = JS_HOLE;
  slots(a)[OBJ_LENGTH] = len;
}

// ---------------------------------------------------------------- get / set

jsval jsos_get(jsval o, jsval key) {
  if (js_is_object(o)) {
    if (class_of(o) != JSOS_CLASS_OBJECT) {
      uint32_t i;
      if (array_index(key, &i)) {
        jsval v = elem_raw(o, i);
        if (v != JS_HOLE) return v;
        if (js_is_number(key)) return JS_UNDEFINED;  // indices are never named properties
      } else if (is_length(key)) {
        return js_from_double((double)slots(o)[OBJ_LENGTH]);
      }
    }
    int64_t i = find_prop(o, property_key(key));
    return i < 0 ? JS_UNDEFINED : jsos_cell_values(js_as_cell(slots(o)[OBJ_PROPS]))[2 * i + 1];
  }
  if (js_is_string(o)) {
    uint32_t i;
    if (array_index(key, &i)) {
      if (i >= jsos_string_length(o)) return JS_UNDEFINED;
      uint16_t u = jsos_string_at(o, i);
      return jsos_string_utf16(&u, 1);
    }
    if (is_length(key)) return js_from_double(jsos_string_length(o));
    return JS_UNDEFINED;  // TODO: String.prototype
  }
  if (js_is_nullish(o)) nullish_error("read", "reading", o, key);
  return JS_UNDEFINED;  // TODO: Number.prototype, Boolean.prototype
}

void jsos_set(jsval o, jsval key, jsval v) {
  if (js_is_object(o)) {
    uint64_t cls = class_of(o);
    if (cls != JSOS_CLASS_OBJECT) {
      uint32_t i;
      if (array_index(key, &i)) {
        if (cls == JSOS_CLASS_ARGUMENTS && i >= slots(o)[OBJ_LENGTH])
          jsos_trap("adding elements to an arguments object is not supported yet");
        elem_put(o, i, v);
        return;
      }
      if (is_length(key)) {
        if (cls == JSOS_CLASS_ARGUMENTS) jsos_trap("assigning arguments.length is not supported yet");
        set_array_length(o, v);
        return;
      }
    }
    put_prop(o, property_key(key), v);
    return;
  }
  if (js_is_nullish(o)) nullish_error("set", "setting", o, key);
  // Strict mode (modules are strict): primitives can't get properties.
  // TODO: throw a catchable TypeError.
  size_t n = msg_append(0, "TypeError: Cannot create property '");
  n = msg_append_string(n, jsos_to_string(key));
  n = msg_append(n, "' on ");
  n = msg_append_string(n, jsos_typeof(o));
  n = msg_append(n, " '");
  n = msg_append_string(n, jsos_to_string(o));
  n = msg_append(n, "'");
  msg_buf[n] = 0;
  jsos_trap(msg_buf);
}

// ---------------------------------------------------------------- enumeration

// OrdinaryOwnPropertyKeys, enumerable string keys only (all of them, so
// far): array indices ascending, then the other strings in insertion order.
static jsval own_keys(jsval v) {
  jsval out = jsos_array_new(0);
  uint32_t n = 0;
  if (js_is_string(v)) {
    for (uint32_t i = 0; i < jsos_string_length(v); i++) elem_put(out, n++, index_string(i));
    return out;
  }
  if (!js_is_object(v)) return out;
  if (class_of(v) != JSOS_CLASS_OBJECT) {
    uint64_t len = slots(v)[OBJ_LENGTH];
    uint32_t cap = elems_cap(v);
    for (uint32_t i = 0; i < cap && i < len; i++)
      if (elem_raw(v, i) != JS_HOLE) elem_put(out, n++, index_string(i));
  }
  // Index-like named keys (only on plain objects) come first, ascending:
  // insertion-sort them into place as they are found.
  uint32_t first_named = n;
  for (uint64_t k = 0; k < slots(v)[OBJ_NPROPS]; k++) {
    jsval key = jsos_cell_values(js_as_cell(slots(v)[OBJ_PROPS]))[2 * k];
    uint32_t idx;
    elem_put(out, n++, key);
    if (!array_index(key, &idx)) continue;
    jsval *e = jsos_cell_values(js_as_cell(slots(out)[OBJ_ELEMS]));
    uint32_t j = n - 1;
    while (j > first_named) {
      uint32_t prev;
      if (array_index(e[j - 1], &prev) && prev < idx) break;
      e[j] = e[j - 1];
      j--;
    }
    e[j] = key;
  }
  return out;
}

jsval jsos_for_in_keys(jsval v) { return own_keys(v); }

jsval jsos_object_keys(jsval v) {
  if (js_is_nullish(v)) jsos_trap("TypeError: Cannot convert undefined or null to object");
  return own_keys(v);
}

void jsos_object_spread(jsval target, jsval src) {
  jsval keys = own_keys(src);
  for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
    jsval k = jsos_array_at_raw(keys, i);
    jsos_set(target, k, jsos_get(src, k));
  }
}

jsval jsos_array_is_array(jsval v) { return js_bool(js_is_object(v) && class_of(v) == JSOS_CLASS_ARRAY); }

// ---------------------------------------------------------------- ToString

JSOS_STATIC_STRING(s_object, "[object Object]");
JSOS_STATIC_STRING(s_arguments, "[object Arguments]");
JSOS_STATIC_STRING(s_empty, "");
JSOS_STATIC_STRING(s_comma, ",");

// Arrays being joined, so a cycle joins to "" as in V8.
static jsval joining[128];
static int joining_depth;

// Array.prototype.join(",").
static jsval array_join(jsval a) {
  for (int i = 0; i < joining_depth; i++)
    if (joining[i] == a) return JSOS_STR(s_empty);
  if (joining_depth == (int)(sizeof joining / sizeof joining[0]))
    jsos_trap("RangeError: Maximum call stack size exceeded");
  joining[joining_depth++] = a;
  jsval out = JSOS_STR(s_empty);
  uint64_t len = slots(a)[OBJ_LENGTH];
  for (uint64_t i = 0; i < len; i++) {
    if (i) out = jsos_string_concat(out, JSOS_STR(s_comma));
    jsval v = jsos_array_at_raw(a, i);
    if (!js_is_nullish(v)) out = jsos_string_concat(out, jsos_to_string(v));
  }
  joining_depth--;
  return out;
}

jsval jsos_object_to_string(jsval o) {
  switch (class_of(o)) {
  case JSOS_CLASS_ARRAY: return array_join(o);
  case JSOS_CLASS_ARGUMENTS: return JSOS_STR(s_arguments);
  default: return JSOS_STR(s_object);
  }
}
