// Map. Freestanding.
//
// A Map object has, after the ordinary slots:
//   MAP_ENTRIES  VALUES cell [k0, v0, k1, v1, ...] in insertion order; a
//                deleted entry's key is JS_HOLE
//   MAP_INDEX    BYTES cell: open-addressing table of uint32 (entry + 1, 0 empty)
//   MAP_USED     raw: entries used, deleted ones included
//   MAP_SIZE     raw: live entries
//   MAP_ITERS    raw: forEach loops running (entries aren't compacted meanwhile)
// Keys are compared with SameValueZero.
#include "builtins.h"

enum { MAP_ENTRIES = OBJ_SLOTS, MAP_INDEX, MAP_USED, MAP_SIZE, MAP_ITERS, MAP_SLOTS };

static inline jsval *slots(jsval m) { return jsos_slots(m); }
static inline jsval *entries(jsval m) { return jsos_cell_values(js_as_cell(slots(m)[MAP_ENTRIES])); }
static inline uint32_t entry_cap(jsval m) { return js_as_cell(slots(m)[MAP_ENTRIES])->count / 2; }
static inline uint32_t *table(jsval m) { return (uint32_t *)jsos_cell_bytes(js_as_cell(slots(m)[MAP_INDEX])); }
static inline uint32_t table_cap(jsval m) { return js_as_cell(slots(m)[MAP_INDEX])->count / 4; }

// -0 and +0 are the same key, so normalise before hashing.
static jsval normalize(jsval k) {
  if (js_is_number(k) && js_as_double(k) == 0) return js_from_double(0.0);
  return k;
}

static uint64_t hash(jsval k) {
  uint64_t h;
  if (js_is_string(k)) {
    h = 0xcbf29ce484222325ull;
    for (uint32_t i = 0; i < jsos_string_length(k); i++) h = (h ^ jsos_string_at(k, i)) * 0x100000001b3ull;
  } else {
    h = k;  // numbers are canonical (one NaN), everything else by identity
  }
  h ^= h >> 33;
  h *= 0xff51afd7ed558ccdull;
  h ^= h >> 33;
  return h;
}

static int same(jsval a, jsval b) {
  if (a == b) return 1;
  if (js_is_string(a) && js_is_string(b)) return jsos_string_eq(a, b);
  return 0;  // numbers were normalised, so equal numbers have equal bits
}

static void alloc_storage(jsval m, uint32_t cap) {
  slots(m)[MAP_ENTRIES] = js_from_cell(jsos_gc_alloc(JSOS_CELL_VALUES, cap * 2));
  slots(m)[MAP_INDEX] = js_from_cell(jsos_gc_alloc(JSOS_CELL_BYTES, cap * 2 * 4));
  __builtin_memset(table(m), 0, (size_t)cap * 2 * 4);
  slots(m)[MAP_USED] = 0;
  slots(m)[MAP_SIZE] = 0;
}

static jsval map_new(void) {
  jsval m = jsos_new_object(JSOS_CLASS_MAP, MAP_SLOTS, jsos_proto_map);
  slots(m)[MAP_ITERS] = 0;
  alloc_storage(m, 4);
  return m;
}

// Index of the entry for key k, or -1.
static int64_t find(jsval m, jsval k) {
  uint32_t mask = table_cap(m) - 1;
  for (uint64_t i = hash(k) & mask;; i = (i + 1) & mask) {
    uint32_t e = table(m)[i];
    if (e == 0) return -1;
    if (same(entries(m)[2 * (e - 1)], k)) return e - 1;
  }
}

static void index_entry(jsval m, uint32_t e) {
  uint32_t mask = table_cap(m) - 1;
  uint64_t i = hash(entries(m)[2 * e]) & mask;
  while (table(m)[i]) i = (i + 1) & mask;
  table(m)[i] = e + 1;
}

// Make room for one more entry: compact away deleted entries, growing if
// that isn't enough. While forEach runs, only grow (indices must stay put).
static void make_room(jsval m) {
  uint64_t used = slots(m)[MAP_USED], size = slots(m)[MAP_SIZE];
  if (used < entry_cap(m)) return;
  int compact = slots(m)[MAP_ITERS] == 0;
  uint32_t cap = entry_cap(m);
  uint32_t new_cap = compact && size < cap / 2 ? cap : cap * 2;
  if (new_cap > (1u << 26)) jsos_trap("RangeError: Map maximum size exceeded");
  jsval old = slots(m)[MAP_ENTRIES];
  alloc_storage(m, new_cap);
  uint32_t n = 0;
  for (uint64_t i = 0; i < used; i++) {
    jsval k = jsos_cell_values(js_as_cell(old))[2 * i];
    if (k == JS_HOLE && compact) continue;
    entries(m)[2 * n] = k;
    entries(m)[2 * n + 1] = jsos_cell_values(js_as_cell(old))[2 * i + 1];
    if (k != JS_HOLE) index_entry(m, n);
    n++;
  }
  slots(m)[MAP_USED] = n;
  slots(m)[MAP_SIZE] = size;
}

static jsval this_map(jsval self, const char *method) {
  if (!js_is_object(self) || jsos_class(self) != JSOS_CLASS_MAP) {
    static char buf[160];
    size_t n = 0;
    const char *parts[] = {"TypeError: Method Map.prototype.", method, " called on incompatible receiver"};
    for (int p = 0; p < 3; p++)
      for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
    buf[n] = 0;
    jsos_trap(buf);
  }
  return self;
}

static void map_put(jsval m, jsval k, jsval v) {
  k = normalize(k);
  int64_t e = find(m, k);
  if (e >= 0) {
    entries(m)[2 * e + 1] = v;
    return;
  }
  make_room(m);
  uint32_t n = (uint32_t)slots(m)[MAP_USED];
  entries(m)[2 * n] = k;
  entries(m)[2 * n + 1] = v;
  index_entry(m, n);
  slots(m)[MAP_USED] = n + 1;
  slots(m)[MAP_SIZE]++;
}

NATIVE(map_get, "get", 1) {
  jsval m = this_map(self, "get");
  int64_t e = find(m, normalize(ARG(0)));
  return e < 0 ? JS_UNDEFINED : entries(m)[2 * e + 1];
}

NATIVE(map_set, "set", 2) {
  map_put(this_map(self, "set"), ARG(0), ARG(1));
  return self;
}

NATIVE(map_has, "has", 1) { return js_bool(find(this_map(self, "has"), normalize(ARG(0))) >= 0); }

NATIVE(map_delete, "delete", 1) {
  jsval m = this_map(self, "delete");
  jsval k = normalize(ARG(0));
  uint32_t mask = table_cap(m) - 1;
  for (uint64_t i = hash(k) & mask;; i = (i + 1) & mask) {
    uint32_t e = table(m)[i];
    if (e == 0) return JS_FALSE;
    if (!same(entries(m)[2 * (e - 1)], k)) continue;
    // Mark the entry deleted; the table slot keeps pointing at it (a
    // tombstone that matches nothing) so later probes still get past it.
    entries(m)[2 * (e - 1)] = JS_HOLE;
    entries(m)[2 * (e - 1) + 1] = JS_UNDEFINED;
    slots(m)[MAP_SIZE]--;
    return JS_TRUE;
  }
}

NATIVE(map_clear, "clear", 0) {
  jsval m = this_map(self, "clear");
  if (slots(m)[MAP_ITERS]) {
    // Keep entry positions for running loops: just delete everything.
    for (uint64_t i = 0; i < slots(m)[MAP_USED]; i++) {
      entries(m)[2 * i] = JS_HOLE;
      entries(m)[2 * i + 1] = JS_UNDEFINED;
    }
    slots(m)[MAP_SIZE] = 0;
    return JS_UNDEFINED;
  }
  alloc_storage(m, 4);
  return JS_UNDEFINED;
}

NATIVE(map_size, "get size", 0) { return jsos_num((double)slots(this_map(self, "size"))[MAP_SIZE]); }

NATIVE(map_for_each, "forEach", 1) {
  jsval m = this_map(self, "forEach"), f = ARG(0);
  if (!js_is_function(f)) jsos_trap_with("TypeError: ", f, " is not a function");
  slots(m)[MAP_ITERS]++;
  // Entries added during the loop are visited; deleted ones are not.
  for (uint64_t i = 0; i < slots(m)[MAP_USED]; i++) {
    jsval k = entries(m)[2 * i];
    if (k == JS_HOLE) continue;
    jsval args[3] = {entries(m)[2 * i + 1], k, m};
    jsos_call(f, ARG(1), 3, args);
  }
  slots(m)[MAP_ITERS]--;
  return JS_UNDEFINED;
}

NATIVE_CTOR(map_call, "Map", 0, map_construct) { jsos_trap("TypeError: Constructor Map requires 'new'"); }

JSOS_STATIC_STRING(s_size, "size");

static jsval map_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  jsval m = map_new();
  jsval init = ARG(0);
  if (js_is_nullish(init)) return m;
  // TODO: the iterator protocol. Arrays are read element by element, which
  // is what their default iterator does.
  if (!js_is_object(init) || jsos_class(init) != JSOS_CLASS_ARRAY)
    jsos_trap("new Map(iterable) is only supported for arrays yet");
  uint64_t len = jsos_length_of(init);
  for (uint64_t i = 0; i < len; i++) {
    jsval e = jsos_get(init, jsos_num((double)i));
    if (!js_is_object(e)) jsos_trap_with("TypeError: Iterator value ", e, " is not an entry object");
    map_put(m, jsos_get(e, jsos_num(0)), jsos_get(e, jsos_num(1)));
  }
  return m;
}


void jsos_map_init(void) {
  jsval mp = jsos_proto_map = jsos_object_new();
  jsos_method(mp, &map_get_desc);
  jsos_method(mp, &map_set_desc);
  jsos_method(mp, &map_has_desc);
  jsos_method(mp, &map_delete_desc);
  jsos_method(mp, &map_clear_desc);
  jsos_method(mp, &map_for_each_desc);
  jsos_define_getter(mp, JSOS_STR(s_size), jsos_closure_new(&map_size_desc, JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE);
  extern jsval jsos_global_Map;
  jsos_global_Map = jsos_make_constructor(&map_call_desc, mp);
}
