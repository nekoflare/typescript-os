// Map and Set. Freestanding.
//
// A Map object has, after the ordinary slots (a Set is the same, with each
// entry's value equal to its key):
//   MAP_ENTRIES  VALUES cell [k0, v0, k1, v1, ...] in insertion order; a
//                deleted entry's key is JS_HOLE
//   MAP_INDEX    BYTES cell: open-addressing table of uint32 (entry + 1, 0 empty)
//   MAP_USED     raw: entries used, deleted ones included
//   MAP_SIZE     raw: live entries
//   MAP_ITERS    raw: forEach loops running (entries aren't compacted meanwhile)
// Keys are compared with SameValueZero.
#include "bigint.h"
#include "builtins.h"

enum { MAP_ENTRIES = OBJ_SLOTS, MAP_INDEX, MAP_USED, MAP_SIZE, MAP_ITERS, MAP_SLOTS };

static inline jsval *slots(jsval m) { return jsos_slots(m); }
static inline jsval *entries(jsval m) { return jsos_cell_values(js_as_cell(slots(m)[MAP_ENTRIES])); }
static inline uint32_t entry_cap(jsval m) { return js_as_cell(slots(m)[MAP_ENTRIES])->count / 2; }
static inline uint32_t *table(jsval m) { return (uint32_t *)jsos_cell_bytes(js_as_cell(slots(m)[MAP_INDEX])); }
static inline uint32_t table_cap(jsval m) { return js_as_cell(slots(m)[MAP_INDEX])->count / 4; }
// The write barrier (gc.h) for what was stored into m's entries.
static inline void entries_stored(jsval m) { jsos_gc_barrier(js_as_cell(slots(m)[MAP_ENTRIES])); }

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
  } else if (js_is_bigint(k)) {
    h = jsos_bigint_hash(k);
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
  if (js_is_bigint(a) && js_is_bigint(b)) return jsos_bigint_eq(a, b);
  return 0;  // numbers were normalised, so equal numbers have equal bits
}

static void alloc_storage(jsval m, uint32_t cap) {
  jsos_slot_set(m, MAP_ENTRIES, js_from_cell(jsos_gc_alloc(JSOS_CELL_VALUES, cap * 2)));
  jsos_slot_set(m, MAP_INDEX, js_from_cell(jsos_gc_alloc(JSOS_CELL_BYTES, cap * 2 * 4)));
  __builtin_memset(table(m), 0, (size_t)cap * 2 * 4);
  slots(m)[MAP_USED] = 0;
  slots(m)[MAP_SIZE] = 0;
}

static JSOS_AGENT jsval jsos_proto_set, proto_weakmap, proto_weakset;

static jsval map_new(uint64_t cls) {
  jsval proto = cls == JSOS_CLASS_SET       ? jsos_proto_set
                : cls == JSOS_CLASS_WEAKMAP ? proto_weakmap
                : cls == JSOS_CLASS_WEAKSET ? proto_weakset
                                            : jsos_proto_map;
  jsval m = jsos_new_object(cls, MAP_SLOTS, proto);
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
  if (new_cap > (1u << 26)) jsos_throw_message("RangeError: Map maximum size exceeded");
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
  entries_stored(m);  // the index's allocation may have made them old
  slots(m)[MAP_USED] = n;
  slots(m)[MAP_SIZE] = size;
}

static jsval this_coll(jsval self, uint64_t cls, const char *method) {
  if (!js_is_object(self) || jsos_class(self) != cls) {
    static JSOS_AGENT char buf[160];
    size_t n = 0;
    const char *prefix = cls == JSOS_CLASS_SET       ? "TypeError: Method Set.prototype."
                         : cls == JSOS_CLASS_WEAKMAP ? "TypeError: Method WeakMap.prototype."
                         : cls == JSOS_CLASS_WEAKSET ? "TypeError: Method WeakSet.prototype."
                                                     : "TypeError: Method Map.prototype.";
    const char *parts[] = {prefix, method, " called on incompatible receiver "};
    for (int p = 0; p < 3; p++)
      for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
    buf[n] = 0;
    jsos_throw_with(buf, self, "");
  }
  return self;
}
static jsval this_map(jsval self, const char *method) { return this_coll(self, JSOS_CLASS_MAP, method); }
static jsval this_set(jsval self, const char *method) { return this_coll(self, JSOS_CLASS_SET, method); }

static void map_put(jsval m, jsval k, jsval v) {
  k = normalize(k);
  int64_t e = find(m, k);
  if (e >= 0) {
    entries(m)[2 * e + 1] = v;
    entries_stored(m);
    return;
  }
  make_room(m);
  uint32_t n = (uint32_t)slots(m)[MAP_USED];
  entries(m)[2 * n] = k;
  entries(m)[2 * n + 1] = v;
  entries_stored(m);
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

static jsval coll_delete(jsval m, jsval k) {
  k = normalize(k);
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
NATIVE(map_delete, "delete", 1) { return coll_delete(this_map(self, "delete"), ARG(0)); }

static jsval coll_clear(jsval m) {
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
NATIVE(map_clear, "clear", 0) { return coll_clear(this_map(self, "clear")); }

NATIVE(map_size, "get size", 0) { return jsos_num((double)slots(this_map(self, "size"))[MAP_SIZE]); }

// forEach for both: f(value, key, collection).
static jsval coll_for_each(jsval m, jsval f, jsval this_arg) {
  if (!js_is_function(f)) jsos_throw_with("TypeError: ", f, " is not a function");
  // The callback may throw: then the loop is over too.
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    slots(m)[MAP_ITERS]--;
    jsos_throw(jsos_caught());
  }
  slots(m)[MAP_ITERS]++;
  // Entries added during the loop are visited; deleted ones are not.
  for (uint64_t i = 0; i < slots(m)[MAP_USED]; i++) {
    jsval k = entries(m)[2 * i];
    if (k == JS_HOLE) continue;
    jsval args[3] = {entries(m)[2 * i + 1], k, m};
    jsos_call(f, this_arg, 3, args);
  }
  JSOS_TRY_END(&h);
  slots(m)[MAP_ITERS]--;
  return JS_UNDEFINED;
}
NATIVE(map_for_each, "forEach", 1) { return coll_for_each(this_map(self, "forEach"), ARG(0), ARG(1)); }

NATIVE_CTOR(map_call, "Map", 0, map_construct) { jsos_throw_message("TypeError: Constructor Map requires 'new'"); }

JSOS_STATIC_STRING(s_size, "size");

static void coll_fill(jsval m, jsval iterable, int is_map);

static jsval map_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  jsval m = map_new(JSOS_CLASS_MAP);
  jsval init = ARG(0);
  if (js_is_nullish(init)) return m;
  coll_fill(m, init, 1);
  return m;
}

// ---------------------------------------------------------------- iterators

// A Map or Set iterator walks the entries by index. While one is running
// (counted in MAP_ITERS, like forEach), entries aren't compacted, so the
// indices stay put; an iterator abandoned before the end leaves the map
// uncompacted (it only grows) for good. TODO: let iterators follow compaction.
static JSOS_AGENT jsval proto_map_iterator, proto_set_iterator;

static jsval coll_iterator(jsval m, jsval proto, uint64_t kind) {
  slots(m)[MAP_ITERS]++;
  return jsos_iterator_new(proto, m, kind);
}

static jsval coll_iterator_next(jsval self, jsval proto, const char *name) {
  if (!js_is_object(self) || jsos_class(self) != JSOS_CLASS_ITERATOR || jsos_slots(self)[OBJ_PROTO] != proto) {
    static JSOS_AGENT char buf[128];
    size_t n = 0;
    const char *parts[] = {"TypeError: Method ", name, ".prototype.next called on incompatible receiver"};
    for (int p = 0; p < 3; p++)
      for (const char *c = parts[p]; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
    buf[n] = 0;
    jsos_throw_message(buf);
  }
  jsval m = jsos_slots(self)[IT_TARGET];
  if (m == JS_UNDEFINED) return jsos_iter_result(JS_UNDEFINED, 1);
  uint64_t i = jsos_slots(self)[IT_INDEX];
  while (i < slots(m)[MAP_USED] && entries(m)[2 * i] == JS_HOLE) i++;
  if (i >= slots(m)[MAP_USED]) {
    jsos_slots(self)[IT_TARGET] = JS_UNDEFINED;
    slots(m)[MAP_ITERS]--;
    return jsos_iter_result(JS_UNDEFINED, 1);
  }
  jsos_slots(self)[IT_INDEX] = i + 1;
  jsval k = entries(m)[2 * i], v = entries(m)[2 * i + 1];
  switch (jsos_slots(self)[IT_KIND]) {
  case JSOS_ITER_KEYS: return jsos_iter_result(k, 0);
  case JSOS_ITER_VALUES: return jsos_iter_result(v, 0);
  default: {
    jsval e = jsos_array_new(2);
    jsos_array_init(e, 0, k);
    jsos_array_init(e, 1, v);
    return jsos_iter_result(e, 0);
  }
  }
}

NATIVE(map_iterator_next, "next", 0) { return coll_iterator_next(self, proto_map_iterator, "Map Iterator"); }
NATIVE(set_iterator_next, "next", 0) { return coll_iterator_next(self, proto_set_iterator, "Set Iterator"); }
NATIVE(map_entries, "entries", 0) { return coll_iterator(this_map(self, "entries"), proto_map_iterator, JSOS_ITER_ENTRIES); }
NATIVE(map_keys, "keys", 0) { return coll_iterator(this_map(self, "keys"), proto_map_iterator, JSOS_ITER_KEYS); }
NATIVE(map_values, "values", 0) { return coll_iterator(this_map(self, "values"), proto_map_iterator, JSOS_ITER_VALUES); }
NATIVE(set_entries, "entries", 0) { return coll_iterator(this_set(self, "entries"), proto_set_iterator, JSOS_ITER_ENTRIES); }
NATIVE(set_values, "values", 0) { return coll_iterator(this_set(self, "values"), proto_set_iterator, JSOS_ITER_VALUES); }

// Fill a new Map or Set from an iterable.
static void coll_fill(jsval m, jsval iterable, int is_map) {
  jsval it = jsos_get_iterator(iterable, "");
  jsval next = jsos_iterator_next_method(it);
  for (;;) {
    jsval e = jsos_iterator_next(it, next);
    if (e == JS_HOLE) return;
    if (!is_map) {
      map_put(m, e, normalize(e));
      continue;
    }
    if (!js_is_object(e)) {
      jsos_iterator_close_quietly(it);
      jsos_throw_with("TypeError: Iterator value ", e, " is not an entry object");
    }
    map_put(m, jsos_get(e, jsos_num(0)), jsos_get(e, jsos_num(1)));
  }
}

// ---------------------------------------------------------------- Set

NATIVE(set_add, "add", 1) {
  map_put(this_set(self, "add"), ARG(0), normalize(ARG(0)));
  return self;
}
NATIVE(set_has, "has", 1) { return js_bool(find(this_set(self, "has"), normalize(ARG(0))) >= 0); }
NATIVE(set_delete, "delete", 1) { return coll_delete(this_set(self, "delete"), ARG(0)); }
NATIVE(set_clear, "clear", 0) { return coll_clear(this_set(self, "clear")); }
NATIVE(set_size, "get size", 0) { return jsos_num((double)slots(this_set(self, "size"))[MAP_SIZE]); }
NATIVE(set_for_each, "forEach", 1) { return coll_for_each(this_set(self, "forEach"), ARG(0), ARG(1)); }

NATIVE_CTOR(set_call, "Set", 0, set_construct) { jsos_throw_message("TypeError: Constructor Set requires 'new'"); }

static jsval set_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  jsval m = map_new(JSOS_CLASS_SET);
  jsval init = ARG(0);
  if (js_is_nullish(init)) return m;
  coll_fill(m, init, 0);
  return m;
}

// ---------------------------------------------------------------- WeakMap and WeakSet

// TODO: these hold their keys strongly (the GC has no ephemerons yet). As
// they can't be iterated, nothing but memory use tells.

// CanBeHeldWeakly: objects and symbols not from Symbol.for.
static int weak_key(jsval k) { return js_is_object(k) || (js_is_symbol(k) && jsos_symbol_registered(k) == JS_UNDEFINED); }

static jsval this_weak(jsval self, uint64_t cls, const char *method) { return this_coll(self, cls, method); }

NATIVE(weakmap_get, "get", 1) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKMAP, "get");
  int64_t e = weak_key(ARG(0)) ? find(m, ARG(0)) : -1;
  return e < 0 ? JS_UNDEFINED : entries(m)[2 * e + 1];
}
NATIVE(weakmap_set, "set", 2) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKMAP, "set");
  if (!weak_key(ARG(0))) jsos_throw_message("TypeError: Invalid value used as weak map key");
  map_put(m, ARG(0), ARG(1));
  return self;
}
NATIVE(weakmap_has, "has", 1) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKMAP, "has");
  return js_bool(weak_key(ARG(0)) && find(m, ARG(0)) >= 0);
}
NATIVE(weakmap_delete, "delete", 1) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKMAP, "delete");
  return weak_key(ARG(0)) ? coll_delete(m, ARG(0)) : JS_FALSE;
}
NATIVE(weakset_add, "add", 1) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKSET, "add");
  if (!weak_key(ARG(0))) jsos_throw_message("TypeError: Invalid value used in weak set");
  map_put(m, ARG(0), ARG(0));
  return self;
}
NATIVE(weakset_has, "has", 1) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKSET, "has");
  return js_bool(weak_key(ARG(0)) && find(m, ARG(0)) >= 0);
}
NATIVE(weakset_delete, "delete", 1) {
  jsval m = this_weak(self, JSOS_CLASS_WEAKSET, "delete");
  return weak_key(ARG(0)) ? coll_delete(m, ARG(0)) : JS_FALSE;
}

NATIVE_CTOR(weakmap_call, "WeakMap", 0, weakmap_construct) {
  jsos_throw_message("TypeError: Constructor WeakMap requires 'new'");
}
NATIVE_CTOR(weakset_call, "WeakSet", 0, weakset_construct) {
  jsos_throw_message("TypeError: Constructor WeakSet requires 'new'");
}

// Filled through the prototype's set/add, as the spec does.
static jsval weak_construct(uint64_t cls, jsval init, const char *adder) {
  jsval m = map_new(cls);
  if (js_is_nullish(init)) return m;
  jsval add = jsos_get(m, jsos_string_latin1((const uint8_t *)adder, 3));
  jsval it = jsos_get_iterator(init, "");
  jsval next = jsos_iterator_next_method(it);
  for (;;) {
    jsval e = jsos_iterator_next(it, next);
    if (e == JS_HOLE) return m;
    if (cls == JSOS_CLASS_WEAKSET) {
      jsos_call(add, m, 1, &e);
      continue;
    }
    if (!js_is_object(e)) jsos_throw_with("TypeError: Iterator value ", e, " is not an entry object");
    jsval args[2] = {jsos_get(e, jsos_num(0)), jsos_get(e, jsos_num(1))};
    jsos_call(add, m, 2, args);
  }
}
static jsval weakmap_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return weak_construct(JSOS_CLASS_WEAKMAP, ARG(0), "set");
}
static jsval weakset_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return weak_construct(JSOS_CLASS_WEAKSET, ARG(0), "add");
}

JSOS_AGENT jsval jsos_global_WeakMap, jsos_global_WeakSet;

static void weak_init(void) {
  jsos_gc_add_root(&proto_weakmap);
  jsos_gc_add_root(&proto_weakset);
  jsos_gc_add_root(&jsos_global_WeakMap);
  jsos_gc_add_root(&jsos_global_WeakSet);
  jsval wm = proto_weakmap = jsos_object_new();
  jsos_method(wm, &weakmap_get_desc);
  jsos_method(wm, &weakmap_set_desc);
  jsos_method(wm, &weakmap_has_desc);
  jsos_method(wm, &weakmap_delete_desc);
  jsos_global_WeakMap = jsos_make_constructor(&weakmap_call_desc, wm);
  jsval ws = proto_weakset = jsos_object_new();
  jsos_method(ws, &weakset_add_desc);
  jsos_method(ws, &weakset_has_desc);
  jsos_method(ws, &weakset_delete_desc);
  jsos_global_WeakSet = jsos_make_constructor(&weakset_call_desc, ws);
}

void jsos_map_init(void) {
  weak_init();
  jsval mp = jsos_proto_map = jsos_object_new();
  jsos_method(mp, &map_get_desc);
  jsos_method(mp, &map_set_desc);
  jsos_method(mp, &map_has_desc);
  jsos_method(mp, &map_delete_desc);
  jsos_method(mp, &map_clear_desc);
  jsos_method(mp, &map_for_each_desc);
  jsos_define_getter(mp, JSOS_STR(s_size), jsos_closure_new(&map_size_desc, JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE);
  extern JSOS_AGENT jsval jsos_global_Map;
  jsos_global_Map = jsos_make_constructor(&map_call_desc, mp);

  jsos_gc_add_root(&jsos_proto_set);
  jsval sp = jsos_proto_set = jsos_object_new();
  jsos_method(sp, &set_add_desc);
  jsos_method(sp, &set_has_desc);
  jsos_method(sp, &set_delete_desc);
  jsos_method(sp, &set_clear_desc);
  jsos_method(sp, &set_for_each_desc);
  jsos_define_getter(sp, JSOS_STR(s_size), jsos_closure_new(&set_size_desc, JS_UNDEFINED), JSOS_ATTR_CONFIGURABLE);
  extern JSOS_AGENT jsval jsos_global_Set;
  jsos_gc_add_root(&jsos_global_Set);
  jsos_global_Set = jsos_make_constructor(&set_call_desc, sp);
}

JSOS_AGENT jsval jsos_global_Set;

void jsos_map_iterator_init(void) {
  jsval iter = jsos_well_known_symbol("iterator");
  jsos_gc_add_root(&proto_map_iterator);
  jsos_gc_add_root(&proto_set_iterator);
  proto_map_iterator = jsos_object_create(jsos_proto_iterator);
  jsos_method(proto_map_iterator, &map_iterator_next_desc);
  jsos_to_string_tag(proto_map_iterator, "Map Iterator");
  proto_set_iterator = jsos_object_create(jsos_proto_iterator);
  jsos_method(proto_set_iterator, &set_iterator_next_desc);
  jsos_to_string_tag(proto_set_iterator, "Set Iterator");
  jsos_to_string_tag(jsos_proto_map, "Map");
  jsos_to_string_tag(jsos_proto_set, "Set");
  jsos_to_string_tag(proto_weakmap, "WeakMap");
  jsos_to_string_tag(proto_weakset, "WeakSet");
  jsval entries_fn = jsos_method(jsos_proto_map, &map_entries_desc);
  jsos_method(jsos_proto_map, &map_keys_desc);
  jsos_method(jsos_proto_map, &map_values_desc);
  jsos_define(jsos_proto_map, iter, entries_fn, JSOS_ATTR_BUILTIN);
  jsos_method(jsos_proto_set, &set_entries_desc);
  jsval values_fn = jsos_method(jsos_proto_set, &set_values_desc);
  // Set.prototype.keys is the same function as values.
  JSOS_STATIC_STRING(s_keys, "keys");
  jsos_define(jsos_proto_set, JSOS_STR(s_keys), values_fn, JSOS_ATTR_BUILTIN);
  jsos_define(jsos_proto_set, iter, values_fn, JSOS_ATTR_BUILTIN);
}
