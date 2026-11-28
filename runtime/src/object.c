// JS objects: properties, elements, the prototype chain. Freestanding.
//
// An object is a JSOS_CELL_OBJECT cell; object.h lists its slots.
//   OBJ_PROPS   VALUES cell [key0, value0, attrs0, key1, ...] in insertion
//               order, room for `cap` properties. Keys are interned strings
//               (jsos_intern) or symbols, so keys compare as pointers; attrs is
//               raw JSOS_ATTR_*. A value that is an ACCESSOR object makes the
//               property an accessor. With room for INDEXED or more, a hash
//               index follows, by the key's address: 2 * cap slots of [key,
//               raw index + 1] (0, 0 when empty), so a probe compares keys
//               without reading the entries (small integers: the GC sees
//               numbers).
//   OBJ_ELEMS   arrays and arguments objects: elements 0..count-1, JS_HOLE
//               for a missing one; indices at or past its end are holes too.
//               Undefined until the first element. An array's `length` and
//               elements live outside OBJ_PROPS.
//   Functions have virtual, read-only, non-enumerable `name` and `length`
//   (from their descriptor) and a `prototype` made on first use.
// Lookup scans the keys, or probes the index (TODO: shapes and inline caches).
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

// Called before anything changes object o's own properties: inline Math
// functions in compiled code are only right while Math is untouched.
extern jsval jsos_global_Math;
extern uint8_t jsos_math_pristine;
static inline void changing(jsval o) {
  if (o == jsos_global_Math) jsos_math_pristine = 0;
}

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

// ToPropertyKey: a string or a symbol.
static jsval property_key(jsval key) { return js_is_string(key) || js_is_symbol(key) ? key : jsos_to_string(key); }

// The key objects store for `key` (a string or symbol): itself if a symbol
// or interned, else the interned string with its contents, or 0 if there is
// none (then no object has the property).
static jsval stored_key(jsval key) {
  if (!js_is_string(key) || jsos_is_interned(key)) return key;
  return jsos_interned(key);
}

static jsval index_string(uint32_t i) { return jsos_to_string(js_from_double(i)); }

// ---------------------------------------------------------------- errors

static inline jsval *props(jsval o);
static int64_t find_prop(jsval o, jsval key);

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
JSOS_STATIC_STRING(s_comma, ",");

// "#<Name>" from the first `constructor` data property on v's prototype
// chain that is a function (no getters run); "#<Object>" without one.
static jsval constructor_name(jsval v) {
  JSOS_STATIC_STRING(s_open, "#<");
  JSOS_STATIC_STRING(s_close, ">");
  for (jsval p = v; js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    int64_t i = find_prop(p, JSOS_STR(s_constructor));
    if (i < 0) continue;
    jsval c = props(p)[PROP_WIDTH * i + 1];
    if (!js_is_function(c)) break;
    jsval name = js_from_cell((jsos_cell *)jsos_fn_desc_of(c)->name);
    if (!jsos_string_length(name)) break;
    return jsos_string_concat(jsos_string_concat(JSOS_STR(s_open), name), JSOS_STR(s_close));
  }
  return JSOS_STR(s_obj_object);
}

jsval jsos_describe(jsval v) {
  if (js_is_symbol(v)) return jsos_symbol_string(v);
  if (!js_is_object(v)) return jsos_to_string(v);
  switch (class_of(v)) {
  case JSOS_CLASS_FUNCTION: return jsos_function_to_string(v);
  case JSOS_CLASS_ARRAY: break;
  default: return constructor_name(v);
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

_Noreturn void jsos_throw_with(const char *before, jsval v, const char *after) {
  size_t n = msg_append(0, before);
  n = msg_append_string(n, jsos_describe(v));
  n = msg_append(n, after);
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// "TypeError: Cannot read properties of undefined (reading 'x')" (V8's wording).
_Noreturn static void nullish_error(const char *what, const char *verb, jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot ");
  n = msg_append(n, what);
  n = msg_append(n, " properties of ");
  n = msg_append(n, o == JS_NULL ? "null" : "undefined");
  n = msg_append(n, " (");
  n = msg_append(n, verb);
  n = msg_append(n, " '");
  n = msg_append_string(n, jsos_describe(key));
  n = msg_append(n, "')");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// "TypeError: Cannot assign to read only property 'x' of object '#<Object>'"
_Noreturn static void read_only_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot assign to read only property '");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, js_is_function(o) ? "' of function '" : "' of object '");
  n = msg_append_string(n, jsos_describe(o));
  n = msg_append(n, "'");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

_Noreturn static void getter_only_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot set property ");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, " of ");
  n = msg_append_string(n, jsos_describe(o));
  n = msg_append(n, " which has only a getter");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// ---------------------------------------------------------------- named properties

static inline jsval *props(jsval o) { return jsos_cell_values(js_as_cell(slots(o)[OBJ_PROPS])); }

// Objects with room for this many properties get a hash index.
#define INDEXED 16

// How many properties props cell p has room for (see the top).
static inline uint32_t props_cap(jsos_cell *p) {
  return p->count <= PROP_WIDTH * (INDEXED / 2) ? p->count / PROP_WIDTH : p->count / (PROP_WIDTH + 4);
}

static inline size_t key_hash(jsval key) { return (size_t)((key * 0x9E3779B97F4A7C15ull) >> 32); }

// Fills in the index of props cell p, holding n of its cap properties.
static void reindex(jsos_cell *p, uint64_t n) {
  uint32_t cap = props_cap(p);
  if (cap < INDEXED) return;
  jsval *e = jsos_cell_values(p), *index = e + PROP_WIDTH * cap;
  size_t mask = 2 * cap - 1;
  for (size_t i = 0; i <= 2 * mask + 1; i++) index[i] = 0;
  for (uint64_t i = 0; i < n; i++) {
    size_t h = key_hash(e[PROP_WIDTH * i]) & mask;
    while (index[2 * h]) h = (h + 1) & mask;
    index[2 * h] = e[PROP_WIDTH * i];
    index[2 * h + 1] = i + 1;
  }
}

// Index of `key` (as stored_key gives it) among o's named properties, or -1.
static int64_t find_key(jsval o, jsval key) {
  uint64_t n = slots(o)[OBJ_NPROPS];
  if (n == 0 || !key) return -1;
  jsos_cell *pc = js_as_cell(slots(o)[OBJ_PROPS]);
  jsval *p = jsos_cell_values(pc);
  uint32_t cap = props_cap(pc);
  if (cap >= INDEXED) {
    jsval *index = p + PROP_WIDTH * cap;
    size_t mask = 2 * cap - 1;
    for (size_t h = key_hash(key) & mask; index[2 * h]; h = (h + 1) & mask)
      if (index[2 * h] == key) return (int64_t)index[2 * h + 1] - 1;
    return -1;
  }
  for (uint64_t i = 0; i < n; i++)
    if (p[PROP_WIDTH * i] == key) return (int64_t)i;
  return -1;
}

// Index of `key` (a string or symbol) among o's named properties, or -1.
static int64_t find_prop(jsval o, jsval key) { return find_key(o, stored_key(key)); }

// Add a property that o doesn't have yet.
static void add_prop(jsval o, jsval key, jsval v, uint64_t attrs) {
  if (js_is_string(key)) key = jsos_intern(key);
  jsval *s = slots(o);
  uint64_t n = s[OBJ_NPROPS];
  uint32_t cap = n ? props_cap(js_as_cell(s[OBJ_PROPS])) : 0;
  if (n == cap) {
    uint32_t new_cap = cap ? cap * 2 : 4;
    uint32_t count = new_cap >= INDEXED ? (PROP_WIDTH + 4) * new_cap : PROP_WIDTH * new_cap;
    jsos_cell *p = jsos_gc_alloc(JSOS_CELL_VALUES, count);
    if (n) __builtin_memcpy(jsos_cell_values(p), props(o), n * PROP_WIDTH * sizeof(jsval));
    reindex(p, n);
    s[OBJ_PROPS] = js_from_cell(p);
    cap = new_cap;
  }
  jsos_cell *pc = js_as_cell(s[OBJ_PROPS]);
  jsval *p = jsos_cell_values(pc) + PROP_WIDTH * n;
  p[0] = key;
  p[1] = v;
  p[2] = attrs;
  s[OBJ_NPROPS] = n + 1;
  if (cap >= INDEXED) {
    jsval *index = jsos_cell_values(pc) + PROP_WIDTH * cap;
    size_t mask = 2 * cap - 1, h = key_hash(key) & mask;
    while (index[2 * h]) h = (h + 1) & mask;
    index[2 * h] = key;
    index[2 * h + 1] = n + 1;
  }
}

// Remove property i, keeping the others in order.
static void remove_prop(jsval o, uint64_t i) {
  uint64_t n = slots(o)[OBJ_NPROPS];
  jsval *p = props(o);
  for (uint64_t k = PROP_WIDTH * i; k + PROP_WIDTH < PROP_WIDTH * n; k++) p[k] = p[k + PROP_WIDTH];
  for (int k = 0; k < PROP_WIDTH; k++) p[PROP_WIDTH * (n - 1) + k] = JS_UNDEFINED;
  slots(o)[OBJ_NPROPS] = n - 1;
  reindex(js_as_cell(slots(o)[OBJ_PROPS]), n - 1);
}

void jsos_define(jsval o, jsval key, jsval v, uint64_t attrs) {
  changing(o);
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
  changing(o);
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
    if (i >= MAX_DENSE) jsos_trap("sparse arrays (an element past 2^24) are not supported yet");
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
  // Arguments objects iterate like arrays (an own @@iterator).
  extern jsval jsos_well_known_symbol(const char *name);
  add_prop(a, jsos_well_known_symbol("iterator"), jsos_array_values, JSOS_ATTR_BUILTIN);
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
    jsos_throw_message("RangeError: Invalid array length");
  uint64_t len = (uint32_t)d, old = slots(a)[OBJ_LENGTH];
  uint32_t cap = elems_cap(a);
  for (uint64_t i = len; i < old && i < cap; i++)
    jsos_cell_values(js_as_cell(slots(a)[OBJ_ELEMS]))[i] = JS_HOLE;
  slots(a)[OBJ_LENGTH] = len;
}

uint64_t jsos_length_of(jsval o) {
  if (js_is_object(o) && (class_of(o) == JSOS_CLASS_ARRAY || class_of(o) == JSOS_CLASS_TYPEDARRAY))
    return slots(o)[OBJ_LENGTH];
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
  jsval str;     // ToPropertyKey(key), computed on first need
  jsval stored;  // stored_key(str), computed on first need
  int has_stored;
} pkey;

static pkey make_key(jsval key) {
  pkey k = {key, 0, 0, 0, 0, 0};
  k.is_index = array_index(key, &k.index);
  return k;
}

static jsval key_str(pkey *k) {
  if (!k->str) k->str = property_key(k->key);
  return k->str;
}

static jsval key_stored(pkey *k) {
  if (!k->has_stored) {
    k->stored = stored_key(key_str(k));
    k->has_stored = 1;
  }
  return k->stored;
}

// [[GetOwnProperty]].
static own_prop get_own(jsval o, pkey *k) {
  if (class_of(o) == JSOS_CLASS_TYPEDARRAY && k->is_index) {
    if (k->index >= slots(o)[OBJ_LENGTH]) return (own_prop){NONE, 0, -1};
    return (own_prop){DATA, js_from_double(jsos_ta_get(o, k->index)), -1};
  }
  if (has_elems(o)) {
    if (k->is_index) {
      jsval v = elem_raw(o, k->index);
      return (own_prop){v == JS_HOLE ? NONE : DATA, v, -1};  // indices are never named properties here
    }
    if (key_is(k->key, JSOS_STR(s_length))) return (own_prop){DATA, js_from_double((double)slots(o)[OBJ_LENGTH]), -1};
  }
  jsval s = key_str(k);
  int64_t i = find_key(o, key_stored(k));
  if (i >= 0) {
    jsval v = props(o)[PROP_WIDTH * i + 1];
    if (is_accessor(v)) return (own_prop){ACCESSOR, v, i};
    return (own_prop){props(o)[PROP_WIDTH * i + 2] & JSOS_ATTR_WRITABLE ? DATA : READ_ONLY, v, i};
  }
  if (class_of(o) == JSOS_CLASS_FUNCTION) {
    const jsos_fn_desc *d = jsos_fn_desc_of(o);
    if (key_is(s, JSOS_STR(s_name))) return (own_prop){READ_ONLY, js_from_cell((jsos_cell *)d->name), -1};
    if (key_is(s, JSOS_STR(s_length))) return (own_prop){READ_ONLY, js_from_double(d->length), -1};
    if ((d->flags & JSOS_FN_CONSTRUCTOR) && key_is(s, JSOS_STR(s_prototype)))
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
  if (js_is_symbol(v)) return jsos_proto_symbol;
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
  } else if (js_is_object(o) && class_of(o) == JSOS_CLASS_TYPEDARRAY && (k.is_index || js_is_number(key))) {
    // Integer-indexed: numeric keys never reach the prototype chain.
    if (!k.is_index || k.index >= slots(o)[OBJ_LENGTH]) return JS_UNDEFINED;
    return js_from_double(jsos_ta_get(o, k.index));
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

jsval jsos_get_with_receiver(jsval o, jsval key, jsval receiver) {
  pkey k = make_key(key);
  for (jsval p = o; js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    own_prop r = get_own(p, &k);
    if (r.kind == NONE) continue;
    if (r.kind != ACCESSOR) return r.value;
    jsval g = slots(r.value)[ACC_GET];
    return js_is_nullish(g) ? JS_UNDEFINED : jsos_call(g, receiver, 0, 0);
  }
  return JS_UNDEFINED;
}

// OrdinarySet in strict mode, with `o` as the receiver.
void jsos_set(jsval o, jsval key, jsval v) {
  if (js_is_nullish(o)) nullish_error("set", "setting", o, key);
  changing(o);
  pkey k = make_key(key);
  if (js_is_object(o) && class_of(o) == JSOS_CLASS_TYPEDARRAY && (k.is_index || js_is_number(key))) {
    if (k.is_index) jsos_ta_put(o, k.index, v);
    else js_to_number(v);  // ToNumber still runs; the write goes nowhere
    return;
  }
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
    size_t n = msg_append(0, "TypeError: Cannot create property '");
    n = msg_append_string(n, jsos_describe(key));
    n = msg_append(n, "' on ");
    n = msg_append_string(n, jsos_typeof(o));
    n = msg_append(n, " '");
    n = msg_append_string(n, jsos_to_string(o));
    n = msg_append(n, "'");
    msg_buf[n] = 0;
    jsos_throw_message(msg_buf);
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
    n = msg_append_string(n, jsos_describe(key));
    n = msg_append(n, "' in ");
    n = msg_append_string(n, jsos_to_string(o));
    msg_buf[n] = 0;
    jsos_throw_message(msg_buf);
  }
  return js_bool(jsos_has_property(o, key));
}

_Noreturn static void delete_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot delete property '");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, "' of ");
  n = msg_append_string(n, jsos_describe(o));
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

jsval jsos_delete(jsval o, jsval key) {
  if (js_is_nullish(o)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  changing(o);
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

// OrdinaryOwnPropertyKeys: array indices ascending, then the other strings
// in insertion order, then the symbols in insertion order; `which` picks
// strings and/or symbols, and maybe enumerable ones only.
jsval jsos_own_property_keys(jsval v, int which) {
  jsval out = jsos_array_new(0);
  uint32_t n = 0;
  int all = !(which & JSOS_KEYS_ENUMERABLE_ONLY), strings = which & JSOS_KEYS_STRINGS;
  if (js_is_string(v)) {
    if (!strings) return out;
    for (uint32_t i = 0; i < jsos_string_length(v); i++) elem_put(out, n++, index_string(i));
    if (all) elem_put(out, n++, JSOS_STR(s_length));
    return out;
  }
  if (!js_is_object(v)) return out;
  if (class_of(v) == JSOS_CLASS_TYPEDARRAY && strings)
    for (uint64_t i = 0; i < slots(v)[OBJ_LENGTH]; i++) elem_put(out, n++, index_string((uint32_t)i));
  if (has_elems(v) && strings) {
    uint64_t len = slots(v)[OBJ_LENGTH];
    uint32_t cap = elems_cap(v);
    for (uint32_t i = 0; i < cap && i < len; i++)
      if (elem_raw(v, i) != JS_HOLE) elem_put(out, n++, index_string(i));
    if (all) elem_put(out, n++, JSOS_STR(s_length));
  }
  // Index-like named keys (only on non-arrays) come first, ascending:
  // insertion-sort them into place as they are found.
  uint32_t first_named = n;
  // Functions' virtual properties, in V8's order.
  if (class_of(v) == JSOS_CLASS_FUNCTION && strings && all) {
    elem_put(out, n++, JSOS_STR(s_length));
    elem_put(out, n++, JSOS_STR(s_name));
    if ((jsos_fn_desc_of(v)->flags & JSOS_FN_CONSTRUCTOR) && find_prop(v, JSOS_STR(s_prototype)) < 0)
      elem_put(out, n++, JSOS_STR(s_prototype));
  }
  // Strings, then symbols.
  for (int symbols = 0; symbols < 2; symbols++) {
    if (!(which & (symbols ? JSOS_KEYS_SYMBOLS : JSOS_KEYS_STRINGS))) continue;
    for (uint64_t i = 0; i < slots(v)[OBJ_NPROPS]; i++) {
      if (!all && !(props(v)[PROP_WIDTH * i + 2] & JSOS_ATTR_ENUMERABLE)) continue;
      jsval key = props(v)[PROP_WIDTH * i];
      if (js_is_symbol(key) != symbols) continue;
      elem_put(out, n++, key);
      uint32_t idx;
      if (symbols || !array_index(key, &idx)) continue;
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
  }
  return out;
}

jsval jsos_own_keys(jsval v) { return jsos_own_property_keys(v, JSOS_KEYS_STRINGS | JSOS_KEYS_ENUMERABLE_ONLY); }

// ---------------------------------------------------------------- property descriptors

JSOS_STATIC_STRING(s_value, "value");
JSOS_STATIC_STRING(s_writable, "writable");
JSOS_STATIC_STRING(s_enumerable, "enumerable");
JSOS_STATIC_STRING(s_configurable, "configurable");
JSOS_STATIC_STRING(s_get, "get");
JSOS_STATIC_STRING(s_set, "set");

// The attributes of an own property found by get_own.
static uint64_t own_attrs(jsval o, pkey *k, own_prop r) {
  if (r.index >= 0) return props(o)[PROP_WIDTH * r.index + 2];
  if (has_elems(o) && k->is_index) return JSOS_ATTR_DEFAULT;
  if (has_elems(o)) return JSOS_ATTR_WRITABLE;  // length
  if (key_is(key_str(k), JSOS_STR(s_prototype))) return JSOS_ATTR_WRITABLE;
  return JSOS_ATTR_CONFIGURABLE;  // a function's name and length
}

jsval jsos_own_property_descriptor(jsval o, jsval key) {
  if (js_is_nullish(o)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  if (!js_is_object(o)) return JS_UNDEFINED;  // TODO: wrapper objects for primitives
  pkey k = make_key(property_key(key));
  own_prop r = get_own(o, &k);
  if (r.kind == NONE) return JS_UNDEFINED;
  uint64_t attrs = own_attrs(o, &k, r);
  jsval d = jsos_object_new();
  if (r.kind == ACCESSOR) {
    jsos_define(d, JSOS_STR(s_get), slots(r.value)[ACC_GET], JSOS_ATTR_DEFAULT);
    jsos_define(d, JSOS_STR(s_set), slots(r.value)[ACC_SET], JSOS_ATTR_DEFAULT);
  } else {
    jsos_define(d, JSOS_STR(s_value), r.value, JSOS_ATTR_DEFAULT);
    jsos_define(d, JSOS_STR(s_writable), js_bool(r.kind == DATA), JSOS_ATTR_DEFAULT);
  }
  jsos_define(d, JSOS_STR(s_enumerable), js_bool(attrs & JSOS_ATTR_ENUMERABLE), JSOS_ATTR_DEFAULT);
  jsos_define(d, JSOS_STR(s_configurable), js_bool(attrs & JSOS_ATTR_CONFIGURABLE), JSOS_ATTR_DEFAULT);
  return d;
}

// A field of a property descriptor object: 1 and *out if present.
static int desc_field(jsval desc, jsval name, jsval *out) {
  if (!jsos_has_property(desc, name)) return 0;
  *out = jsos_get(desc, name);
  return 1;
}

_Noreturn static void redefine_error(jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot redefine property: ");
  n = msg_append_string(n, jsos_describe(key));
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// ToPropertyDescriptor, then ValidateAndApplyPropertyDescriptor (for
// ordinary objects; elements and virtual properties only as plain data).
void jsos_define_from_descriptor(jsval o, jsval key, jsval desc) {
  changing(o);
  if (!js_is_object(o)) jsos_throw_message("TypeError: Object.defineProperty called on non-object");
  if (!js_is_object(desc)) jsos_throw_with("TypeError: Property description must be an object: ", desc, "");
  key = property_key(key);
  jsval enumerable, configurable, value, writable, get, set;
  int has_enum = desc_field(desc, JSOS_STR(s_enumerable), &enumerable);
  int has_conf = desc_field(desc, JSOS_STR(s_configurable), &configurable);
  int has_value = desc_field(desc, JSOS_STR(s_value), &value);
  int has_writable = desc_field(desc, JSOS_STR(s_writable), &writable);
  int has_get = desc_field(desc, JSOS_STR(s_get), &get);
  int has_set = desc_field(desc, JSOS_STR(s_set), &set);
  if (has_get && get != JS_UNDEFINED && !js_is_function(get))
    jsos_throw_with("TypeError: Getter must be a function: ", get, "");
  if (has_set && set != JS_UNDEFINED && !js_is_function(set))
    jsos_throw_with("TypeError: Setter must be a function: ", set, "");
  int accessor = has_get || has_set;
  if (accessor && (has_value || has_writable))
    jsos_throw_with("TypeError: Invalid property descriptor. Cannot both specify accessors and a value or writable attribute, ", desc, "");

  pkey k = make_key(key);
  own_prop r = get_own(o, &k);
  uint64_t old = r.kind == NONE ? 0 : own_attrs(o, &k, r);
  if (r.kind != NONE && r.index < 0) {
    // Elements, array length, functions' virtual properties: only what an
    // assignment could do as well.
    uint64_t want = (has_enum ? (jsos_truthy(enumerable) ? JSOS_ATTR_ENUMERABLE : 0) : old & JSOS_ATTR_ENUMERABLE) |
                    (has_conf ? (jsos_truthy(configurable) ? JSOS_ATTR_CONFIGURABLE : 0) : old & JSOS_ATTR_CONFIGURABLE) |
                    (has_writable ? (jsos_truthy(writable) ? JSOS_ATTR_WRITABLE : 0) : old & JSOS_ATTR_WRITABLE);
    if (accessor || want != old) jsos_trap("Object.defineProperty changing an element or a built-in property is not supported yet");
    if (has_value) jsos_set(o, key, value);
    return;
  }
  if (r.kind == NONE && has_elems(o) && k.is_index) {
    int defaults = !accessor && has_enum && jsos_truthy(enumerable) && has_conf && jsos_truthy(configurable) &&
                   has_writable && jsos_truthy(writable);
    if (!defaults) jsos_trap("Object.defineProperty of an element with non-default attributes is not supported yet");
    jsos_set(o, key, has_value ? value : JS_UNDEFINED);
    return;
  }
  if (r.kind != NONE && !(old & JSOS_ATTR_CONFIGURABLE)) {
    // Only a writable data property may change, and only its value and
    // (to false) its writability.
    int ok = !accessor && r.kind == DATA && !(has_conf && jsos_truthy(configurable)) &&
             !(has_enum && !jsos_truthy(enumerable) != !(old & JSOS_ATTR_ENUMERABLE));
    if (!ok) redefine_error(key);
  }
  uint64_t attrs = 0;
  if (has_enum ? jsos_truthy(enumerable) : (old & JSOS_ATTR_ENUMERABLE)) attrs |= JSOS_ATTR_ENUMERABLE;
  if (has_conf ? jsos_truthy(configurable) : (old & JSOS_ATTR_CONFIGURABLE)) attrs |= JSOS_ATTR_CONFIGURABLE;
  if (accessor || (r.kind == ACCESSOR && !has_value && !has_writable)) {
    jsval acc = r.kind == ACCESSOR ? r.value : JS_UNDEFINED;
    if (!is_accessor(acc)) {
      acc = jsos_new_object(JSOS_CLASS_ACCESSOR, ACC_SLOTS, JS_NULL);
      slots(acc)[ACC_GET] = JS_UNDEFINED;
      slots(acc)[ACC_SET] = JS_UNDEFINED;
    }
    if (has_get) slots(acc)[ACC_GET] = get;
    if (has_set) slots(acc)[ACC_SET] = set;
    jsos_define(o, key, acc, attrs);
    return;
  }
  int was_data = r.kind == DATA || r.kind == READ_ONLY;
  if (has_writable ? jsos_truthy(writable) : (was_data && (old & JSOS_ATTR_WRITABLE))) attrs |= JSOS_ATTR_WRITABLE;
  jsval v = has_value ? value : was_data ? r.value : JS_UNDEFINED;
  jsos_define(o, key, v, attrs);
}

// TODO: walk the prototype chain, and skip keys deleted during the loop.
jsval jsos_for_in_keys(jsval v) { return jsos_own_keys(v); }

void jsos_object_literal_proto(jsval o, jsval proto) {
  if (js_is_object(proto) || proto == JS_NULL) slots(o)[OBJ_PROTO] = proto;
}

void jsos_object_spread(jsval target, jsval src) {
  if (js_is_nullish(src)) return;
  jsval keys = jsos_own_property_keys(src, JSOS_KEYS_STRINGS | JSOS_KEYS_SYMBOLS | JSOS_KEYS_ENUMERABLE_ONLY);
  for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
    jsval k = jsos_array_at_raw(keys, i);
    jsos_define(target, k, jsos_get(src, k), JSOS_ATTR_DEFAULT);
  }
}

// ---------------------------------------------------------------- destructuring

void jsos_destructure_check(jsval v) {
  if (!js_is_nullish(v)) return;
  jsos_throw_message(v == JS_NULL ? "TypeError: Cannot destructure 'null' as it is null."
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
  jsos_throw_with("TypeError: ", v, " is not iterable");
}

jsval jsos_array_rest_from(jsval a, uint64_t start) {
  uint64_t len = slots(a)[OBJ_LENGTH];
  jsval out = jsos_array_new(start < len ? len - start : 0);
  for (uint64_t i = start; i < len; i++) jsos_array_init(out, i - start, jsos_get(a, js_from_double((double)i)));
  return out;
}
