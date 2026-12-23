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
#include "exception.h"
#include "library.h"
#include "tls.h"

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
// in the `jsos_modules` section (library.h: its string literals, the
// function that makes its top-level functions' objects, the one that
// evaluates it after its imports, and its ID), and the entry's jsos_main
// calls this before evaluating the entry. All the literals are interned
// before the runtime's own strings (as for a whole program), and every
// module's functions exist before any module's code runs, as with ES module
// instantiation (an import cycle may call a function before its module ran).
//
// More modules may come while the system runs, in libraries (library.h).

extern const struct jsos_module __start_jsos_modules[] __attribute__((weak));
extern const struct jsos_module __stop_jsos_modules[] __attribute__((weak));
extern const struct jsos_namespace __start_jsos_namespaces[] __attribute__((weak));
extern const struct jsos_namespace __stop_jsos_namespaces[] __attribute__((weak));
extern struct jsos_late __start_jsos_late[] __attribute__((weak));
extern struct jsos_late __stop_jsos_late[] __attribute__((weak));

// Every agent's: only agent 0 adds to them, and one that's there stays, so
// the others may read while it does.
static const struct jsos_library *libraries[JSOS_LIBRARIES];
static uint32_t library_count;
// By the same index: whether this agent has it.
static JSOS_AGENT uint8_t attached[JSOS_LIBRARIES];

static inline uint32_t libraries_now(void) { return __atomic_load_n(&library_count, __ATOMIC_ACQUIRE); }

void jsos_modules_start(void) {
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++) jsos_intern_literals(m->literals);
  jsos_runtime_init();
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++) m->instantiate();
}

static int same_id(const char *a, const char *b, size_t len) {
  size_t i = 0;
  while (i < len && a[i] && a[i] == b[i]) i++;
  return i == len && !a[len];
}

// The module with this ID, the kernel's or a library's, or 0.
static const struct jsos_module *module_by_id(const char *id, size_t len) {
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++)
    if (same_id(m->id, id, len)) return m;
  for (uint32_t i = 0, n = libraries_now(); i < n; i++)
    for (const struct jsos_module *m = libraries[i]->modules_start; m < libraries[i]->modules_stop; m++)
      if (same_id(m->id, id, len)) return m;
  return 0;
}

// The module whose init function this is, and its library (0: the kernel).
static const struct jsos_module *module_by_init(void (*init)(void), const struct jsos_library **lib) {
  *lib = 0;
  for (const struct jsos_module *m = __start_jsos_modules; m < __stop_jsos_modules; m++)
    if (m->init == init) return m;
  for (uint32_t i = 0, n = libraries_now(); i < n; i++)
    for (const struct jsos_module *m = libraries[i]->modules_start; m < libraries[i]->modules_stop; m++)
      if (m->init == init) {
        *lib = libraries[i];
        return m;
      }
  return 0;
}

// The init function of the module with this ID (another agent's entry: a
// worker's), or 0.
void (*jsos_module_init(const char *id, size_t len))(void) {
  const struct jsos_module *m = module_by_id(id, len);
  return m ? m->init : 0;
}

// The ID of the module whose init function this is (jsos_module_init's).
const char *jsos_module_id(void (*init)(void)) {
  const struct jsos_library *lib;
  const struct jsos_module *m = module_by_init(init, &lib);
  return m ? m->id : "?";
}

const struct jsos_library *jsos_library_of(void (*init)(void)) {
  const struct jsos_library *lib;
  module_by_init(init, &lib);
  return lib;
}

int jsos_library_register(const struct jsos_library *lib) {
  uint32_t n = library_count;
  if (n == JSOS_LIBRARIES) return 0;
  for (const struct jsos_module *m = lib->modules_start; m < lib->modules_stop; m++) {
    size_t len = 0;
    while (m->id[len]) len++;
    if (module_by_id(m->id, len)) return 0;
  }
  libraries[n] = lib;
  __atomic_store_n(&library_count, n + 1, __ATOMIC_RELEASE);
  // Other agents may look at a record any time: what it says last is that the module's there.
  for (struct jsos_late *l = __start_jsos_late; l < __stop_jsos_late; l++) {
    size_t len = 0;
    while (l->id[len]) len++;
    for (const struct jsos_module *m = lib->modules_start; m < lib->modules_stop; m++)
      if (same_id(m->id, l->id, len)) {
        l->library = lib;
        __atomic_store_n(&l->init, m->init, __ATOMIC_RELEASE);
      }
  }
  return 1;
}

int jsos_library_attach(const struct jsos_library *lib) {
  uint32_t i = 0, n = libraries_now();
  while (i < n && libraries[i] != lib) i++;
  if (i == n) return 0;
  if (attached[i]) return 1;
  uint8_t *vars = (uint8_t *)(jsos_thread_pointer() + (uintptr_t)lib->tls_offset);
  if (lib->tls_size && !jsos_platform_tls_room(vars, lib->tls_size)) jsos_out_of_memory("out of memory (a library's variables)");
  attached[i] = 1;
  if (lib->tls_data_size) __builtin_memcpy(vars, lib->tls_data, lib->tls_data_size);
  if (lib->tls_size > lib->tls_data_size) __builtin_memset(vars + lib->tls_data_size, 0, lib->tls_size - lib->tls_data_size);
  if (lib->tls_caches) jsos_gc_add_caches(vars, vars + lib->tls_caches);
  if (lib->tls_size > lib->tls_caches) jsos_gc_add_range(vars + lib->tls_caches, vars + lib->tls_size);
  for (const struct jsos_module *m = lib->modules_start; m < lib->modules_stop; m++) m->instantiate();
  return 1;
}

// ---------------------------------------------------------------- evaluation
//
// The init function of a module that import() may evaluate (jsosc
// --dynamic) is this, on the module's struct jsos_evaluation: ECMAScript's
// InnerModuleEvaluation, for modules without top-level await. What it has
// over just running the imports and the body once: a module that threw, or
// imports one that did, throws the same error each time it's asked for; and
// so does every module of an import cycle one of whose modules threw, for
// which those of a cycle stay on the stack (`evaluating`) until the first of
// them that was entered is done.

enum { UNEVALUATED, EVALUATING, EVALUATED, FAILED };
static JSOS_AGENT struct jsos_evaluation *evaluating;  // the stack, the last entered first
static JSOS_AGENT struct jsos_evaluation *importer;    // whose imports or body run now

static void evaluated(struct jsos_evaluation *upto, uint32_t state, jsval error) {
  struct jsos_evaluation *e;
  do {
    e = evaluating;
    evaluating = e->below;
    e->state = state;
    e->error = error;
  } while (e != upto);
}

void jsos_module_evaluate(struct jsos_evaluation *e, void (*const *imports)(void), uint32_t n, void (*body)(void)) {
  if (e->state == EVALUATED) return;
  if (e->state == FAILED) jsos_throw(e->error);
  struct jsos_evaluation *from = importer;
  if (e->state == EVALUATING) {  // an import cycle
    if (from && from->cycle > e->index) from->cycle = e->index;
    return;
  }
  jsos_stack_check();
  e->state = EVALUATING;
  e->index = e->cycle = evaluating ? evaluating->index + 1 : 1;
  e->below = evaluating;
  evaluating = importer = e;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsval error = jsos_caught();
    importer = from;
    evaluated(e, FAILED, error);
    jsos_throw(error);
  }
  for (uint32_t i = 0; i < n; i++) imports[i]();
  body();
  JSOS_TRY_END(&h);
  importer = from;
  if (e->cycle == e->index) evaluated(e, EVALUATED, JS_UNDEFINED);
  else if (from && from->cycle > e->cycle) from->cycle = e->cycle;
}

static void (*late_init(const struct jsos_late *l))(void) { return __atomic_load_n(&l->init, __ATOMIC_ACQUIRE); }

void jsos_library_evaluate(const struct jsos_late *l) {
  void (*init)(void) = late_init(l);
  if (!init) jsos_throw_with("Error: ", jsos_string_latin1((const uint8_t *)l->file, (uint32_t)__builtin_strlen(l->file)), " isn't loaded");
  jsos_library_attach(l->library);
  init();
}

// ---------------------------------------------------------------- import()
//
// `import("./x.js")` of a module of the program is jsos_import_module with
// its init function; anything else is jsos_import, which asks the hook the
// program set (setImportHook, jsos:intrinsics) for a module's ID, or a
// promise of one. Either way the module is evaluated in a job of its own,
// never inside import(), and the promise gets its namespace object, made
// when it's first asked for and kept in a variable of the module's.

static JSOS_AGENT jsval import_hook;

jsval jsos_intrinsic_setImportHook(jsval f) {
  if (f != JS_UNDEFINED && !js_is_function(f)) jsos_throw_message("TypeError: setImportHook: not a function");
  import_hook = f;
  return JS_UNDEFINED;
}

static const struct jsos_namespace *namespace_in(const struct jsos_namespace *n, const struct jsos_namespace *stop, void (*init)(void)) {
  for (; n < stop; n++)
    if (n->init == init) return n;
  return 0;
}

// The namespace object of a module, which is attached.
static jsval module_namespace(const struct jsos_module *m, const struct jsos_library *lib) {
  const struct jsos_namespace *n = lib ? namespace_in(lib->namespaces_start, lib->namespaces_stop, m->init)
                                       : namespace_in(__start_jsos_namespaces, __stop_jsos_namespaces, m->init);
  if (!n) {
    size_t len = 0;
    while (m->id[len]) len++;
    jsos_throw_with("TypeError: Cannot import module '", jsos_string_latin1((const uint8_t *)m->id, (uint32_t)len),
                    "': it wasn't compiled for import()");
  }
  jsval *made = n->binding((uint32_t)n->names[0]);
  if (!js_is_object(*made)) *made = jsos_namespace_new(n->names, n->binding);
  return *made;
}

// Settles `p` with the namespace of the module whose init function is
// `init`, evaluated, or with what that threw.
static void import_into(jsval p, void (*init)(void)) {
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return;
  }
  const struct jsos_library *lib;
  const struct jsos_module *m = module_by_init(init, &lib);
  if (!m) jsos_throw_message("TypeError: Cannot find module");  // (every init function is a module's)
  if (lib) jsos_library_attach(lib);
  init();
  jsval ns = module_namespace(m, lib);
  JSOS_TRY_END(&h);
  jsos_resolve_promise(p, ns);  // (which calls the namespace's `then`, if it exports one)
}

// Rejects p with "Cannot find module 'specifier'", whose `cause` is why, if
// that's known.
static void import_not_found(jsval p, jsval specifier, jsval why, int has_why) {
  JSOS_STATIC_STRING(s_cause, "cause");
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsval e = jsos_caught();
    if (has_why) jsos_define(e, JSOS_STR(s_cause), why, JSOS_ATTR_BUILTIN);
    jsos_reject_promise(p, e);
    return;
  }
  jsos_throw_with("TypeError: Cannot find module '", specifier, "'");
}

static jsval *env_values(jsval callee) { return jsos_cell_values(js_as_cell(jsos_closure_env(callee))); }

NATIVE(import_job, "", 0) {
  jsval *e = env_values(callee);
  import_into(e[0], (void (*)(void))(uintptr_t)e[1]);
  return JS_UNDEFINED;
}

// The hook's answer.
NATIVE(import_answer, "", 1) {
  jsval *e = env_values(callee), id = ARG(0);
  const struct jsos_module *m = 0;
  if (js_is_string(id)) {
    size_t len = jsos_string_to_utf8(id, 0);
    char *utf8 = (char *)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)len + 1));
    jsos_string_to_utf8(id, utf8);
    m = module_by_id(utf8, len);
  }
  if (m) import_into(e[0], m->init);
  else import_not_found(e[0], e[1], JS_UNDEFINED, 0);
  return JS_UNDEFINED;
}

NATIVE(import_refused, "", 1) {
  jsval *e = env_values(callee);
  import_not_found(e[0], e[1], ARG(0), 1);
  return JS_UNDEFINED;
}

static jsval import_closure(const jsos_fn_desc *d, jsval promise, jsval what) {
  jsval env = jsos_env_new(2);
  jsos_cell_values(js_as_cell(env))[0] = promise;
  jsos_cell_values(js_as_cell(env))[1] = what;
  return jsos_closure_new(d, env);
}

// import()'s second argument, as EvaluateImportCall checks it. The
// attributes themselves are ignored: there's one kind of module.
static void import_options(jsval options) {
  JSOS_STATIC_STRING(s_with, "with");
  if (options == JS_UNDEFINED) return;
  if (!js_is_object(options)) jsos_throw_message("TypeError: The second argument to import() must be an object");
  jsval with = jsos_get(options, JSOS_STR(s_with));
  if (with == JS_UNDEFINED) return;
  if (!js_is_object(with)) jsos_throw_message("TypeError: The 'with' option must be an object");
  jsval keys = jsos_own_keys(with);
  for (uint64_t i = 0; i < jsos_array_length_raw(keys); i++)
    if (!js_is_string(jsos_get(with, jsos_array_at_raw(keys, i))))
      jsos_throw_message("TypeError: Import attribute value must be a string");
}

jsval jsos_import_module(void (*init)(void), jsval options) {
  jsval p = jsos_promise_new();
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    jsos_reject_promise(p, jsos_caught());
    return p;
  }
  import_options(options);
  JSOS_TRY_END(&h);
  jsval job = import_closure(&import_job_desc, p, (uint64_t)(uintptr_t)init);
  jsos_promise_then_native(jsos_promise_resolve(JS_UNDEFINED), job, JS_UNDEFINED);
  return p;
}

// What the hook makes of `specifier`, imported: of a library's module that's
// asked for by its ID (or undefined), too, which it gets as its second argument.
static jsval import_by_hook(jsval specifier, jsval options, jsval module) {
  jsval p = jsos_promise_new();
  volatile jsval name = JS_UNDEFINED;
  jsos_handler h;
  if (JSOS_TRY(&h)) {
    // What its conversion to a string or the options threw, or the hook.
    if (name == JS_UNDEFINED) jsos_reject_promise(p, jsos_caught());
    else import_not_found(p, name, jsos_caught(), 1);
    return p;
  }
  jsval s = jsos_to_string(specifier);
  import_options(options);
  name = s;
  jsval args[] = {s, module};
  jsval id = js_is_function(import_hook) ? jsos_call(import_hook, JS_UNDEFINED, module == JS_UNDEFINED ? 1 : 2, args) : JS_UNDEFINED;
  jsval answer = import_closure(&import_answer_desc, p, s), refused = import_closure(&import_refused_desc, p, s);
  jsos_promise_then_native(jsos_promise_resolve(id), answer, refused);
  JSOS_TRY_END(&h);
  return p;
}

jsval jsos_import(jsval specifier, jsval options) { return import_by_hook(specifier, options, JS_UNDEFINED); }

jsval jsos_import_late(const struct jsos_late *l, jsval options) {
  void (*init)(void) = late_init(l);
  if (init) return jsos_import_module(init, options);
  jsval file = jsos_string_latin1((const uint8_t *)l->file, (uint32_t)__builtin_strlen(l->file));
  return import_by_hook(file, options, jsos_string_latin1((const uint8_t *)l->id, (uint32_t)__builtin_strlen(l->id)));
}
