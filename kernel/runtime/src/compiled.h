// The runtime as the C jsosc writes sees it: what compiled code calls, and
// the fast paths it inlines (compiler/src/codegen.ts).
//
// Operators, element and property accesses are `jsosf_*` (fast): each
// computes in place what it can (numbers, arrays, typed arrays, objects of
// the shape its inline cache has seen) and calls the runtime for the rest.
// In loops, and in the functions kernel/hot.txt lists, compiled code
// inlines them; elsewhere it calls `jsosn_*`, the module's one copy of
// each, so that code that runs once stays small.
//
// No fused multiply-adds: JavaScript rounds after every operation.
#ifndef JSOS_COMPILED_H
#define JSOS_COMPILED_H

#include <stddef.h>
#include <stdint.h>
#include "builtins.h"
#include "coro.h"
#include "exception.h"
#include "gc.h"
#include "jsmath.h"
#include "jsstring.h"
#include "object.h"
#include "value.h"

// No fused multiply-adds (above). Clang fuses within an expression unless
// told not to here; GCC, which takes no pragma for it, across statements
// unless the build says -ffp-contract=off, as the kernel's and the tests'
// do.
#ifdef __clang__
#pragma STDC FP_CONTRACT OFF
#pragma clang fp contract(off)
#endif
// What jsosc writes declares what it may not use (a function's parameters,
// the labels of its blocks, values a branch doesn't reach).
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wunused-variable"
#pragma GCC diagnostic ignored "-Wunused-but-set-variable"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wunused-label"
#pragma GCC diagnostic ignored "-Wuninitialized"
#pragma GCC diagnostic ignored "-Woverlength-strings"
#ifdef __clang__
#pragma clang diagnostic ignored "-Wsometimes-uninitialized"
#pragma clang diagnostic ignored "-Wincompatible-pointer-types-discards-qualifiers"
#else
#pragma GCC diagnostic ignored "-Wmaybe-uninitialized"
#pragma GCC diagnostic ignored "-Wdiscarded-qualifiers"
// GCC names whatever a register holds across a `try`'s jsos_setjmp, changed
// after it or not. C asks that what's changed between a setjmp and its
// longjmp be volatile, which jsosc's bindings that a `try` or `catch`
// assigns are (compiler/src/scope.ts); its own temporaries are read only
// within the construct that makes them, which a throw leaves.
#pragma GCC diagnostic ignored "-Wclobbered"
#endif

#define JSOSC_TLS __attribute__((tls_model("local-exec")))
// The inline caches: together in the TLS block, so that the collector scans
// only those written since its last collection (gc.c;
// kernel/linker-scripts/sections.lds puts them first).
#define JSOSC_IC __attribute__((section(".tdata.jsos_ics"), tls_model("local-exec"), aligned(8)))
// A method call's: 64 bytes, a cache line, in a section of their own (no padding).
#define JSOSC_CALL_IC __attribute__((section(".tdata.jsos_call_ics"), tls_model("local-exec"), aligned(64)))
// Compiled functions. No tail calls in compiled JavaScript, as in V8:
// `return f()` recursing without end has to run out of stack (a
// RangeError, at a function's start) rather than loop forever as a jump.
#ifdef __clang__
#define JSOSC_FN __attribute__((disable_tail_calls))
#else
#define JSOSC_FN __attribute__((optimize("no-optimize-sibling-calls")))
#endif
#define JSOSC_FAST static inline __attribute__((always_inline, unused))
#define JSOSC_OUTLINE static __attribute__((noinline, unused))

// Slot i of the cell v points to.
#define JSOSC_SLOT(v, i) (jsos_cell_values(js_as_cell(v))[i])

// ------------------------------------------------------------ the runtime

// ops.c
jsval jsos_add(jsval a, jsval b);
jsval jsos_sub(jsval a, jsval b);
jsval jsos_mul(jsval a, jsval b);
jsval jsos_div(jsval a, jsval b);
jsval jsos_mod(jsval a, jsval b);
jsval jsos_lt(jsval a, jsval b);
jsval jsos_gt(jsval a, jsval b);
jsval jsos_le(jsval a, jsval b);
jsval jsos_ge(jsval a, jsval b);
jsval jsos_strict_ne(jsval a, jsval b);
jsval jsos_loose_eq(jsval a, jsval b);
jsval jsos_loose_ne(jsval a, jsval b);
jsval jsos_bit_and(jsval a, jsval b);
jsval jsos_bit_or(jsval a, jsval b);
jsval jsos_bit_xor(jsval a, jsval b);
jsval jsos_shl(jsval a, jsval b);
jsval jsos_sar(jsval a, jsval b);
jsval jsos_shr(jsval a, jsval b);
jsval jsos_bit_not(jsval a);
jsval jsos_neg(jsval a);
jsval jsos_not(jsval a);
jsval jsos_inc(jsval a);
jsval jsos_dec(jsval a);
int jsos_is_nullish(jsval v);
double jsos_to_number_mix(jsval v);
double jsos_to_number_ushr(jsval v);
// object.c
jsval jsos_get_ic(jsval o, jsval key, jsval *ic);
jsos_code jsos_callee_fill(jsval f, jsval *ic, const char *what);
void jsos_set_ic(jsval o, jsval key, jsval v, jsval *ic);
jsval jsos_get_keyed(jsval o, jsval k);
void jsos_set_keyed(jsval o, jsval k, jsval v);
void jsos_define_ic(jsval o, jsval key, jsval v, uint64_t attrs, jsval *ic);
int jsos_array_pattern_fast(jsval v);
// regexp.c
jsval jsos_regexp_new(jsval source, jsval flags);
// global.c
jsval jsos_global_get(jsval key, const char *msg);
void jsos_global_set(jsval key, jsval v, const char *msg);
jsval jsos_global_typeof(jsval key);
// async.c, generator.c, asyncgen.c: async functions and generators.
void *jsos_coro_alloc(uint64_t size);
jsval jsos_async_start(void *hdl);
void jsos_async_resolve(void *hdl, jsval v);
void jsos_async_reject(void *hdl, jsval e);
void jsos_await(void *hdl, jsval v);
jsval jsos_await_result(void *hdl);
jsval jsos_generator_start(void *hdl, jsval callee);
void jsos_yield(void *hdl, jsval v);
uint64_t jsos_resume_mode(void *hdl);
jsval jsos_resume_value(void *hdl);
void jsos_generator_return(void *hdl, jsval v);
_Noreturn void jsos_generator_throw(void *hdl, jsval e);
jsval jsos_yield_star_iterator(jsval v);
uint64_t jsos_yield_star_step(void *hdl, jsval it, jsval next, uint64_t mode, jsval received);
jsval jsos_async_generator_start(void *hdl, jsval callee);
int32_t jsos_async_generator_yield(void *hdl, jsval v);
void jsos_async_generator_complete(void *hdl, jsval v);
void jsos_async_generator_fail(void *hdl, jsval e);
jsval jsos_async_iterator(jsval v, const char *what);
jsval jsos_async_next_call(jsval it, jsval next);
jsval jsos_async_iter_value(jsval r);
jsval jsos_async_close_start(jsval it);
jsval jsos_async_close_quietly_start(jsval it);
void jsos_async_close_check(jsval r);
jsval jsos_async_star_call(jsval it, jsval next, uint64_t mode, jsval received);
int32_t jsos_iter_result_done(jsval r);
jsval jsos_iter_result_value(jsval r);
_Noreturn void jsos_throw_no_throw_method(void);

// The built-in globals (global.c), read directly where a name isn't bound.
extern JSOS_AGENT jsval jsos_global_Object, jsos_global_Function, jsos_global_Array, jsos_global_String,
    jsos_global_Number, jsos_global_Boolean, jsos_global_Map, jsos_global_Error, jsos_global_TypeError,
    jsos_global_RangeError, jsos_global_ReferenceError, jsos_global_SyntaxError, jsos_global_EvalError,
    jsos_global_URIError, jsos_global_AggregateError, jsos_global_Promise, jsos_global_Symbol, jsos_global_Set,
    jsos_global_Math, jsos_global_RegExp, jsos_global_WeakMap, jsos_global_WeakSet, jsos_global_ArrayBuffer,
    jsos_global_Int8Array, jsos_global_Uint8Array, jsos_global_Uint8ClampedArray, jsos_global_Int16Array,
    jsos_global_Uint16Array, jsos_global_Int32Array, jsos_global_Uint32Array, jsos_global_Float32Array,
    jsos_global_Float64Array, jsos_global_DataView, jsos_global_SharedArrayBuffer, jsos_global_BigInt,
    jsos_global_Date;
// math.c: whether Math is as the runtime made it (inline Math calls).
extern JSOS_AGENT uint8_t jsos_math_pristine;
// Calls `f`, which `what` (Math.sqrt, say) was replaced by, for compiled code
// that inlines the real one: the number it returns, or a trap that says `not_number`.
__attribute__((cold)) double jsos_math_replaced(jsval f, uint64_t argc, const jsval *argv, const char *what, const char *not_number);

// An empty object cell: the view of a module's typed array before it's
// initialised (typed.ts, View.module).
static const uint64_t jsosc_zero_view[16] __attribute__((unused, aligned(16)));
#define JSOSC_ZERO_VIEW ((jsos_cell *)(uintptr_t)jsosc_zero_view)


// ------------------------------------------------------------ numbers

typedef int8_t __attribute__((may_alias)) jsosc_i8;
typedef uint8_t __attribute__((may_alias)) jsosc_u8;
typedef int16_t __attribute__((may_alias)) jsosc_i16;
typedef uint16_t __attribute__((may_alias)) jsosc_u16;
typedef int32_t __attribute__((may_alias)) jsosc_i32;
typedef uint32_t __attribute__((may_alias)) jsosc_u32;
typedef float __attribute__((may_alias)) jsosc_f32;
typedef double __attribute__((may_alias)) jsosc_f64;

#define JSOSC_SPECIAL (JS_TAG_SPECIAL << 48)

// Math.sqrt: the instruction (jsmath.h).
#define jsosc_sqrt(x) jsos_sqrt(x)

// Both numbers: every number's bits are below JSOSC_SPECIAL, so it is
// enough to compare the larger of the two.
JSOSC_FAST int jsosc_numbers(jsval a, jsval b) { return (a > b ? a : b) < JSOSC_SPECIAL; }
JSOSC_FAST int jsosc_number(jsval a) { return a < JSOSC_SPECIAL; }
JSOSC_FAST jsval jsosc_box(double d) { return js_from_double(d); }
JSOSC_FAST jsval jsosc_bool(int b) { return b ? JS_TRUE : JS_FALSE; }
JSOSC_FAST double jsosc_bits_double(jsval v) { return js_as_double(v); }
// A double's bits as they are (no NaN canonicalised: for ones that can't be NaN).
JSOSC_FAST jsval jsosc_double_bits(double d) {
  jsval v;
  __builtin_memcpy(&v, &d, sizeof v);
  return v;
}

// ToInt32 of a double: below 2^63 it truncates through int64_t; beyond
// (where the result is mant * 2^e modulo 2^32, e >= 11), and for NaN and the
// infinities (0), it works on the bits. Pure, so it can be hoisted out of
// loops and if-converted when vectorising.
JSOSC_FAST int32_t jsosf_f64_to_i32(double x) {
  if (__builtin_fabs(x) < 9223372036854775808.0) return (int32_t)(uint32_t)(uint64_t)(int64_t)x;
  uint64_t bits = jsosc_double_bits(x);
  uint64_t e = ((bits >> 52) & 2047) - 1075;
  uint64_t mant = (bits & 0xFFFFFFFFFFFFFull) | 0x10000000000000ull;
  uint64_t big = e < 64 ? mant << e : 0;
  if ((int64_t)bits < 0) big = -big;
  return (int32_t)(uint32_t)big;
}

JSOSC_FAST double jsosf_to_double(jsval a) { return jsosc_number(a) ? js_as_double(a) : js_to_number(a); }
JSOSC_FAST double jsosf_to_double_mix(jsval a) { return jsosc_number(a) ? js_as_double(a) : jsos_to_number_mix(a); }
JSOSC_FAST double jsosf_to_double_ushr(jsval a) { return jsosc_number(a) ? js_as_double(a) : jsos_to_number_ushr(a); }
JSOSC_FAST int32_t jsosf_to_i32(jsval a) { return jsosf_f64_to_i32(jsosf_to_double(a)); }

// `%` exact on integers below 2^53 (the result has the dividend's sign, so
// -6 % 3 is -0); fmod in the runtime for anything else.
JSOSC_FAST int jsosc_int_mod(double x, double y, double *r) {
  const double lim = 9007199254740992.0;
  if (!(__builtin_fabs(x) < lim && __builtin_fabs(y) < lim && (y < 0 || y > 0))) return 0;
  int64_t xi = (int64_t)x, yi = (int64_t)y;
  if ((double)xi != x || (double)yi != y) return 0;
  *r = __builtin_copysign((double)(xi % yi), x);
  return 1;
}
JSOSC_FAST double jsosf_fmod(double x, double y) {
  double r;
  return jsosc_int_mod(x, y, &r) ? r : jsos_fmod(x, y);
}

// ------------------------------------------------------------ operators

#define JSOSC_ARITH(name, op)                                                         \
  JSOSC_FAST jsval jsosf_##name(jsval a, jsval b) {                                   \
    if (__builtin_expect(jsosc_numbers(a, b), 1)) return jsosc_box(js_as_double(a) op js_as_double(b)); \
    return jsos_##name(a, b);                                                         \
  }
JSOSC_ARITH(add, +)
JSOSC_ARITH(sub, -)
JSOSC_ARITH(mul, *)
JSOSC_ARITH(div, /)

JSOSC_FAST jsval jsosf_mod(jsval a, jsval b) {
  double r;
  if (jsosc_numbers(a, b) && jsosc_int_mod(js_as_double(a), js_as_double(b), &r)) return jsosc_double_bits(r);
  return jsos_mod(a, b);
}

#define JSOSC_COMPARE(name, test)                                   \
  JSOSC_FAST jsval jsosf_##name(jsval a, jsval b) {                 \
    if (__builtin_expect(jsosc_numbers(a, b), 1)) {                 \
      double x = js_as_double(a), y = js_as_double(b);              \
      return jsosc_bool(test);                                      \
    }                                                               \
    return jsos_##name(a, b);                                       \
  }
JSOSC_COMPARE(lt, x < y)
JSOSC_COMPARE(gt, x > y)
JSOSC_COMPARE(le, x <= y)
JSOSC_COMPARE(ge, x >= y)
JSOSC_COMPARE(loose_eq, x == y)
JSOSC_COMPARE(loose_ne, x != y)

// `===`/`!==`: numbers compare as doubles; two cells (strings) go to the
// runtime; anything else is equal exactly when the bits are.
static inline int jsosc_str_kind(uint16_t k) { return k == JSOS_CELL_STR8 || k == JSOS_CELL_STR16; }
// a === b and a !== b: numbers compared as doubles, cells that are the
// same cell equal (no NaN is a cell), strings by jsos_strict_eq unless
// that's clear without it.
#define JSOSC_STRICT(name, test, bitstest)                                          \
  JSOSC_FAST jsval jsosf_##name(jsval a, jsval b) {                                 \
    if (jsosc_numbers(a, b)) {                                                      \
      double x = js_as_double(a), y = js_as_double(b);                              \
      return jsosc_bool(test);                                                      \
    }                                                                               \
    if ((a >> 48) == JS_TAG_CELL && (b >> 48) == JS_TAG_CELL && a != b) {             \
      /* Strings that differ in length, or are both interned (each the one */     \
      /* of its contents), aren't equal; a != b. */                               \
      jsos_cell *ca = js_as_cell(a), *cb = js_as_cell(b);                           \
      if (jsosc_str_kind(ca->kind) && jsosc_str_kind(cb->kind) &&                    \
          (ca->count != cb->count || (ca->flags & cb->flags & JSOS_CELL_INTERNED)))  \
        return jsosc_bool(bitstest);                                                \
      return jsos_##name(a, b);                                                     \
    }                                                                               \
    return jsosc_bool(bitstest);                                                    \
  }
JSOSC_STRICT(strict_eq, x == y, a == b)
JSOSC_STRICT(strict_ne, x != y, a != b)

// The bitwise operators, when ToInt32 of both is exact through int64_t.
#define JSOSC_BITWISE(name, expr, conv)                                                 \
  JSOSC_FAST jsval jsosf_##name(jsval a, jsval b) {                                     \
    if (jsosc_numbers(a, b)) {                                                          \
      double xd = js_as_double(a), yd = js_as_double(b);                                \
      if (__builtin_fabs(xd) < 9223372036854775808.0 && __builtin_fabs(yd) < 9223372036854775808.0) { \
        int32_t x = (int32_t)(uint32_t)(uint64_t)(int64_t)xd;                           \
        int32_t y = (int32_t)(uint32_t)(uint64_t)(int64_t)yd;                           \
        return jsosc_double_bits((double)(conv)(expr));                                 \
      }                                                                                 \
    }                                                                                   \
    return jsos_##name(a, b);                                                           \
  }
JSOSC_BITWISE(bit_and, x & y, int32_t)
JSOSC_BITWISE(bit_or, x | y, int32_t)
JSOSC_BITWISE(bit_xor, x ^ y, int32_t)
JSOSC_BITWISE(shl, (uint32_t)x << (y & 31), int32_t)
JSOSC_BITWISE(sar, x >> (y & 31), int32_t)
JSOSC_BITWISE(shr, (uint32_t)x >> (y & 31), uint32_t)

JSOSC_FAST jsval jsosf_neg(jsval a) { return jsosc_number(a) ? jsosc_box(-js_as_double(a)) : jsos_neg(a); }
JSOSC_FAST jsval jsosf_to_number(jsval a) { return jsosc_number(a) ? a : jsos_to_number(a); }
JSOSC_FAST jsval jsosf_to_numeric(jsval a) { return jsosc_number(a) ? a : jsos_to_numeric(a); }
JSOSC_FAST jsval jsosf_inc(jsval a) { return jsosc_number(a) ? jsosc_box(js_as_double(a) + 1.0) : jsos_inc(a); }
JSOSC_FAST jsval jsosf_dec(jsval a) { return jsosc_number(a) ? jsosc_box(js_as_double(a) - 1.0) : jsos_dec(a); }
JSOSC_FAST jsval jsosf_bit_not(jsval a) {
  if (jsosc_number(a)) {
    double x = js_as_double(a);
    if (__builtin_fabs(x) < 9223372036854775808.0) return jsosc_double_bits((double)~(int32_t)(uint32_t)(uint64_t)(int64_t)x);
  }
  return jsos_bit_not(a);
}

// ToBoolean. Numbers: neither 0 nor NaN; true is true; the other specials
// (false, null, undefined) are false; cells (strings, objects, symbols) ask
// the runtime.
JSOSC_FAST int jsosf_truthy(jsval a) {
  uint64_t t = a >> 48;
  if (t < JS_TAG_SPECIAL) {
    double x = js_as_double(a);
    return x < 0 || x > 0;
  }
  if (t == JS_TAG_CELL) return jsos_truthy(a) != 0;
  return a == JS_TRUE;
}
JSOSC_FAST jsval jsosf_not(jsval a) { return jsosc_bool(!jsosf_truthy(a)); }

// ------------------------------------------------------------ the write barrier
//
// After a store of `v` into the heap cell at `c` (a box, an object's
// properties, an array's elements): when v is a cell and c is old and not
// remembered yet (gc.h, JSOS_CELL_OLD), the collector has to hear of it.
JSOSC_FAST void jsosc_wb(jsos_cell *c, jsval v) {
  if (js_is_cell(v)) jsos_gc_barrier(c);
}

// ------------------------------------------------------------ elements
//
// `o[k]` and `o[k] = v` with a computed key: arrays and typed arrays are read
// and written in place when k is an integer index below the length (and, for
// arrays, inside the element storage and not a hole; for typed array writes,
// v a number), else the runtime's jsos_get_keyed/jsos_set_keyed.

// Element `i` of a typed array of kind `kind` whose data is at `data`,
// boxed. Not inlined: it's a switch over the element types, with their
// conversions, which inlined at every `o[k]` made most of the kernel's code.
JSOSC_OUTLINE jsval jsosc_get_typed(void *data, uint64_t kind, uint64_t i) {
  switch (kind) {
    case JSOS_TA_INT8: return jsosc_double_bits(((jsosc_i8 *)data)[i]);
    case JSOS_TA_UINT8:
    case JSOS_TA_UINT8_CLAMPED: return jsosc_double_bits(((jsosc_u8 *)data)[i]);
    case JSOS_TA_INT16: return jsosc_double_bits(((jsosc_i16 *)data)[i]);
    case JSOS_TA_UINT16: return jsosc_double_bits(((jsosc_u16 *)data)[i]);
    case JSOS_TA_INT32: return jsosc_double_bits(((jsosc_i32 *)data)[i]);
    case JSOS_TA_UINT32: return jsosc_double_bits(((jsosc_u32 *)data)[i]);
    case JSOS_TA_FLOAT32: return jsosc_box(((jsosc_f32 *)data)[i]);
    default: return jsosc_box(((jsosc_f64 *)data)[i]);
  }
}

// Stores `v` as element `i` of a typed array of kind `kind` whose data is
// at `data`; 0 (nothing stored) when v isn't a number, which needs
// ToNumber, or is one the conversion here doesn't take.
// ToUint8Clamp (Uint8ClampedArray's stores): NaN and what's below 0 are 0,
// what's above 255 is 255, and the rest is rounded half to even. By
// comparisons: fmin and fmax are calls to libm's where they aren't one
// instruction (GCC's, on x86-64).
JSOSC_FAST uint8_t jsosc_clamp_u8(double x) {
  return (uint8_t)__builtin_roundeven(!(x > 0.0) ? 0.0 : x > 255.0 ? 255.0 : x);
}

JSOSC_OUTLINE int jsosc_set_typed(void *data, uint64_t kind, uint64_t i, jsval v) {
  if (!jsosc_number(v)) return 0;
  double x = js_as_double(v);
  int small = __builtin_fabs(x) < 9223372036854775808.0;
  uint64_t w = small ? (uint64_t)(int64_t)x : 0;
  switch (kind) {
    case JSOS_TA_INT8:
    case JSOS_TA_UINT8:
      if (!small) return 0;
      ((jsosc_u8 *)data)[i] = (uint8_t)w;
      return 1;
    case JSOS_TA_UINT8_CLAMPED:
      ((jsosc_u8 *)data)[i] = jsosc_clamp_u8(x);
      return 1;
    case JSOS_TA_INT16:
    case JSOS_TA_UINT16:
      if (!small) return 0;
      ((jsosc_u16 *)data)[i] = (uint16_t)w;
      return 1;
    case JSOS_TA_INT32:
    case JSOS_TA_UINT32:
      if (!small) return 0;
      ((jsosc_u32 *)data)[i] = (uint32_t)w;
      return 1;
    case JSOS_TA_FLOAT32: ((jsosc_f32 *)data)[i] = (float)x; return 1;
    default: ((jsosc_f64 *)data)[i] = x; return 1;
  }
}

// What the checks shared by element reads and writes found.
enum { JSOSC_ELEM_SLOW, JSOSC_ELEM_ARRAY, JSOSC_ELEM_TYPED };

// o is an object, k an integer index below its length: an array's element
// slot (*vp, in elements cell *eq), or a typed array's data and kind.
JSOSC_FAST int jsosc_element(jsval o, jsval k, uint64_t *ip, jsval **vp, jsos_cell **eq, void **data, uint64_t *kind) {
  if ((o >> 48) != JS_TAG_CELL || !jsosc_number(k)) return JSOSC_ELEM_SLOW;
  double d = js_as_double(k);
  if (!(d >= 0.0 && d < 4294967295.0)) return JSOSC_ELEM_SLOW;
  uint64_t i = (uint64_t)d;
  if ((double)i != d) return JSOSC_ELEM_SLOW;
  jsos_cell *p = js_as_cell(o);
  if (p->kind != JSOS_CELL_OBJECT) return JSOSC_ELEM_SLOW;
  jsval *slots = jsos_cell_values(p);
  if (i >= slots[OBJ_LENGTH]) return JSOSC_ELEM_SLOW;
  *ip = i;
  switch (slots[OBJ_CLASS]) {
    case JSOS_CLASS_ARRAY: {
      jsval e = slots[OBJ_ELEMS];
      if ((e >> 48) != JS_TAG_CELL) return JSOSC_ELEM_SLOW;
      jsos_cell *c = js_as_cell(e);
      if (i >= c->count) return JSOSC_ELEM_SLOW;
      *eq = c;
      *vp = jsos_cell_values(c) + i;
      return JSOSC_ELEM_ARRAY;
    }
    case JSOS_CLASS_TYPEDARRAY:
      *data = (void *)(uintptr_t)slots[TA_DATA];
      *kind = slots[TA_KIND];
      return JSOSC_ELEM_TYPED;
  }
  return JSOSC_ELEM_SLOW;
}

JSOSC_FAST jsval jsosf_get_elem(jsval o, jsval k) {
  uint64_t i, kind;
  jsval *vp;
  jsos_cell *eq;
  void *data;
  switch (jsosc_element(o, k, &i, &vp, &eq, &data, &kind)) {
    case JSOSC_ELEM_ARRAY:
      if (*vp != JS_HOLE) return *vp;
      break;
    case JSOSC_ELEM_TYPED:
      // Bytes, what parsers read most, without the call.
      if (kind == JSOS_TA_UINT8) return jsosc_double_bits(((jsosc_u8 *)data)[i]);
      return jsosc_get_typed(data, kind, i);
  }
  return jsos_get_keyed(o, k);
}

// for...of's next value (jsos_for_of_next): an array's element in place, as
// jsosf_get_elem reads it, while the loop walks the array itself (*pos isn't
// JSOS_FOR_OF_SLOW: then `it` is the array); holes, the end and iterators
// the runtime's.
JSOSC_FAST jsval jsosf_for_of_next(jsval it, jsval next, uint64_t *pos) {
  uint64_t i = *pos;
  if (i != JSOS_FOR_OF_SLOW) {
    jsval *slots = jsos_cell_values(js_as_cell(it));
    jsval e = slots[OBJ_ELEMS];
    if (i < slots[OBJ_LENGTH] && (e >> 48) == JS_TAG_CELL && i < js_as_cell(e)->count) {
      jsval v = jsos_cell_values(js_as_cell(e))[i];
      if (v != JS_HOLE) {
        *pos = i + 1;
        return v;
      }
    }
  }
  return jsos_for_of_next(it, next, pos);
}

JSOSC_FAST void jsosf_set_elem(jsval o, jsval k, jsval v) {
  uint64_t i, kind;
  jsval *vp;
  jsos_cell *eq;
  void *data;
  switch (jsosc_element(o, k, &i, &vp, &eq, &data, &kind)) {
    case JSOSC_ELEM_ARRAY:
      // Any value, in place (a hole becomes the value, as elem_put does),
      // unless the array isn't extensible or is frozen.
      if (!(js_as_cell(o)->flags & (JSOS_CELL_NOT_EXTENSIBLE | JSOS_CELL_FROZEN_ELEMS))) {
        *vp = v;
        jsosc_wb(eq, v);
        return;
      }
      break;
    case JSOSC_ELEM_TYPED:
      if (jsosc_set_typed(data, kind, i, v)) return;
      break;
  }
  jsos_set_keyed(o, k, v);
}

// ------------------------------------------------------------ inline caches
//
// `o.name` and `o.name = v` through an inline cache (object.h): when o is
// an object whose shape is the cache's JSOS_IC_SHAPE, the property is its
// own data property (writable, for stores) in the slot of JSOS_IC_SLOT,
// read or written in place. A read checks the prototype's data property
// too (a method, usually). Anything else is the runtime's
// jsos_get_ic/jsos_set_ic, which also fills the cache.

// o is an object whose OBJ_SHAPE is the cache's: the cached slot, in cell *q.
JSOSC_FAST jsval *jsosc_ic_slot(jsval o, const jsval *ic, jsos_cell **q) {
  if ((o >> 48) != JS_TAG_CELL) return 0;
  jsos_cell *p = js_as_cell(o);
  if (p->kind != JSOS_CELL_OBJECT) return 0;
  jsval *slots = jsos_cell_values(p);
  if (slots[OBJ_SHAPE] != ic[JSOS_IC_SHAPE]) return 0;
  *q = js_as_cell(slots[OBJ_PROPS]);
  return jsos_cell_values(*q) + ic[JSOS_IC_SLOT];
}

JSOSC_FAST jsval jsosf_get_ic(jsval o, jsval k, jsval *ic) {
  if (__builtin_expect((o >> 48) == JS_TAG_CELL, 1)) {
    jsos_cell *p = js_as_cell(o);
    if (__builtin_expect(p->kind == JSOS_CELL_OBJECT, 1)) {
      jsval *slots = jsos_cell_values(p);
      if (__builtin_expect(slots[OBJ_SHAPE] == ic[JSOS_IC_SHAPE], 1))
        return jsos_cell_values(js_as_cell(slots[OBJ_PROPS]))[ic[JSOS_IC_SLOT]];
      // A receiver of the shape and prototype remembered (only shaped
      // objects' are): the prototype is an object, whose shape is left.
      if (slots[OBJ_SHAPE] == ic[JSOS_IC_PSHAPE] && slots[OBJ_PROTO] == ic[JSOS_IC_PROTO] &&
          ic[JSOS_IC_PSLOT] < JSOS_IC_GETTER) {
        jsval *proto = jsos_cell_values(js_as_cell(ic[JSOS_IC_PROTO]));
        if (proto[OBJ_SHAPE] == ic[JSOS_IC_PROTO_SHAPE])
          return jsos_cell_values(js_as_cell(proto[OBJ_PROPS]))[ic[JSOS_IC_PSLOT]];
      }
    }
  }
  return jsos_get_ic(o, k, ic);
}

// o.length (k the key): through the cache, but an array's (or an
// arguments object's) own, which isn't a property of its shape and so is
// never cached, is its length slot. (It can't be redefined: always data.)
JSOSC_FAST jsval jsosf_get_length(jsval o, jsval k, jsval *ic) {
  if (__builtin_expect((o >> 48) == JS_TAG_CELL, 1)) {
    jsos_cell *p = js_as_cell(o);
    if (__builtin_expect(p->kind == JSOS_CELL_OBJECT, 1)) {
      jsval *slots = jsos_cell_values(p);
      if (slots[OBJ_SHAPE] == ic[JSOS_IC_SHAPE]) return jsos_cell_values(js_as_cell(slots[OBJ_PROPS]))[ic[JSOS_IC_SLOT]];
      if (slots[OBJ_CLASS] == JSOS_CLASS_ARRAY || slots[OBJ_CLASS] == JSOS_CLASS_ARGUMENTS)
        return js_from_double((double)slots[OBJ_LENGTH]);
      // A typed array's, by its cache, as jsos_get_ic checks it: the
      // receiver's shape and prototype, the prototype's shape, and the
      // getter on %TypedArray%.prototype.
      if (slots[OBJ_CLASS] == JSOS_CLASS_TYPEDARRAY && ic[JSOS_IC_PSLOT] == JSOS_IC_TA_LENGTH &&
          slots[OBJ_SHAPE] == ic[JSOS_IC_PSHAPE] && slots[OBJ_PROTO] == ic[JSOS_IC_PROTO]) {
        const jsval *ps = jsos_cell_values(js_as_cell(slots[OBJ_PROTO]));
        if (ps[OBJ_SHAPE] == ic[JSOS_IC_PROTO_SHAPE] && ps[OBJ_PROTO] == jsos_proto_typed && jsos_typed_length_known)
          return js_from_double((double)slots[OBJ_LENGTH]);
      }
    }
  }
  return jsos_get_ic(o, k, ic);
}

// The getter o.name would call by its cache (a prototype's accessor
// whose shape and the receiver's it remembers), without calling it; the
// hole otherwise. Compiled code that inlines a getter checks it's this one.
JSOSC_FAST jsval jsosc_ic_getter(jsval o, const jsval *ic) {
  if ((o >> 48) != JS_TAG_CELL) return JS_HOLE;
  jsos_cell *p = js_as_cell(o);
  if (p->kind != JSOS_CELL_OBJECT) return JS_HOLE;
  jsval *slots = jsos_cell_values(p);
  uint64_t slot = ic[JSOS_IC_PSLOT];
  // A getter's slot, not JSOS_IC_MISSING or JSOS_IC_TA_LENGTH (all ones but the last bit).
  if (!(slot & JSOS_IC_GETTER) || slot >= JSOS_IC_TA_LENGTH) return JS_HOLE;
  if (slots[OBJ_SHAPE] != ic[JSOS_IC_PSHAPE] || slots[OBJ_PROTO] != ic[JSOS_IC_PROTO]) return JS_HOLE;
  jsval *proto = jsos_cell_values(js_as_cell(ic[JSOS_IC_PROTO]));
  if (proto[OBJ_SHAPE] != ic[JSOS_IC_PROTO_SHAPE]) return JS_HOLE;
  jsval acc = jsos_cell_values(js_as_cell(proto[OBJ_PROPS]))[slot & ~JSOS_IC_GETTER];
  return jsos_cell_values(js_as_cell(acc))[ACC_GET];
}

// The code of f, called as o.m(...) through a method call's cache.
JSOSC_FAST jsos_code jsosf_callee_ic(jsval f, jsval *ic, const char *what) {
  if (__builtin_expect(f == ic[JSOS_IC_FN], 1)) return (jsos_code)(uintptr_t)ic[JSOS_IC_CODE];
  return jsos_callee_fill(f, ic, what);
}

// o.push(v), f being what o.push gave: Array.prototype.push's own append
// in place, while its storage has room (as elem_put does it: a hole there
// becomes v, the length grows by one), when f is that function as it was
// made and o an array that can take it (as jsos_array_append checks);
// otherwise the call.
JSOSC_FAST jsval jsosf_push1(jsval f, jsval o, jsval v, jsval *ic, const char *what) {
  if (f == jsos_array_push_fn && (o >> 48) == JS_TAG_CELL) {
    jsos_cell *p = js_as_cell(o);
    if (p->kind == JSOS_CELL_OBJECT && !(p->flags & (JSOS_CELL_NOT_EXTENSIBLE | JSOS_CELL_FROZEN_ELEMS))) {
      jsval *slots = jsos_cell_values(p);
      uint64_t len = slots[OBJ_LENGTH];
      jsval e = slots[OBJ_ELEMS];
      if (slots[OBJ_CLASS] == JSOS_CLASS_ARRAY && (e >> 48) == JS_TAG_CELL && len < js_as_cell(e)->count) {
        jsos_cell_values(js_as_cell(e))[len] = v;
        jsosc_wb(js_as_cell(e), v);
        slots[OBJ_LENGTH] = len + 1;
        return jsosc_double_bits((double)(len + 1));
      }
    }
  }
  jsval argv[1] = {v};
  return jsosf_callee_ic(f, ic, what)(f, o, 1, argv);
}

JSOSC_FAST void jsosf_set_ic(jsval o, jsval k, jsval v, jsval *ic) {
  jsos_cell *q;
  jsval *vp = jsosc_ic_slot(o, ic, &q);
  if (__builtin_expect(vp != 0, 1)) {
    *vp = v;
    jsosc_wb(q, v);
    return;
  }
  jsos_set_ic(o, k, v, ic);
}

// ------------------------------------------------------------ out of line
//
// The module's one copy of each fast path, which code outside loops calls.
#define JSOSC_N2(name) JSOSC_OUTLINE jsval jsosn_##name(jsval a, jsval b) { return jsosf_##name(a, b); }
#define JSOSC_N1(name) JSOSC_OUTLINE jsval jsosn_##name(jsval a) { return jsosf_##name(a); }
JSOSC_N2(add)
JSOSC_N2(sub)
JSOSC_N2(mul)
JSOSC_N2(div)
JSOSC_N2(mod)
JSOSC_N2(lt)
JSOSC_N2(gt)
JSOSC_N2(le)
JSOSC_N2(ge)
JSOSC_N2(loose_eq)
JSOSC_N2(loose_ne)
JSOSC_N2(strict_eq)
JSOSC_N2(strict_ne)
JSOSC_N2(bit_and)
JSOSC_N2(bit_or)
JSOSC_N2(bit_xor)
JSOSC_N2(shl)
JSOSC_N2(sar)
JSOSC_N2(shr)
JSOSC_N2(get_elem)
JSOSC_N1(neg)
JSOSC_N1(to_number)
JSOSC_N1(to_numeric)
JSOSC_N1(inc)
JSOSC_N1(dec)
JSOSC_N1(bit_not)
JSOSC_N1(not)
JSOSC_OUTLINE int jsosn_truthy(jsval a) { return jsosf_truthy(a); }
JSOSC_OUTLINE double jsosn_to_double(jsval a) { return jsosf_to_double(a); }
JSOSC_OUTLINE double jsosn_to_double_mix(jsval a) { return jsosf_to_double_mix(a); }
JSOSC_OUTLINE double jsosn_to_double_ushr(jsval a) { return jsosf_to_double_ushr(a); }
JSOSC_OUTLINE int32_t jsosn_to_i32(jsval a) { return jsosf_to_i32(a); }
JSOSC_OUTLINE int32_t jsosn_f64_to_i32(double x) { return jsosf_f64_to_i32(x); }
JSOSC_OUTLINE double jsosn_fmod(double x, double y) { return jsosf_fmod(x, y); }
JSOSC_OUTLINE void jsosn_set_elem(jsval o, jsval k, jsval v) { jsosf_set_elem(o, k, v); }
JSOSC_OUTLINE jsval jsosn_get_ic(jsval o, jsval k, jsval *ic) { return jsosf_get_ic(o, k, ic); }
JSOSC_OUTLINE jsval jsosn_get_length(jsval o, jsval k, jsval *ic) { return jsosf_get_length(o, k, ic); }
JSOSC_OUTLINE jsval jsosn_push1(jsval f, jsval o, jsval v, jsval *ic, const char *what) { return jsosf_push1(f, o, v, ic, what); }
// Code that runs once calls the runtime's.
JSOSC_OUTLINE jsval jsosn_for_of_next(jsval it, jsval next, uint64_t *pos) { return jsos_for_of_next(it, next, pos); }
JSOSC_OUTLINE jsos_code jsosn_callee_ic(jsval f, jsval *ic, const char *what) { return jsosf_callee_ic(f, ic, what); }
JSOSC_OUTLINE void jsosn_set_ic(jsval o, jsval k, jsval v, jsval *ic) { jsosf_set_ic(o, k, v, ic); }

// ------------------------------------------------------------ asm

// asm.ts's operands: integers (truncated, then modulo 2^64) and pointers (a
// number, or an ArrayBuffer's or a view's data).
static inline __attribute__((unused)) uint64_t jsosc_asm_int(jsval v) {
  double d = jsosc_number(v) ? js_as_double(v) : js_to_number(v);
  if (!(d == d) || d == __builtin_inf() || d == -__builtin_inf()) return 0;
  d = __builtin_trunc(d);
  if (__builtin_fabs(d) < 9223372036854775808.0) return (uint64_t)(int64_t)d;
  // |d| >= 2^63: an integer multiple of 2^11 at least; modulo 2^64.
  double m = jsos_fmod(d, 18446744073709551616.0);
  if (m < 0) m += 18446744073709551616.0;
  return m >= 9223372036854775808.0 ? (uint64_t)(int64_t)(m - 18446744073709551616.0) : (uint64_t)(int64_t)m;
}
static inline __attribute__((unused)) void *jsosc_asm_ptr(jsval v) {
  if (jsosc_number(v)) return (void *)(uintptr_t)jsosc_asm_int(v);
  uint64_t len;
  uint8_t *p = jsos_buffer_source(v, &len);
  if (!p) jsos_throw_message("TypeError: asm: a ptr operand is a number, an ArrayBuffer or a view of one");
  return p;
}

#endif
