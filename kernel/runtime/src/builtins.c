// Built-in objects: Object, Function, Array, String, Number, Boolean and
// their prototypes (Map is in map.c). Freestanding.
//
// The algorithms follow the spec's generic versions (Get/Set/HasProperty on
// any array-like `this`), without fast paths yet.
#include "bigint.h"
#include "builtins.h"
#include "number.h"
#include "jsmath.h"
#include "casemap.h"
#include "normalize.h"

JSOS_AGENT jsval jsos_proto_object, jsos_proto_array, jsos_proto_function, jsos_proto_map, jsos_proto_string,
    jsos_proto_number, jsos_proto_boolean;
// Number.parseInt and Number.parseFloat, the same functions as the globals.
JSOS_AGENT jsval jsos_global_parseInt, jsos_global_parseFloat, jsos_global_isNaN, jsos_global_isFinite;
// Global constructors; the compiler loads these for unbound names.
JSOS_AGENT jsval jsos_global_Object, jsos_global_Function, jsos_global_Array, jsos_global_String, jsos_global_Number,
    jsos_global_Boolean, jsos_global_Map;

// Element access by index on any object.
#define GET(o, i) jsos_get(o, jsos_num((double)(i)))
#define SET(o, i, v) jsos_set(o, jsos_num((double)(i)), v)
#define HAS(o, i) jsos_has_property(o, jsos_num((double)(i)))
#define DEL(o, i) jsos_delete(o, jsos_num((double)(i)))

JSOS_STATIC_STRING(s_empty, "");
JSOS_STATIC_STRING(s_comma, ",");
JSOS_STATIC_STRING(s_length, "length");
JSOS_STATIC_STRING(s_name, "name");
JSOS_STATIC_STRING(s_join, "join");
JSOS_STATIC_STRING(s_prototype, "prototype");
JSOS_STATIC_STRING(s_constructor, "constructor");
JSOS_STATIC_STRING(s_bound, "bound ");

static jsval str(const char *s) {
  uint32_t n = 0;
  while (s[n]) n++;
  return jsos_string_latin1((const uint8_t *)s, n);
}

double jsos_to_integer(jsval v) {
  double d = js_to_number(v);
  if (d != d) return 0;
  if (d == __builtin_inf() || d == -__builtin_inf()) return d;
  return __builtin_trunc(d);
}

uint64_t jsos_relative_index(jsval v, uint64_t len, uint64_t if_undefined) {
  if (v == JS_UNDEFINED) return if_undefined;
  double d = jsos_to_integer(v);
  if (d < 0) d += (double)len;
  if (d < 0) return 0;
  if (d > (double)len) return len;
  return (uint64_t)d;
}

jsval jsos_make_constructor(const jsos_fn_desc *d, jsval proto) {
  jsval c = jsos_closure_new(d, JS_UNDEFINED);
  jsos_define(c, JSOS_STR(s_prototype), proto, 0);
  jsos_define(proto, JSOS_STR(s_constructor), c, JSOS_ATTR_BUILTIN);
  return c;
}

static void require_callable(jsval f) {
  if (!js_is_function(f)) jsos_throw_with("TypeError: ", f, " is not a function");
}

static void require_object_coercible(jsval v, const char *method) {
  if (!js_is_nullish(v)) return;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: ", method, " called on null or undefined"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_message(buf);
}

// ---------------------------------------------------------------- ToPrimitive

JSOS_STATIC_STRING(s_valueOf, "valueOf");
JSOS_STATIC_STRING(s_toString, "toString");

// OrdinaryToPrimitive. hint_string: try toString first, else valueOf first.
jsval jsos_ordinary_to_primitive(jsval v, int hint_string) {
  jsval order[2] = {JSOS_STR(s_valueOf), JSOS_STR(s_toString)};
  if (hint_string) {
    order[0] = JSOS_STR(s_toString);
    order[1] = JSOS_STR(s_valueOf);
  }
  for (int i = 0; i < 2; i++) {
    jsval f = jsos_get(v, order[i]);
    if (!js_is_function(f)) continue;
    jsval r = jsos_call(f, v, 0, 0);
    if (!js_is_object(r)) return r;
  }
  jsos_throw_message("TypeError: Cannot convert object to primitive value");
}

JSOS_STATIC_STRING(s_hint_number, "number");
JSOS_STATIC_STRING(s_hint_string, "string");
JSOS_STATIC_STRING(s_hint_default, "default");

jsval jsos_to_primitive(jsval v, int hint) {
  if (!js_is_object(v)) return v;
  static JSOS_AGENT jsval to_primitive_symbol;  // well-known symbols stay alive (symbol.c)
  if (!to_primitive_symbol) to_primitive_symbol = jsos_well_known_symbol("toPrimitive");
  jsval exotic = jsos_get(v, to_primitive_symbol);
  if (!js_is_nullish(exotic)) {
    if (!js_is_function(exotic)) jsos_throw_message("TypeError: Symbol.toPrimitive is not a function");
    jsval h = hint == JSOS_HINT_STRING ? JSOS_STR(s_hint_string) : hint == JSOS_HINT_NUMBER ? JSOS_STR(s_hint_number) : JSOS_STR(s_hint_default);
    jsval r = jsos_call(exotic, v, 1, &h);
    if (js_is_object(r)) jsos_throw_message("TypeError: Cannot convert object to primitive value");
    return r;
  }
  return jsos_ordinary_to_primitive(v, hint == JSOS_HINT_STRING);
}

// ---------------------------------------------------------------- Object

// Object.prototype.toString: "[object " + (@@toStringTag or the builtin tag) + "]".
static jsval builtin_tag(jsval v) {
  if (v == JS_UNDEFINED) return str("[object Undefined]");
  if (v == JS_NULL) return str("[object Null]");
  const char *tag = "Object";
  if (js_is_string(v)) tag = "String";
  else if (js_is_number(v)) tag = "Number";
  else if (v == JS_TRUE || v == JS_FALSE) tag = "Boolean";
  else if (js_is_object(v)) {
    switch (jsos_class(v)) {
    case JSOS_CLASS_ARRAY: tag = "Array"; break;
    case JSOS_CLASS_ARGUMENTS: tag = "Arguments"; break;
    case JSOS_CLASS_FUNCTION: tag = "Function"; break;
    case JSOS_CLASS_ERROR: tag = "Error"; break;
    case JSOS_CLASS_REGEXP: tag = "RegExp"; break;
    case JSOS_CLASS_DATE: tag = "Date"; break;
    }
  }
  jsval t = jsos_get(v, jsos_well_known_symbol("toStringTag"));
  jsval s = js_is_string(t) ? t : str(tag);
  return jsos_string_concat(jsos_string_concat(str("[object "), s), str("]"));
}

void jsos_to_string_tag(jsval o, const char *tag) {
  jsos_define(o, jsos_well_known_symbol("toStringTag"), str(tag), JSOS_ATTR_CONFIGURABLE);
}

JSOS_STATIC_STRING(s_to_locale_string, "toLocaleString");

NATIVE(object_to_string, "toString", 0) { return builtin_tag(self); }
NATIVE(object_to_locale_string, "toLocaleString", 0) {
  require_object_coercible(self, "Object.prototype.toLocaleString");
  return jsos_call(jsos_get(self, JSOS_STR(s_toString)), self, 0, 0);
}
NATIVE(object_value_of, "valueOf", 0) {
  require_object_coercible(self, "Object.prototype.valueOf");
  return self;  // TODO: wrapper objects for primitives
}
NATIVE(object_has_own_property, "hasOwnProperty", 1) { return js_bool(jsos_has_own(self, ARG(0))); }
NATIVE(object_is_prototype_of, "isPrototypeOf", 1) {
  jsval v = ARG(0);
  if (!js_is_object(v)) return JS_FALSE;
  for (jsval p = jsos_slots(v)[OBJ_PROTO]; js_is_object(p); p = jsos_slots(p)[OBJ_PROTO])
    if (p == self) return JS_TRUE;
  return JS_FALSE;
}
JSOS_STATIC_STRING(s_enumerable, "enumerable");

NATIVE(object_property_is_enumerable, "propertyIsEnumerable", 1) {
  // An object's own property's [[Enumerable]], whatever the key (symbols too).
  if (js_is_object(self)) {
    jsval d = jsos_own_property_descriptor(self, ARG(0));
    if (d == JS_UNDEFINED) return JS_FALSE;
    return js_bool(jsos_truthy(jsos_get(d, JSOS_STR(s_enumerable))));
  }
  // A primitive's (no wrapper objects yet): a string's indices are its
  // only enumerable own properties.
  if (!js_is_string(self) || js_is_symbol(ARG(0))) return JS_FALSE;
  jsval k = jsos_to_string(ARG(0));
  double n = js_as_double(jsos_to_number(k));
  return js_bool(n >= 0 && n < jsos_string_length(self) && n == (double)(uint64_t)n &&
                 jsos_string_eq(jsos_to_string(jsos_num(n)), k));
}

static jsval to_object(jsval v) {
  if (js_is_nullish(v)) jsos_throw_message("TypeError: Cannot convert undefined or null to object");
  return v;  // TODO: wrapper objects for primitives
}

NATIVE_CTOR(object_call, "Object", 1, object_construct) {
  jsval v = ARG(0);
  if (js_is_nullish(v)) return jsos_object_new();
  if (js_is_object(v)) return v;
  jsos_trap("Object(primitive) is not supported yet (no wrapper objects)");
}
// From a subclass's super() (newTarget isn't Object) a new object, which
// jsos_construct_new gives the subclass's prototype.
static jsval object_construct(jsval f, jsval new_target, uint64_t argc, const jsval *argv) {
  if (new_target != f) return jsos_object_new();
  return object_call(f, JS_UNDEFINED, argc, argv);
}
NATIVE(object_keys, "keys", 1) { return jsos_own_keys(to_object(ARG(0))); }
NATIVE(object_has_own, "hasOwn", 2) {
  jsval o = to_object(ARG(0));
  return js_bool(jsos_has_own(o, ARG(1)));
}
// Integrity levels (object.c): primitives are already as frozen as can be.
NATIVE(object_prevent_extensions, "preventExtensions", 1) {
  if (js_is_object(ARG(0))) jsos_prevent_extensions(ARG(0));
  return ARG(0);
}
NATIVE(object_is_extensible, "isExtensible", 1) { return js_bool(js_is_object(ARG(0)) && jsos_is_extensible(ARG(0))); }
NATIVE(object_seal, "seal", 1) {
  if (js_is_object(ARG(0))) jsos_set_integrity(ARG(0), 0);
  return ARG(0);
}
NATIVE(object_freeze, "freeze", 1) {
  if (js_is_object(ARG(0))) jsos_set_integrity(ARG(0), 1);
  return ARG(0);
}
NATIVE(object_is_sealed, "isSealed", 1) { return js_bool(!js_is_object(ARG(0)) || jsos_test_integrity(ARG(0), 0)); }
NATIVE(object_is_frozen, "isFrozen", 1) { return js_bool(!js_is_object(ARG(0)) || jsos_test_integrity(ARG(0), 1)); }
NATIVE(object_values, "values", 1) {
  jsval o = to_object(ARG(0)), keys = jsos_own_keys(o);
  uint64_t n = jsos_array_length_raw(keys);
  jsval out = jsos_array_new(0);
  for (uint64_t i = 0; i < n; i++) jsos_array_init(out, i, jsos_get(o, jsos_array_at_raw(keys, i)));
  return out;
}
NATIVE(object_entries, "entries", 1) {
  jsval o = to_object(ARG(0)), keys = jsos_own_keys(o);
  uint64_t n = jsos_array_length_raw(keys);
  jsval out = jsos_array_new(0);
  for (uint64_t i = 0; i < n; i++) {
    jsval k = jsos_array_at_raw(keys, i), e = jsos_array_new(0);
    jsos_array_init(e, 0, k);
    jsos_array_init(e, 1, jsos_get(o, k));
    jsos_array_init(out, i, e);
  }
  return out;
}
NATIVE(object_from_entries, "fromEntries", 1) {
  jsval iterable = ARG(0);
  if (js_is_nullish(iterable)) jsos_throw_with("TypeError: ", iterable, " is not iterable");
  jsval out = jsos_object_new();
  jsval it = jsos_get_iterator(iterable, "");
  jsval next = jsos_iterator_next_method(it);
  for (;;) {
    jsval e = jsos_iterator_next(it, next);
    if (e == JS_HOLE) return out;
    if (!js_is_object(e)) {
      jsos_iterator_close_quietly(it);
      jsos_throw_with("TypeError: Iterator value ", e, " is not an entry object");
    }
    jsval k = jsos_get(e, jsos_num(0)), v = jsos_get(e, jsos_num(1));
    // CreateDataPropertyOrThrow: a plain object, so a define (no setters).
    if (!js_is_symbol(k)) k = jsos_to_string(k);
    jsos_define(out, k, v, JSOS_ATTR_DEFAULT);
  }
}
NATIVE(object_assign, "assign", 2) {
  jsval target = to_object(ARG(0));
  for (uint64_t a = 1; a < argc; a++) {
    if (js_is_nullish(argv[a])) continue;
    jsval keys = jsos_own_property_keys(argv[a], JSOS_KEYS_STRINGS | JSOS_KEYS_SYMBOLS | JSOS_KEYS_ENUMERABLE_ONLY);
    for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++) {
      jsval k = jsos_array_at_raw(keys, i);
      jsos_set(target, k, jsos_get(argv[a], k));
    }
  }
  return target;
}
NATIVE(object_get_prototype_of, "getPrototypeOf", 1) {
  jsval o = to_object(ARG(0));
  if (js_is_object(o)) return jsos_slots(o)[OBJ_PROTO];
  if (js_is_string(o)) return jsos_proto_string;
  if (js_is_number(o)) return jsos_proto_number;
  if (js_is_symbol(o)) return jsos_proto_symbol;
  if (js_is_bigint(o)) return jsos_proto_bigint;
  return jsos_proto_boolean;
}
NATIVE(object_set_prototype_of, "setPrototypeOf", 2) {
  jsval o = ARG(0), p = ARG(1);
  if (js_is_nullish(o)) jsos_throw_message("TypeError: Object.setPrototypeOf called on null or undefined");
  if (!js_is_object(p) && p != JS_NULL) jsos_throw_with("TypeError: Object prototype may only be an Object or null: ", p, "");
  if (!js_is_object(o)) return o;
  if (jsos_slots(o)[OBJ_PROTO] == p) return o;
  if (!jsos_is_extensible(o)) jsos_throw_with("TypeError: ", o, " is not extensible");
  for (jsval q = p; js_is_object(q); q = jsos_slots(q)[OBJ_PROTO])
    if (q == o) jsos_throw_message("TypeError: Cyclic __proto__ value");
  jsos_slot_set(o, OBJ_PROTO, p);
  jsos_protos_changed();
  return o;
}
// ObjectDefineProperties: descriptors from `props`' own enumerable keys.
static void define_properties(jsval o, jsval props) {
  props = to_object(props);
  jsval keys = jsos_own_property_keys(props, JSOS_KEYS_STRINGS | JSOS_KEYS_SYMBOLS | JSOS_KEYS_ENUMERABLE_ONLY);
  uint64_t n = jsos_array_length_raw(keys);
  jsval descs = jsos_array_new(n);
  for (uint64_t i = 0; i < n; i++) jsos_array_init(descs, i, jsos_get(props, jsos_array_at_raw(keys, i)));
  for (uint64_t i = 0; i < n; i++) jsos_define_from_descriptor(o, jsos_array_at_raw(keys, i), jsos_array_at_raw(descs, i));
}

NATIVE(object_create, "create", 2) {
  jsval p = ARG(0);
  if (!js_is_object(p) && p != JS_NULL) jsos_throw_with("TypeError: Object prototype may only be an Object or null: ", p, "");
  jsval o = jsos_object_create(p);
  if (ARG(1) != JS_UNDEFINED) define_properties(o, ARG(1));
  return o;
}
NATIVE(object_define_property, "defineProperty", 3) {
  jsos_define_from_descriptor(ARG(0), ARG(1), ARG(2));
  return ARG(0);
}
NATIVE(object_define_properties, "defineProperties", 2) {
  if (!js_is_object(ARG(0))) jsos_throw_message("TypeError: Object.defineProperties called on non-object");
  define_properties(ARG(0), ARG(1));
  return ARG(0);
}
NATIVE(object_get_own_property_descriptor, "getOwnPropertyDescriptor", 2) {
  return jsos_own_property_descriptor(ARG(0), ARG(1));
}
NATIVE(object_get_own_property_names, "getOwnPropertyNames", 1) {
  return jsos_own_property_keys(to_object(ARG(0)), JSOS_KEYS_STRINGS);
}
NATIVE(object_get_own_property_symbols, "getOwnPropertySymbols", 1) {
  return jsos_own_property_keys(to_object(ARG(0)), JSOS_KEYS_SYMBOLS);
}
// SameValue: like ===, but NaN is itself and +0 isn't -0.
NATIVE(object_is, "is", 2) {
  jsval a = ARG(0), b = ARG(1);
  if (js_is_number(a) && js_is_number(b)) {
    double x = js_as_double(a), y = js_as_double(b);
    if (x != x) return js_bool(y != y);
    return js_bool(a == b);  // the same bits: tells -0 from +0
  }
  return jsos_strict_eq(a, b);
}

// ---------------------------------------------------------------- Function

NATIVE(function_proto_call, "", 0) { return JS_UNDEFINED; }  // Function.prototype itself
NATIVE(function_call, "Function", 1) { jsos_trap("Function() is not supported (no eval)"); }
NATIVE(function_to_string, "toString", 0) {
  if (!js_is_function(self)) jsos_throw_message("TypeError: Function.prototype.toString requires that 'this' be a Function");
  return jsos_function_to_string(self);
}
NATIVE(function_call_method, "call", 1) {
  require_callable(self);
  return argc ? jsos_call(self, argv[0], argc - 1, argv + 1) : jsos_call(self, JS_UNDEFINED, 0, 0);
}

// CreateListFromArrayLike, into a fresh VALUES cell.
static jsval list_from_array_like(jsval a, uint64_t *n) {
  if (js_is_nullish(a)) {
    *n = 0;
    return JS_UNDEFINED;
  }
  if (!js_is_object(a)) jsos_throw_message("TypeError: CreateListFromArrayLike called on non-object");
  *n = jsos_length_of(a);
  if (*n > (1u << 24)) jsos_throw_message("RangeError: Maximum call stack size exceeded");
  jsval list = jsos_env_new(*n);
  for (uint64_t i = 0; i < *n; i++) jsos_cell_set(js_as_cell(list), (uint32_t)i, jsos_get(a, jsos_num(i)));
  return list;
}

NATIVE(function_apply, "apply", 2) {
  require_callable(self);
  uint64_t n;
  jsval list = list_from_array_like(ARG(1), &n);
  return jsos_call(self, ARG(0), n, n ? jsos_cell_values(js_as_cell(list)) : 0);
}

// A bound function's env: [target, this, args...].
static jsval bound_args(jsval f, uint64_t argc, const jsval *argv, uint64_t *n, jsval *target) {
  jsos_cell *env = js_as_cell(jsos_closure_env(f));
  uint64_t nb = env->count - 2;
  *target = jsos_cell_values(env)[0];
  *n = nb + argc;
  jsval all = jsos_env_new(*n);
  for (uint64_t i = 0; i < nb; i++) jsos_cell_values(js_as_cell(all))[i] = jsos_cell_values(env)[2 + i];
  for (uint64_t i = 0; i < argc; i++) jsos_cell_values(js_as_cell(all))[nb + i] = argv[i];
  return all;
}

static jsval bound_call(jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  uint64_t n;
  jsval target, all = bound_args(f, argc, argv, &n, &target);
  jsval this_arg = jsos_cell_values(js_as_cell(jsos_closure_env(f)))[1];
  return jsos_call(target, this_arg, n, jsos_cell_values(js_as_cell(all)));
}

static jsval bound_construct(jsval f, jsval new_target, uint64_t argc, const jsval *argv) {
  uint64_t n;
  jsval target, all = bound_args(f, argc, argv, &n, &target);
  return jsos_construct_new(target, n, jsos_cell_values(js_as_cell(all)), new_target == f ? target : new_target, 0);
}

static const jsos_fn_desc bound_desc = {bound_call, bound_construct, &s_empty.header, 0, 0, 0};

NATIVE(function_bind, "bind", 1) {
  require_callable(self);
  uint64_t nb = argc > 1 ? argc - 1 : 0;
  jsval env = jsos_env_new(nb + 2);
  jsval *e = jsos_cell_values(js_as_cell(env));
  e[0] = self;
  e[1] = ARG(0);
  for (uint64_t i = 0; i < nb; i++) e[2 + i] = argv[1 + i];
  jsval f = jsos_closure_new(&bound_desc, env);
  double len = js_to_number(jsos_get(self, JSOS_STR(s_length))) - (double)nb;
  jsval name = jsos_get(self, JSOS_STR(s_name));
  if (!js_is_string(name)) name = JSOS_STR(s_empty);
  jsos_define(f, JSOS_STR(s_length), jsos_num(len > 0 ? len : 0), JSOS_ATTR_CONFIGURABLE);
  jsos_define(f, JSOS_STR(s_name), jsos_string_concat(JSOS_STR(s_bound), name), JSOS_ATTR_CONFIGURABLE);
  return f;
}

// ---------------------------------------------------------------- tagged templates

// GetTemplateObject: the strings a tagged template's tag is called with,
// one array per site (`*site`, the site's thread-local slot, which starts
// undefined), made the first time it runs: the cooked strings (null in
// `cooked` for an invalid escape, undefined) and, as its `raw`, the raw
// ones, both frozen.
jsval jsos_template_object(jsval *site, jsos_cell *const *cooked, jsos_cell *const *raw, uint64_t n) {
  if (*site != JS_UNDEFINED) return *site;
  jsval strings = jsos_array_new(0), raws = jsos_array_new(0);
  for (uint64_t i = 0; i < n; i++) {
    jsos_array_init(strings, i, cooked[i] ? js_from_cell(cooked[i]) : JS_UNDEFINED);
    jsos_array_init(raws, i, js_from_cell(raw[i]));
  }
  JSOS_STATIC_STRING(s_raw, "raw");
  jsos_set_integrity(raws, 1);
  jsos_define(strings, JSOS_STR(s_raw), raws, 0);
  jsos_set_integrity(strings, 1);
  *site = strings;
  return strings;
}

// ---------------------------------------------------------------- Reflect

// "TypeError: Reflect.<method> called on non-object" unless `o` is one.
static jsval reflect_target(jsval o, const char *method) {
  if (js_is_object(o)) return o;
  static JSOS_AGENT char buf[96];
  size_t n = 0;
  const char *parts[] = {"TypeError: Reflect.", method, " called on non-object"};
  for (int p = 0; p < 3; p++)
    for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
  buf[n] = 0;
  jsos_throw_message(buf);
}

// CreateListFromArrayLike for Reflect: anything but an object is a TypeError.
static jsval reflect_args(jsval a, uint64_t *n) {
  if (!js_is_object(a)) jsos_throw_message("TypeError: CreateListFromArrayLike called on non-object");
  return list_from_array_like(a, n);
}

NATIVE(reflect_apply, "apply", 3) {
  jsval f = ARG(0);
  if (!js_is_function(f)) {
    const char *what = f == JS_UNDEFINED ? "undefined" : f == JS_NULL ? "null" : js_is_string(f) ? "a string"
                       : js_is_number(f) ? "a number" : js_is_symbol(f) ? "a symbol" : js_is_bigint(f) ? "a bigint"
                       : js_is_object(f) ? "an object" : "a boolean";
    static JSOS_AGENT char after[48];
    size_t n = 0;
    const char *parts[] = {", which is ", what, " and not a function"};
    for (int p = 0; p < 3; p++)
      for (const char *c = parts[p]; *c && n < sizeof after - 1; c++) after[n++] = *c;
    after[n] = 0;
    jsos_throw_with("TypeError: Function.prototype.apply was called on ", f, after);
  }
  uint64_t n;
  jsval list = reflect_args(ARG(2), &n);
  return jsos_call(f, ARG(1), n, n ? jsos_cell_values(js_as_cell(list)) : 0);
}
NATIVE(reflect_construct, "construct", 2) {
  jsval f = ARG(0), new_target = argc > 2 ? argv[2] : f;
  if (!jsos_is_constructor(f)) jsos_throw_with("TypeError: ", f, " is not a constructor");
  if (!jsos_is_constructor(new_target)) jsos_throw_with("TypeError: ", new_target, " is not a constructor");
  uint64_t n;
  jsval list = reflect_args(ARG(1), &n);
  return jsos_construct_new(f, n, n ? jsos_cell_values(js_as_cell(list)) : 0, new_target, 0);
}
NATIVE(reflect_define_property, "defineProperty", 3) {
  return js_bool(jsos_define_property(reflect_target(ARG(0), "defineProperty"), ARG(1), ARG(2)));
}
NATIVE(reflect_delete_property, "deleteProperty", 2) {
  return js_bool(jsos_delete_property(reflect_target(ARG(0), "deleteProperty"), ARG(1)));
}
NATIVE(reflect_get, "get", 2) {
  jsval o = reflect_target(ARG(0), "get");
  if (argc > 2 && argv[2] != o) return jsos_get_with_receiver(o, ARG(1), argv[2]);
  return jsos_get(o, ARG(1));
}
NATIVE(reflect_get_own_property_descriptor, "getOwnPropertyDescriptor", 2) {
  return jsos_own_property_descriptor(reflect_target(ARG(0), "getOwnPropertyDescriptor"), ARG(1));
}
NATIVE(reflect_get_prototype_of, "getPrototypeOf", 1) {
  return jsos_slots(reflect_target(ARG(0), "getPrototypeOf"))[OBJ_PROTO];
}
NATIVE(reflect_has, "has", 2) { return js_bool(jsos_has_property(reflect_target(ARG(0), "has"), ARG(1))); }
NATIVE(reflect_is_extensible, "isExtensible", 1) {
  return js_bool(jsos_is_extensible(reflect_target(ARG(0), "isExtensible")));
}
NATIVE(reflect_own_keys, "ownKeys", 1) {
  return jsos_own_property_keys(reflect_target(ARG(0), "ownKeys"), JSOS_KEYS_STRINGS | JSOS_KEYS_SYMBOLS);
}
NATIVE(reflect_prevent_extensions, "preventExtensions", 1) {
  jsos_prevent_extensions(reflect_target(ARG(0), "preventExtensions"));
  return JS_TRUE;
}
NATIVE(reflect_set, "set", 3) {
  jsval o = reflect_target(ARG(0), "set");
  return js_bool(jsos_set_receiver(o, ARG(1), ARG(2), argc > 3 ? argv[3] : o));
}
NATIVE(reflect_set_prototype_of, "setPrototypeOf", 2) {
  jsval o = reflect_target(ARG(0), "setPrototypeOf"), p = ARG(1);
  if (!js_is_object(p) && p != JS_NULL) jsos_throw_with("TypeError: Object prototype may only be an Object or null: ", p, "");
  if (jsos_slots(o)[OBJ_PROTO] == p) return JS_TRUE;
  if (!jsos_is_extensible(o)) return JS_FALSE;
  for (jsval q = p; js_is_object(q); q = jsos_slots(q)[OBJ_PROTO])
    if (q == o) return JS_FALSE;
  jsos_slot_set(o, OBJ_PROTO, p);
  jsos_protos_changed();
  return JS_TRUE;
}

JSOS_AGENT jsval jsos_global_Reflect;

static void reflect_init(void) {
  jsos_gc_add_root(&jsos_global_Reflect);
  jsval r = jsos_global_Reflect = jsos_object_new();
  const jsos_fn_desc *methods[] = {
      &reflect_define_property_desc, &reflect_delete_property_desc, &reflect_apply_desc,
      &reflect_construct_desc,       &reflect_get_desc,             &reflect_get_own_property_descriptor_desc,
      &reflect_get_prototype_of_desc, &reflect_has_desc,            &reflect_is_extensible_desc,
      &reflect_own_keys_desc,        &reflect_prevent_extensions_desc, &reflect_set_desc,
      &reflect_set_prototype_of_desc,
  };
  for (size_t i = 0; i < sizeof methods / sizeof methods[0]; i++) jsos_method(r, methods[i]);
  jsos_to_string_tag(r, "Reflect");
}

// ---------------------------------------------------------------- Array

static jsval array_from_args(uint64_t argc, const jsval *argv) {
  if (argc == 1 && js_is_number(argv[0])) {
    double d = js_as_double(argv[0]);
    if (!(d >= 0 && d <= 4294967295.0) || d != (double)(uint32_t)d) jsos_throw_message("RangeError: Invalid array length");
    return jsos_array_new((uint64_t)d);
  }
  return jsos_rest_array(argc, argv, 0);
}

NATIVE_CTOR(array_call, "Array", 1, array_construct) { return array_from_args(argc, argv); }
static jsval array_construct(JSOS_UNUSED jsval f, JSOS_UNUSED jsval self, uint64_t argc, const jsval *argv) {
  return array_from_args(argc, argv);
}
NATIVE(array_is_array, "isArray", 1) {
  jsval v = ARG(0);
  return js_bool(js_is_object(v) && jsos_class(v) == JSOS_CLASS_ARRAY);
}
NATIVE(array_of, "of", 0) { return jsos_rest_array(argc, argv, 0); }

JSOS_STATIC_STRING(s_next, "next");
JSOS_STATIC_STRING(s_done, "done");
JSOS_STATIC_STRING(s_value, "value");

// Array.from(items, mapFn, thisArg): iterables (by Symbol.iterator) or
// array-likes (by length).
NATIVE(array_from, "from", 1) {
  jsval items = ARG(0), map = ARG(1);
  if (map != JS_UNDEFINED) require_callable(map);
  if (items == JS_NULL) jsos_throw_message("TypeError: object null is not iterable (cannot read property Symbol(Symbol.iterator))");
  if (items == JS_UNDEFINED) jsos_throw_message("TypeError: undefined is not iterable (cannot read property Symbol(Symbol.iterator))");
  jsval out = jsos_array_new(0);
  uint64_t n = 0;
  jsval method = jsos_get(items, jsos_well_known_symbol("iterator"));
  if (!js_is_nullish(method)) {
    jsval it = jsos_call(method, items, 0, 0);
    if (!js_is_object(it)) jsos_throw_message("TypeError: Result of the Symbol.iterator method is not an object");
    jsval next = jsos_get(it, JSOS_STR(s_next));
    for (;;) {
      jsval r = jsos_call(next, it, 0, 0);
      if (!js_is_object(r)) jsos_throw_with("TypeError: Iterator result ", r, " is not an object");
      if (jsos_truthy(jsos_get(r, JSOS_STR(s_done)))) return out;
      jsval v = jsos_get(r, JSOS_STR(s_value));
      if (map != JS_UNDEFINED) {
        jsval args[2] = {v, jsos_num((double)n)};
        v = jsos_call(map, ARG(2), 2, args);
      }
      SET(out, n, v);
      n++;
    }
  }
  if (js_is_string(items)) {
    // Strings iterate by code point.
    uint32_t len = jsos_string_length(items);
    for (uint32_t i = 0; i < len; n++) {
      uint16_t u[2] = {jsos_string_at(items, i), 0};
      uint32_t w = 1;
      if (u[0] >= 0xD800 && u[0] < 0xDC00 && i + 1 < len) {
        u[1] = jsos_string_at(items, i + 1);
        if (u[1] >= 0xDC00 && u[1] < 0xE000) w = 2;
      }
      jsval v = jsos_string_utf16(u, w);
      i += w;
      if (map != JS_UNDEFINED) {
        jsval args[2] = {v, jsos_num((double)n)};
        v = jsos_call(map, ARG(2), 2, args);
      }
      SET(out, n, v);
    }
    return out;
  }
  uint64_t len = jsos_length_of(items);
  for (; n < len; n++) {
    jsval v = GET(items, n);
    if (map != JS_UNDEFINED) {
      jsval args[2] = {v, jsos_num((double)n)};
      v = jsos_call(map, ARG(2), 2, args);
    }
    SET(out, n, v);
  }
  return out;
}


static jsval set_length(jsval o, uint64_t n) {
  jsval len = jsos_num((double)n);
  jsos_set(o, JSOS_STR(s_length), len);
  return len;
}

// Array.prototype.push as it was made (a root): compiled code appends in
// place when a call's function is this one (compiled.h, jsosf_push1).
JSOS_AGENT jsval jsos_array_push_fn;

NATIVE(array_push, "push", 1) {
  if (jsos_array_append(self, argc, argv)) return jsos_num((double)jsos_slots(self)[OBJ_LENGTH]);
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  for (uint64_t i = 0; i < argc; i++) SET(o, len + i, argv[i]);
  return set_length(o, len + argc);
}

NATIVE(array_pop, "pop", 0) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  if (len == 0) {
    set_length(o, 0);
    return JS_UNDEFINED;
  }
  jsval v = GET(o, len - 1);
  DEL(o, len - 1);
  set_length(o, len - 1);
  return v;
}

// Move elements [from, from+count) to start at `to`, keeping holes.
static void move_elements(jsval o, uint64_t from, uint64_t to, uint64_t count) {
  if (to < from) {
    for (uint64_t k = 0; k < count; k++) {
      if (HAS(o, from + k)) SET(o, to + k, GET(o, from + k));
      else DEL(o, to + k);
    }
  } else {
    for (uint64_t k = count; k-- > 0;) {
      if (HAS(o, from + k)) SET(o, to + k, GET(o, from + k));
      else DEL(o, to + k);
    }
  }
}

NATIVE(array_shift, "shift", 0) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  if (len == 0) {
    set_length(o, 0);
    return JS_UNDEFINED;
  }
  jsval first = GET(o, 0);
  move_elements(o, 1, 0, len - 1);
  DEL(o, len - 1);
  set_length(o, len - 1);
  return first;
}

NATIVE(array_unshift, "unshift", 1) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  if (argc) {
    move_elements(o, 0, argc, len);
    for (uint64_t i = 0; i < argc; i++) SET(o, i, argv[i]);
  }
  return set_length(o, len + argc);
}

NATIVE(array_slice, "slice", 2) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  uint64_t start = jsos_relative_index(ARG(0), len, 0), end = jsos_relative_index(ARG(1), len, len);
  jsval out = jsos_array_new(0);
  uint64_t n = 0;
  for (uint64_t k = start; k < end; k++, n++)
    if (HAS(o, k)) SET(out, n, GET(o, k));
  set_length(out, n);
  return out;
}

NATIVE(array_splice, "splice", 2) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  uint64_t start = jsos_relative_index(ARG(0), len, 0);
  uint64_t del;
  if (argc == 0) del = 0;
  else if (argc == 1) del = len - start;
  else {
    double d = jsos_to_integer(argv[1]);
    del = d < 0 ? 0 : d > (double)(len - start) ? len - start : (uint64_t)d;
  }
  uint64_t items = argc > 2 ? argc - 2 : 0;
  jsval removed = jsos_array_new(0);
  for (uint64_t k = 0; k < del; k++)
    if (HAS(o, start + k)) SET(removed, k, GET(o, start + k));
  set_length(removed, del);
  if (items < del) {
    move_elements(o, start + del, start + items, len - start - del);
    for (uint64_t k = len; k > len - del + items; k--) DEL(o, k - 1);
  } else if (items > del) {
    move_elements(o, start + del, start + items, len - start - del);
  }
  for (uint64_t i = 0; i < items; i++) SET(o, start + i, argv[2 + i]);
  set_length(o, len - del + items);
  return removed;
}

NATIVE(array_copy_within, "copyWithin", 2) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  uint64_t to = jsos_relative_index(ARG(0), len, 0), start = jsos_relative_index(ARG(1), len, 0);
  uint64_t end = jsos_relative_index(ARG(2), len, len);
  if (end <= start) return o;
  move_elements(o, start, to, end - start < len - to ? end - start : len - to);
  return o;
}

static int same_value_zero(jsval a, jsval b) {
  if (js_is_number(a) && js_is_number(b)) {
    double x = js_as_double(a), y = js_as_double(b);
    return x == y || (x != x && y != y);
  }
  return jsos_strict_eq(a, b) == JS_TRUE;
}

NATIVE(array_index_of, "indexOf", 1) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  for (uint64_t k = jsos_relative_index(ARG(1), len, 0); k < len; k++)
    if (HAS(o, k) && jsos_strict_eq(GET(o, k), ARG(0)) == JS_TRUE) return jsos_num((double)k);
  return jsos_num(-1);
}

NATIVE(array_last_index_of, "lastIndexOf", 1) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  if (len == 0) return jsos_num(-1);
  double from = argc > 1 ? jsos_to_integer(argv[1]) : (double)len - 1;
  if (from < 0) from += (double)len;
  if (from < 0) return jsos_num(-1);
  if (from > (double)len - 1) from = (double)len - 1;
  for (uint64_t k = (uint64_t)from + 1; k-- > 0;)
    if (HAS(o, k) && jsos_strict_eq(GET(o, k), ARG(0)) == JS_TRUE) return jsos_num((double)k);
  return jsos_num(-1);
}

NATIVE(array_includes, "includes", 1) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  for (uint64_t k = jsos_relative_index(ARG(1), len, 0); k < len; k++)
    if (same_value_zero(GET(o, k), ARG(0))) return JS_TRUE;
  return JS_FALSE;
}

// Arrays being joined, so that a cycle joins to "" as in V8.
static JSOS_AGENT jsval joining[128];
static JSOS_AGENT int joining_depth;

// The elements of `self` with `separator` between them: their toString()s, or their toLocaleString()s.
static jsval join(jsval self, jsval separator, int locale) {
  jsval o = to_object(self);
  for (int i = 0; i < joining_depth; i++)
    if (joining[i] == o) return JSOS_STR(s_empty);
  if (joining_depth == (int)(sizeof joining / sizeof joining[0])) jsos_throw_message("RangeError: Maximum call stack size exceeded");
  uint64_t len = jsos_length_of(o);
  jsval sep = separator == JS_UNDEFINED ? JSOS_STR(s_comma) : jsos_to_string(separator);
  // An element's toString may throw: then o is no longer being joined.
  int depth = joining_depth;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    joining_depth = depth;
    jsos_throw(jsos_caught());
  }
  joining[joining_depth++] = o;
  jsos_strbuf out;
  jsos_strbuf_init(&out);
  for (uint64_t k = 0; k < len; k++) {
    if (k) jsos_strbuf_append(&out, sep);
    jsval v = GET(o, k);
    if (js_is_nullish(v)) continue;
    if (locale) v = jsos_call(jsos_get(v, JSOS_STR(s_to_locale_string)), v, 0, 0);
    jsos_strbuf_append(&out, jsos_to_string(v));
  }
  jsval s = jsos_strbuf_finish(&out);
  JSOS_TRY_END(&h);
  joining_depth--;
  return s;
}
NATIVE(array_join, "join", 1) { return join(self, ARG(0), 0); }
NATIVE(array_to_locale_string, "toLocaleString", 0) { return join(self, JS_UNDEFINED, 1); }

NATIVE(array_to_string, "toString", 0) {
  jsval o = to_object(self);
  jsval join = jsos_get(o, JSOS_STR(s_join));
  if (js_is_function(join)) return jsos_call(join, o, 0, 0);
  return builtin_tag(o);
}

NATIVE(array_reverse, "reverse", 0) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  for (uint64_t lo = 0, hi = len ? len - 1 : 0; lo < hi; lo++, hi--) {
    int has_lo = HAS(o, lo), has_hi = HAS(o, hi);
    jsval vl = has_lo ? GET(o, lo) : JS_UNDEFINED, vh = has_hi ? GET(o, hi) : JS_UNDEFINED;
    if (has_hi) SET(o, lo, vh);
    else DEL(o, lo);
    if (has_lo) SET(o, hi, vl);
    else DEL(o, hi);
  }
  return o;
}

NATIVE(array_concat, "concat", 1) {
  jsval out = jsos_array_new(0);
  uint64_t n = 0;
  for (uint64_t a = 0; a <= argc; a++) {
    jsval e = a == 0 ? to_object(self) : argv[a - 1];
    if (js_is_object(e) && jsos_class(e) == JSOS_CLASS_ARRAY) {  // IsConcatSpreadable
      uint64_t len = jsos_length_of(e);
      for (uint64_t k = 0; k < len; k++)
        if (HAS(e, k)) SET(out, n + k, GET(e, k));
      n += len;
    } else {
      SET(out, n++, e);
    }
  }
  set_length(out, n);
  return out;
}

NATIVE(array_fill, "fill", 1) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  uint64_t start = jsos_relative_index(ARG(1), len, 0), end = jsos_relative_index(ARG(2), len, len);
  for (uint64_t k = start; k < end; k++) SET(o, k, ARG(0));
  return o;
}

NATIVE(array_at, "at", 1) {
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  double d = jsos_to_integer(ARG(0));
  if (d < 0) d += (double)len;
  if (d < 0 || d >= (double)len) return JS_UNDEFINED;
  return GET(o, (uint64_t)d);
}

// Call the callback for element k: f.call(thisArg, value, k, o).
static jsval visit(jsval f, jsval this_arg, jsval v, uint64_t k, jsval o) {
  jsval args[3] = {v, jsos_num((double)k), o};
  return jsos_call(f, this_arg, 3, args);
}

NATIVE(array_for_each, "forEach", 1) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  for (uint64_t k = 0; k < len; k++)
    if (HAS(o, k)) visit(f, ARG(1), GET(o, k), k, o);
  return JS_UNDEFINED;
}

NATIVE(array_map, "map", 1) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  jsval out = jsos_array_new(len);
  for (uint64_t k = 0; k < len; k++)
    if (HAS(o, k)) SET(out, k, visit(f, ARG(1), GET(o, k), k, o));
  return out;
}

NATIVE(array_filter, "filter", 1) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  jsval out = jsos_array_new(0);
  uint64_t n = 0;
  for (uint64_t k = 0; k < len; k++) {
    if (!HAS(o, k)) continue;
    jsval v = GET(o, k);
    if (jsos_truthy(visit(f, ARG(1), v, k, o))) SET(out, n++, v);
  }
  return out;
}

// FlattenIntoArray: source's elements into target from index `start`,
// arrays among them flattened `depth` more levels (mapped first, if
// `mapper` is a function). Returns the next index.
static uint64_t flatten_into(jsval target, jsval source, uint64_t start, double depth, jsval mapper, jsval this_arg) {
  uint64_t len = jsos_length_of(source);
  for (uint64_t k = 0; k < len; k++) {
    if (!HAS(source, k)) continue;
    jsval e = GET(source, k);
    if (mapper != JS_UNDEFINED) e = visit(mapper, this_arg, e, k, source);
    if (depth > 0 && js_is_object(e) && jsos_class(e) == JSOS_CLASS_ARRAY) {
      start = flatten_into(target, e, start, depth - 1, JS_UNDEFINED, JS_UNDEFINED);
    } else {
      SET(target, start, e);
      start++;
    }
  }
  return start;
}

NATIVE(array_flat, "flat", 0) {
  jsval o = to_object(self);
  double depth = ARG(0) == JS_UNDEFINED ? 1 : jsos_to_integer(ARG(0));
  if (depth < 0) depth = 0;
  jsval out = jsos_array_new(0);
  flatten_into(out, o, 0, depth, JS_UNDEFINED, JS_UNDEFINED);
  return out;
}

NATIVE(array_flat_map, "flatMap", 1) {
  jsval o = to_object(self), f = ARG(0);
  if (!js_is_function(f)) {
    // V8's words for a value called that isn't a function, from no call site.
    if (js_is_object(f) || js_is_symbol(f)) jsos_throw_message(js_is_symbol(f) ? "TypeError: symbol is not a function" : "TypeError: object is not a function");
    if (f == JS_UNDEFINED) jsos_throw_message("TypeError: undefined is not a function");
    if (f == JS_NULL) jsos_throw_message("TypeError: object null is not a function");
    if (js_is_string(f)) jsos_throw_with("TypeError: string \"", f, "\" is not a function");
    jsos_throw_with(js_is_number(f) ? "TypeError: number " : "TypeError: boolean ", f, " is not a function");
  }
  jsval out = jsos_array_new(0);
  flatten_into(out, o, 0, 1, f, ARG(1));
  return out;
}

NATIVE(array_some, "some", 1) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  for (uint64_t k = 0; k < len; k++)
    if (HAS(o, k) && jsos_truthy(visit(f, ARG(1), GET(o, k), k, o))) return JS_TRUE;
  return JS_FALSE;
}

NATIVE(array_every, "every", 1) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  for (uint64_t k = 0; k < len; k++)
    if (HAS(o, k) && !jsos_truthy(visit(f, ARG(1), GET(o, k), k, o))) return JS_FALSE;
  return JS_TRUE;
}

// find, findIndex, findLast, findLastIndex: holes are visited as undefined.
static jsval find(jsval self, uint64_t argc, const jsval *argv, int last, int want_index) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  for (uint64_t i = 0; i < len; i++) {
    uint64_t k = last ? len - 1 - i : i;
    jsval v = GET(o, k);
    if (jsos_truthy(visit(f, ARG(1), v, k, o))) return want_index ? jsos_num((double)k) : v;
  }
  return want_index ? jsos_num(-1) : JS_UNDEFINED;
}
NATIVE(array_find, "find", 1) { return find(self, argc, argv, 0, 0); }
NATIVE(array_find_index, "findIndex", 1) { return find(self, argc, argv, 0, 1); }
NATIVE(array_find_last, "findLast", 1) { return find(self, argc, argv, 1, 0); }
NATIVE(array_find_last_index, "findLastIndex", 1) { return find(self, argc, argv, 1, 1); }

static jsval reduce(jsval self, uint64_t argc, const jsval *argv, int right) {
  jsval o = to_object(self), f = ARG(0);
  uint64_t len = jsos_length_of(o);
  require_callable(f);
  uint64_t i = 0;
  jsval acc = JS_UNDEFINED;
  if (argc >= 2) {
    acc = argv[1];
  } else {
    for (; i < len && !HAS(o, right ? len - 1 - i : i); i++) {}
    if (i == len) jsos_throw_message("TypeError: Reduce of empty array with no initial value");
    acc = GET(o, right ? len - 1 - i : i);
    i++;
  }
  for (; i < len; i++) {
    uint64_t k = right ? len - 1 - i : i;
    if (!HAS(o, k)) continue;
    jsval args[4] = {acc, GET(o, k), jsos_num((double)k), o};
    acc = jsos_call(f, JS_UNDEFINED, 4, args);
  }
  return acc;
}
NATIVE(array_reduce, "reduce", 1) { return reduce(self, argc, argv, 0); }
NATIVE(array_reduce_right, "reduceRight", 1) { return reduce(self, argc, argv, 1); }

// SortCompare: undefined last, then by comparefn or by ToString.
static int sort_less(jsval cmp, jsval a, jsval b) {
  if (a == JS_UNDEFINED) return 0;
  if (b == JS_UNDEFINED) return 1;
  if (cmp != JS_UNDEFINED) {
    jsval args[2] = {b, a};
    double d = js_to_number(jsos_call(cmp, JS_UNDEFINED, 2, args));
    return d > 0;  // b > a, i.e. a sorts first; NaN and 0 keep order
  }
  return jsos_string_cmp(jsos_to_string(a), jsos_to_string(b)) < 0;
}

// Stable merge sort of v[0..n) using tmp, which are in the VALUES cells vc
// and tc: the comparisons can collect, so each store into them is followed
// by a barrier (gc.h).
static void merge_sort(jsval cmp, jsval *v, jsval *tmp, uint64_t n, jsos_cell *vc, jsos_cell *tc) {
  if (n < 2) return;
  uint64_t mid = n / 2;
  merge_sort(cmp, v, tmp, mid, vc, tc);
  merge_sort(cmp, v + mid, tmp, n - mid, vc, tc);
  uint64_t i = 0, j = mid, k = 0;
  while (i < mid && j < n) {
    tmp[k++] = sort_less(cmp, v[j], v[i]) ? v[j++] : v[i++];
    jsos_gc_barrier(tc);
  }
  while (i < mid) tmp[k++] = v[i++];
  while (j < n) tmp[k++] = v[j++];
  jsos_gc_barrier(tc);
  for (k = 0; k < n; k++) v[k] = tmp[k];
  jsos_gc_barrier(vc);
}

NATIVE(array_sort, "sort", 1) {
  jsval cmp = ARG(0);
  if (cmp != JS_UNDEFINED) require_callable(cmp);
  jsval o = to_object(self);
  uint64_t len = jsos_length_of(o);
  if (len > (1u << 24)) jsos_trap("sorting more than 2^24 elements is not supported yet");
  jsval items = jsos_env_new(len), tmp = jsos_env_new(len);
  uint64_t n = 0;
  for (uint64_t k = 0; k < len; k++)
    if (HAS(o, k)) jsos_cell_set(js_as_cell(items), (uint32_t)n++, GET(o, k));
  merge_sort(cmp, jsos_cell_values(js_as_cell(items)), jsos_cell_values(js_as_cell(tmp)), n, js_as_cell(items), js_as_cell(tmp));
  for (uint64_t k = 0; k < n; k++) SET(o, k, jsos_cell_values(js_as_cell(items))[k]);
  for (uint64_t k = n; k < len; k++) DEL(o, k);
  return o;
}

// ---------------------------------------------------------------- String

// The string `this` (TODO: wrapper objects).
jsval jsos_this_string(jsval self, const char *method) {
  require_object_coercible(self, method);
  return jsos_to_string(self);
}

jsval jsos_substring(jsval s, uint64_t from, uint64_t to) {
  if (from >= to) return JSOS_STR(s_empty);
  if (from == 0 && to == jsos_string_length(s)) return s;
  jsos_cell *c = js_as_cell(s);
  if (c->kind == JSOS_CELL_STR8) return jsos_string_latin1(jsos_cell_bytes(c) + from, (uint32_t)(to - from));
  return jsos_string_utf16((const uint16_t *)jsos_cell_bytes(c) + from, (uint32_t)(to - from));
}

// Index of `pat` in `s` at or after `from`, or -1.
int64_t jsos_string_find(jsval s, jsval pat, uint64_t from) {
  uint32_t n = jsos_string_length(s), m = jsos_string_length(pat);
  for (uint64_t i = from; i + m <= n; i++) {
    uint32_t j = 0;
    while (j < m && jsos_string_at(s, (uint32_t)(i + j)) == jsos_string_at(pat, j)) j++;
    if (j == m) return (int64_t)i;
  }
  return -1;
}

static int is_space(uint16_t c) {
  return (c >= 9 && c <= 13) || c == 0x20 || c == 0xA0 || c == 0x1680 || (c >= 0x2000 && c <= 0x200A) ||
         c == 0x2028 || c == 0x2029 || c == 0x202F || c == 0x205F || c == 0x3000 || c == 0xFEFF;
}

NATIVE(string_to_string, "toString", 0) {
  if (!js_is_string(self)) jsos_throw_message("TypeError: String.prototype.toString requires that 'this' be a String");
  return self;
}
NATIVE(string_value_of, "valueOf", 0) {
  if (!js_is_string(self)) jsos_throw_message("TypeError: String.prototype.valueOf requires that 'this' be a String");
  return self;
}
NATIVE(string_call, "String", 1) {
  if (!argc) return JSOS_STR(s_empty);
  return js_is_symbol(argv[0]) ? jsos_symbol_string(argv[0]) : jsos_to_string(argv[0]);
}
// String.fromCharCode(...codes): each ToUint16.
NATIVE(string_from_char_code, "fromCharCode", 1) {
  uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)argc * 2 + 2));
  for (uint32_t i = 0; i < argc; i++) buf[i] = (uint16_t)jsos_to_uint32(argv[i]);
  return jsos_string_utf16(buf, (uint32_t)argc);
}
// String.fromCodePoint(...points): RangeError unless each is an integer in
// [0, 0x10FFFF]; those past 0xFFFF become surrogate pairs.
// String.raw(strings, ...subs): strings.raw's pieces with the substitutions between.
NATIVE(string_raw, "raw", 1) {
  JSOS_STATIC_STRING(s_raw_key, "raw");
  jsval raw = to_object(jsos_get(to_object(ARG(0)), JSOS_STR(s_raw_key)));
  uint64_t len = jsos_length_of(raw);
  jsos_strbuf out;
  jsos_strbuf_init(&out);
  for (uint64_t i = 0; i < len; i++) {
    jsos_strbuf_append(&out, jsos_to_string(GET(raw, i)));
    if (i + 1 < len && i + 1 < argc) jsos_strbuf_append(&out, jsos_to_string(argv[i + 1]));
  }
  return jsos_strbuf_finish(&out);
}
NATIVE(string_from_code_point, "fromCodePoint", 1) {
  uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)argc * 4 + 2));
  uint32_t n = 0;
  for (uint32_t i = 0; i < argc; i++) {
    double d = js_to_number(argv[i]);
    if (!(d >= 0 && d <= 0x10FFFF) || d != (double)(uint32_t)d) jsos_throw_with("RangeError: Invalid code point ", argv[i], "");
    uint32_t cp = (uint32_t)d;
    if (cp < 0x10000) {
      buf[n++] = (uint16_t)cp;
    } else {
      cp -= 0x10000;
      buf[n++] = (uint16_t)(0xD800 | cp >> 10);
      buf[n++] = (uint16_t)(0xDC00 | (cp & 0x3FF));
    }
  }
  return jsos_string_utf16(buf, n);
}
NATIVE(string_char_at, "charAt", 1) {
  jsval s = jsos_this_string(self, "String.prototype.charAt");
  double d = jsos_to_integer(ARG(0));
  if (d < 0 || d >= jsos_string_length(s)) return JSOS_STR(s_empty);
  return jsos_substring(s, (uint64_t)d, (uint64_t)d + 1);
}
NATIVE(string_char_code_at, "charCodeAt", 1) {
  jsval s = jsos_this_string(self, "String.prototype.charCodeAt");
  double d = jsos_to_integer(ARG(0));
  if (d < 0 || d >= jsos_string_length(s)) return JS_CANON_NAN;
  return jsos_num(jsos_string_at(s, (uint32_t)d));
}
NATIVE(string_at, "at", 1) {
  jsval s = jsos_this_string(self, "String.prototype.at");
  uint32_t len = jsos_string_length(s);
  double d = jsos_to_integer(ARG(0));
  if (d < 0) d += len;
  if (d < 0 || d >= len) return JS_UNDEFINED;
  return jsos_substring(s, (uint64_t)d, (uint64_t)d + 1);
}
NATIVE(string_index_of, "indexOf", 1) {
  jsval s = jsos_this_string(self, "String.prototype.indexOf"), pat = jsos_to_string(ARG(0));
  double d = jsos_to_integer(ARG(1));
  uint32_t len = jsos_string_length(s);
  uint64_t from = d < 0 ? 0 : d > len ? len : (uint64_t)d;
  return jsos_num((double)jsos_string_find(s, pat, from));
}
NATIVE(string_last_index_of, "lastIndexOf", 1) {
  jsval s = jsos_this_string(self, "String.prototype.lastIndexOf"), pat = jsos_to_string(ARG(0));
  uint32_t len = jsos_string_length(s), m = jsos_string_length(pat);
  double pos = js_to_number(ARG(1));
  double d = pos != pos ? __builtin_inf() : jsos_to_integer(ARG(1));
  int64_t start = d < 0 ? 0 : d > len ? len : (int64_t)d;
  if (start + m > len) start = (int64_t)len - m;
  for (int64_t i = start; i >= 0; i--)
    if (jsos_string_find(s, pat, (uint64_t)i) == i) return jsos_num((double)i);
  return jsos_num(-1);
}
// includes, startsWith and endsWith take strings: a RegExp is a TypeError.
static void not_regexp(jsval v, const char *method) {
  if (!jsos_is_regexp(v)) return;
  static JSOS_AGENT char buf[128];
  size_t n = 0;
  const char *parts[] = {"TypeError: First argument to String.prototype.", method, " must not be a regular expression"};
  for (int p = 0; p < 3; p++)
    for (const char *c = parts[p]; *c && n < sizeof buf - 1; c++) buf[n++] = *c;
  buf[n] = 0;
  jsos_throw_message(buf);
}
NATIVE(string_includes, "includes", 1) {
  jsval s = jsos_this_string(self, "String.prototype.includes");
  not_regexp(ARG(0), "includes");
  jsval pat = jsos_to_string(ARG(0));
  double d = jsos_to_integer(ARG(1));
  uint32_t len = jsos_string_length(s);
  return js_bool(jsos_string_find(s, pat, d < 0 ? 0 : d > len ? len : (uint64_t)d) >= 0);
}
NATIVE(string_starts_with, "startsWith", 1) {
  jsval s = jsos_this_string(self, "String.prototype.startsWith");
  not_regexp(ARG(0), "startsWith");
  jsval pat = jsos_to_string(ARG(0));
  double d = jsos_to_integer(ARG(1));
  uint32_t len = jsos_string_length(s), m = jsos_string_length(pat);
  uint64_t start = d < 0 ? 0 : d > len ? len : (uint64_t)d;
  if (start + m > len) return JS_FALSE;
  return js_bool(jsos_string_eq(jsos_substring(s, start, start + m), pat) || m == 0);
}
NATIVE(string_ends_with, "endsWith", 1) {
  jsval s = jsos_this_string(self, "String.prototype.endsWith");
  not_regexp(ARG(0), "endsWith");
  jsval pat = jsos_to_string(ARG(0));
  uint32_t len = jsos_string_length(s), m = jsos_string_length(pat);
  double d = ARG(1) == JS_UNDEFINED ? len : jsos_to_integer(ARG(1));
  uint64_t end = d < 0 ? 0 : d > len ? len : (uint64_t)d;
  if (m > end) return JS_FALSE;
  return js_bool(m == 0 || jsos_string_eq(jsos_substring(s, end - m, end), pat));
}
NATIVE(string_slice, "slice", 2) {
  jsval s = jsos_this_string(self, "String.prototype.slice");
  uint64_t len = jsos_string_length(s);
  return jsos_substring(s, jsos_relative_index(ARG(0), len, 0), jsos_relative_index(ARG(1), len, len));
}
// Annex B: `length` characters from `start`, which counts from the end if it's negative.
NATIVE(string_substr, "substr", 2) {
  jsval s = jsos_this_string(self, "String.prototype.substr");
  uint64_t len = jsos_string_length(s), start = jsos_relative_index(ARG(0), len, 0);
  double n = ARG(1) == JS_UNDEFINED ? (double)len : jsos_to_integer(ARG(1));
  if (n <= 0) return JSOS_STR(s_empty);
  return jsos_substring(s, start, n > (double)(len - start) ? len : start + (uint64_t)n);
}
NATIVE(string_substring, "substring", 2) {
  jsval s = jsos_this_string(self, "String.prototype.substring");
  uint32_t len = jsos_string_length(s);
  double a = jsos_to_integer(ARG(0)), b = ARG(1) == JS_UNDEFINED ? len : jsos_to_integer(ARG(1));
  a = a < 0 ? 0 : a > len ? len : a;
  b = b < 0 ? 0 : b > len ? len : b;
  return a < b ? jsos_substring(s, (uint64_t)a, (uint64_t)b) : jsos_substring(s, (uint64_t)b, (uint64_t)a);
}
static jsval trim(jsval self, int start, int end, const char *method) {
  jsval s = jsos_this_string(self, method);
  uint32_t lo = 0, hi = jsos_string_length(s);
  if (start) while (lo < hi && is_space(jsos_string_at(s, lo))) lo++;
  if (end) while (hi > lo && is_space(jsos_string_at(s, hi - 1))) hi--;
  return jsos_substring(s, lo, hi);
}
NATIVE(string_trim, "trim", 0) { return trim(self, 1, 1, "String.prototype.trim"); }
NATIVE(string_trim_start, "trimStart", 0) { return trim(self, 1, 0, "String.prototype.trimStart"); }
NATIVE(string_trim_end, "trimEnd", 0) { return trim(self, 0, 1, "String.prototype.trimEnd"); }
// Case mapping, Unicode's (the full mappings, ß to SS, and the final sigma),
// as V8 does it: the tables are made from node's (casemap.h). Latin-1 strings
// take a short way, as they're most of them.
static uint32_t case_simple(const jsos_case_run *t, uint32_t n, uint32_t c) {
  uint32_t lo = 0, hi = n;  // the last run starting at or before c
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    if (t[mid].lo <= c) lo = mid + 1;
    else hi = mid;
  }
  if (lo == 0) return c;
  const jsos_case_run *r = &t[lo - 1];
  uint32_t off = c - r->lo;
  if (off % r->stride || off / r->stride >= r->len) return c;
  return (uint32_t)((int32_t)c + r->delta);
}
static const jsos_case_special *case_special(const jsos_case_special *t, uint32_t n, uint32_t c) {
  uint32_t lo = 0, hi = n;
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    if (t[mid].cp < c) lo = mid + 1;
    else hi = mid;
  }
  return lo < n && t[lo].cp == c ? &t[lo] : 0;
}
static int case_has(const uint32_t (*t)[2], uint32_t n, uint32_t c) {
  uint32_t lo = 0, hi = n;
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    if (t[mid][1] < c) lo = mid + 1;
    else hi = mid;
  }
  return lo < n && t[lo][0] <= c;
}
#define COUNT(a) (uint32_t)(sizeof(a) / sizeof((a)[0]))
// The code point at unit i of s (a lone surrogate is itself), and its length in units.
static uint32_t code_point_at(jsval s, uint32_t len, uint32_t i, uint32_t *units) {
  uint16_t u = jsos_string_at(s, i);
  *units = 1;
  if (u >= 0xD800 && u <= 0xDBFF && i + 1 < len) {
    uint16_t v = jsos_string_at(s, i + 1);
    if (v >= 0xDC00 && v <= 0xDFFF) {
      *units = 2;
      return 0x10000 + ((uint32_t)(u - 0xD800) << 10) + (v - 0xDC00);
    }
  }
  return u;
}
// Whether the capital sigma at unit i ends a word (Final_Sigma): a cased
// letter before it and none after it, case-ignorables skipped on both sides.
static int final_sigma(jsval s, uint32_t len, uint32_t i) {
  int before = 0;
  for (uint32_t j = i; j > 0;) {
    uint32_t c = jsos_string_at(s, j - 1), n = 1;
    if (c >= 0xDC00 && c <= 0xDFFF && j >= 2) {
      uint16_t h = jsos_string_at(s, j - 2);
      if (h >= 0xD800 && h <= 0xDBFF) {
        c = 0x10000 + ((uint32_t)(h - 0xD800) << 10) + (c - 0xDC00);
        n = 2;
      }
    }
    j -= n;
    if (case_has(jsos_case_ignorable, COUNT(jsos_case_ignorable), c)) continue;
    before = case_has(jsos_cased, COUNT(jsos_cased), c);
    break;
  }
  if (!before) return 0;
  for (uint32_t j = i + 1; j < len;) {
    uint32_t n;
    uint32_t c = code_point_at(s, len, j, &n);
    j += n;
    if (case_has(jsos_case_ignorable, COUNT(jsos_case_ignorable), c)) continue;
    return !case_has(jsos_cased, COUNT(jsos_cased), c);
  }
  return 1;
}
static jsval change_case(jsval self, int upper, const char *method) {
  jsval s = jsos_this_string(self, method);
  uint32_t len = jsos_string_length(s);
  if (js_as_cell(s)->kind == JSOS_CELL_STR8) {
    // Two units for each at most (ß -> SS).
    uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, len * 4 + 2));
    uint32_t n = 0;
    for (uint32_t i = 0; i < len; i++) {
      uint16_t u = jsos_string_at(s, i);
      if (upper) {
        if ((u >= 'a' && u <= 'z') || (u >= 0xE0 && u <= 0xFE && u != 0xF7)) u -= 0x20;
        else if (u == 0xFF) u = 0x178;
        else if (u == 0xB5) u = 0x39C;
        else if (u == 0xDF) {
          buf[n++] = 'S';
          u = 'S';
        }
      } else if ((u >= 'A' && u <= 'Z') || (u >= 0xC0 && u <= 0xDE && u != 0xD7)) {
        u += 0x20;
      }
      buf[n++] = u;
    }
    if (n > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
    return jsos_string_utf16(buf, n);
  }
  // A unit maps to three at most (casemap.mjs checks).
  uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, len * 6 + 2));
  const jsos_case_run *runs = upper ? jsos_upper_runs : jsos_lower_runs;
  uint32_t nruns = upper ? COUNT(jsos_upper_runs) : COUNT(jsos_lower_runs);
  const jsos_case_special *specials = upper ? jsos_upper_specials : jsos_lower_specials;
  uint32_t nspecials = upper ? COUNT(jsos_upper_specials) : COUNT(jsos_lower_specials);
  uint32_t n = 0;
  for (uint32_t i = 0; i < len;) {
    uint32_t units;
    uint32_t c = code_point_at(s, len, i, &units);
    const jsos_case_special *sp;
    if (!upper && c == 0x3A3) {
      buf[n++] = final_sigma(s, len, i) ? 0x3C2 : 0x3C3;
    } else if ((sp = case_special(specials, nspecials, c))) {
      for (uint32_t k = 0; k < sp->n; k++) buf[n++] = sp->units[k];
    } else {
      uint32_t m = case_simple(runs, nruns, c);
      if (m >= 0x10000) {
        buf[n++] = (uint16_t)(0xD800 + ((m - 0x10000) >> 10));
        buf[n++] = (uint16_t)(0xDC00 + ((m - 0x10000) & 0x3FF));
      } else buf[n++] = (uint16_t)m;
    }
    i += units;
  }
  if (n > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  return jsos_string_utf16(buf, n);
}
NATIVE(string_to_upper_case, "toUpperCase", 0) { return change_case(self, 1, "String.prototype.toUpperCase"); }
NATIVE(string_to_lower_case, "toLowerCase", 0) { return change_case(self, 0, "String.prototype.toLowerCase"); }
// The locale's own mappings (Turkish, Lithuanian) aren't known: these are
// the default ones, which V8 uses too for every other locale.
NATIVE(string_to_locale_upper_case, "toLocaleUpperCase", 0) { return change_case(self, 1, "String.prototype.toLocaleUpperCase"); }
NATIVE(string_to_locale_lower_case, "toLocaleLowerCase", 0) { return change_case(self, 0, "String.prototype.toLocaleLowerCase"); }
NATIVE(string_code_point_at, "codePointAt", 1) {
  jsval s = jsos_this_string(self, "String.prototype.codePointAt");
  uint32_t len = jsos_string_length(s);
  double d = jsos_to_integer(ARG(0));
  if (d < 0 || d >= len) return JS_UNDEFINED;
  uint32_t units;
  return jsos_num(code_point_at(s, len, (uint32_t)d, &units));
}
// Normalization (NFC, NFD, NFKC, NFKD), Unicode's algorithm: decomposed
// fully, marks put in canonical order, and composed again for NFC and NFKC.
// The tables are made from node's (normalize.h). Hangul syllables are
// arithmetic. Lone surrogates are starters that stay as they are.
enum { HANGUL_S = 0xAC00, HANGUL_L = 0x1100, HANGUL_V = 0x1161, HANGUL_T = 0x11A7 };
enum { HANGUL_LN = 19, HANGUL_VN = 21, HANGUL_TN = 28, HANGUL_NN = 21 * 28, HANGUL_SN = 11172 };
static const jsos_norm_decomp *norm_decomp(const jsos_norm_decomp *t, uint32_t n, uint32_t c) {
  uint32_t lo = 0, hi = n;
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    if (t[mid].cp < c) lo = mid + 1;
    else hi = mid;
  }
  return lo < n && t[lo].cp == c ? &t[lo] : 0;
}
static uint8_t norm_class(uint32_t c) {
  if (c < 0x300) return 0;
  uint32_t lo = 0, hi = COUNT(jsos_norm_classes);
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    if (jsos_norm_classes[mid].hi < c) lo = mid + 1;
    else hi = mid;
  }
  return lo < COUNT(jsos_norm_classes) && jsos_norm_classes[lo].lo <= c ? jsos_norm_classes[lo].rank : 0;
}
// What a and b compose to (0: nothing).
static uint32_t norm_pair(uint32_t a, uint32_t b) {
  if (a >= HANGUL_L && a < HANGUL_L + HANGUL_LN && b >= HANGUL_V && b < HANGUL_V + HANGUL_VN)
    return HANGUL_S + ((a - HANGUL_L) * HANGUL_VN + (b - HANGUL_V)) * HANGUL_TN;
  if (a >= HANGUL_S && a < HANGUL_S + HANGUL_SN && (a - HANGUL_S) % HANGUL_TN == 0 && b > HANGUL_T && b < HANGUL_T + HANGUL_TN)
    return a + (b - HANGUL_T);
  uint32_t lo = 0, hi = COUNT(jsos_norm_pairs);
  while (lo < hi) {
    uint32_t mid = (lo + hi) / 2;
    const jsos_norm_pair *p = &jsos_norm_pairs[mid];
    if (p->a < a || (p->a == a && p->b < b)) lo = mid + 1;
    else hi = mid;
  }
  const jsos_norm_pair *p = &jsos_norm_pairs[lo];
  return lo < COUNT(jsos_norm_pairs) && p->a == a && p->b == b ? p->c : 0;
}
// The full decomposition of c, into out if it isn't null; how many code points it is.
static uint32_t norm_decompose(uint32_t c, int compat, uint32_t *out) {
  if (c >= HANGUL_S && c < HANGUL_S + HANGUL_SN) {
    uint32_t s = c - HANGUL_S, t = s % HANGUL_TN;
    if (out) {
      out[0] = HANGUL_L + s / HANGUL_NN;
      out[1] = HANGUL_V + (s % HANGUL_NN) / HANGUL_TN;
      if (t) out[2] = HANGUL_T + t;
    }
    return t ? 3 : 2;
  }
  const jsos_norm_decomp *d = 0;
  if (c >= 0xA0) {
    if (compat) d = norm_decomp(jsos_norm_compat, COUNT(jsos_norm_compat), c);
    if (!d) d = norm_decomp(jsos_norm_canonical, COUNT(jsos_norm_canonical), c);
  }
  if (!d) {
    if (out) out[0] = c;
    return 1;
  }
  if (out)
    for (uint32_t k = 0; k < d->n; k++) out[k] = jsos_norm_pool[d->off + k];
  return d->n;
}
static jsval normalize(jsval s, int compose, int compat) {
  uint32_t len = jsos_string_length(s);
  // What none of the forms changes (below U+00A0), or NFC doesn't (below U+0300: starters that compose with nothing).
  uint32_t stable = compose && !compat ? 0x300 : 0xA0, i = 0;
  while (i < len && jsos_string_at(s, i) < stable) i++;
  if (i == len) return s;
  uint32_t n = 0, units;
  for (uint32_t j = 0; j < len; j += units) n += norm_decompose(code_point_at(s, len, j, &units), compat, 0);
  uint32_t *cp = (uint32_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, n * 4 + 4));
  uint32_t m = 0;
  for (uint32_t j = 0; j < len; j += units) m += norm_decompose(code_point_at(s, len, j, &units), compat, cp + m);
  // Canonical order: each mark moved back past those of a greater class (stably).
  for (uint32_t j = 1; j < n; j++) {
    uint32_t c = cp[j];
    uint8_t cc = norm_class(c);
    if (!cc) continue;
    uint32_t k = j;
    while (k > 0 && norm_class(cp[k - 1]) > cc) {
      cp[k] = cp[k - 1];
      k--;
    }
    cp[k] = c;
  }
  if (compose) {
    // A mark composes with the last starter unless something of its class or
    // greater came between; a starter only if it comes right after it.
    uint32_t out = 0, last = 0;
    int64_t starter = -1;
    for (uint32_t j = 0; j < n; j++) {
      uint32_t c = cp[j];
      uint8_t cc = norm_class(c);
      if (starter >= 0 && (last < cc || (last == 0 && out - 1 == (uint32_t)starter))) {
        uint32_t p = norm_pair(cp[starter], c);
        if (p) {
          cp[starter] = p;
          continue;
        }
      }
      if (cc == 0) {
        starter = out;
        last = 0;
      } else last = cc;
      cp[out++] = c;
    }
    n = out;
  }
  uint32_t w = 0;
  for (uint32_t j = 0; j < n; j++) w += cp[j] >= 0x10000 ? 2 : 1;
  if (w > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, w * 2 + 2));
  w = 0;
  for (uint32_t j = 0; j < n; j++) {
    uint32_t c = cp[j];
    if (c >= 0x10000) {
      buf[w++] = (uint16_t)(0xD800 + ((c - 0x10000) >> 10));
      buf[w++] = (uint16_t)(0xDC00 + ((c - 0x10000) & 0x3FF));
    } else buf[w++] = (uint16_t)c;
  }
  return jsos_string_utf16(buf, w);
}
NATIVE(string_normalize, "normalize", 0) {
  jsval s = jsos_this_string(self, "String.prototype.normalize");
  int compose = 1, compat = 0;
  if (ARG(0) != JS_UNDEFINED) {
    jsval f = jsos_to_string(ARG(0));
    uint32_t fl = jsos_string_length(f);
    char name[5] = {0};
    for (uint32_t k = 0; k < fl && k < 4; k++) {
      uint16_t u = jsos_string_at(f, k);
      name[k] = u < 128 ? (char)u : '?';
    }
    if (fl == 3 && name[0] == 'N' && name[1] == 'F' && (name[2] == 'C' || name[2] == 'D')) compose = name[2] == 'C';
    else if (fl == 4 && name[0] == 'N' && name[1] == 'F' && name[2] == 'K' && (name[3] == 'C' || name[3] == 'D')) {
      compose = name[3] == 'C';
      compat = 1;
    } else jsos_throw_message("RangeError: The normalization form should be one of NFC, NFD, NFKC, NFKD.");
  }
  return normalize(s, compose, compat);
}
NATIVE(string_concat, "concat", 1) {
  jsval s = jsos_this_string(self, "String.prototype.concat");
  jsos_strbuf out;
  jsos_strbuf_init(&out);
  jsos_strbuf_append(&out, s);
  for (uint64_t i = 0; i < argc; i++) jsos_strbuf_append(&out, jsos_to_string(argv[i]));
  return jsos_strbuf_finish(&out);
}
NATIVE(string_repeat, "repeat", 1) {
  jsval s = jsos_this_string(self, "String.prototype.repeat");
  double n = jsos_to_integer(ARG(0));
  if (n < 0 || n == __builtin_inf()) jsos_throw_with("RangeError: Invalid count value: ", jsos_num(n), "");
  if (n * jsos_string_length(s) > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  uint32_t len = jsos_string_length(s), total = (uint32_t)n * len;
  if (!total) return JSOS_STR(s_empty);
  uint16_t *buf = (uint16_t *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, total * 2));
  for (uint32_t i = 0; i < len; i++) buf[i] = jsos_string_at(s, i);
  for (uint32_t i = len; i < total; i++) buf[i] = buf[i - len];
  return jsos_string_utf16(buf, total);
}
static jsval pad(jsval self, uint64_t argc, const jsval *argv, int at_start, const char *method) {
  jsval s = jsos_this_string(self, method);
  double max = jsos_to_integer(ARG(0));
  uint32_t len = jsos_string_length(s);
  if (max <= len) return s;
  jsval fill = ARG(1) == JS_UNDEFINED ? str(" ") : jsos_to_string(ARG(1));
  uint32_t m = jsos_string_length(fill);
  if (m == 0) return s;
  if (max > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  uint32_t need = (uint32_t)max - len;
  jsos_strbuf out;
  jsos_strbuf_init(&out);
  if (!at_start) jsos_strbuf_append(&out, s);
  for (uint32_t done = 0; done < need; done += m) jsos_strbuf_append_slice(&out, fill, 0, need - done < m ? need - done : m);
  if (at_start) jsos_strbuf_append(&out, s);
  return jsos_strbuf_finish(&out);
}
NATIVE(string_pad_start, "padStart", 2) { return pad(self, argc, argv, 1, "String.prototype.padStart"); }
NATIVE(string_pad_end, "padEnd", 2) { return pad(self, argc, argv, 0, "String.prototype.padEnd"); }
// ---------------------------------------------------------------- Number, Boolean

static double this_number(jsval self, const char *method) {
  if (!js_is_number(self)) {
    static JSOS_AGENT char buf[128];
    size_t n = 0;
    const char *parts[] = {"TypeError: ", method, " requires that 'this' be a Number"};
    for (int p = 0; p < 3; p++)
      for (const char *s = parts[p]; *s && n < sizeof buf - 1; s++) buf[n++] = *s;
    buf[n] = 0;
    jsos_throw_message(buf);
  }
  return js_as_double(self);
}

NATIVE(number_call, "Number", 1) {
  if (!argc) return jsos_num(0);
  jsval n = jsos_to_numeric(argv[0]);
  return js_is_bigint(n) ? jsos_num(jsos_bigint_to_double(n)) : n;
}
NATIVE(number_value_of, "valueOf", 0) { return jsos_num(this_number(self, "Number.prototype.valueOf")); }
NATIVE(number_to_string, "toString", 1) {
  double d = this_number(self, "Number.prototype.toString");
  double radix = ARG(0) == JS_UNDEFINED ? 10 : jsos_to_integer(ARG(0));
  if (radix < 2 || radix > 36) jsos_throw_message("RangeError: toString() radix argument must be between 2 and 36");
  if (radix == 10 || d != d || d == __builtin_inf() || d == -__builtin_inf()) return jsos_to_string(self);
  if (d != __builtin_trunc(d) || __builtin_fabs(d) > 9007199254740991.0)
    jsos_trap("Number.prototype.toString with a radix is only supported for safe integers yet");
  char buf[72];
  int n = 0, neg = d < 0;
  uint64_t u = (uint64_t)__builtin_fabs(d), r = (uint64_t)radix;
  do {
    buf[n++] = "0123456789abcdefghijklmnopqrstuvwxyz"[u % r];
    u /= r;
  } while (u);
  if (neg) buf[n++] = '-';
  for (int i = 0; i < n / 2; i++) {
    char t = buf[i];
    buf[i] = buf[n - 1 - i];
    buf[n - 1 - i] = t;
  }
  return jsos_string_latin1((const uint8_t *)buf, (uint32_t)n);
}
NATIVE(number_to_locale_string, "toLocaleString", 0) {
  double d = this_number(self, "Number.prototype.toLocaleString");
  if (d != d) return str("NaN");
  if (__builtin_isinf(d)) {
    static const uint16_t infinity[] = {'-', 0x221E};
    return jsos_string_utf16(infinity + (d > 0), 1 + (d < 0));
  }
  char buf[JSOS_TO_LOCALE_BUF];
  size_t n = jsos_number_to_locale(d, buf);
  return jsos_string_latin1((const uint8_t *)buf, (uint32_t)n);
}
NATIVE(number_to_fixed, "toFixed", 1) {
  double d = this_number(self, "Number.prototype.toFixed");
  double f = jsos_to_integer(ARG(0));
  if (!(f >= 0 && f <= 100)) jsos_throw_message("RangeError: toFixed() digits argument must be between 0 and 100");
  if (d != d || __builtin_fabs(d) >= 1e21) return jsos_to_string(jsos_num(d));
  char buf[JSOS_TO_FIXED_BUF];
  size_t n = jsos_number_to_fixed(d, (int)f, buf);
  return jsos_string_latin1((const uint8_t *)buf, (uint32_t)n);
}
NATIVE(number_is_integer, "isInteger", 1) {
  jsval v = ARG(0);
  if (!js_is_number(v)) return JS_FALSE;
  double d = js_as_double(v);
  return js_bool(d == d && d != __builtin_inf() && d != -__builtin_inf() && d == __builtin_trunc(d));
}
NATIVE(number_is_safe_integer, "isSafeInteger", 1) {
  jsval v = ARG(0);
  if (!js_is_number(v)) return JS_FALSE;
  double d = js_as_double(v);
  return js_bool(d == __builtin_trunc(d) && __builtin_fabs(d) <= 9007199254740991.0);
}
NATIVE(number_is_finite, "isFinite", 1) {
  jsval v = ARG(0);
  if (!js_is_number(v)) return JS_FALSE;
  double d = js_as_double(v);
  return js_bool(d == d && d != __builtin_inf() && d != -__builtin_inf());
}
static void number_constant(jsval number, const char *name, double v) {
  uint32_t n = 0;
  while (name[n]) n++;
  jsos_define(number, jsos_string_latin1((const uint8_t *)name, n), js_from_double(v), 0);
}
// parseInt(string, radix): the longest prefix of digits in the radix.
// Decimal digits are converted correctly rounded (as V8 does); other radices
// accumulate in a double, exact up to 2^53.
NATIVE(global_parse_int, "parseInt", 2) {
  jsval s = jsos_to_string(ARG(0));
  uint32_t i = 0, n = jsos_string_length(s);
  while (i < n && is_space(jsos_string_at(s, i))) i++;
  double sign = 1;
  if (i < n && (jsos_string_at(s, i) == '-' || jsos_string_at(s, i) == '+')) sign = jsos_string_at(s, i++) == '-' ? -1 : 1;
  double r = js_to_number(ARG(1));
  int32_t radix = (r != r || r == __builtin_inf() || r == -__builtin_inf()) ? 0 : (int32_t)(uint32_t)(int64_t)jsos_fmod(__builtin_trunc(r), 4294967296.0);
  int strip = 1;
  if (radix != 0) {
    if (radix < 2 || radix > 36) return jsos_num(__builtin_nan(""));
    if (radix != 16) strip = 0;
  } else {
    radix = 10;
  }
  if (strip && i + 1 < n && jsos_string_at(s, i) == '0' && (jsos_string_at(s, i + 1) | 0x20) == 'x') {
    i += 2;
    radix = 16;
  }
  uint32_t start = i;
  double v = 0;
  for (; i < n; i++) {
    uint16_t c = jsos_string_at(s, i);
    int d = c >= '0' && c <= '9' ? c - '0' : (c | 0x20) >= 'a' && (c | 0x20) <= 'z' ? (c | 0x20) - 'a' + 10 : 99;
    if (d >= radix) break;
    v = v * radix + d;
  }
  if (i == start) return jsos_num(__builtin_nan(""));
  if (radix == 10) {
    uint8_t buf[512];
    if (i - start <= sizeof buf) {
      for (uint32_t k = start; k < i; k++) buf[k - start] = (uint8_t)jsos_string_at(s, k);
      v = jsos_number_parse(buf, i - start, 0);
    } else {
      v = js_to_number(jsos_substring(s, start, i));
    }
  }
  return jsos_num(sign * v);
}

// parseFloat(string): the longest prefix that is a StrDecimalLiteral.
NATIVE(global_parse_float, "parseFloat", 1) {
  jsval s = jsos_to_string(ARG(0));
  uint32_t i = 0, n = jsos_string_length(s);
  while (i < n && is_space(jsos_string_at(s, i))) i++;
  uint32_t start = i, end;
#define AT(k) ((k) < n ? jsos_string_at(s, k) : 0)
#define DIGIT(k) (AT(k) >= '0' && AT(k) <= '9')
  if (AT(i) == '+' || AT(i) == '-') i++;
  static const char inf[] = "Infinity";
  uint32_t k = 0;
  while (k < 8 && AT(i + k) == (uint8_t)inf[k]) k++;
  if (k == 8) {
    end = i + 8;
  } else {
    uint32_t digits = 0;
    while (DIGIT(i)) i++, digits++;
    if (AT(i) == '.') {
      uint32_t j = i + 1, frac = 0;
      while (DIGIT(j)) j++, frac++;
      if (digits || frac) i = j, digits += frac;
    }
    if (!digits) return jsos_num(__builtin_nan(""));
    if ((AT(i) | 0x20) == 'e') {
      uint32_t j = i + 1;
      if (AT(j) == '+' || AT(j) == '-') j++;
      if (DIGIT(j)) {
        while (DIGIT(j)) j++;
        i = j;
      }
    }
    end = i;
  }
#undef AT
#undef DIGIT
  return jsos_num(js_to_number(jsos_substring(s, start, end)));
}

NATIVE(number_is_nan, "isNaN", 1) {
  jsval v = ARG(0);
  return js_bool(js_is_number(v) && js_as_double(v) != js_as_double(v));
}

// The global isNaN and isFinite convert their argument (ToNumber) first.
NATIVE(global_is_nan, "isNaN", 1) {
  double d = js_to_number(ARG(0));
  return js_bool(d != d);
}
NATIVE(global_is_finite, "isFinite", 1) {
  double d = js_to_number(ARG(0));
  return js_bool(d == d && d != __builtin_inf() && d != -__builtin_inf());
}

static int this_boolean(jsval self) {
  if (self != JS_TRUE && self != JS_FALSE)
    jsos_throw_message("TypeError: Boolean.prototype.valueOf requires that 'this' be a Boolean");
  return self == JS_TRUE;
}
NATIVE(boolean_call, "Boolean", 1) { return js_bool(jsos_truthy(ARG(0))); }
NATIVE(boolean_value_of, "valueOf", 0) { return js_bool(this_boolean(self)); }
NATIVE(boolean_to_string, "toString", 0) { return jsos_to_string(js_bool(this_boolean(self))); }

// ---------------------------------------------------------------- setup

void jsos_runtime_init(void) {
  jsval *const roots[] = {
      &jsos_proto_object,    &jsos_proto_array,    &jsos_proto_function, &jsos_proto_map,
      &jsos_proto_string,    &jsos_proto_number,   &jsos_proto_boolean,  &jsos_global_Object,
      &jsos_global_Function, &jsos_global_Array,   &jsos_global_String,  &jsos_global_Number,
      &jsos_global_Boolean,  &jsos_global_Map,     &jsos_global_parseInt, &jsos_global_parseFloat,
      &jsos_global_isNaN,    &jsos_global_isFinite, &jsos_array_push_fn,
  };
  for (size_t i = 0; i < sizeof roots / sizeof roots[0]; i++) {
    *roots[i] = JS_UNDEFINED;
    jsos_gc_add_root(roots[i]);
  }

  jsval op = jsos_proto_object = jsos_new_object(JSOS_CLASS_OBJECT, OBJ_SLOTS, JS_NULL);
  // Function.prototype is itself a function that returns undefined.
  jsval fp = jsos_new_object(JSOS_CLASS_FUNCTION, FN_SLOTS, op);
  jsos_slot_set(fp, FN_DESC, (uint64_t)(uintptr_t)&function_proto_call_desc);
  jsos_slots(fp)[FN_ENV] = JS_UNDEFINED;
  jsos_proto_function = fp;
  jsos_proto_array = jsos_new_object(JSOS_CLASS_ARRAY, OBJ_SLOTS, op);
  jsos_proto_string = jsos_object_new();
  jsos_proto_number = jsos_object_new();
  jsos_proto_boolean = jsos_object_new();

  jsos_method(op, &object_to_string_desc);
  jsos_method(op, &object_to_locale_string_desc);
  jsos_method(op, &object_value_of_desc);
  jsos_method(op, &object_has_own_property_desc);
  jsos_method(op, &object_is_prototype_of_desc);
  jsos_method(op, &object_property_is_enumerable_desc);
  jsval object = jsos_global_Object = jsos_make_constructor(&object_call_desc, op);
  jsos_method(object, &object_keys_desc);
  jsos_method(object, &object_values_desc);
  jsos_method(object, &object_entries_desc);
  jsos_method(object, &object_from_entries_desc);
  jsos_method(object, &object_assign_desc);
  jsos_method(object, &object_get_prototype_of_desc);
  jsos_method(object, &object_set_prototype_of_desc);
  jsos_method(object, &object_create_desc);
  jsos_method(object, &object_define_property_desc);
  jsos_method(object, &object_define_properties_desc);
  jsos_method(object, &object_get_own_property_descriptor_desc);
  jsos_method(object, &object_get_own_property_names_desc);
  jsos_method(object, &object_get_own_property_symbols_desc);
  jsos_method(object, &object_is_desc);
  jsos_method(object, &object_has_own_desc);
  jsos_method(object, &object_prevent_extensions_desc);
  jsos_method(object, &object_is_extensible_desc);
  jsos_method(object, &object_seal_desc);
  jsos_method(object, &object_is_sealed_desc);
  jsos_method(object, &object_freeze_desc);
  jsos_method(object, &object_is_frozen_desc);

  jsos_method(fp, &function_to_string_desc);
  jsos_method(fp, &function_call_method_desc);
  jsos_method(fp, &function_apply_desc);
  jsos_method(fp, &function_bind_desc);
  jsos_global_Function = jsos_make_constructor(&function_call_desc, fp);

  jsval ap = jsos_proto_array;
  const jsos_fn_desc *array_methods[] = {
      &array_at_desc,          &array_concat_desc,      &array_every_desc,      &array_fill_desc,
      &array_filter_desc,      &array_find_desc,        &array_find_index_desc, &array_find_last_desc,
      &array_find_last_index_desc, &array_flat_desc, &array_flat_map_desc, &array_for_each_desc, &array_includes_desc,  &array_index_of_desc,
      &array_join_desc,        &array_last_index_of_desc, &array_map_desc,      &array_pop_desc,
      &array_push_desc,        &array_reduce_desc,      &array_reduce_right_desc, &array_reverse_desc,
      &array_shift_desc,       &array_slice_desc,       &array_some_desc,       &array_sort_desc,
      &array_splice_desc,      &array_to_string_desc,   &array_unshift_desc,
      &array_copy_within_desc, &array_to_locale_string_desc,
  };
  for (size_t i = 0; i < sizeof array_methods / sizeof array_methods[0]; i++) {
    jsval fn = jsos_method(ap, array_methods[i]);
    if (array_methods[i] == &array_push_desc) jsos_array_push_fn = fn;
  }
  jsval array = jsos_global_Array = jsos_make_constructor(&array_call_desc, ap);
  jsos_method(array, &array_is_array_desc);
  jsos_method(array, &array_of_desc);
  jsos_method(array, &array_from_desc);

  jsval sp = jsos_proto_string;
  const jsos_fn_desc *string_methods[] = {
      &string_at_desc,         &string_char_at_desc,    &string_char_code_at_desc, &string_concat_desc,
      &string_ends_with_desc,  &string_includes_desc,   &string_index_of_desc,     &string_last_index_of_desc,
      &string_pad_end_desc,    &string_pad_start_desc,  &string_repeat_desc,       &string_slice_desc,
      &string_starts_with_desc, &string_substr_desc,     &string_substring_desc,    &string_to_string_desc,
      &string_to_lower_case_desc, &string_to_upper_case_desc, &string_to_locale_lower_case_desc,
      &string_to_locale_upper_case_desc, &string_code_point_at_desc, &string_normalize_desc, &string_trim_desc,
      &string_trim_end_desc,   &string_trim_start_desc,   &string_value_of_desc,
  };
  for (size_t i = 0; i < sizeof string_methods / sizeof string_methods[0]; i++) jsos_method(sp, string_methods[i]);
  jsval string = jsos_global_String = jsos_make_constructor(&string_call_desc, sp);
  jsos_method(string, &string_from_char_code_desc);
  jsos_method(string, &string_from_code_point_desc);
  jsos_method(string, &string_raw_desc);

  jsos_method(jsos_proto_number, &number_to_string_desc);
  jsos_method(jsos_proto_number, &number_to_fixed_desc);
  jsos_method(jsos_proto_number, &number_to_locale_string_desc);
  jsos_method(jsos_proto_number, &number_value_of_desc);
  jsval number = jsos_global_Number = jsos_make_constructor(&number_call_desc, jsos_proto_number);
  jsos_method(number, &number_is_integer_desc);
  jsos_method(number, &number_is_safe_integer_desc);
  jsos_method(number, &number_is_finite_desc);
  jsos_method(number, &number_is_nan_desc);
  number_constant(number, "EPSILON", 0x1p-52);
  number_constant(number, "MAX_SAFE_INTEGER", 9007199254740991.0);
  number_constant(number, "MAX_VALUE", 0x1.fffffffffffffp1023);
  number_constant(number, "MIN_SAFE_INTEGER", -9007199254740991.0);
  number_constant(number, "MIN_VALUE", 0x1p-1074);
  number_constant(number, "NaN", __builtin_nan(""));
  number_constant(number, "NEGATIVE_INFINITY", -__builtin_inf());
  number_constant(number, "POSITIVE_INFINITY", __builtin_inf());
  jsos_global_parseInt = jsos_method(number, &global_parse_int_desc);
  jsos_global_parseFloat = jsos_method(number, &global_parse_float_desc);
  jsos_global_isNaN = jsos_closure_new(&global_is_nan_desc, JS_UNDEFINED);
  jsos_global_isFinite = jsos_closure_new(&global_is_finite_desc, JS_UNDEFINED);

  jsos_method(jsos_proto_boolean, &boolean_to_string_desc);
  jsos_method(jsos_proto_boolean, &boolean_value_of_desc);
  jsos_global_Boolean = jsos_make_constructor(&boolean_call_desc, jsos_proto_boolean);

  jsos_symbol_init();  // before Reflect's @@toStringTag
  reflect_init();
  jsos_bigint_init();
  jsos_date_init();
  jsos_map_init();
  jsos_error_init();
  jsos_math_init();
  jsos_crypto_init();
  jsos_iterator_init();
  jsos_regexp_init();  // after the iterators: RegExp String Iterator
  jsos_map_iterator_init();
  jsos_typed_array_init();
  jsos_encoding_init();
  jsos_promise_init();
  jsos_async_init();
  jsos_generator_init();
  jsos_async_generator_init();
  jsos_json_init();
  jsos_global_init();  // last: holds the constructors
  extern JSOS_AGENT uint8_t jsos_math_pristine;
  extern JSOS_AGENT jsval jsos_global_Math;
  jsos_math_pristine = 1;  // setting Math up changed it; from now on nothing has
  // A dictionary, so compiled code's caches never write to it behind changing()'s back.
  jsos_make_dictionary(jsos_global_Math);
#ifdef JSOS_GC_STRESS
  extern JSOS_AGENT int jsos_gc_stress;
  jsos_gc_stress = 1;
#endif
}
#ifdef JSOS_GC_STRESS
JSOS_AGENT int jsos_gc_stress;
#endif

void jsos_runtime_teardown(void) {
  jsos_shared_teardown();
  jsos_shape_teardown();
  jsos_intern_teardown();
  jsos_gc_teardown();
}
