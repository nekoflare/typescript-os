// The iterator protocol: iterators for arrays, strings and arguments
// objects, and the generic GetIterator / IteratorStep / IteratorClose that
// for-of, spread and Array.from use. Map and Set iterators are in map.c.
// Freestanding.
//
// A built-in iterator is an object of class ITERATOR: IT_TARGET is what it
// walks (undefined once done), IT_INDEX the position, IT_KIND keys, values
// or entries. Stepping an array iterator whose `next` is the built-in one
// skips the result objects (jsos_iterator_next).
#include "builtins.h"

JSOS_AGENT jsval jsos_proto_iterator;  // %IteratorPrototype%
static JSOS_AGENT jsval proto_array_iterator, proto_string_iterator;
// %Array.prototype.values%, also every arguments object's @@iterator.
JSOS_AGENT jsval jsos_array_values;
static JSOS_AGENT jsval array_iterator_next_fn;

JSOS_STATIC_STRING(s_next, "next");
JSOS_STATIC_STRING(s_done, "done");
JSOS_STATIC_STRING(s_value, "value");
JSOS_STATIC_STRING(s_return, "return");

jsval jsos_iterator_new(jsval proto, jsval target, uint64_t kind) {
  jsval it = jsos_new_object(JSOS_CLASS_ITERATOR, IT_SLOTS, proto);
  jsos_slot_set(it, IT_TARGET, target);
  jsos_slots(it)[IT_INDEX] = 0;
  jsos_slots(it)[IT_KIND] = kind;
  return it;
}

// CreateIterResultObject.
jsval jsos_iter_result(jsval value, int done) {
  jsval r = jsos_object_new();
  jsos_define(r, JSOS_STR(s_value), value, JSOS_ATTR_DEFAULT);
  jsos_define(r, JSOS_STR(s_done), js_bool(done), JSOS_ATTR_DEFAULT);
  return r;
}

static jsval this_iterator(jsval self, jsval proto, const char *name) {
  if (js_is_object(self) && jsos_class(self) == JSOS_CLASS_ITERATOR && jsos_slots(self)[OBJ_PROTO] == proto) return self;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: Method ", name, ".prototype.next called on incompatible receiver"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_message(buf);
}

// The value of array (or array-like) `a` at index i, for its iterator.
static inline jsval array_value_at(jsval a, uint64_t i) {
  // An array's element in place (a hole looks up the prototype chain).
  jsval v = jsos_class(a) == JSOS_CLASS_ARRAY ? jsos_array_elem_raw(a, i) : JS_HOLE;
  return v == JS_HOLE ? jsos_get(a, jsos_num((double)i)) : v;
}

// The next value of an array iterator, or JS_HOLE when done.
static jsval array_iterator_step(jsval it) {
  jsval a = jsos_slots(it)[IT_TARGET];
  if (a == JS_UNDEFINED) return JS_HOLE;
  uint64_t i = jsos_slots(it)[IT_INDEX];
  if (i >= jsos_length_of(a)) {  // read each time: the array may change
    jsos_slots(it)[IT_TARGET] = JS_UNDEFINED;
    return JS_HOLE;
  }
  jsos_slots(it)[IT_INDEX] = i + 1;
  jsval index = jsos_num((double)i);
  if (jsos_slots(it)[IT_KIND] == JSOS_ITER_KEYS) return index;
  jsval v = array_value_at(a, i);
  if (jsos_slots(it)[IT_KIND] == JSOS_ITER_VALUES) return v;
  jsval e = jsos_array_new(2);
  jsos_array_init(e, 0, index);
  jsos_array_init(e, 1, v);
  return e;
}

NATIVE(array_iterator_next, "next", 0) {
  jsval v = array_iterator_step(this_iterator(self, proto_array_iterator, "Array Iterator"));
  return v == JS_HOLE ? jsos_iter_result(JS_UNDEFINED, 1) : jsos_iter_result(v, 0);
}

static jsval array_iterator(jsval self, uint64_t kind) {
  if (js_is_nullish(self)) jsos_throw_message("TypeError: Array.prototype.values called on null or undefined");
  return jsos_iterator_new(proto_array_iterator, self, kind);
}
NATIVE(array_values, "values", 0) { return array_iterator(self, JSOS_ITER_VALUES); }
NATIVE(array_keys, "keys", 0) { return array_iterator(self, JSOS_ITER_KEYS); }
NATIVE(array_entries, "entries", 0) { return array_iterator(self, JSOS_ITER_ENTRIES); }

// Strings iterate by code point.
NATIVE(string_iterator_next, "next", 0) {
  jsval it = this_iterator(self, proto_string_iterator, "String Iterator");
  jsval s = jsos_slots(it)[IT_TARGET];
  if (s == JS_UNDEFINED) return jsos_iter_result(JS_UNDEFINED, 1);
  uint32_t i = (uint32_t)jsos_slots(it)[IT_INDEX], len = jsos_string_length(s);
  if (i >= len) {
    jsos_slots(it)[IT_TARGET] = JS_UNDEFINED;
    return jsos_iter_result(JS_UNDEFINED, 1);
  }
  uint16_t u[2] = {jsos_string_at(s, i), 0};
  uint32_t w = 1;
  if (u[0] >= 0xD800 && u[0] < 0xDC00 && i + 1 < len) {
    u[1] = jsos_string_at(s, i + 1);
    if (u[1] >= 0xDC00 && u[1] < 0xE000) w = 2;
  }
  jsos_slots(it)[IT_INDEX] = i + w;
  return jsos_iter_result(jsos_string_utf16(u, w), 0);
}

NATIVE(string_iterator, "[Symbol.iterator]", 0) {
  if (js_is_nullish(self))
    jsos_throw_message("TypeError: String.prototype[Symbol.iterator] called on null or undefined");
  return jsos_iterator_new(proto_string_iterator, jsos_to_string(self), JSOS_ITER_VALUES);
}

NATIVE(iterator_self, "[Symbol.iterator]", 0) { return self; }

// ---------------------------------------------------------------- the protocol

_Noreturn static void not_iterable(jsval v, const char *what) {
  if (!what) jsos_throw_message("TypeError: Spread syntax requires ...iterable[Symbol.iterator] to be a function");
  static JSOS_AGENT char buf[160];
  size_t n = 0;
  const char *parts[] = {"TypeError: ", what, " is not iterable"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  if (what[0]) jsos_throw_message(buf);
  jsos_throw_with("TypeError: ", v, " is not iterable");
}

jsval jsos_get_iterator(jsval v, const char *what) {
  if (js_is_nullish(v)) not_iterable(v, what);
  static JSOS_AGENT jsval iterator_symbol;
  if (!iterator_symbol) iterator_symbol = jsos_well_known_symbol("iterator");  // permanent: a root
  jsval method;
  if (!jsos_quick_get(v, iterator_symbol, &method)) method = jsos_get(v, iterator_symbol);
  if (!js_is_function(method)) not_iterable(v, what);
  // Array.prototype.values itself, as for...of over an array calls it.
  if (method == jsos_array_values && !js_is_nullish(v)) return jsos_iterator_new(proto_array_iterator, v, JSOS_ITER_VALUES);
  jsval it = jsos_call(method, v, 0, 0);
  if (!js_is_object(it)) jsos_throw_message("TypeError: Result of the Symbol.iterator method is not an object");
  return it;
}

jsval jsos_iterator_next_method(jsval it) {
  jsval next;
  return jsos_quick_get(it, JSOS_STR(s_next), &next) ? next : jsos_get(it, JSOS_STR(s_next));
}

jsval jsos_iterator_next(jsval it, jsval next) {
  if (next == array_iterator_next_fn && js_is_object(it) && jsos_class(it) == JSOS_CLASS_ITERATOR &&
      jsos_slots(it)[OBJ_PROTO] == proto_array_iterator)
    return array_iterator_step(it);
  jsval r = jsos_call(next, it, 0, 0);
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
  if (jsos_truthy(jsos_get(r, JSOS_STR(s_done)))) return JS_HOLE;
  return jsos_get(r, JSOS_STR(s_value));
}

void jsos_iterator_close(jsval it) {
  jsval ret = jsos_get(it, JSOS_STR(s_return));
  if (js_is_nullish(ret)) return;
  jsval r = jsos_call(ret, it, 0, 0);
  if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
}

// IteratorClose for a throw completion: the original exception wins, so
// whatever `return` throws is dropped.
void jsos_iterator_close_quietly(jsval it) {
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_caught();
    return;
  }
  jsval ret = jsos_get(it, JSOS_STR(s_return));
  if (!js_is_nullish(ret)) jsos_call(ret, it, 0, 0);
  JSOS_TRY_END(&h);
}

// ---------------------------------------------------------------- for...of

// Whether an array iterator made now could be left out: stepping it with
// its `next` would be array_iterator_step, and reading that `next` runs no
// code (a data property, found from shapes alone). The iterator itself
// starts with no own properties, so its prototype's lookup is its own.
static int array_next_is_builtin(void) {
  jsval next;
  return jsos_quick_get(proto_array_iterator, JSOS_STR(s_next), &next) && next == array_iterator_next_fn;
}

jsval jsos_for_of_start(jsval v, const char *what, uint64_t *pos, jsval *next) {
  if (js_is_nullish(v)) not_iterable(v, what);
  static JSOS_AGENT jsval iterator_symbol;
  if (!iterator_symbol) iterator_symbol = jsos_well_known_symbol("iterator");  // permanent: a root
  jsval method;
  if (!jsos_quick_get(v, iterator_symbol, &method)) method = jsos_get(v, iterator_symbol);
  if (method == jsos_array_values && array_next_is_builtin()) {
    *pos = 0;
    *next = array_iterator_next_fn;
    return v;
  }
  if (!js_is_function(method)) not_iterable(v, what);
  jsval it = jsos_call(method, v, 0, 0);
  if (!js_is_object(it)) jsos_throw_message("TypeError: Result of the Symbol.iterator method is not an object");
  *pos = JSOS_FOR_OF_SLOW;
  *next = jsos_iterator_next_method(it);
  return it;
}

// Whether `[a, b] = v` may read v's elements by index: v is an array whose
// iteration is the built-in one, with no `return` a close would call, so
// stepping an iterator would show nothing more (jsosc's fast path for
// patterns of plain names).
int jsos_array_pattern_fast(jsval v) {
  if (!js_is_object(v) || jsos_class(v) != JSOS_CLASS_ARRAY) return 0;
  static JSOS_AGENT jsval iterator_symbol;
  if (!iterator_symbol) iterator_symbol = jsos_well_known_symbol("iterator");
  jsval method, ret;
  if (!jsos_quick_get(v, iterator_symbol, &method) || method != jsos_array_values || !array_next_is_builtin()) return 0;
  return jsos_quick_get(proto_array_iterator, JSOS_STR(s_return), &ret) && js_is_nullish(ret);
}

jsval jsos_for_of_next(jsval it, jsval next, uint64_t *pos) {
  uint64_t i = *pos;
  if (i == JSOS_FOR_OF_SLOW) return jsos_iterator_next(it, next);
  // As array_iterator_step. The loop ends at the first JS_HOLE and never
  // asks again, so the iterator's "done" state needn't be kept.
  if (i >= jsos_length_of(it)) return JS_HOLE;
  *pos = i + 1;
  return array_value_at(it, i);
}

// The iterator a fast loop left out, if closing it would show it to code
// (a `return` somewhere up its prototype chain, or a getter in the way);
// else undefined.
static jsval left_out_iterator(jsval a, uint64_t pos) {
  jsval ret;
  if (jsos_quick_get(proto_array_iterator, JSOS_STR(s_return), &ret) && js_is_nullish(ret)) return JS_UNDEFINED;
  jsval it = jsos_iterator_new(proto_array_iterator, a, JSOS_ITER_VALUES);
  jsos_slots(it)[IT_INDEX] = pos;
  return it;
}

void jsos_for_of_close(jsval it, uint64_t *pos) {
  if (*pos != JSOS_FOR_OF_SLOW && (it = left_out_iterator(it, *pos)) == JS_UNDEFINED) return;
  jsos_iterator_close(it);
}

void jsos_for_of_close_quietly(jsval it, uint64_t *pos) {
  if (*pos != JSOS_FOR_OF_SLOW && (it = left_out_iterator(it, *pos)) == JS_UNDEFINED) return;
  jsos_iterator_close_quietly(it);
}

// [...items] and f(...items): append what `iterable` yields to array `a`.
void jsos_spread_into(jsval a, jsval iterable, const char *what) {
  uint64_t n = jsos_length_of(a);
  jsval it = jsos_get_iterator(iterable, what);
  jsval next = jsos_iterator_next_method(it);
  for (;;) {
    jsval v = jsos_iterator_next(it, next);
    if (v == JS_HOLE) return;
    jsos_set(a, jsos_num((double)n++), v);
  }
}

// An array literal's elision: one more hole at the end.
void jsos_array_push_hole(jsval a) {
  JSOS_STATIC_STRING(s_length, "length");
  jsos_set(a, JSOS_STR(s_length), jsos_num((double)(jsos_length_of(a) + 1)));
}

void jsos_array_push(jsval a, jsval v) { jsos_set(a, jsos_num((double)jsos_length_of(a)), v); }

// f(...args): call f with the elements of array `args`.
jsval jsos_call_spread(jsval f, jsval self, jsval args, const char *what) {
  uint64_t n = jsos_length_of(args);
  jsval *argv = jsos_cell_values(jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)n));
  for (uint64_t i = 0; i < n; i++) argv[i] = jsos_array_at_raw(args, i);
  return jsos_callee_code(f, what)(f, self, n, argv);
}

jsval jsos_construct_spread(jsval f, jsval args, const char *what) {
  uint64_t n = jsos_length_of(args);
  jsval *argv = jsos_cell_values(jsos_gc_alloc(JSOS_CELL_VALUES, (uint32_t)n));
  for (uint64_t i = 0; i < n; i++) argv[i] = jsos_array_at_raw(args, i);
  return jsos_construct(f, n, argv, what);
}

void jsos_iterator_init(void) {
  jsval *roots[] = {&jsos_proto_iterator, &proto_array_iterator, &proto_string_iterator, &jsos_array_values,
                    &array_iterator_next_fn};
  for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++) {
    *roots[i] = JS_UNDEFINED;
    jsos_gc_add_root(roots[i]);
  }
  jsval iter_sym = jsos_well_known_symbol("iterator");
  jsos_proto_iterator = jsos_object_new();
  jsos_define(jsos_proto_iterator, iter_sym, jsos_closure_new(&iterator_self_desc, JS_UNDEFINED), JSOS_ATTR_BUILTIN);

  proto_array_iterator = jsos_object_create(jsos_proto_iterator);
  array_iterator_next_fn = jsos_method(proto_array_iterator, &array_iterator_next_desc);
  jsos_to_string_tag(proto_array_iterator, "Array Iterator");
  proto_string_iterator = jsos_object_create(jsos_proto_iterator);
  jsos_method(proto_string_iterator, &string_iterator_next_desc);
  jsos_to_string_tag(proto_string_iterator, "String Iterator");

  jsos_array_values = jsos_method(jsos_proto_array, &array_values_desc);
  jsos_method(jsos_proto_array, &array_keys_desc);
  jsos_method(jsos_proto_array, &array_entries_desc);
  jsos_define(jsos_proto_array, iter_sym, jsos_array_values, JSOS_ATTR_BUILTIN);
  jsos_define(jsos_proto_string, iter_sym, jsos_closure_new(&string_iterator_desc, JS_UNDEFINED), JSOS_ATTR_BUILTIN);
}
