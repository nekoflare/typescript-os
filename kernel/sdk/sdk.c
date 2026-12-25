// The binary interface of drivers from outside this repository (sdk.h;
// packages/driver-sdk/abi.txt says what each function promises).
//
// The runtime's own functions are most of it, as they are: those whose
// arguments and results show nothing of how the runtime keeps things. What
// follows is the rest: where jsc, compiling the kernel, writes the runtime's
// structures itself (static strings, function descriptors, inline caches,
// handlers, objects' slots), a driver's code makes and reads them by calls.
//
// Nothing here may change what it does for a driver that's there already.
// What's new is another function, with the number of the interface it came with.
#include "sdk.h"
#include "../runtime/src/bigint.h"
#include "../runtime/src/compiled.h"
#include "../runtime/src/tls.h"

// (The interface has x86-64's registers and relocations in it.)
#if defined(__x86_64__)
#include "sdk_table.h"

extern JSOS_AGENT jsval jsos_global_object;  // global.c

// ------------------------------------------------------------ finding them

struct function {
  const char *name;
  const void *address;
};
#define F(name, function) {name, (const void *)function},
static const struct function functions[] = {JSOS_SDK_FUNCTIONS(F)};
#undef F

static int compare(const char *a, const char *b) {
  while (*a && *a == *b) a++, b++;
  return (int)(uint8_t)*a - (int)(uint8_t)*b;
}

int jsos_sdk_symbol(const char *name, uint64_t *value) {
  size_t lo = 0, hi = sizeof functions / sizeof functions[0];
  while (lo < hi) {
    size_t mid = lo + (hi - lo) / 2;
    int d = compare(name, functions[mid].name);
    if (d == 0) {
      *value = (uint64_t)(uintptr_t)functions[mid].address;
      return 1;
    }
    if (d < 0) hi = mid;
    else lo = mid + 1;
  }
#define V(its_name, variable)                                           \
  if (compare(name, its_name) == 0) {                                   \
    *value = (uint64_t)((uintptr_t)&variable - jsos_thread_pointer());  \
    return 2;                                                           \
  }
  JSOS_SDK_VARIABLES(V)
#undef V
  return 0;
}

void jsos_sdk_run(const struct tsos_driver_file *file, jsval module) {
  jsos_cell *imports = jsos_gc_alloc(JSOS_CELL_VALUES, file->imports ? file->imports : 1);
  for (uint32_t i = 0; i < file->imports; i++) {
    const char *name = file->names[i];
    uint32_t n = 0;
    while (name[n]) n++;
    jsval key = jsos_string_latin1((const uint8_t *)name, n);
    if (!jsos_has_property(module, key)) jsos_throw_with("SyntaxError: The requested module 'tsos:driver' does not provide an export named '", key, "'");
    jsos_cell_set(imports, i, jsos_get(module, key));
  }
  file->run(jsos_cell_values(imports));
}

// ------------------------------------------------------------ constants
//
// A driver's code makes them once in each agent, before anything of it runs,
// and keeps them in its thread-local variables, which the collector scans.

jsval tsos_string(const void *units, uint64_t length, int wide) {
  if (length > JSOS_STRING_MAX) jsos_throw_message("RangeError: Invalid string length");
  return jsos_intern(wide ? jsos_string_utf16(units, (uint32_t)length) : jsos_string_latin1(units, (uint32_t)length));
}

jsval tsos_bigint(const char *digits) {
  uint32_t n = 0;
  while (digits[n]) n++;
  return jsos_string_to_bigint(jsos_string_latin1((const uint8_t *)digits, n));
}

jsval tsos_global(const char *name) {
  uint32_t n = 0;
  while (name[n]) n++;
  return jsos_get(jsos_global_object, jsos_string_latin1((const uint8_t *)name, n));
}

// The descriptor is in a cell, with the strings it names.
const void *tsos_function(jsos_code code, jsval name, jsval source, uint32_t length, uint32_t flags) {
  enum { WORDS = sizeof(jsos_fn_desc) / sizeof(jsval) };
  jsos_cell *c = jsos_gc_alloc(JSOS_CELL_VALUES, WORDS + 2);
  jsos_cell_set(c, WORDS, name);
  jsos_cell_set(c, WORDS + 1, source);
  jsos_fn_desc *d = (jsos_fn_desc *)jsos_cell_values(c);
  *d = (jsos_fn_desc){code, 0, js_as_cell(name), js_is_string(source) ? js_as_cell(source) : 0, length, flags};
  return d;
}

jsval tsos_closure_new(const void *function, jsval env) { return jsos_closure_new(function, env); }
jsval tsos_class_new(const void *function, jsval env, jsval fields) { return jsos_class_new(function, env, fields); }

jsval tsos_template_object(jsval *site, const jsval *cooked, const jsval *raw, uint64_t count) {
  if (*site != JS_UNDEFINED) return *site;
  // (The strings are the caller's constants: these needn't keep them.)
  jsos_cell **cells = (jsos_cell **)jsos_cell_bytes(jsos_gc_alloc(JSOS_CELL_BYTES, (uint32_t)(2 * count * sizeof *cells)));
  for (uint64_t i = 0; i < count; i++) {
    cells[i] = js_is_string(cooked[i]) ? js_as_cell(cooked[i]) : 0;
    cells[count + i] = js_as_cell(raw[i]);
  }
  return jsos_template_object(site, cells, cells + count, count);
}

// ------------------------------------------------------------ inline caches

// One of the interface's, as big as they'll ever be.
#define CACHE_WORDS 8
_Static_assert(JSOS_IC_CODE < CACHE_WORDS, "a cache of a driver's holds a method call's");

void tsos_caches(uint64_t *caches, uint64_t count) {
  for (uint64_t i = 0; i < count; i++, caches += CACHE_WORDS) {
    for (int w = 0; w < CACHE_WORDS; w++) caches[w] = 0;
    caches[JSOS_IC_SHAPE] = caches[JSOS_IC_PSHAPE] = JS_UNDEFINED;
    caches[JSOS_IC_FN] = JSOS_IC_NO_FN;
#ifdef JSOS_SCRAMBLE  // (object.h: no shape is a constant)
    caches[JSOS_IC_SHAPE] = caches[JSOS_IC_PSHAPE] = JS_TRUE;
#endif
  }
}

static int is_length(jsval key) {
  const jsos_cell *c = js_as_cell(key);
  return c->count == 6 && c->kind == JSOS_CELL_STR8 && __builtin_memcmp(c + 1, "length", 6) == 0;
}

// (An array's length is no property of its shape, so it's in no cache:
// compiled.h, jsosf_get_length.)
jsval tsos_get_cached(jsval o, jsval key, uint64_t *cache) {
  if (js_is_object(o)) {
    uint64_t c = jsos_class(o);
    if ((c == JSOS_CLASS_ARRAY || c == JSOS_CLASS_ARGUMENTS || c == JSOS_CLASS_TYPEDARRAY) && is_length(key))
      return jsosf_get_length(o, key, cache);
  }
  return jsosf_get_ic(o, key, cache);
}

void tsos_set_cached(jsval o, jsval key, jsval v, uint64_t *cache) { jsosf_set_ic(o, key, v, cache); }
void tsos_define_cached(jsval o, jsval key, jsval v, uint64_t attrs, uint64_t *cache) { jsos_define_ic(o, key, v, attrs, cache); }

jsval tsos_object_literal(const jsval *keys, const jsval *values, uint64_t count) {
  jsval o = jsos_object_create_sized(jsos_proto_object, count);
  for (uint64_t i = 0; i < count; i++) jsos_define(o, keys[i], values[i], JSOS_ATTR_DEFAULT);
  return o;
}

jsval tsos_invoke(jsval f, jsval self, uint64_t argc, const jsval *argv, const char *what) {
  return jsos_callee_code(f, what)(f, self, argc, argv);
}

// ------------------------------------------------------------ cells

jsval *tsos_slots(jsval cell) { return jsos_cell_values(js_as_cell(cell)); }
void tsos_wrote(jsval cell) { jsos_gc_barrier(js_as_cell(cell)); }

_Static_assert(sizeof(struct tsos_view) == 24, "abi.txt: a view is 24 bytes");
_Static_assert(JSOS_TA_INT8 == 0 && JSOS_TA_UINT8 == 1 && JSOS_TA_UINT8_CLAMPED == 2 && JSOS_TA_INT16 == 3 && JSOS_TA_UINT16 == 4 &&
                   JSOS_TA_INT32 == 5 && JSOS_TA_UINT32 == 6 && JSOS_TA_FLOAT32 == 7 && JSOS_TA_FLOAT64 == 8,
               "abi.txt: the kinds of views");

int tsos_view(jsval v, uint32_t max_kind, struct tsos_view *out) {
  // (Every buffer keeps its size, and none is detached. One that didn't, or
  // could be, would have none.)
  if (!jsos_is_typed_array(v) || jsos_slots(v)[TA_KIND] > max_kind) return 0;
  *out = (struct tsos_view){jsos_ta_data(v), jsos_ta_length(v), (uint32_t)jsos_slots(v)[TA_KIND]};
  return 1;
}

// ------------------------------------------------------------ handlers

#define HANDLER_WORDS 32
_Static_assert(sizeof(jsos_handler) <= HANDLER_WORDS * 8, "a handler of a driver's holds the runtime's");

__attribute__((used)) static void link_handler(jsos_handler *h) {
  h->prev = jsos_handler_top;
  jsos_handler_top = h;
}

// Links the handler, then is jsos_setjmp: it has our caller's stack pointer
// and return address, and gives what it gives.
__attribute__((naked)) int tsos_try(__attribute__((unused)) uint64_t *handler) {
  __asm__("endbr64\n\t"
          "pushq %%rdi\n\t"
          "call %P0\n\t"
          "popq %%rdi\n\t"
          "jmp %P1"
          :
          : "X"(link_handler), "X"(jsos_setjmp));
}

void tsos_try_end(uint64_t *handler) { jsos_handler_top = ((jsos_handler *)handler)->prev; }

// What abi.txt says of the values and numbers that cross it.
_Static_assert(JS_UNDEFINED == 0xFFF9000000000000 && JS_NULL == 0xFFF9000000000001 && JS_FALSE == 0xFFF9000000000002 &&
                   JS_TRUE == 0xFFF9000000000003 && JS_HOLE == 0xFFF9000000000004 && JS_CANON_NAN == 0x7FF8000000000000,
               "abi.txt: values");
_Static_assert(JSOS_ATTR_WRITABLE == 1 && JSOS_ATTR_ENUMERABLE == 2 && JSOS_ATTR_CONFIGURABLE == 4, "abi.txt: attributes");
_Static_assert(JSOS_FN_CONSTRUCTOR == 1 && JSOS_FN_CLASS == 2 && JSOS_FN_DERIVED == 4 && JSOS_FN_ASYNC == 8 && JSOS_FN_GENERATOR == 16,
               "abi.txt: functions' flags");
#endif
