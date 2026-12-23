// JS objects: properties, elements, the prototype chain. Freestanding.
//
// An object is a JSOS_CELL_OBJECT cell; object.h lists its slots.
//   OBJ_SHAPE   the object's shape, or for a dictionary object a raw count
//   OBJ_PROPS   its named properties: values in its shape's order (in a
//               cell of their own, or in the object itself, after its
//               OBJ_SLOTS: then OBJ_PROPS is the object), or for a
//               dictionary a property table (see "shapes" and "property
//               tables" below). Keys are interned strings (jsos_intern) or
//               symbols, so keys compare as pointers. A value that is an
//               ACCESSOR object makes the property an accessor.
//   OBJ_ELEMS   arrays and arguments objects: elements 0..count-1, JS_HOLE
//               for a missing one; indices at or past its end are holes too.
//               Undefined until the first element. An array's `length` and
//               elements live outside OBJ_PROPS.
//   Functions have virtual, read-only, non-enumerable `name` and `length`
//   (from their descriptor) and a `prototype` made on first use.
#include "bigint.h"
#include "object.h"
#include "jsstring.h"
#include "platform.h"

// Longest element storage; a write past it traps (no sparse arrays yet).
#define MAX_DENSE (1u << 24)
#define PROP_WIDTH 3

static inline jsval *slots(jsval o) { return jsos_slots(o); }
// Stores into an object's slot, a VALUES cell's slot (gc.h: the barrier).
static inline void slot_set(jsval o, uint32_t i, jsval v) { jsos_cell_set(js_as_cell(o), i, v); }
static inline void cell_set(jsval c, uint32_t i, jsval v) { jsos_cell_set(js_as_cell(c), i, v); }
static inline uint64_t class_of(jsval o) { return slots(o)[OBJ_CLASS]; }
static inline int has_elems(jsval o) {
  uint64_t c = class_of(o);
  return c == JSOS_CLASS_ARRAY || c == JSOS_CLASS_ARGUMENTS;
}
static inline int is_accessor(jsval v) { return js_is_object(v) && class_of(v) == JSOS_CLASS_ACCESSOR; }
// The object's integrity flags (gc.h, JSOS_CELL_NOT_EXTENSIBLE ...).
static inline uint16_t integrity(jsval o) { return js_as_cell(o)->flags; }
static inline int extensible(jsval o) { return !(integrity(o) & JSOS_CELL_NOT_EXTENSIBLE); }

// Called before anything changes object o's own properties: inline Math
// functions in compiled code are only right while Math is untouched.
extern JSOS_AGENT jsval jsos_global_Math;
extern JSOS_AGENT uint8_t jsos_math_pristine;
// typed_length_intact's answer, found since %TypedArray%.prototype last changed.
JSOS_AGENT uint8_t jsos_typed_length_known;
static inline void changing(jsval o) {
  if (o == jsos_global_Math) jsos_math_pristine = 0;
  if (o == jsos_proto_typed) jsos_typed_length_known = 0;
}

jsval jsos_new_object(uint64_t cls, uint32_t nslots, jsval proto) {
  jsval shape = jsos_root_shape();  // first: the new cell is filled before anything allocates
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_OBJECT, nslots);
  jsval *s = jsos_cell_values(c);
  s[OBJ_CLASS] = cls;
  // Before jsos_runtime_init the prototypes are still 0: no prototype.
  s[OBJ_PROTO] = js_is_object(proto) ? proto : JS_NULL;
  s[OBJ_SHAPE] = shape;
  s[OBJ_LENGTH] = 0;
  return js_from_cell(c);
}

static jsval plain_root(void);
// The most properties an object is made with room for in itself.
#define MAX_INOBJ 32

jsval jsos_object_new(void) { return jsos_object_create_sized(jsos_proto_object, 0); }
jsval jsos_object_create(jsval proto) { return jsos_object_create_sized(proto, 0); }

// A plain object with room for n properties: in itself, up to MAX_INOBJ
// (then its OBJ_PROPS is itself), else in a cell of their own.
jsval jsos_object_create_sized(jsval proto, uint64_t n) {
  jsval shape = plain_root();  // first: the new cell is filled before anything allocates
  uint64_t room = n <= MAX_INOBJ ? n : 0;
  jsval o = jsos_new_object(JSOS_CLASS_OBJECT, (uint32_t)(OBJ_SLOTS + room), proto);
  slots(o)[OBJ_SHAPE] = shape;  // (o is new: no barrier)
  if (room) slots(o)[OBJ_PROPS] = o;
  else if (n) slot_set(o, OBJ_PROPS, js_from_cell(jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)(OBJ_SLOTS + n))));
  return o;
}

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

static int64_t find_prop(jsval o, jsval key);
static inline jsval prop_value(jsval o, uint64_t i);
static jsval binding_value(const jsval *entry);

static JSOS_AGENT char msg_buf[256];
jsval jsos_well_known_symbol(const char *name);  // symbol.c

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
JSOS_STATIC_STRING(s_obj_module, "[object Module]");
JSOS_STATIC_STRING(s_comma, ",");

// "#<Name>" from the first `constructor` data property on v's prototype
// chain that is a function (no getters run); "#<Object>" without one.
static jsval constructor_name(jsval v) {
  JSOS_STATIC_STRING(s_open, "#<");
  JSOS_STATIC_STRING(s_close, ">");
  for (jsval p = v; js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    int64_t i = find_prop(p, JSOS_STR(s_constructor));
    if (i < 0) continue;
    jsval c = prop_value(p, (uint64_t)i);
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
  case JSOS_CLASS_NAMESPACE: return JSOS_STR(s_obj_module);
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

// The object in "read only" and "delete" errors: arrays as V8 says them.
static jsval error_subject(jsval o) {
  JSOS_STATIC_STRING(s_obj_array, "[object Array]");
  return js_is_object(o) && class_of(o) == JSOS_CLASS_ARRAY ? JSOS_STR(s_obj_array) : jsos_describe(o);
}

// "TypeError: Cannot assign to read only property 'x' of object '#<Object>'"
_Noreturn static void read_only_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot assign to read only property '");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, js_is_function(o) ? "' of function '" : "' of object '");
  n = msg_append_string(n, error_subject(o));
  n = msg_append(n, "'");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// "TypeError: Cannot add property x, object is not extensible" (or define).
_Noreturn static void not_extensible_error(const char *verb, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot ");
  n = msg_append(n, verb);
  n = msg_append(n, " property ");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, ", object is not extensible");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// "TypeError: Cannot assign to property 'x' of [object Module]"
_Noreturn static void namespace_set_error(jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot assign to property '");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, "' of [object Module]");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

_Noreturn static void delete_error(jsval o, jsval key);

_Noreturn static void getter_only_error(jsval o, jsval key) {
  size_t n = msg_append(0, "TypeError: Cannot set property ");
  n = msg_append_string(n, jsos_describe(property_key(key)));
  n = msg_append(n, " of ");
  n = msg_append_string(n, jsos_describe(o));
  n = msg_append(n, " which has only a getter");
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// ---------------------------------------------------------------- property tables

// A property table: a VALUES cell [key0, value0, attrs0, key1, ...] in
// insertion order with room for `cap` properties, then, with room for
// INDEXED or more, a hash index by the key's address: 2 * cap slots of [key,
// raw index + 1] (0, 0 when empty), so a probe compares keys without reading
// the entries (small integers: the GC sees numbers). Dictionary objects keep
// their properties in one; shapes keep their keys and attributes in one
// (with the value slots unused).
#define INDEXED 16

static inline uint32_t table_cap(jsos_cell *t) {
  return t->count <= PROP_WIDTH * (INDEXED / 2) ? t->count / PROP_WIDTH : t->count / (PROP_WIDTH + 4);
}

static inline size_t key_hash(jsval key) { return (size_t)((key * 0x9E3779B97F4A7C15ull) >> 32); }

static jsos_cell *table_new(uint32_t cap) {
  return jsos_gc_alloc(JSOS_CELL_VALUES, cap >= INDEXED ? (PROP_WIDTH + 4) * cap : PROP_WIDTH * cap);
}

// Room for n properties: the smallest power of two from 4.
static uint32_t table_room(uint64_t n) {
  uint32_t cap = 4;
  while (cap < n) cap *= 2;
  return cap;
}

// Fills in the index of table t, holding n properties.
static void reindex(jsos_cell *t, uint64_t n) {
  uint32_t cap = table_cap(t);
  if (cap < INDEXED) return;
  jsval *e = jsos_cell_values(t), *index = e + PROP_WIDTH * cap;
  size_t mask = 2 * cap - 1;
  for (size_t i = 0; i <= 2 * mask + 1; i++) index[i] = 0;
  for (uint64_t i = 0; i < n; i++) {
    size_t h = key_hash(e[PROP_WIDTH * i]) & mask;
    while (index[2 * h]) h = (h + 1) & mask;
    index[2 * h] = e[PROP_WIDTH * i];
    index[2 * h + 1] = i + 1;
  }
}

// Index of `key` (as stored_key gives it) among the n properties of table t, or -1.
static int64_t table_find(jsos_cell *t, uint64_t n, jsval key) {
  jsval *e = jsos_cell_values(t);
  uint32_t cap = table_cap(t);
  if (cap >= INDEXED) {
    jsval *index = e + PROP_WIDTH * cap;
    size_t mask = 2 * cap - 1;
    for (size_t h = key_hash(key) & mask; index[2 * h]; h = (h + 1) & mask)
      if (index[2 * h] == key) return (int64_t)index[2 * h + 1] - 1;
    return -1;
  }
  for (uint64_t i = 0; i < n; i++)
    if (e[PROP_WIDTH * i] == key) return (int64_t)i;
  return -1;
}

// Appends a property to dictionary object o's table (undefined: none yet), holding n.
static void table_append(jsval o, uint64_t n, jsval key, jsval v, uint64_t attrs) {
  jsval cur = slots(o)[OBJ_PROPS];
  uint32_t cap = js_is_cell(cur) ? table_cap(js_as_cell(cur)) : 0;
  if (n == cap) {
    jsos_cell *t = table_new(cap ? cap * 2 : 4);  // may collect; o is the caller's
    if (n) __builtin_memcpy(jsos_cell_values(t), jsos_cell_values(js_as_cell(slots(o)[OBJ_PROPS])), n * PROP_WIDTH * sizeof(jsval));
    reindex(t, n);
    slot_set(o, OBJ_PROPS, js_from_cell(t));
    cap = table_cap(t);
  }
  jsos_cell *table = js_as_cell(slots(o)[OBJ_PROPS]);
  jsval *e = jsos_cell_values(table);
  e[PROP_WIDTH * n] = key;
  e[PROP_WIDTH * n + 1] = v;
  e[PROP_WIDTH * n + 2] = attrs;
  if (cap >= INDEXED) {
    jsval *index = e + PROP_WIDTH * cap;
    size_t mask = 2 * cap - 1, h = key_hash(key) & mask;
    while (index[2 * h]) h = (h + 1) & mask;
    index[2 * h] = key;
    index[2 * h + 1] = n + 1;
  }
  jsos_gc_barrier(table);
}

// ---------------------------------------------------------------- shapes

// An object's OBJ_SHAPE is its shape, or (a dictionary object) the raw
// count of the properties in its OBJ_PROPS table.
//
// A shape is a VALUES cell: the shape it extends (undefined for the root,
// which has no properties), the key and attributes of the property it adds
// (the last of SH_COUNT), and, made when a lookup first needs it, a table of
// all its keys and attributes. Objects with the same properties added in the
// same order (with the same attributes) share a shape, so compiled code can
// cache where a property is by shape (jsos_get_ic). A shaped object keeps
// its values in OBJ_PROPS's values (OBJ_PROPS a VALUES cell, or the object
// itself), in the shape's order, from SH_BASE on: 0 for the root shape,
// OBJ_SLOTS for plain objects' (plain_root), so that a plain object can
// keep them in itself, after its own slots, and in a cell of their own once
// they don't fit, at the same indices. Shapes don't include the prototype.
//
// Deleting a property, changing a property's attributes or adding more than
// MAX_SHAPED properties makes an object a dictionary, for good. Properties
// that aren't enumerable (classes' methods: prototypes with many of them are
// looked up in all the time, and there's one of each) may be more.
//
// Each shape's extensions are found in one table, by (shape, key,
// attributes); it is weak (jsos_shape_sweep), so shapes no object (or cache)
// uses go away.
enum { SH_PARENT, SH_KEY, SH_ATTRS, SH_COUNT, SH_TABLE, SH_BASE, SH_SLOTS };
#define MAX_SHAPED 64
#define MAX_SHAPED_HIDDEN 512
// In a shape's (and a dictionary's) attributes: the value is an ACCESSOR
// object, so objects of one shape hold data in the same slots.
#define ATTR_ACCESSOR 0x100
// In a namespace object's: the value is raw, the address of a module's
// binding, which has it ("namespace objects" below).
#define ATTR_BINDING 0x200

static JSOS_AGENT jsval root_shape, plain_root_shape;

static inline jsval *sh(jsval shape) { return jsos_cell_values(js_as_cell(shape)); }
static inline int shaped(jsval o) { return js_is_cell(slots(o)[OBJ_SHAPE]); }

static jsval new_shape(jsval parent, jsval key, uint64_t attrs, uint64_t count) {
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_VALUES, SH_SLOTS);
  jsval *s = jsos_cell_values(c);
  s[SH_PARENT] = parent;
  s[SH_KEY] = key;
  s[SH_ATTRS] = attrs;
  s[SH_COUNT] = count;
  s[SH_BASE] = js_is_cell(parent) ? jsos_cell_values(js_as_cell(parent))[SH_BASE] : 0;
  return js_from_cell(c);
}

jsval jsos_root_shape(void) {
  if (!root_shape) {
    jsval r = new_shape(JS_UNDEFINED, JS_UNDEFINED, 0, 0);
    root_shape = r;
    jsos_gc_add_root(&root_shape);
  }
  return root_shape;
}

static jsval plain_root(void) {
  if (!plain_root_shape) {
    jsval r = new_shape(JS_UNDEFINED, JS_UNDEFINED, 0, 0);
    sh(r)[SH_BASE] = OBJ_SLOTS;
    plain_root_shape = r;
    jsos_gc_add_root(&plain_root_shape);
  }
  return plain_root_shape;
}

// The table of a shape's keys and attributes, made on first use.
static jsos_cell *shape_table(jsval shape) {
  if (js_is_cell(sh(shape)[SH_TABLE])) return js_as_cell(sh(shape)[SH_TABLE]);
  uint64_t n = sh(shape)[SH_COUNT];
  jsos_cell *t = table_new(table_room(n));
  jsval *e = jsos_cell_values(t);
  for (jsval s = shape; sh(s)[SH_COUNT]; s = sh(s)[SH_PARENT]) {
    uint64_t i = sh(s)[SH_COUNT] - 1;
    e[PROP_WIDTH * i] = sh(s)[SH_KEY];
    e[PROP_WIDTH * i + 1] = i;
    e[PROP_WIDTH * i + 2] = sh(s)[SH_ATTRS];
  }
  reindex(t, n);
  cell_set(shape, SH_TABLE, js_from_cell(t));
  return t;
}

// The transitions: (parent, key, attrs) -> child, open addressing, at most
// half full. Weak: an entry goes when its child does (the child keeps its
// parent and key alive).
typedef struct {
  jsos_cell *parent, *child;
  jsval key;
  uint64_t attrs;
} transition;
static JSOS_AGENT transition *transitions;
static JSOS_AGENT size_t transitions_cap, transitions_count;

static size_t transition_hash(jsos_cell *parent, jsval key, uint64_t attrs) {
  uint64_t h = ((uint64_t)(uintptr_t)parent * 0x9E3779B97F4A7C15ull) ^ (key * 0xC2B2AE3D27D4EB4Full) ^ attrs;
  return (size_t)(h ^ (h >> 29));
}

static void transitions_grow(void) {
  transition *old = transitions;
  size_t old_cap = transitions_cap, cap = old_cap ? old_cap * 2 : 1024;
  transitions = jsos_platform_alloc(cap * sizeof *transitions, 4096);
  if (!transitions) jsos_out_of_memory("out of memory (shape transitions)");
  __builtin_memset(transitions, 0, cap * sizeof *transitions);
  transitions_cap = cap;
  for (size_t i = 0; i < old_cap; i++) {
    transition t = old[i];
    if (!t.child) continue;
    size_t j = transition_hash(t.parent, t.key, t.attrs) & (cap - 1);
    while (transitions[j].child) j = (j + 1) & (cap - 1);
    transitions[j] = t;
  }
  if (old) jsos_platform_free(old, old_cap * sizeof *old);
}

void jsos_shape_lookups_clear(void);

// In place, allocating nothing: the collection that sweeps may be the one
// an allocation that failed made, to find memory. From a slot that was
// empty, around the table once, each entry is taken out and, if its child
// was reached, put back where its probe from home first finds room: no
// later than where it was, and every slot from its home to there is one
// already done, so no probe is cut short.
void jsos_shape_sweep(void) {
  jsos_shape_lookups_clear();
  if (!transitions_cap) return;
  size_t mask = transitions_cap - 1, start = 0;
  while (transitions[start].child) start++;  // at most half full: there is one
  for (size_t n = 1; n < transitions_cap; n++) {
    size_t i = (start + n) & mask;
    transition t = transitions[i];
    if (!t.child) continue;
    transitions[i].child = 0;
    if (!jsos_gc_marked(t.child)) {
      transitions_count--;
      continue;
    }
    size_t j = transition_hash(t.parent, t.key, t.attrs) & mask;
    while (transitions[j].child) j = (j + 1) & mask;
    transitions[j] = t;
  }
}

void jsos_shape_teardown(void) {
  if (transitions) jsos_platform_free(transitions, transitions_cap * sizeof *transitions);
  transitions = 0;
  transitions_cap = transitions_count = 0;
}

// The transition from `shape` by (key, attrs), or 0.
static jsval transition_find(jsval shape, jsval key, uint64_t attrs) {
  jsos_cell *p = js_as_cell(shape);
  if (!transitions_cap) return 0;
  for (size_t i = transition_hash(p, key, attrs) & (transitions_cap - 1); transitions[i].child;
       i = (i + 1) & (transitions_cap - 1)) {
    transition *t = &transitions[i];
    if (t->parent == p && t->key == key && t->attrs == attrs) return js_from_cell(t->child);
  }
  return 0;
}

static void transition_insert(jsval shape, jsval key, uint64_t attrs, jsval child) {
  jsos_cell *p = js_as_cell(shape);
  if (2 * (transitions_count + 1) > transitions_cap) transitions_grow();
  size_t i = transition_hash(p, key, attrs) & (transitions_cap - 1);
  while (transitions[i].child) i = (i + 1) & (transitions_cap - 1);
  transitions[i] = (transition){p, js_as_cell(child), key, attrs};
  transitions_count++;
}

// The shape `shape` with `key` (interned, not in it) added with `attrs`.
static jsval shape_add(jsval shape, jsval key, uint64_t attrs) {
  jsval child = transition_find(shape, key, attrs);
  if (child) return child;
  child = new_shape(shape, key, attrs, sh(shape)[SH_COUNT] + 1);
  transition_insert(shape, key, attrs, child);
  return child;
}

// A sealed or frozen shape (Object.seal, Object.freeze): SH_KEY is
// SH_INTEGRITY, SH_ATTRS the level, SH_PARENT the shape whose properties
// it has, the same ones in the same slots, with fewer attributes: its
// table, always made, says which. One per (shape, level), through the
// transitions, so frozen objects built alike share a shape (and compiled
// code's caches). Nothing extends one: its objects aren't extensible.
#define SH_INTEGRITY JS_HOLE
enum { LEVEL_SEALED = 1, LEVEL_FROZEN = 2 };

static jsval shape_with_integrity(jsval shape, uint64_t level) {
  if (sh(shape)[SH_KEY] == SH_INTEGRITY && sh(shape)[SH_ATTRS] >= level) return shape;
  jsval child = transition_find(shape, SH_INTEGRITY, level);
  if (child) return child;
  uint64_t n = sh(shape)[SH_COUNT];
  jsos_cell *from = shape_table(shape);  // may collect: shape is the caller's
  jsos_cell *t = table_new(table_room(n));
  jsval *src = jsos_cell_values(from), *e = jsos_cell_values(t);
  for (uint64_t i = 0; i < n; i++) {
    uint64_t attrs = src[PROP_WIDTH * i + 2] & ~(uint64_t)JSOS_ATTR_CONFIGURABLE;
    if (level == LEVEL_FROZEN && !(attrs & ATTR_ACCESSOR)) attrs &= ~(uint64_t)JSOS_ATTR_WRITABLE;
    e[PROP_WIDTH * i] = src[PROP_WIDTH * i];
    e[PROP_WIDTH * i + 1] = i;
    e[PROP_WIDTH * i + 2] = attrs;
  }
  reindex(t, n);
  child = new_shape(shape, SH_INTEGRITY, level, n);  // t is on the stack: alive
  cell_set(child, SH_TABLE, js_from_cell(t));
  transition_insert(shape, SH_INTEGRITY, level, child);
  return child;
}

static void clear_own_room(jsval o);

// Makes a shaped object a dictionary.
static void dictionary(jsval o) {
  jsval shape = slots(o)[OBJ_SHAPE];
  uint64_t n = sh(shape)[SH_COUNT];
  jsos_cell *keys = shape_table(shape);
  jsos_cell *t = table_new(table_room(n));  // may collect: o and shape are the caller's
  jsval *e = jsos_cell_values(t), *k = jsos_cell_values(keys);
  jsval *values = n ? jsos_cell_values(js_as_cell(slots(o)[OBJ_PROPS])) + sh(shape)[SH_BASE] : 0;
  for (uint64_t i = 0; i < n; i++) {
    e[PROP_WIDTH * i] = k[PROP_WIDTH * i];
    e[PROP_WIDTH * i + 1] = values[i];
    e[PROP_WIDTH * i + 2] = k[PROP_WIDTH * i + 2];
  }
  reindex(t, n);
  clear_own_room(o);
  slot_set(o, OBJ_PROPS, js_from_cell(t));
  slots(o)[OBJ_SHAPE] = n;
}

void jsos_make_dictionary(jsval o) {
  if (shaped(o)) dictionary(o);
}

// ---------------------------------------------------------------- named properties

static inline jsval *props(jsval o) { return jsos_cell_values(js_as_cell(slots(o)[OBJ_PROPS])); }

// Where shaped object o's property i is among OBJ_PROPS's values (what an
// inline cache keeps: compiled.h reads it the same way).
static inline uint64_t shaped_index(jsval o, uint64_t i) { return sh(slots(o)[OBJ_SHAPE])[SH_BASE] + i; }

// When o's properties leave it (for a cell of their own, or a table): what
// they were is undefined, so it keeps nothing alive.
static void clear_own_room(jsval o) {
  if (slots(o)[OBJ_PROPS] != o) return;
  jsos_cell *c = js_as_cell(o);
  for (uint32_t i = OBJ_SLOTS; i < c->count; i++) jsos_cell_values(c)[i] = JS_UNDEFINED;
}

// Puts v in shaped object o as its property n, which it doesn't have yet
// (its shape still the one without it). Where o's properties are has room
// for it, or is replaced by a cell twice its size.
static void shaped_append(jsval o, uint64_t n, jsval v) {
  uint64_t base = sh(slots(o)[OBJ_SHAPE])[SH_BASE], at = base + n;
  jsval cur = slots(o)[OBJ_PROPS];
  uint32_t cap = js_is_cell(cur) ? js_as_cell(cur)->count : 0;
  if (at >= cap) {
    uint64_t size = base + (n ? 2 * n : 4);
    jsos_cell *c = jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)size);  // may collect: o and v are the caller's
    if (n) __builtin_memcpy(jsos_cell_values(c) + base, jsos_cell_values(js_as_cell(cur)) + base, n * sizeof(jsval));
    clear_own_room(o);
    slot_set(o, OBJ_PROPS, js_from_cell(c));
  }
  cell_set(slots(o)[OBJ_PROPS], (uint32_t)at, v);
}

static inline uint64_t prop_count(jsval o) {
  jsval s = slots(o)[OBJ_SHAPE];
  return js_is_cell(s) ? sh(s)[SH_COUNT] : s;
}

uint64_t jsos_prop_count(jsval o) { return prop_count(o); }

// Property i of o (below prop_count): its value, attributes and key.
static inline jsval prop_value(jsval o, uint64_t i) {
  if (shaped(o)) return props(o)[shaped_index(o, i)];
  jsval *e = props(o) + PROP_WIDTH * i;
  return __builtin_expect(e[2] & ATTR_BINDING, 0) ? binding_value(e) : e[1];
}
static inline void set_prop_value(jsval o, uint64_t i, jsval v) {
  cell_set(slots(o)[OBJ_PROPS], (uint32_t)(shaped(o) ? shaped_index(o, i) : PROP_WIDTH * i + 1), v);
}
static inline jsval *prop_entry(jsval o, uint64_t i) {
  jsval *e = shaped(o) ? jsos_cell_values(shape_table(slots(o)[OBJ_SHAPE])) : props(o);
  return e + PROP_WIDTH * i;
}
static inline uint64_t prop_attrs(jsval o, uint64_t i) { return prop_entry(o, i)[2]; }
static inline jsval prop_key(jsval o, uint64_t i) { return prop_entry(o, i)[0]; }

// Shapes with up to this many properties are searched along their chain,
// so building an object one property at a time makes no tables.
#define WALKED 8

// Where keys are in shapes, found before: (shape, key) -> slot or -1,
// direct-mapped. Shapes never change, so entries stay right until a
// collection frees a shape (whose address may then be reused): each one
// empties it.
#define LOOKUPS 1024
static JSOS_AGENT struct {
  jsval shape, key;
  int64_t slot;
} lookups[LOOKUPS];

static void stubs_clear(void);  // the stub cache's (jsos_get_ic)
void jsos_shape_lookups_clear(void) {
  __builtin_memset(lookups, 0, sizeof lookups);
  stubs_clear();
}

static int64_t shape_find(jsval s, jsval key) {
  uint64_t n = sh(s)[SH_COUNT];
  if (n <= WALKED && !js_is_cell(sh(s)[SH_TABLE])) {
    for (; sh(s)[SH_COUNT]; s = sh(s)[SH_PARENT])
      if (sh(s)[SH_KEY] == key) return (int64_t)sh(s)[SH_COUNT] - 1;
    return -1;
  }
  return table_find(shape_table(s), n, key);
}

// Index of `key` (as stored_key gives it) among o's named properties, or -1.
static int64_t find_key(jsval o, jsval key) {
  uint64_t n = prop_count(o);
  if (n == 0 || !key) return -1;
  jsval s = slots(o)[OBJ_SHAPE];
  if (!js_is_cell(s)) return table_find(js_as_cell(slots(o)[OBJ_PROPS]), n, key);
  size_t h = (size_t)(((s >> 4) * 0x9E3779B97F4A7C15ull ^ key * 0xC2B2AE3D27D4EB4Full) >> 54) & (LOOKUPS - 1);
  if (lookups[h].shape == s && lookups[h].key == key) return lookups[h].slot;
  int64_t i = shape_find(s, key);
  lookups[h].shape = s;
  lookups[h].key = key;
  lookups[h].slot = i;
  return i;
}

// Index of `key` (a string or symbol) among o's named properties, or -1.
static int64_t find_prop(jsval o, jsval key) { return find_key(o, stored_key(key)); }

// Goes up whenever a property that could stop an assignment from adding
// one (a read-only property or an accessor) is defined anywhere, or an
// existing object's prototype changes: cached additions (jsos_set_ic) are
// only right while it hasn't.
static JSOS_AGENT uint64_t protos_epoch = 1;
void jsos_protos_changed(void) { protos_epoch++; }

static inline uint64_t interceptor_check(jsval v, uint64_t attrs) {
  if (is_accessor(v)) attrs |= ATTR_ACCESSOR;
  if ((attrs & ATTR_ACCESSOR) || !(attrs & JSOS_ATTR_WRITABLE)) protos_epoch++;
  return attrs;
}

// Add a property that o doesn't have yet.
static void add_prop(jsval o, jsval key, jsval v, uint64_t attrs) {
  if (!extensible(o)) not_extensible_error("add", key);
  if (js_is_string(key)) key = jsos_intern(key);
  attrs = interceptor_check(v, attrs);
  if (shaped(o)) {
    jsval shape = slots(o)[OBJ_SHAPE];
    uint64_t n = sh(shape)[SH_COUNT];
    if (n < (attrs & JSOS_ATTR_ENUMERABLE ? MAX_SHAPED : MAX_SHAPED_HIDDEN)) {
      jsval next = shape_add(shape, key, attrs);  // may collect: o, key and v are the caller's
      shaped_append(o, n, v);  // next is in the transitions, from shape, which o holds: alive
      slot_set(o, OBJ_SHAPE, next);
      return;
    }
    dictionary(o);
  }
  uint64_t n = slots(o)[OBJ_SHAPE];
  table_append(o, n, key, v, attrs);
  slots(o)[OBJ_SHAPE] = n + 1;
}

// Adds a property to shaped object o, whose shape is `from`, making its
// shape `to` (from plus the property: a cached transition).
static void add_cached(jsval o, jsval from, jsval to, jsval v) {
  shaped_append(o, sh(from)[SH_COUNT], v);  // to is the cache's: alive
  slot_set(o, OBJ_SHAPE, to);
}

// Remove property i, keeping the others in order.
static void remove_prop(jsval o, uint64_t i) {
  if (shaped(o)) dictionary(o);
  uint64_t n = slots(o)[OBJ_SHAPE];
  jsval *p = props(o);
  for (uint64_t k = PROP_WIDTH * i; k + PROP_WIDTH < PROP_WIDTH * n; k++) p[k] = p[k + PROP_WIDTH];
  for (int k = 0; k < PROP_WIDTH; k++) p[PROP_WIDTH * (n - 1) + k] = JS_UNDEFINED;
  slots(o)[OBJ_SHAPE] = n - 1;
  reindex(js_as_cell(slots(o)[OBJ_PROPS]), n - 1);
}

// Gives property i new attributes (and value).
static void redefine_prop(jsval o, uint64_t i, jsval v, uint64_t attrs) {
  attrs = interceptor_check(v, attrs);
  if (shaped(o) && prop_attrs(o, i) != attrs) dictionary(o);
  set_prop_value(o, i, v);
  if (!shaped(o)) props(o)[PROP_WIDTH * i + 2] = attrs;
}

void jsos_define(jsval o, jsval key, jsval v, uint64_t attrs) {
  changing(o);
  key = property_key(key);
  int64_t i = find_prop(o, key);
  if (i < 0) add_prop(o, key, v, attrs);
  else redefine_prop(o, (uint64_t)i, v, attrs);
}

static void define_accessor_half(jsval o, jsval key, jsval f, int slot, uint64_t attrs) {
  changing(o);
  key = property_key(key);
  int64_t i = find_prop(o, key);
  jsval acc = i >= 0 ? prop_value(o, (uint64_t)i) : JS_UNDEFINED;
  if (!is_accessor(acc)) {
    acc = jsos_new_object(JSOS_CLASS_ACCESSOR, ACC_SLOTS, JS_NULL);
    slots(acc)[ACC_GET] = JS_UNDEFINED;
    slots(acc)[ACC_SET] = JS_UNDEFINED;
    jsos_define(o, key, acc, attrs);
  }
  slot_set(acc, (uint32_t)slot, f);  // acc may be old by now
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
    slot_set(o, OBJ_ELEMS, js_from_cell(e));
  }
  cell_set(slots(o)[OBJ_ELEMS], i, v);
  if (i >= slots(o)[OBJ_LENGTH]) slots(o)[OBJ_LENGTH] = (uint64_t)i + 1;
}

void jsos_array_init(jsval a, uint64_t i, jsval v) { elem_put(a, (uint32_t)i, v); }

// Array.prototype.push's values appended to an array that can take them,
// as jsos_set stores an array's elements (elem_put, which keeps its length):
// 0 for anything else (not an array, not extensible, frozen).
int jsos_array_append(jsval o, uint64_t argc, const jsval *argv) {
  if (!js_is_object(o) || class_of(o) != JSOS_CLASS_ARRAY) return 0;
  if (integrity(o) & (JSOS_CELL_NOT_EXTENSIBLE | JSOS_CELL_FROZEN_ELEMS)) return 0;
  uint64_t len = slots(o)[OBJ_LENGTH];
  for (uint64_t i = 0; i < argc; i++) elem_put(o, (uint32_t)(len + i), argv[i]);
  return 1;
}

// An array literal of `n` elements from jsosc's constant table: JS_HOLE for
// holes and for the elements it stores afterwards (jsos_array_init).
jsval jsos_array_from(const jsval *table, uint64_t n) {
  jsval a = jsos_array_new(n);
  if (n > MAX_DENSE) jsos_trap("sparse arrays (an element past 2^24) are not supported yet");
  if (n) {
    jsos_cell *e = jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)n);
    __builtin_memcpy(jsos_cell_values(e), table, n * sizeof(jsval));
    slot_set(a, OBJ_ELEMS, js_from_cell(e));
  }
  return a;
}

jsval jsos_arguments_new(uint64_t argc, const jsval *argv) {
  jsval a = jsos_new_object(JSOS_CLASS_ARGUMENTS, OBJ_SLOTS, jsos_proto_object);
  slots(a)[OBJ_LENGTH] = argc;
  for (uint64_t i = 0; i < argc; i++) elem_put(a, (uint32_t)i, argv[i]);
  // Arguments objects iterate like arrays (an own @@iterator).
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

jsval jsos_array_elem_raw(jsval a, uint64_t i) { return elem_raw(a, i); }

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
  if (integrity(a) & JSOS_CELL_SEALED_ELEMS)  // elements that can't be deleted stop it
    for (uint64_t i = old < cap ? old : cap; i-- > len;)
      if (elem_raw(a, i) != JS_HOLE) delete_error(a, index_string((uint32_t)i));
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
  int64_t index;  // which of its named properties (prop_value), or -1 for elements and virtual properties
} own_prop;

// The function's `prototype` object, made on first use for constructors
// (with a `constructor`) and generator functions (inheriting from
// %GeneratorPrototype%, without one).
static jsval function_prototype(jsval f) {
  jsval p;
  uint32_t flags = jsos_fn_desc_of(f)->flags;
  if (flags & JSOS_FN_GENERATOR) {
    p = flags & JSOS_FN_ASYNC ? jsos_async_generator_prototype_for() : jsos_generator_prototype_for();
  } else {
    p = jsos_object_new();
    jsos_define(p, JSOS_STR(s_constructor), f, JSOS_ATTR_WRITABLE | JSOS_ATTR_CONFIGURABLE);
  }
  jsos_define(f, JSOS_STR(s_prototype), p, JSOS_ATTR_WRITABLE);
  return p;
}

static inline int has_prototype(const jsos_fn_desc *d) { return (d->flags & (JSOS_FN_CONSTRUCTOR | JSOS_FN_GENERATOR)) != 0; }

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
    int data = integrity(o) & JSOS_CELL_FROZEN_ELEMS ? READ_ONLY : DATA;
    if (k->is_index) {
      jsval v = elem_raw(o, k->index);
      return (own_prop){v == JS_HOLE ? NONE : data, v, -1};  // indices are never named properties here
    }
    if (key_is(k->key, JSOS_STR(s_length))) return (own_prop){data, js_from_double((double)slots(o)[OBJ_LENGTH]), -1};
  }
  jsval s = key_str(k);
  int64_t i = find_key(o, key_stored(k));
  if (i >= 0) {
    jsval v = prop_value(o, (uint64_t)i);
    if (is_accessor(v)) return (own_prop){ACCESSOR, v, i};
    return (own_prop){prop_attrs(o, (uint64_t)i) & JSOS_ATTR_WRITABLE ? DATA : READ_ONLY, v, i};
  }
  if (class_of(o) == JSOS_CLASS_FUNCTION) {
    const jsos_fn_desc *d = jsos_fn_desc_of(o);
    if (key_is(s, JSOS_STR(s_name))) return (own_prop){READ_ONLY, js_from_cell((jsos_cell *)d->name), -1};
    if (key_is(s, JSOS_STR(s_length))) return (own_prop){READ_ONLY, js_from_double(d->length), -1};
    if (has_prototype(d) && key_is(s, JSOS_STR(s_prototype)))
      return (own_prop){DATA, function_prototype(o), find_prop(o, s)};
  }
  return (own_prop){NONE, 0, -1};
}

// ---------------------------------------------------------------- namespace objects

// A module's namespace object (what import() gives) is a dictionary object,
// so that no cache is ever filled for it, whose properties' values are the
// addresses of the module's bindings, thread-local variables of its
// (ATTR_BINDING): prop_value reads them there. Its table never changes. The
// rest of what's special about it is where its class is asked for:
// assigning to it, or to what inherits from it, always fails, and a binding
// that isn't initialized yet is there, but reading it throws.

static jsval binding_value(const jsval *e) {
  jsval v = *(const jsval *)(uintptr_t)e[1];
  if (v == JS_HOLE) jsos_throw_with("ReferenceError: Cannot access '", e[0], "' before initialization");
  return v;
}

// Before get_own where V8 asks a namespace object for the property's
// descriptor, not its value, and says something else.
static void namespace_check(jsval o, pkey *k) {
  if (class_of(o) != JSOS_CLASS_NAMESPACE) return;
  int64_t i = find_key(o, key_stored(k));
  if (i < 0) return;
  jsval *e = props(o) + PROP_WIDTH * i;
  if ((e[2] & ATTR_BINDING) && *(jsval *)(uintptr_t)e[1] == JS_HOLE) jsos_throw_with("ReferenceError: ", e[0], " is not defined");
}

jsval jsos_namespace_new(const uint64_t *names, jsval *(*binding)(uint32_t i)) {
  JSOS_STATIC_STRING(s_module, "Module");
  jsval o = jsos_new_object(JSOS_CLASS_NAMESPACE, OBJ_SLOTS, JS_NULL);
  jsos_make_dictionary(o);
  uint64_t n = names[0];
  for (uint64_t i = 0; i < n; i++) {
    jsval key = jsos_intern(js_from_cell((jsos_cell *)(uintptr_t)names[1 + i]));
    table_append(o, i, key, (uint64_t)(uintptr_t)binding((uint32_t)i), JSOS_ATTR_WRITABLE | JSOS_ATTR_ENUMERABLE | ATTR_BINDING);
    slots(o)[OBJ_SHAPE] = i + 1;
  }
  table_append(o, n, jsos_well_known_symbol("toStringTag"), JSOS_STR(s_module), 0);
  slots(o)[OBJ_SHAPE] = n + 1;
  jsos_prevent_extensions(o);
  return o;
}

// The object a property lookup on `v` starts at (for primitives, their prototype).
static jsval lookup_start(jsval v) {
  if (js_is_object(v)) return v;
  if (js_is_string(v)) return jsos_proto_string;
  if (js_is_number(v)) return jsos_proto_number;
  if (v == JS_TRUE || v == JS_FALSE) return jsos_proto_boolean;
  if (js_is_symbol(v)) return jsos_proto_symbol;
  if (js_is_bigint(v)) return jsos_proto_bigint;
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
      if (integrity(o) & (JSOS_CELL_NOT_EXTENSIBLE | JSOS_CELL_FROZEN_ELEMS)) {
        if (elem_raw(o, k.index) == JS_HOLE) {
          if (!extensible(o)) not_extensible_error("add", key);
        } else if (integrity(o) & JSOS_CELL_FROZEN_ELEMS) {
          read_only_error(o, key);
        }
      }
      if (cls == JSOS_CLASS_ARGUMENTS && k.index >= slots(o)[OBJ_LENGTH])
        jsos_trap("adding elements to an arguments object is not supported yet");
      elem_put(o, k.index, v);
      return;
    }
    if (key_is(key, JSOS_STR(s_length))) {
      if (integrity(o) & JSOS_CELL_FROZEN_ELEMS) read_only_error(o, key);
      if (cls == JSOS_CLASS_ARGUMENTS) jsos_trap("assigning arguments.length is not supported yet");
      set_array_length(o, v);
      return;
    }
  }
  for (jsval p = lookup_start(o); js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    if (class_of(p) == JSOS_CLASS_NAMESPACE) namespace_set_error(key);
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
      set_prop_value(o, (uint64_t)r.index, v);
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

// ---------------------------------------------------------------- inline caches

// After filling a cache: the collector looks at it again (gc.h).
static inline void ic_written(jsval *ic) { jsos_gc_cache_written(ic, 6 * sizeof(jsval)); }

// Whether p (the prototype of a typed array's prototype) is
// %TypedArray%.prototype with the `length` getter it was made with: then
// t.length is t's length, without calling it.
// Looked up once, until it changes (changing()): typed arrays' lengths are
// read all the time (a loop's `i < b.length`).
static int typed_length_intact(jsval p) {
  if (p != jsos_proto_typed) return 0;
  if (jsos_typed_length_known) return 1;
  int64_t i = find_key(p, stored_key(JSOS_STR(s_length)));
  if (i < 0) return 0;
  jsval acc = prop_value(p, (uint64_t)i);
  jsos_typed_length_known = is_accessor(acc) && slots(acc)[ACC_GET] == jsos_typed_length_getter;
  return jsos_typed_length_known;
}

// Whether a lookup of `key` on o may find a property its shape doesn't
// list: arrays' length, functions' name, length and prototype.
static int virtual_key(jsval o, jsval key) {
  uint64_t c = class_of(o);
  if (c == JSOS_CLASS_FUNCTION)
    return key_is(key, JSOS_STR(s_name)) || key_is(key, JSOS_STR(s_length)) || key_is(key, JSOS_STR(s_prototype));
  if (c == JSOS_CLASS_ARRAY || c == JSOS_CLASS_ARGUMENTS) return key_is(key, JSOS_STR(s_length));
  return 0;
}

// The data property `key` of shaped object o: its slot, or -1.
static int64_t data_slot(jsval o, jsval key) {
  if (!shaped(o)) return -1;
  int64_t i = find_key(o, key);
  return i >= 0 && !(prop_attrs(o, (uint64_t)i) & ATTR_ACCESSOR) ? i : -1;
}

// A [[Get]] answered from shapes alone, when it can be: up a chain of
// shaped objects without accessors or virtual properties for the key,
// finding a data property or (at a null prototype) nothing. `k` is the key
// as stored_key gives it, `key` the key itself; `maybe_index`: the key may
// be an array index (then objects with elements end it). Returns 1 with
// the value in *out, or 0 for the generic path.
static int quick_get(jsval o, jsval k, jsval key, int maybe_index, jsval *out) {
  for (jsval p = o;;) {
    if (!shaped(p) || virtual_key(p, key)) return 0;
    if (maybe_index && (has_elems(p) || class_of(p) == JSOS_CLASS_TYPEDARRAY)) {
      uint32_t idx;
      if (array_index(key, &idx)) return 0;
      maybe_index = 0;
    }
    int64_t i = find_key(p, k);
    if (i >= 0) {
      if (prop_attrs(p, (uint64_t)i) & ATTR_ACCESSOR) return 0;
      *out = props(p)[shaped_index(p, (uint64_t)i)];
      return 1;
    }
    p = slots(p)[OBJ_PROTO];
    if (!js_is_object(p)) {
      *out = JS_UNDEFINED;
      return 1;
    }
  }
}

// quick_get for the runtime's own lookups (key a string or symbol, never
// an array index): 1 and the value, or 0 for jsos_get.
int jsos_quick_get(jsval o, jsval key, jsval *out) {
  return js_is_object(o) && quick_get(o, stored_key(key), key, 0, out);
}

// Whether a key may be a property that some object's shape doesn't list.
static int virtual_name(jsval key) {
  return key_is(key, JSOS_STR(s_name)) || key_is(key, JSOS_STR(s_length)) || key_is(key, JSOS_STR(s_prototype));
}

// o.key looked up, remembering where it was.
static __attribute__((noinline)) jsval get_ic_fill(jsval o, jsval key, jsval *ic) {
  if (!js_is_object(o)) return jsos_get(o, key);
  jsval k = stored_key(key), v;
  if (!quick_get(o, k, key, 0, &v)) v = jsos_get(o, key);
  // (As things are now: a getter may have run.)
  if (!shaped(o) || virtual_key(o, key)) return v;
  int64_t i = find_key(o, k);
  if (i >= 0) {
    if (!(prop_attrs(o, (uint64_t)i) & ATTR_ACCESSOR)) {
      ic[JSOS_IC_SHAPE] = slots(o)[OBJ_SHAPE];
      ic[JSOS_IC_SLOT] = shaped_index(o, (uint64_t)i);
      ic_written(ic);
    }
    return v;
  }
  jsval p = slots(o)[OBJ_PROTO];
  // A typed array's length, when nothing on the way to the getter has a
  // `length` of its own (the receiver's and its prototype's shapes say so).
  if (class_of(o) == JSOS_CLASS_TYPEDARRAY && key_is(key, JSOS_STR(s_length))) {
    if (js_is_object(p) && shaped(p) && find_key(p, k) < 0 && typed_length_intact(slots(p)[OBJ_PROTO])) {
      ic[JSOS_IC_PSHAPE] = slots(o)[OBJ_SHAPE];
      ic[JSOS_IC_PROTO] = p;
      ic[JSOS_IC_PROTO_SHAPE] = slots(p)[OBJ_SHAPE];
      ic[JSOS_IC_PSLOT] = JSOS_IC_TA_LENGTH;
      ic_written(ic);
    }
    return v;
  }
  // (Not for these, where a function could have the receiver's shape: it
  // has them itself. Nothing with the plain objects' root's does.)
  if (shaped_index(o, 0) != OBJ_SLOTS && virtual_name(key)) return v;
  if (!js_is_object(p)) return v;
  if (!shaped(p)) return v;
  int64_t j = find_key(p, k);
  uint64_t slot;
  if (j >= 0) slot = shaped_index(p, (uint64_t)j) | (prop_attrs(p, (uint64_t)j) & ATTR_ACCESSOR ? JSOS_IC_GETTER : 0);
  else if (j < 0 && slots(p)[OBJ_PROTO] == JS_NULL) slot = JSOS_IC_MISSING;  // o.key is undefined
  else return v;
  ic[JSOS_IC_PSHAPE] = slots(o)[OBJ_SHAPE];
  ic[JSOS_IC_PROTO] = p;
  ic[JSOS_IC_PROTO_SHAPE] = slots(p)[OBJ_SHAPE];
  ic[JSOS_IC_PSLOT] = slot;
  ic_written(ic);
  return v;
}

// o.key (key a string literal) when compiled code's checks missed: a
// property of the prototype that it remembered and compiled code doesn't
// read itself (a getter's, a typed array's length, a missing one), or
// looked up.
// o.key by the cache's words, when they're for o: 1, and the value in *v.
static inline int cached_get(jsval o, const jsval *ic, jsval *v) {
  if (!js_is_object(o)) return 0;
  jsval shape = slots(o)[OBJ_SHAPE];
  if (shape == ic[JSOS_IC_SHAPE]) {
    *v = props(o)[ic[JSOS_IC_SLOT]];
    return 1;
  }
  if (shape != ic[JSOS_IC_PSHAPE]) return 0;
  jsval p = slots(o)[OBJ_PROTO];
  if (p != ic[JSOS_IC_PROTO] || slots(p)[OBJ_SHAPE] != ic[JSOS_IC_PROTO_SHAPE]) return 0;
  if (ic[JSOS_IC_PSLOT] == JSOS_IC_TA_LENGTH) {
    if (class_of(o) == JSOS_CLASS_TYPEDARRAY && typed_length_intact(slots(p)[OBJ_PROTO])) {
      *v = js_from_double((double)slots(o)[OBJ_LENGTH]);
      return 1;
    }
  } else if (ic[JSOS_IC_PSLOT] != JSOS_IC_MISSING) {
    if (!(ic[JSOS_IC_PSLOT] & JSOS_IC_GETTER)) {
      *v = props(p)[ic[JSOS_IC_PSLOT]];
      return 1;
    }
    jsval g = slots(props(p)[ic[JSOS_IC_PSLOT] & ~JSOS_IC_GETTER])[ACC_GET];
    if (js_is_nullish(g)) {
      *v = JS_UNDEFINED;
      return 1;
    }
    // A compiled getter (natives have no source) checks the stack
    // itself; natives and a class constructor (which throws) go the
    // long way.
    if (js_is_function(g)) {
      const jsos_fn_desc *d = jsos_fn_desc_of(g);
      if (d->source && !(d->flags & JSOS_FN_CLASS)) {
        *v = d->call(g, o, 0, 0);
        return 1;
      }
    }
    *v = jsos_call(g, o, 0, 0);
    return 1;
  }
  if (slots(p)[OBJ_PROTO] == JS_NULL) {
    *v = JS_UNDEFINED;
    return 1;
  }
  return 0;
}

// A second chance for a cache that missed, as V8's megamorphic stub cache
// is: what caches were filled with, by the receiver's shape and prototype
// (a shape doesn't say which: instances of two classes that add the same
// properties share one) and the key. A site that sees receivers of a few
// kinds (`node.eval()` over a tree of classes) misses its cache of one each
// time the kind changes, and get_ic_fill's lookups along the chain are
// what that cost. Each collection empties it (jsos_shape_lookups_clear),
// as it does `lookups`, so what it holds lives no longer for it.
#define STUBS 512
typedef struct {
  jsval shape, proto, key;
  jsval ic[6];
} stub;
static JSOS_AGENT stub stubs[STUBS];
static void stubs_clear(void) { __builtin_memset(stubs, 0, sizeof stubs); }

static inline stub *stub_for(jsval shape, jsval proto, jsval key) {
  uint64_t h = (shape >> 4) ^ ((proto >> 4) * 0xC2B2AE3D27D4EB4Full) ^ ((key >> 4) * 0x9E3779B97F4A7C15ull);
  return &stubs[(h ^ (h >> 32)) & (STUBS - 1)];
}

jsval jsos_get_ic(jsval o, jsval key, jsval *ic) {
  jsval v;
  if (cached_get(o, ic, &v)) return v;
  if (js_is_object(o)) {
    stub *s = stub_for(slots(o)[OBJ_SHAPE], slots(o)[OBJ_PROTO], key);
    if (s->shape == slots(o)[OBJ_SHAPE] && s->proto == slots(o)[OBJ_PROTO] && s->key == key) {
      // Read by the entry, which isn't copied to the site: a site that
      // sees several kinds in turn would miss again at once. One whose
      // objects changed kind for good is filled again after the next
      // collection, which empties this table.
      if (cached_get(o, s->ic, &v)) return v;
    }
  }
  v = get_ic_fill(o, key, ic);
  // (A getter may have run, and changed o's shape: what the cache was
  // filled for is what's kept.)
  if (js_is_object(o)) {
    jsval shape = slots(o)[OBJ_SHAPE];
    if (ic[JSOS_IC_SHAPE] == shape || ic[JSOS_IC_PSHAPE] == shape) {
      jsval proto = slots(o)[OBJ_PROTO];
      stub *s = stub_for(shape, proto, key);
      s->shape = shape;
      s->proto = proto;
      s->key = key;
      __builtin_memcpy(s->ic, ic, sizeof s->ic);
    }
  }
  return v;
}

// jsos_callee_code(f), remembered in a method call's cache (compiled.h,
// jsosf_callee_ic). The cache keeps f alive, so no other function has its
// address while it's there.
jsos_code jsos_callee_fill(jsval f, jsval *ic, const char *what) {
  jsos_code code = jsos_callee_code(f, what);
  // Filled once, as V8's call caches go from one callee to megamorphic:
  // a site that calls functions of several kinds in turn (`node.eval()`
  // over a tree of classes) would miss again at once, and rewriting it
  // costs more than missing (measured: rewriting even one miss in 16
  // loses all of it). One whose callee changed for good keeps calling
  // through here.
  if (ic[JSOS_IC_FN] != JS_HOLE) return code;
  ic[JSOS_IC_FN] = f;
  ic[JSOS_IC_CODE] = (jsval)(uintptr_t)code;
  jsos_gc_cache_written(ic + JSOS_IC_FN, 2 * sizeof(jsval));
  return code;
}

// Where an assignment cache keeps an addition (its first two words are
// JSOS_IC_SHAPE and JSOS_IC_SLOT, as for reads).
enum {
  IC_ADD_FROM = 2,  // receivers of this shape get the property added...
  IC_ADD_TO,        // ...making this their shape...
  IC_ADD_PROTO,     // ...when their prototype is this...
  IC_ADD_EPOCH,     // ...and protos_epoch is still this
};

// o.key = v (key a string literal) when compiled code's JSOS_IC_SHAPE check
// missed: an addition it remembered, or the runtime, remembering own
// writable data properties and additions.
void jsos_set_ic(jsval o, jsval key, jsval v, jsval *ic) {
  if (!js_is_object(o)) {
    jsos_set(o, key, v);
    return;
  }
  jsval before = slots(o)[OBJ_SHAPE];
  if (before == ic[IC_ADD_FROM] && slots(o)[OBJ_PROTO] == ic[IC_ADD_PROTO] && ic[IC_ADD_EPOCH] == protos_epoch &&
      extensible(o)) {
    add_cached(o, before, ic[IC_ADD_TO], v);
    return;
  }
  uint64_t epoch = protos_epoch;
  jsos_set(o, key, v);
  if (virtual_key(o, key) || !shaped(o)) return;
  jsval after = slots(o)[OBJ_SHAPE];
  if (after != before && js_is_cell(before) && sh(after)[SH_PARENT] == before && epoch == protos_epoch) {
    ic[IC_ADD_FROM] = before;
    ic[IC_ADD_TO] = after;
    ic[IC_ADD_PROTO] = slots(o)[OBJ_PROTO];
    ic[IC_ADD_EPOCH] = epoch;
    ic_written(ic);
    return;
  }
  int64_t i = data_slot(o, stored_key(key));
  if (i >= 0 && (prop_attrs(o, (uint64_t)i) & JSOS_ATTR_WRITABLE)) {
    ic[JSOS_IC_SHAPE] = slots(o)[OBJ_SHAPE];
    ic[JSOS_IC_SLOT] = shaped_index(o, (uint64_t)i);
    ic_written(ic);
  }
}

// jsos_define(o, key, v, attrs) at one place in compiled code (object
// literals, class fields and methods; key a string literal): ic[0] -> ic[1]
// is the shape transition it made last.
void jsos_define_ic(jsval o, jsval key, jsval v, uint64_t attrs, jsval *ic) {
  jsval before = slots(o)[OBJ_SHAPE];
  if (before == ic[0] && extensible(o)) {
    add_cached(o, before, ic[1], v);
    return;
  }
  jsos_define(o, key, v, attrs);
  jsval after = slots(o)[OBJ_SHAPE];
  if (js_is_cell(before) && js_is_cell(after) && after != before && sh(after)[SH_PARENT] == before) {
    ic[0] = before;
    ic[1] = after;
    ic_written(ic);
  }
}

// An object literal of `n` plain properties from jsosc's tables: the keys
// (static strings), their values, and a transition cache for each. The
// first cache's third word (which a definition's cache doesn't use) is the
// shape the literal ends with, once one was made: then the object is made
// with it at once and the values copied in, as its keys always give it
// (from plain objects' root, in order, writable, enumerable and
// configurable; shapes never change).
jsval jsos_object_literal(jsos_cell *const *keys, const jsval *vals, uint64_t n, jsval *ics) {
  // Room for all of them at once, rather than growing to it.
  jsval o = jsos_object_create_sized(jsos_proto_object, n);
  jsval *made = ics + 2;
  if (js_is_cell(*made)) {
    slots(o)[OBJ_SHAPE] = *made;  // o is new, and so is its props cell: no barriers
    __builtin_memcpy(props(o) + OBJ_SLOTS, vals, n * sizeof(jsval));
    return o;
  }
  for (uint64_t i = 0; i < n; i++) jsos_define_ic(o, js_from_cell(keys[i]), vals[i], JSOS_ATTR_DEFAULT, ics + 6 * i);
  // Not when a key repeats (fewer properties than keys) or it's a dictionary.
  if (shaped(o) && prop_count(o) == n) {
    *made = slots(o)[OBJ_SHAPE];
    ic_written(ics);
  }
  return o;
}

// o[k] with a key that isn't an index of an array or typed array (compiled.h).
jsval jsos_get_keyed(jsval o, jsval k) {
  jsval v;
  if (js_is_object(o) && js_is_string(k)) {
    jsval sk = stored_key(k);
    // A string key names what `o.name` would: read by the stub cache, as
    // that is (filling it, through a cache of its own), unless it may be
    // an index or a number, which caches aren't for (a typed array's
    // "Infinity" too).
    uint32_t c0 = sk && jsos_string_length(sk) ? jsos_string_at(sk, 0) : '0';
    if (!(c0 >= '0' && c0 <= '9') && c0 != '-' && class_of(o) != JSOS_CLASS_TYPEDARRAY) {
      jsval ic[6] = {0};
      return jsos_get_ic(o, sk, ic);
    }
    if (quick_get(o, sk, k, 1, &v)) return v;
  }
  return jsos_get(o, k);
}

// o[k] = v, likewise: own writable data properties of plain shaped objects in place.
void jsos_set_keyed(jsval o, jsval k, jsval v) {
  if (js_is_object(o) && js_is_string(k) && class_of(o) == JSOS_CLASS_OBJECT && shaped(o)) {
    int64_t i = find_key(o, stored_key(k));
    if (i >= 0) {
      uint64_t a = prop_attrs(o, (uint64_t)i);
      if ((a & JSOS_ATTR_WRITABLE) && !(a & ATTR_ACCESSOR)) {
        cell_set(slots(o)[OBJ_PROPS], (uint32_t)shaped_index(o, (uint64_t)i), v);
        return;
      }
    }
  }
  jsos_set(o, k, v);
}

int jsos_has_own(jsval o, jsval key) {
  if (!js_is_object(o)) return 0;
  pkey k = make_key(key);
  namespace_check(o, &k);
  return get_own(o, &k).kind != NONE;
}

int jsos_has_property(jsval o, jsval key) {
  pkey k = make_key(key);
  for (jsval p = o; js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    // (A namespace object has a binding there's no value in yet.)
    if (class_of(p) == JSOS_CLASS_NAMESPACE) return find_key(p, key_stored(&k)) >= 0;
    if (get_own(p, &k).kind != NONE) return 1;
  }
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
  n = msg_append_string(n, error_subject(o));
  msg_buf[n] = 0;
  jsos_throw_message(msg_buf);
}

// [[Delete]]: 1, or 0 for what can't be deleted (a TypeError if `throws`:
// strict mode's `delete`; Reflect.deleteProperty returns false).
static int delete_property(jsval o, jsval key, int throws) {
  if (js_is_nullish(o)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  changing(o);
  pkey k = make_key(key);
  if (!js_is_object(o)) {
    // A string's indices and length can't be deleted; nothing else is there.
    if (js_is_string(o) && ((k.is_index && k.index < jsos_string_length(o)) || key_is(key, JSOS_STR(s_length)))) goto fail;
    return 1;
  }
  if (class_of(o) == JSOS_CLASS_NAMESPACE) {
    if (find_key(o, key_stored(&k)) >= 0) goto fail;
    return 1;
  }
  own_prop r = get_own(o, &k);
  if (r.kind == NONE) return 1;
  if (r.index < 0) {
    if (has_elems(o) && k.is_index) {
      if (integrity(o) & JSOS_CELL_SEALED_ELEMS) goto fail;
      jsos_cell_values(js_as_cell(slots(o)[OBJ_ELEMS]))[k.index] = JS_HOLE;
      return 1;
    }
    goto fail;  // length, or a function's name/length (TODO: those are configurable)
  }
  if (!(prop_attrs(o, (uint64_t)r.index) & JSOS_ATTR_CONFIGURABLE)) goto fail;
  remove_prop(o, (uint64_t)r.index);
  return 1;
fail:
  if (throws) delete_error(o, key);
  return 0;
}

jsval jsos_delete(jsval o, jsval key) {
  delete_property(o, key, 1);
  return JS_TRUE;
}

int jsos_delete_property(jsval o, jsval key) { return delete_property(o, key, 0); }

// OrdinarySet(o, key, v, receiver), for Reflect.set: 1, or 0 where an
// assignment would throw in strict mode (read-only, a getter without a
// setter, nowhere to add it).
int jsos_set_receiver(jsval o, jsval key, jsval v, jsval receiver) {
  pkey k = make_key(key);
  own_prop r = {NONE, 0, -1};
  jsval holder = JS_NULL;
  for (jsval p = o; js_is_object(p); p = slots(p)[OBJ_PROTO]) {
    if (class_of(p) == JSOS_CLASS_TYPEDARRAY && (k.is_index || js_is_number(key))) {
      // Integer-indexed: written where it is when it's the receiver's; an
      // index the array doesn't have is written nowhere.
      if (p == receiver) {
        jsos_set(p, key, v);
        return 1;
      }
      if (!k.is_index || k.index >= slots(p)[OBJ_LENGTH]) return 1;
      r = (own_prop){DATA, 0, -1};
      holder = p;
      break;
    }
    if (class_of(p) == JSOS_CLASS_NAMESPACE) return 0;
    r = get_own(p, &k);
    if (r.kind != NONE) {
      holder = p;
      break;
    }
  }
  if (r.kind == ACCESSOR) {
    jsval s = slots(r.value)[ACC_SET];
    if (js_is_nullish(s)) return 0;
    jsos_call(s, receiver, 1, &v);
    return 1;
  }
  if (r.kind == READ_ONLY || !js_is_object(receiver)) return 0;
  if (holder == receiver) {  // its own writable data property
    jsos_set(receiver, key, v);
    return 1;
  }
  if (class_of(receiver) == JSOS_CLASS_NAMESPACE) return 0;
  changing(receiver);
  own_prop own = get_own(receiver, &k);
  if (own.kind == ACCESSOR || own.kind == READ_ONLY) return 0;
  if (own.kind == NONE && !extensible(receiver)) return 0;
  if (own.index >= 0) {
    set_prop_value(receiver, (uint64_t)own.index, v);
    return 1;
  }
  if (own.kind != NONE || has_elems(receiver) || class_of(receiver) == JSOS_CLASS_TYPEDARRAY) {
    // Elements and virtual properties: as an assignment writes them.
    jsos_set(receiver, key, v);
    return 1;
  }
  add_prop(receiver, key_str(&k), v, JSOS_ATTR_DEFAULT);
  return 1;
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
    if (has_prototype(jsos_fn_desc_of(v)) && find_prop(v, JSOS_STR(s_prototype)) < 0)
      elem_put(out, n++, JSOS_STR(s_prototype));
  }
  // Strings, then symbols.
  for (int symbols = 0; symbols < 2; symbols++) {
    if (!(which & (symbols ? JSOS_KEYS_SYMBOLS : JSOS_KEYS_STRINGS))) continue;
    for (uint64_t i = 0; i < prop_count(v); i++) {
      if (!all && !(prop_attrs(v, i) & JSOS_ATTR_ENUMERABLE)) continue;
      jsval key = prop_key(v, i);
      if (js_is_symbol(key) != symbols) continue;
      if (symbols && (js_as_cell(key)->flags & JSOS_CELL_PRIVATE)) continue;
      // (Whether it's enumerable is asked of its descriptor, value and all.)
      if (!all && class_of(v) == JSOS_CLASS_NAMESPACE) prop_value(v, i);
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
  if (r.index >= 0) return prop_attrs(o, (uint64_t)r.index);
  // Elements and virtual properties: as sealed or frozen as the object.
  uint64_t lose = (integrity(o) & JSOS_CELL_SEALED_ELEMS ? JSOS_ATTR_CONFIGURABLE : 0) |
                  (integrity(o) & JSOS_CELL_FROZEN_ELEMS ? JSOS_ATTR_WRITABLE : 0);
  if (class_of(o) == JSOS_CLASS_TYPEDARRAY && k->is_index) return JSOS_ATTR_DEFAULT;
  if (has_elems(o) && k->is_index) return JSOS_ATTR_DEFAULT & ~lose;
  if (has_elems(o)) return JSOS_ATTR_WRITABLE & ~lose;  // length
  if (key_is(key_str(k), JSOS_STR(s_prototype))) return JSOS_ATTR_WRITABLE;
  return JSOS_ATTR_CONFIGURABLE & ~lose;  // a function's name and length
}

jsval jsos_own_property_descriptor(jsval o, jsval key) {
  if (js_is_nullish(o)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  if (!js_is_object(o)) return JS_UNDEFINED;  // TODO: wrapper objects for primitives
  pkey k = make_key(property_key(key));
  namespace_check(o, &k);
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

// SameValue: like ===, but NaN is itself and +0 isn't -0.
static int same_value(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) {
    double x = js_as_double(a), y = js_as_double(b);
    if (x != x) return y != y;
    return a == b;  // the same bits: tells -0 from +0
  }
  return jsos_strict_eq(a, b) == JS_TRUE;
}

// ToPropertyDescriptor, then ValidateAndApplyPropertyDescriptor (for
// ordinary objects; elements and virtual properties only as plain data):
// 1, or 0 where the definition is refused (a TypeError if `throws`:
// Object.defineProperty; Reflect.defineProperty returns false).
static int define_from_descriptor(jsval o, jsval key, jsval desc, int throws) {
  changing(o);
  key = property_key(key);
  if (!js_is_object(desc)) jsos_throw_with("TypeError: Property description must be an object: ", desc, "");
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
  int ns = class_of(o) == JSOS_CLASS_NAMESPACE;
  if (r.kind == NONE && !extensible(o)) {
    if (throws && ns) redefine_error(key);
    if (throws) not_extensible_error("define", key);
    return 0;
  }
  uint64_t old = r.kind == NONE ? 0 : own_attrs(o, &k, r);
  if (r.kind != NONE && r.index < 0) {
    // Elements, array length, functions' virtual properties: only what an
    // assignment could do as well.
    uint64_t want = (has_enum ? (jsos_truthy(enumerable) ? JSOS_ATTR_ENUMERABLE : 0) : old & JSOS_ATTR_ENUMERABLE) |
                    (has_conf ? (jsos_truthy(configurable) ? JSOS_ATTR_CONFIGURABLE : 0) : old & JSOS_ATTR_CONFIGURABLE) |
                    (has_writable ? (jsos_truthy(writable) ? JSOS_ATTR_WRITABLE : 0) : old & JSOS_ATTR_WRITABLE);
    if (accessor || want != old) jsos_trap("Object.defineProperty changing an element or a built-in property is not supported yet");
    if (has_value) jsos_set(o, key, value);
    return 1;
  }
  if (r.kind == NONE && has_elems(o) && k.is_index) {
    int defaults = !accessor && has_enum && jsos_truthy(enumerable) && has_conf && jsos_truthy(configurable) &&
                   has_writable && jsos_truthy(writable);
    if (!defaults) jsos_trap("Object.defineProperty of an element with non-default attributes is not supported yet");
    jsos_set(o, key, has_value ? value : JS_UNDEFINED);
    return 1;
  }
  if (r.kind != NONE && !(old & JSOS_ATTR_CONFIGURABLE)) {
    // Nothing may change but a writable data property's value and (to
    // false) its writability; saying again what is there is allowed.
    int ok = !(has_conf && jsos_truthy(configurable)) &&
             !(has_enum && !jsos_truthy(enumerable) != !(old & JSOS_ATTR_ENUMERABLE));
    if (r.kind == ACCESSOR)
      ok = ok && !has_value && !has_writable && !(has_get && get != slots(r.value)[ACC_GET]) &&
           !(has_set && set != slots(r.value)[ACC_SET]);
    else if (accessor)
      ok = 0;
    else if (ns)  // nothing at all may change
      ok = ok && !(has_writable && jsos_truthy(writable) != (r.kind == DATA)) && !(has_value && !same_value(value, r.value));
    else if (r.kind == READ_ONLY)
      ok = ok && !(has_writable && jsos_truthy(writable)) && !(has_value && !same_value(value, r.value));
    if (!ok) {
      if (throws) redefine_error(key);
      return 0;
    }
    if (ns) return 1;
  }
  uint64_t attrs = 0;
  if (has_enum ? jsos_truthy(enumerable) : (old & JSOS_ATTR_ENUMERABLE) != 0) attrs |= JSOS_ATTR_ENUMERABLE;
  if (has_conf ? jsos_truthy(configurable) : (old & JSOS_ATTR_CONFIGURABLE) != 0) attrs |= JSOS_ATTR_CONFIGURABLE;
  if (accessor || (r.kind == ACCESSOR && !has_value && !has_writable)) {
    jsval acc = r.kind == ACCESSOR ? r.value : JS_UNDEFINED;
    if (!is_accessor(acc)) {
      acc = jsos_new_object(JSOS_CLASS_ACCESSOR, ACC_SLOTS, JS_NULL);
      slots(acc)[ACC_GET] = JS_UNDEFINED;
      slots(acc)[ACC_SET] = JS_UNDEFINED;
    }
    if (has_get) slot_set(acc, ACC_GET, get);
    if (has_set) slot_set(acc, ACC_SET, set);
    jsos_define(o, key, acc, attrs);
    return 1;
  }
  int was_data = r.kind == DATA || r.kind == READ_ONLY;
  if (has_writable ? jsos_truthy(writable) : (was_data && (old & JSOS_ATTR_WRITABLE))) attrs |= JSOS_ATTR_WRITABLE;
  jsval v = has_value ? value : was_data ? r.value : JS_UNDEFINED;
  jsos_define(o, key, v, attrs);
  return 1;
}

void jsos_define_from_descriptor(jsval o, jsval key, jsval desc) {
  if (!js_is_object(o)) jsos_throw_message("TypeError: Object.defineProperty called on non-object");
  define_from_descriptor(o, key, desc, 1);
}

int jsos_define_property(jsval o, jsval key, jsval desc) { return define_from_descriptor(o, key, desc, 0); }

// ---------------------------------------------------------------- integrity levels

// Objects that aren't extensible get no new properties or elements
// (add_prop, jsos_set, and the additions caches check). Sealing and freezing
// give the named properties a sealed or frozen shape (shape_with_integrity;
// a dictionary's attributes change in place) and set flags that elements
// and virtual properties (an array's length, a function's name and length)
// take their attributes from (own_attrs, get_own). Compiled code's element
// stores leave arrays that aren't extensible to jsos_set_keyed.

void jsos_prevent_extensions(jsval o) {
  // A function's `prototype` is made on first use: make it now, while it can be.
  if (class_of(o) == JSOS_CLASS_FUNCTION && has_prototype(jsos_fn_desc_of(o)) && find_prop(o, JSOS_STR(s_prototype)) < 0)
    function_prototype(o);
  js_as_cell(o)->flags |= JSOS_CELL_NOT_EXTENSIBLE;
}

int jsos_is_extensible(jsval o) { return extensible(o); }

void jsos_set_integrity(jsval o, int freeze) {
  if (class_of(o) == JSOS_CLASS_TYPEDARRAY && slots(o)[OBJ_LENGTH])
    jsos_throw_message(freeze ? "TypeError: Cannot freeze array buffer views with elements"
                              : "TypeError: Cannot seal array buffer views with elements");
  // A namespace object's exports are writable, and can't be made otherwise.
  if (freeze && class_of(o) == JSOS_CLASS_NAMESPACE && prop_count(o) > 1)
    redefine_error(jsos_array_at_raw(jsos_own_property_keys(o, JSOS_KEYS_STRINGS), 0));
  changing(o);
  jsos_prevent_extensions(o);
  js_as_cell(o)->flags |= JSOS_CELL_SEALED_ELEMS | (freeze ? JSOS_CELL_FROZEN_ELEMS : 0);
  if (shaped(o)) {
    slot_set(o, OBJ_SHAPE, shape_with_integrity(slots(o)[OBJ_SHAPE], freeze ? LEVEL_FROZEN : LEVEL_SEALED));
  } else {
    jsval *e = props(o);
    for (uint64_t i = 0; i < prop_count(o); i++) {
      uint64_t attrs = e[PROP_WIDTH * i + 2] & ~(uint64_t)JSOS_ATTR_CONFIGURABLE;
      if (freeze && !(attrs & ATTR_ACCESSOR)) attrs &= ~(uint64_t)JSOS_ATTR_WRITABLE;
      e[PROP_WIDTH * i + 2] = attrs;
    }
  }
  // Read-only properties now, maybe on a prototype: cached additions may be wrong.
  if (freeze) jsos_protos_changed();
}

int jsos_test_integrity(jsval o, int frozen) {
  if (extensible(o)) return 0;
  jsval keys = jsos_own_property_keys(o, JSOS_KEYS_STRINGS | JSOS_KEYS_SYMBOLS);
  for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
    pkey k = make_key(jsos_array_at_raw(keys, i));
    namespace_check(o, &k);
    own_prop r = get_own(o, &k);
    if (r.kind == NONE) continue;
    uint64_t attrs = own_attrs(o, &k, r);
    if (attrs & JSOS_ATTR_CONFIGURABLE) return 0;
    if (frozen && r.kind == DATA && (attrs & JSOS_ATTR_WRITABLE)) return 0;
  }
  return 1;
}

// ---------------------------------------------------------------- private names
//
// A class's private names (`#x`) are symbols marked JSOS_CELL_PRIVATE, one
// per evaluation of the class, kept among an object's properties but never
// listed as its keys (jsos_own_property_keys). Only private fields are kept
// per object, and a brand (also a private name, the description the class's
// name) for a class with private methods or accessors, whose functions are
// the class's. Their lookups are own and ignore attributes: freezing an
// object or making it not extensible doesn't change them.

jsval jsos_private_name(jsval description) {
  jsval s = jsos_symbol_new(description);
  js_as_cell(s)->flags |= JSOS_CELL_PRIVATE;
  return s;
}

static int64_t private_find(jsval o, jsval name) { return js_is_object(o) ? find_key(o, name) : -1; }

static void private_add(jsval o, jsval name, jsval v) {
  uint16_t f = js_as_cell(o)->flags;
  js_as_cell(o)->flags = f & ~(uint16_t)JSOS_CELL_NOT_EXTENSIBLE;
  add_prop(o, name, v, JSOS_ATTR_WRITABLE);
  js_as_cell(o)->flags |= f & JSOS_CELL_NOT_EXTENSIBLE;
}

static jsval private_description(jsval name) { return jsos_cell_values(js_as_cell(name))[0]; }

jsval jsos_private_get(jsval o, jsval name) {
  if (js_is_nullish(o)) nullish_error("read", "reading", o, private_description(name));
  int64_t i = private_find(o, name);
  if (i < 0)
    jsos_throw_with("TypeError: Cannot read private member ", private_description(name),
                    " from an object whose class did not declare it");
  return prop_value(o, (uint64_t)i);
}

void jsos_private_set(jsval o, jsval name, jsval v) {
  if (js_is_nullish(o)) nullish_error("set", "setting", o, private_description(name));
  int64_t i = private_find(o, name);
  if (i < 0)
    jsos_throw_with("TypeError: Cannot write private member ", private_description(name),
                    " to an object whose class did not declare it");
  set_prop_value(o, (uint64_t)i, v);
}

// A field's initialisation (`this` is an object: a class's instance).
void jsos_private_define(jsval o, jsval name, jsval v) {
  if (private_find(o, name) >= 0)
    jsos_throw_with("TypeError: Cannot initialize ", private_description(name), " twice on the same object");
  private_add(o, name, v);
}

void jsos_private_brand_add(jsval o, jsval brand) {
  if (private_find(o, brand) >= 0)
    jsos_throw_with("TypeError: Cannot initialize private methods of class ", private_description(brand),
                    " twice on the same object");
  private_add(o, brand, JS_TRUE);
}

// Before a private method or accessor of an instance is used: V8 names the
// class where it would name the member.
void jsos_private_brand_check(jsval o, jsval brand) {
  if (js_is_nullish(o)) nullish_error("read", "reading", o, private_description(brand));
  if (private_find(o, brand) < 0)
    jsos_throw_with("TypeError: Receiver must be an instance of class ", private_description(brand), "");
}

// A static private method or accessor: only the class itself has it.
void jsos_private_static_check(jsval o, jsval cls, jsval class_name) {
  if (o != cls) jsos_throw_with("TypeError: Receiver must be class ", class_name, "");
}

// `#x in o`: `name` a field's private name or a brand, or for a static
// method the class (compared with o); `what` names it in the TypeError.
jsval jsos_private_in(jsval name, jsval o, jsval what) {
  if (!js_is_object(o)) {
    size_t n = msg_append(0, "TypeError: Cannot use 'in' operator to search for '");
    n = msg_append_string(n, what);
    n = msg_append(n, "' in ");
    n = msg_append_string(n, jsos_describe(o));
    msg_buf[n] = 0;
    jsos_throw_message(msg_buf);
  }
  if (js_is_object(name)) return o == name ? JS_TRUE : JS_FALSE;
  return private_find(o, name) >= 0 ? JS_TRUE : JS_FALSE;
}

// TODO: walk the prototype chain, and skip keys deleted during the loop.
jsval jsos_for_in_keys(jsval v) { return jsos_own_keys(v); }

void jsos_object_literal_proto(jsval o, jsval proto) {
  if (js_is_object(proto) || proto == JS_NULL) slot_set(o, OBJ_PROTO, proto);
  jsos_protos_changed();
}

void jsos_object_spread(jsval target, jsval src) {
  if (js_is_nullish(src)) return;
  if (js_is_object(src) && class_of(src) == JSOS_CLASS_NAMESPACE) {
    for (uint64_t i = 0; i < prop_count(src); i++) {
      pkey k = make_key(prop_key(src, i));
      namespace_check(src, &k);
    }
  }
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

jsval jsos_array_rest_from(jsval a, uint64_t start) {
  uint64_t len = slots(a)[OBJ_LENGTH];
  jsval out = jsos_array_new(start < len ? len - start : 0);
  for (uint64_t i = start; i < len; i++) jsos_array_init(out, i - start, jsos_get(a, js_from_double((double)i)));
  return out;
}
