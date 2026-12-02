// The global object (`globalThis`). Freestanding.
//
// jsosc compiles a module, so top-level declarations are not properties of
// it. A name that no scope binds is looked up here: reading a missing one
// throws a ReferenceError, `typeof` gives "undefined", and assigning to one
// throws (strict mode, no implicit globals) unless the property exists.
//
// The built-in constructors are properties too, but the compiler reads them
// from their `jsos_global_<name>` variables directly, so replacing
// `globalThis.Map` doesn't change what `Map` means (see TODO.md).
#include "builtins.h"

JSOS_AGENT jsval jsos_global_object;

static void put(const char *name, jsval v, uint64_t attrs) {
  uint32_t n = 0;
  while (name[n]) n++;
  jsos_define(jsos_global_object, jsos_string_latin1((const uint8_t *)name, n), v, attrs);
}

void jsos_global_init(void) {
  extern JSOS_AGENT jsval jsos_global_Object, jsos_global_Function, jsos_global_Array, jsos_global_String,
      jsos_global_Number, jsos_global_Boolean, jsos_global_Map, jsos_global_Set, jsos_global_WeakMap,
      jsos_global_WeakSet, jsos_global_Symbol, jsos_global_Math, jsos_global_RegExp, jsos_global_Error,
      jsos_global_TypeError, jsos_global_RangeError, jsos_global_ReferenceError, jsos_global_SyntaxError,
      jsos_global_EvalError, jsos_global_URIError, jsos_global_ArrayBuffer, jsos_global_Int8Array,
      jsos_global_Uint8Array, jsos_global_Uint8ClampedArray, jsos_global_Int16Array, jsos_global_Uint16Array,
      jsos_global_Int32Array, jsos_global_Uint32Array, jsos_global_Float32Array, jsos_global_Float64Array, jsos_global_DataView, jsos_global_JSON, jsos_global_parseInt, jsos_global_parseFloat, jsos_global_isNaN, jsos_global_isFinite,
      jsos_global_Promise, jsos_global_AggregateError, jsos_global_SharedArrayBuffer, jsos_global_BigInt, jsos_global_Date, jsos_global_crypto,
      jsos_global_TextEncoder, jsos_global_TextDecoder, jsos_global_Reflect;
  jsos_gc_add_root(&jsos_global_object);
  jsos_global_object = jsos_object_new();  // [[Prototype]] is Object.prototype, as in browsers and node
  put("globalThis", jsos_global_object, JSOS_ATTR_BUILTIN);
  put("undefined", JS_UNDEFINED, 0);
  put("NaN", jsos_num(__builtin_nan("")), 0);
  put("Infinity", jsos_num(__builtin_inf()), 0);
  const struct {
    const char *name;
    jsval *v;
  } builtins[] = {
      {"Object", &jsos_global_Object},
      {"Function", &jsos_global_Function},
      {"Array", &jsos_global_Array},
      {"String", &jsos_global_String},
      {"Number", &jsos_global_Number},
      {"Boolean", &jsos_global_Boolean},
      {"Symbol", &jsos_global_Symbol},
      {"BigInt", &jsos_global_BigInt},
      {"Date", &jsos_global_Date},
      {"Map", &jsos_global_Map},
      {"Set", &jsos_global_Set},
      {"WeakMap", &jsos_global_WeakMap},
      {"WeakSet", &jsos_global_WeakSet},
      {"Math", &jsos_global_Math},
      {"JSON", &jsos_global_JSON},
      {"Reflect", &jsos_global_Reflect},
      {"crypto", &jsos_global_crypto},
      {"parseInt", &jsos_global_parseInt},
      {"parseFloat", &jsos_global_parseFloat},
      {"isNaN", &jsos_global_isNaN},
      {"isFinite", &jsos_global_isFinite},
      {"RegExp", &jsos_global_RegExp},
      {"Error", &jsos_global_Error},
      {"TypeError", &jsos_global_TypeError},
      {"RangeError", &jsos_global_RangeError},
      {"ReferenceError", &jsos_global_ReferenceError},
      {"SyntaxError", &jsos_global_SyntaxError},
      {"EvalError", &jsos_global_EvalError},
      {"URIError", &jsos_global_URIError},
      {"AggregateError", &jsos_global_AggregateError},
      {"Promise", &jsos_global_Promise},
      {"ArrayBuffer", &jsos_global_ArrayBuffer},
      {"Int8Array", &jsos_global_Int8Array},
      {"Uint8Array", &jsos_global_Uint8Array},
      {"Uint8ClampedArray", &jsos_global_Uint8ClampedArray},
      {"Int16Array", &jsos_global_Int16Array},
      {"Uint16Array", &jsos_global_Uint16Array},
      {"Int32Array", &jsos_global_Int32Array},
      {"Uint32Array", &jsos_global_Uint32Array},
      {"Float32Array", &jsos_global_Float32Array},
      {"Float64Array", &jsos_global_Float64Array},
      {"DataView", &jsos_global_DataView},
      {"SharedArrayBuffer", &jsos_global_SharedArrayBuffer},
      {"TextEncoder", &jsos_global_TextEncoder},
      {"TextDecoder", &jsos_global_TextDecoder},
  };
  for (size_t i = 0; i < sizeof builtins / sizeof builtins[0]; i++) put(builtins[i].name, *builtins[i].v, JSOS_ATTR_BUILTIN);
  put("queueMicrotask", jsos_queue_microtask_function(), JSOS_ATTR_BUILTIN);
}

// An unbound name: `msg` is "ReferenceError: name is not defined".
jsval jsos_global_get(jsval key, const char *msg) {
  if (!jsos_has_property(jsos_global_object, key)) jsos_throw_message(msg);
  return jsos_get(jsos_global_object, key);
}

// `typeof name` for an unbound name: a missing one is undefined.
jsval jsos_global_typeof(jsval key) { return jsos_typeof(jsos_get(jsos_global_object, key)); }

void jsos_global_set(jsval key, jsval v, const char *msg) {
  if (!jsos_has_property(jsos_global_object, key)) jsos_throw_message(msg);
  jsos_set(jsos_global_object, key, v);
}

// ---------------------------------------------------------------- modules
//
// A program jsosc compiled one module at a time: each module puts a record
// in the `jsos_modules` section (its string literals, the function that
// makes its top-level functions' objects, the one that evaluates it after
// its imports, and its ID), and the entry's jsos_main
// calls this before evaluating the entry. All the literals are interned
// before the runtime's own strings (as for a whole program), and every
// module's functions exist before any module's code runs, as with ES module
// instantiation (an import cycle may call a function before its module ran).

struct jsos_module {
  const uint64_t *literals;
  void (*instantiate)(void);
  void (*init)(void);
  const char *id;  // NUL-terminated
};
extern const struct jsos_module __start_jsos_modules[] __attribute__((weak));
extern const struct jsos_module __stop_jsos_modules[] __attribute__((weak));


void jsos_modules_start(void) {
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++) jsos_intern_literals(m->literals);
  jsos_runtime_init();
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++) m->instantiate();
}

// The init function of the module with this ID (another agent's entry: a
// worker's), or 0.
void (*jsos_module_init(const char *id, size_t len))(void) {
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++) {
    size_t i = 0;
    while (i < len && m->id[i] == id[i]) i++;
    if (i == len && !m->id[len]) return m->init;
  }
  return 0;
}

// The ID of the module whose init function this is (jsos_module_init's).
const char *jsos_module_id(void (*init)(void)) {
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++)
    if (m->init == init) return m->id;
  return "?";
}
