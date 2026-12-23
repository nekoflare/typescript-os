// Helpers for defining native functions (builtins.c, map.c). Internal.
#ifndef JSOS_BUILTINS_H
#define JSOS_BUILTINS_H

#include "jsstring.h"
#include "object.h"
#include "platform.h"

#define JSOS_UNUSED __attribute__((unused))

// Declares native `id` with JS name `jsname` and `length` len, then starts
// its body. Inside: `callee`, `self` (this), `argc`, `argv`, ARG(i).
#define NATIVE(id, jsname, len)                                                              \
  static jsval id(jsval, jsval, uint64_t, const jsval *);                                    \
  JSOS_STATIC_STRING(id##_name, jsname);                                                     \
  static const jsos_fn_desc id##_desc = {id, 0, &id##_name.header, 0, len, 0};               \
  static jsval id(JSOS_UNUSED jsval callee, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc, \
                  JSOS_UNUSED const jsval *argv)

// A native that is also a constructor: `ctor` (same signature) runs for `new`.
#define NATIVE_CTOR(id, jsname, len, ctor)                                                   \
  static jsval id(jsval, jsval, uint64_t, const jsval *);                                    \
  static jsval ctor(jsval, jsval, uint64_t, const jsval *);                                  \
  JSOS_STATIC_STRING(id##_name, jsname);                                                     \
  static const jsos_fn_desc id##_desc = {id, ctor, &id##_name.header, 0, len, 0};            \
  static jsval id(JSOS_UNUSED jsval callee, JSOS_UNUSED jsval self, JSOS_UNUSED uint64_t argc, \
                  JSOS_UNUSED const jsval *argv)

#define ARG(i) ((uint64_t)(i) < argc ? argv[i] : JS_UNDEFINED)

static inline jsval jsos_num(double d) { return js_from_double(d); }

// Install a native as a non-enumerable method named after it.
static inline jsval jsos_method(jsval o, const jsos_fn_desc *d) {
  jsval f = jsos_closure_new(d, JS_UNDEFINED);
  jsos_define(o, js_from_cell((jsos_cell *)d->name), f, JSOS_ATTR_BUILTIN);
  return f;
}

// A built-in constructor `name` with prototype object `proto`.
jsval jsos_make_constructor(const jsos_fn_desc *d, jsval proto);

// OrdinaryToPrimitive (hint_string: toString before valueOf).
jsval jsos_ordinary_to_primitive(jsval v, int hint_string);

// ToIntegerOrInfinity.
double jsos_to_integer(jsval v);
// A relative index argument (slice, splice, at, ...) clamped to [0, len].
uint64_t jsos_relative_index(jsval v, uint64_t len, uint64_t if_undefined);

// Strings (builtins.c). jsos_this_string: RequireObjectCoercible + ToString.
jsval jsos_this_string(jsval self, const char *method);
jsval jsos_substring(jsval s, uint64_t from, uint64_t to);
// Index of `pat` in `s` at or after `from`, or -1.
int64_t jsos_string_find(jsval s, jsval pat, uint64_t from);
// IsRegExp (regexp.c): an object whose @@match is truthy, or a RegExp.
int jsos_is_regexp(jsval v);

void jsos_map_init(void);     // map.c (Map and Set)
void jsos_date_init(void);    // date.c
void jsos_map_iterator_init(void);  // map.c, after jsos_iterator_init
void jsos_symbol_init(void);  // symbol.c
void jsos_math_init(void);    // math.c
void jsos_crypto_init(void);  // random.c
void jsos_encoding_init(void);  // encoding.c (TextEncoder, TextDecoder)
// The bytes of an ArrayBuffer, SharedArrayBuffer, typed array or DataView, or 0 (typedarray.c).
uint8_t *jsos_buffer_source(jsval v, uint64_t *len);
// Fills buf from the agent's random generator (random.c); 0 if the run is
// reproducible (a fixed seed, see jsos_platform_entropy), else 1.
int jsos_random_bytes(void *buf, size_t n);
void jsos_regexp_init(void);  // regexp.c
void jsos_json_init(void);    // json.c
void jsos_global_init(void);  // global.c
// Modules (global.c): sets up the runtime and instantiates every module
// (an agent's first step), and finds a module's init function by its ID.
void jsos_modules_start(void);
void (*jsos_module_init(const char *id, size_t len))(void);
const char *jsos_module_id(void (*init)(void));
// How far a module's evaluation is (global.c, "evaluation"): one for each
// module and agent, zeros at first, which jsosc's C declares.
struct jsos_evaluation {
  uint32_t state;
  uint32_t index, cycle;  // its place on the stack, and the lowest one it's in a cycle with
  struct jsos_evaluation *below;
  jsval error;  // what it threw
};
void jsos_module_evaluate(struct jsos_evaluation *e, void (*const *imports)(void), uint32_t n, void (*body)(void));
// `import(specifier, options)`: of a module of the program, by its init
// function, or of whatever setImportHook's function makes of it.
jsval jsos_import_module(void (*init)(void), jsval options);
jsval jsos_import(jsval specifier, jsval options);
// The same of a module in a library that's linked in later, by its record
// (library.h): evaluates it, which attaches the library; and `import()`s it,
// which may load the library first (the hook's to do).
struct jsos_late;
void jsos_library_evaluate(const struct jsos_late *m);
jsval jsos_import_late(const struct jsos_late *m, jsval options);
void jsos_iterator_init(void);  // iterator.c
void jsos_typed_array_init(void);  // typedarray.c, after jsos_iterator_init
void jsos_promise_init(void);  // promise.c, after the symbols and errors
void jsos_async_init(void);    // async.c, after Function
void jsos_generator_init(void);  // generator.c, after Function and the iterators
void jsos_async_generator_init(void);  // asyncgen.c, likewise

// Promises (promise.c), for the runtime's own use (await).
int jsos_is_promise(jsval v);
// PromiseResolve(%Promise%, x).
jsval jsos_promise_resolve(jsval x);
// A new pending promise, and settling one as its resolving functions would
// (async.c: an async function's promise; nothing else can resolve it).
jsval jsos_promise_new(void);
void jsos_resolve_promise(jsval p, jsval x);
void jsos_reject_promise(jsval p, jsval reason);
// PerformPromiseThen whose outcome settles `result`, a promise from jsos_promise_new.
void jsos_promise_then_into(jsval p, jsval on_fulfilled, jsval on_rejected, jsval result);
// PerformPromiseThen with no capability: the handlers' results go nowhere.
void jsos_promise_then_native(jsval p, jsval on_fulfilled, jsval on_rejected);
// Runs the queued jobs, then traps on a rejection nobody handled (jsosc's jsos_main calls it last).
void jsos_run_jobs_at_exit(void);
jsval jsos_intrinsic_runMicrotasks(void);
// A new queueMicrotask function (for the global object).
jsval jsos_queue_microtask_function(void);
// o[Symbol.toStringTag] = tag (read-only, as the spec defines them).
void jsos_to_string_tag(jsval o, const char *tag);
// Symbol.iterator etc. by name ("iterator").
jsval jsos_well_known_symbol(const char *name);

#endif
