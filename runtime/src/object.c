// JS objects: properties, elements, the prototype chain. Freestanding.
//
// An object is a JSOS_CELL_OBJECT cell; object.h lists its slots.
//   OBJ_PROPS   VALUES cell [key0, value0, attrs0, key1, ...] in insertion
//               order. Keys are strings; attrs is raw JSOS_ATTR_*. A value
//               that is an ACCESSOR object makes the property an accessor.
//   OBJ_ELEMS   arrays and arguments objects: elements 0..count-1, JS_HOLE
//               for a missing one; indices at or past its end are holes too.
//               Undefined until the first element. An array's `length` and
//               elements live outside OBJ_PROPS.
//   Functions have virtual, read-only, non-enumerable `name` and `length`
//   (from their descriptor) and a `prototype` made on first use.
// Lookup is a linear scan (TODO: shapes or hash tables).
#include "object.h"
#include "jsstring.h"
#include "platform.h"

// Longest element storage; a write past it traps (no sparse arrays yet).
#define MAX_DENSE (1u << 24)
#define PROP_WIDTH 3

static inline jsval *slots(jsval o) { return jsos_slots(o); }
static inline uint64_t class_of(jsval o) { return slots(o)[OBJ_CLASS]; }
static inline int has_elems(jsval o) {
  uint64_t c = class_of(o);
  return c == JSOS_CLASS_ARRAY || c == JSOS_CLASS_ARGUMENTS;
}
static inline int is_accessor(jsval v) { return js_is_object(v) && class_of(v) == JSOS_CLASS_ACCESSOR; }

jsval jsos_new_object(uint64_t cls, uint32_t nslots, jsval proto) {
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_OBJECT, nslots);
  jsval *s = jsos_cell_values(c);
  s[OBJ_CLASS] = cls;
  // Before jsos_runtime_init the prototypes are still 0: no prototype.
  s[OBJ_PROTO] = js_is_object(proto) ? proto : JS_NULL;
  s[OBJ_NPROPS] = 0;
  s[OBJ_LENGTH] = 0;
  return js_from_cell(c);
}

jsval jsos_object_new(void) { return jsos_new_object(JSOS_CLASS_OBJECT, OBJ_SLOTS, jsos_proto_object); }
jsval jsos_object_create(jsval proto) { return jsos_new_object(JSOS_CLASS_OBJECT, OBJ_SLOTS, proto); }

jsval jsos_array_new(uint64_t len) {
  jsval a = jsos_new_object(JSOS_CLASS_ARRAY, OBJ_SLOTS, jsos_proto_array);
  slots(a)[OBJ_LENGTH] = len;
  return a;
}

// ---------------------------------------------------------------- keys

JSOS_STATIC_STRING(s_length, "length");
JSOS_STATIC_STRING(s_name, "name");
JSOS_STATIC_STRING(s_prototype, "prototype");
JSOS_STATIC_STRING(s_constructor, "constructor");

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

static int key_is(jsval key, jsval name) { return js_is_string(key) && jsos_string_eq(key, name); }

// ToPropertyKey (no symbols yet): always a string.
static jsval property_key(jsval key) { return js_is_string(key) ? key : jsos_to_string(key); }

static jsval index_string(uint32_t i) { return jsos_to_string(js_from_double(i)); }

// ---------------------------------------------------------------- errors

static char msg_buf[256];

// Append the UTF-8 of string `s` at msg_buf[n], or "..." if it doesn't fit.
static size_t msg_append(size_t n, const char *s) {
  while (*s && n < sizeof msg_buf - 1) msg_buf[n++] = *s++;
  return n;
}

static size_t msg_append_string(size_t n, jsval s) {
  size_t len = jsos_string_to_utf8(s, 0);
  if (n + len >= sizeof msg_buf - 8) return msg_append(n, "...");
  jsos_string_to_utf8(s, msg_buf + n);
  return n + len;
}

JSOS_STATIC_STRING(s_obj_object, "#<Object>");
JSOS_STATIC_STRING(s_obj_map, "#<Map>");
JSOS_STATIC_STRING(s_comma, ",");

jsval jsos_describe(jsval v) {
  if (!js_is_object(v)) return jsos_to_string(v);
  switch (class_of(v)) {
  case JSOS_CLASS_FUNCTION: return jsos_function_to_string(v);
  case JSOS_CLASS_MAP: return JSOS_STR(s_obj_map);
  case JSOS_CLASS_ARRAY: break;
  default: return JSOS_STR(s_obj_object);
  }
  // Arrays: their elements joined, without calling any JS.
  jsval out = jsos_string_latin1(0, 0);
  uint64_t len = slots(v)[OBJ_LENGTH];
  for (uint64_t i = 0; i < len && i < 16; i++) {
    if (i) out = jsos_string_concat(out, JSOS_STR(s_comma));
    jsval e = jsos_array_at_raw(v, i);
    if (!js_is_object(e) && !js_is_nullish(e)) out = jsos_string_concat(out, jsos_to_string(e));
  }
  return out;
}

_Noreturn void jsos_trap_with(const char *before, jsval v, const char *after) {
  size_t n = msg_append(0, before);
  n = msg_append_string(n, jsos_describe(v));
  n = msg_append(n, after);
  msg_buf[n] = 0;
  jsos_trap(msg_buf);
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

// "TypeError: Cannot assign to read only property 'x' of object '#<Object>'"
_Noreturn static void read_only_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot assign to read only property '");
  n = msg_append_string(n, property_key(key));
  n = msg_append(n, js_is_function(o) ? "' of function '" : "' of object '");
  n = msg_append_string(n, jsos_describe(o));
  n = msg_append(n, "'");
  msg_buf[n] = 0;
  jsos_trap(msg_buf);
}

_Noreturn static void getter_only_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot set property ");
  n = msg_append_string(n, property_key(key));
  n = msg_append(n, " of ");
  n = msg_append_string(n, jsos_describe(o));
  n = msg_append(n, " which has only a getter");
  msg_buf[n] = 0;
  jsos_trap(msg_buf);
}

// ---------------------------------------------------------------- named properties

static inline jsval *props(jsval o) { return jsos_cell_values(js_as_cell(slots(o)[OBJ_PROPS])); }

// Index of `key` (a string) among o's named properties, or -1.
static int64_t find_prop(jsval o, jsval key) {
  uint64_t n = slots(o)[OBJ_NPROPS];
  if (n == 0) return -1;
  jsval *p = props(o);
  for (uint64_t i = 0; i < n; i++)
    if (jsos_string_eq(p[PROP_WIDTH * i], key)) return (int64_t)i;
  return -1;
}

// Add a property that o doesn't have yet.
static void add_prop(jsval o, jsval key, jsval v, uint64_t attrs) {
  jsval *s = slots(o);
  uint64_t n = s[OBJ_NPROPS];
  uint32_t cap = n ? js_as_cell(s[OBJ_PROPS])->count / PROP_WIDTH : 0;
  if (n == cap) {
    uint32_t new_cap = cap ? cap * 2 : 4;
    jsos_cell *p = jsos_gc_alloc(JSOS_CELL_VALUES, new_cap * PROP_WIDTH);
    if (n) __builtin_memcpy(jsos_cell_values(p), props(o), n * PROP_WIDTH * sizeof(jsval));
    s[OBJ_PROPS] = js_from_cell(p);
  }
  jsval *p = props(o) + PROP_WIDTH * n;
  p[0] = key;
  p[1] = v;
  p[2] = attrs;
  s[OBJ_NPROPS] = n + 1;
}

static void remove_prop(jsval o, uint64_t i) {
  uint64_t n = slots(o)[OBJ_NPROPS];
  jsval *p = props(o);
  for (uint64_t k = PROP_WIDTH * i; k + PROP_WIDTH < PROP_WIDTH * n; k++) p[k] = p[k + PROP_WIDTH];
  for (int k = 0; k < PROP_WIDTH; k++) p[PROP_WIDTH * (n - 1) + k] = JS_UNDEFINED;
  slots(o)[OBJ_NPROPS] = n - 1;
}

void jsos_define(jsval o, jsval key, jsval v, uint64_t attrs) {
  key = property_key(key);
  int64_t i = find_prop(o, key);
  if (i < 0) {
    add_prop(o, key, v, attrs);
  } else {
    props(o)[PROP_WIDTH * i + 1] = v;
    props(o)[PROP_WIDTH * i + 2] = attrs;
  }
}

static void define_accessor_half(jsval o, jsval key, jsval f, int slot, uint64_t attrs) {
  key = property_key(key);
  int64_t i = find_prop(o, key);
  jsval acc = i >= 0 ? props(o)[PROP_WIDTH * i + 1] : JS_UNDEFINED;
  if (!is_accessor(acc)) {
    acc = jsos_new_object(JSOS_CLASS_ACCESSOR, ACC_SLOTS, JS_NULL);
    slots(acc)[ACC_GET] = JS_UNDEFINED;
    slots(acc)[ACC_SET] = JS_UNDEFINED;
    jsos_define(o, key, acc, attrs);
  }
  slots(acc)[slot] = f;
}

void jsos_define_getter(jsval o, jsval key, jsval getter, uint64_t attrs) {
  define_accessor_half(o, key, getter, ACC_GET, attrs);
}
void jsos_define_setter(jsval o, jsval key, jsval setter, uint64_t attrs) {
  define_accessor_half(o, key, setter, ACC_SET, attrs);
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

jsval jsos_arguments_new(uint64_t argc, const jsval *argv) {
  jsval a = jsos_new_object(JSOS_CLASS_ARGUMENTS, OBJ_SLOTS, jsos_proto_object);
  slots(a)[OBJ_LENGTH] = argc;
  for (uint64_t i = 0; i < argc; i++) elem_put(a, (uint32_t)i, argv[i]);
  return a;
}

jsval jsos_rest_array(uint64_t argc, const jsval *argv, uint64_t start) {
  uint64_t n = argc > start ? argc - start : 0;
  jsval a = jsos_array_new(n);
  for (uint64_t i = 0; i < n; i++) elem_put(a, (uint32_t)i, argv[start + i]);
  return a;
}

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

uint64_t jsos_length_of(jsval o) {
  if (js_is_object(o) && class_of(o) == JSOS_CLASS_ARRAY) return slots(o)[OBJ_LENGTH];
  double d = js_to_number(jsos_get(o, JSOS_STR(s_length)));
  if (!(d > 0)) return 0;  // also NaN
  if (d > 9007199254740991.0) return 9007199254740991ull;
  return (uint64_t)d;
}

// ---------------------------------------------------------------- own lookup

// An own property, as found by get_own.
typedef struct {
  enum { NONE, DATA, READ_ONLY, ACCESSOR } kind;
  jsval value;    // ACCESSOR: the accessor object
  int64_t index;  // index into OBJ_PROPS, or -1 for elements and virtual properties
} own_prop;

// The function's `prototype` object, made on first use for constructors.
static jsval function_prototype(jsval f) {
  jsval p = jsos_object_new();
  jsos_define(p, JSOS_STR(s_constructor), f, JSOS_ATTR_WRITABLE | JSOS_ATTR_CONFIGURABLE);
  jsos_define(f, JSOS_STR(s_prototype), p, JSOS_ATTR_WRITABLE);
  return p;
}

// A property key, decoded once for a whole prototype-chain walk.
typedef struct {
  jsval key;
  int is_index;
  uint32_t index;
  jsval str;  // ToPropertyKey(key), computed on first need
} pkey;

static pkey make_key(jsval key) {
  pkey k = {key, 0, 0, 0};
  k.is_index = array_index(key, &k.index);
  return k;
}

static jsval key_str(pkey *k) {
  if (!k->str) k->str = property_key(k->key);
  return k->str;
}

// [[GetOwnProperty]].
static own_prop get_own(jsval o, pkey *k) {
  if (has_elems(o)) {
    if (k->is_index) {
      jsval v = elem_raw(o, k->index);
      return (own_prop){v == JS_HOLE ? NONE : DATA, v, -1};  // indices are never named properties here
    }
    if (key_is(k->key, JSOS_STR(s_length))) return (own_prop){DATA, js_from_double((double)slots(o)[OBJ_LENGTH]), -1};
  }
  jsval s = key_str(k);
  int64_t i = find_prop(o, s);
  if (i >= 0) {
    jsval v = props(o)[PROP_WIDTH * i + 1];
    if (is_accessor(v)) return (own_prop){ACCESSOR, v, i};
    return (own_prop){props(o)[PROP_WIDTH * i + 2] & JSOS_ATTR_WRITABLE ? DATA : READ_ONLY, v, i};
  }
  if (class_of(o) == JSOS_CLASS_FUNCTION) {
    const jsos_fn_desc *d = jsos_fn_desc_of(o);
    if (jsos_string_eq(s, JSOS_STR(s_name))) return (own_prop){READ_ONLY, js_from_cell((jsos_cell *)d->name), -1};
    if (jsos_string_eq(s, JSOS_STR(s_length))) return (own_prop){READ_ONLY, js_from_double(d->length), -1};
    if ((d->flags & JSOS_FN_CONSTRUCTOR) && jsos_string_eq(s, JSOS_STR(s_prototype)))
      return (own_prop){DATA, function_prototype(o), find_prop(o, s)};
  }
  return (own_prop){NONE, 0, -1};
}

// The object a property lookup on `v` starts at (for primitives, their prototype).
static jsval lookup_start(jsval v) {
  if (js_is_object(v)) return v;
  if (js_is_string(v)) return jsos_proto_string;
  if (js_is_number(v)) return jsos_proto_number;
  if (v == JS_TRUE || v == JS_FALSE) return jsos_proto_boolean;
  return JS_NULL;
}

// ---------------------------------------------------------------- get / set

jsval jsos_get(jsval o, jsval key) {
  pkey k = make_key(key);
  if (js_is_string(o)) {
    if (k.is_index) {
      if (k.index >= jsos_string_length(o)) return JS_UNDEFINED;
      uint16_t u = jsos_string_at(o, k.index);
      return jsos_string_utf16(&u, 1);
    }
    if (key_is(key, JSOS_STR(s_length))) return js_from_double(jsos_string_length(o));
  } else if (js_is_nullish(o)) {
    nullish_error("read", "reading", o, key);
  }
  for (jsval p = lookup_start(o); js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    own_prop r = get_own(p, &k);
    if (r.kind == NONE) continue;
    if (r.kind != ACCESSOR) return r.value;
    jsval g = slots(r.value)[ACC_GET];
    return js_is_nullish(g) ? JS_UNDEFINED : jsos_call(g, o, 0, 0);
  }
  return JS_UNDEFINED;
}

// OrdinarySet in strict mode, with `o` as the receiver.
void jsos_set(jsval o, jsval key, jsval v) {
  if (js_is_nullish(o)) nullish_error("set", "setting", o, key);
  pkey k = make_key(key);
  if (js_is_object(o) && has_elems(o)) {
    uint64_t cls = class_of(o);
    if (k.is_index) {
      if (cls == JSOS_CLASS_ARGUMENTS && k.index >= slots(o)[OBJ_LENGTH])
        jsos_trap("adding elements to an arguments object is not supported yet");
      elem_put(o, k.index, v);
      return;
    }
    if (key_is(key, JSOS_STR(s_length))) {
      if (cls == JSOS_CLASS_ARGUMENTS) jsos_trap("assigning arguments.length is not supported yet");
      set_array_length(o, v);
      return;
    }
  }
  for (jsval p = lookup_start(o); js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    own_prop r = get_own(p, &k);
    if (r.kind == NONE) continue;
    if (r.kind == READ_ONLY) read_only_error(o, key);
    if (r.kind == ACCESSOR) {
      jsval s = slots(r.value)[ACC_SET];
      if (js_is_nullish(s)) getter_only_error(o, key);
      jsos_call(s, o, 1, &v);
      return;
    }
    if (p == o) {  // an own writable data property
      props(o)[PROP_WIDTH * r.index + 1] = v;
      return;
    }
    break;  // an inherited writable data property: shadow it
  }
  if (!js_is_object(o)) {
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
  add_prop(o, key_str(&k), v, JSOS_ATTR_DEFAULT);
}

int jsos_has_own(jsval o, jsval key) {
  if (!js_is_object(o)) return 0;
  pkey k = make_key(key);
  return get_own(o, &k).kind != NONE;
}

int jsos_has_property(jsval o, jsval key) {
  pkey k = make_key(key);
  for (jsval p = o; js_is_object(p); p = slots(p)[OBJ_PROTO])
    if (get_own(p, &k).kind != NONE) return 1;
  return 0;
}

jsval jsos_in(jsval key, jsval o) {
  if (!js_is_object(o)) {
    size_t n = msg_append(0, "TypeError: Cannot use 'in' operator to search for '");
    n = msg_append_string(n, jsos_to_string(key));
    n = msg_append(n, "' in ");
    n = msg_append_string(n, jsos_to_string(o));
    msg_buf[n] = 0;
    jsos_trap(msg_buf);
  }
  return js_bool(jsos_has_property(o, key));
}

_Noreturn static void delete_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot delete property '");
  n = msg_append_string(n, property_key(key));
  n = msg_append(n, "' of ");
  n = msg_append_string(n, jsos_describe(o));
  msg_buf[n] = 0;
  jsos_trap(msg_buf);
}

jsval jsos_delete(jsval o, jsval key) {
  if (js_is_nullish(o)) jsos_trap("TypeError: Cannot convert undefined or null to object");
  pkey k = make_key(key);
  if (!js_is_object(o)) {
    // A string's indices and length can't be deleted; nothing else is there.
    if (js_is_string(o) && ((k.is_index && k.index < jsos_string_length(o)) || key_is(key, JSOS_STR(s_length))))
      delete_error(o, key);
    return JS_TRUE;
  }
  own_prop r = get_own(o, &k);
  if (r.kind == NONE) return JS_TRUE;
  if (r.index < 0) {
    if (has_elems(o) && k.is_index) {
      jsos_cell_values(js_as_cell(slots(o)[OBJ_ELEMS]))[k.index] = JS_HOLE;
      return JS_TRUE;
    }
    delete_error(o, key);  // length, or a function's name/length (TODO: those are configurable)
  }
  if (!(props(o)[PROP_WIDTH * r.index + 2] & JSOS_ATTR_CONFIGURABLE)) delete_error(o, key);
  remove_prop(o, (uint64_t)r.index);
  return JS_TRUE;
}

// ---------------------------------------------------------------- enumeration

// OrdinaryOwnPropertyKeys, enumerable string keys only: array indices
// ascending, then the other strings in insertion order.
jsval jsos_own_keys(jsval v) {
  jsval out = jsos_array_new(0);
  uint32_t n = 0;
  if (js_is_string(v)) {
    for (uint32_t i = 0; i < jsos_string_length(v); i++) elem_put(out, n++, index_string(i));
    return out;
  }
  if (!js_is_object(v)) return out;
  if (has_elems(v)) {
    uint64_t len = slots(v)[OBJ_LENGTH];
    uint32_t cap = elems_cap(v);
    for (uint32_t i = 0; i < cap && i < len; i++)
      if (elem_raw(v, i) != JS_HOLE) elem_put(out, n++, index_string(i));
  }
  // Index-like named keys (only on non-arrays) come first, ascending:
  // insertion-sort them into place as they are found.
  uint32_t first_named = n;
  for (uint64_t i = 0; i < slots(v)[OBJ_NPROPS]; i++) {
    if (!(props(v)[PROP_WIDTH * i + 2] & JSOS_ATTR_ENUMERABLE)) continue;
    jsval key = props(v)[PROP_WIDTH * i];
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

// TODO: walk the prototype chain, and skip keys deleted during the loop.
jsval jsos_for_in_keys(jsval v) { return jsos_own_keys(v); }

void jsos_object_spread(jsval target, jsval src) {
  if (js_is_nullish(src)) return;
  jsval keys = jsos_own_keys(src);
  for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
    jsval k = jsos_array_at_raw(keys, i);
    jsos_define(target, k, jsos_get(src, k), JSOS_ATTR_DEFAULT);
  }
}

// ---------------------------------------------------------------- destructuring

void jsos_destructure_check(jsval v) {
  if (!js_is_nullish(v)) return;
  jsos_trap(v == JS_NULL ? "TypeError: Cannot destructure 'null' as it is null."
                         : "TypeError: Cannot destructure 'undefined' as it is undefined.");
}

jsval jsos_object_rest(jsval src, jsval excluded) {
  jsval out = jsos_object_new();
  jsval keys = jsos_own_keys(src);
  uint64_t n = jsos_array_length_raw(excluded);
  for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
    jsval k = jsos_array_at_raw(keys, i);
    int skip = 0;
    for (uint64_t j = 0; j < n && !skip; j++) skip = jsos_string_eq(k, property_key(jsos_array_at_raw(excluded, j)));
    if (!skip) jsos_define(out, k, jsos_get(src, k), JSOS_ATTR_DEFAULT);
  }
  return out;
}

void jsos_array_pattern_check(jsval v) {
  if (js_is_object(v) && class_of(v) == JSOS_CLASS_ARRAY) return;
  if (js_is_object(v) || js_is_string(v))
    jsos_trap("destructuring anything but an array with [...] is not supported yet (needs the iterator protocol)");
  jsos_trap_with("TypeError: ", v, " is not iterable");
}

jsval jsos_array_rest_from(jsval a, uint64_t start) {
  uint64_t len = slots(a)[OBJ_LENGTH];
  jsval out = jsos_array_new(start < len ? len - start : 0);
  for (uint64_t i = start; i < len; i++) jsos_array_init(out, i - start, jsos_get(a, js_from_double((double)i)));
  return out;
}
