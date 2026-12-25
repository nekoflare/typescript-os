// What the C that jsc writes of a driver (--sdk) is compiled with: the
// kernel's functions (tsos-abi.h, whose names and meaning are a promise), and
// what's worked out in place, which goes into the driver's file. Nothing of how
// a kernel keeps things is here: a file built with this runs on every kernel
// that has interface TSOS_INTERFACE.
//
// jsc writes the names it writes for the kernel (kernel/runtime/src/
// compiled.h), as far as they mean something here: jsosf_* are worked out in
// place, in loops, and jsosn_* are the file's one copy of each.
#ifndef TSOS_H
#define TSOS_H

#include <stddef.h>
#include <stdint.h>

#ifndef TSOS_INTERFACE
#error "TSOS_INTERFACE: the number of the driver interface that's compiled for"
#endif

#ifdef __clang__
#pragma STDC FP_CONTRACT OFF
#pragma clang fp contract(off)
#endif
// (jsc declares what it may not use.)
#pragma GCC diagnostic ignored "-Wunused-parameter"
#pragma GCC diagnostic ignored "-Wunused-variable"
#pragma GCC diagnostic ignored "-Wunused-but-set-variable"
#pragma GCC diagnostic ignored "-Wunused-function"
#pragma GCC diagnostic ignored "-Wunused-label"
#pragma GCC diagnostic ignored "-Wuninitialized"
#pragma GCC diagnostic ignored "-Woverlength-strings"
#ifdef __clang__
#pragma clang diagnostic ignored "-Wsometimes-uninitialized"
#else
#pragma GCC diagnostic ignored "-Wmaybe-uninitialized"
#pragma GCC diagnostic ignored "-Wclobbered"
#endif

// ------------------------------------------------------------ values

typedef uint64_t jsval;
typedef jsval (*jsos_code)(jsval callee, jsval self, uint64_t argc, const jsval *argv);

// Below this a value is a double.
#define JSC_SPECIAL 0xFFF9000000000000ull
#define JS_UNDEFINED 0xFFF9000000000000ull
#define JS_NULL 0xFFF9000000000001ull
#define JS_FALSE 0xFFF9000000000002ull
#define JS_TRUE 0xFFF9000000000003ull
#define JS_HOLE 0xFFF9000000000004ull
#define JS_CANON_NAN 0x7FF8000000000000ull

struct tsos_view {
  void *data;
  uint64_t length;
  uint32_t kind;
};
#define TSOS_KINDS 8  // the last kind of typed array known here (Float64Array)

typedef struct {
  uint64_t words[32];
} jsos_handler;

#include "tsos-abi.h"

// What a driver's file says it is, in its section .tsos_driver.
struct tsos_driver_file {
  char magic[8];
  uint32_t size, arch;
  uint32_t interface, imports;
  const char *const *names;
  void (*run)(const jsval *imports);
};
// What it needs made, by calls, before it runs (jsc's tables).
struct jsc_text {
  const void *units;
  uint32_t length, wide;
};
struct jsc_function {
  jsos_code code;
  uint32_t name, source;  // strings, by number
  uint32_t length, flags;
};

#define JSC_TLS __attribute__((tls_model("local-exec")))
// No tail calls: recursion without end has to run out of stack.
#ifdef __clang__
#define JSC_FN __attribute__((disable_tail_calls))
#else
#define JSC_FN __attribute__((optimize("no-optimize-sibling-calls")))
#endif
#define JSC_FAST static inline __attribute__((always_inline, unused))
#define JSC_OUTLINE static __attribute__((noinline, unused))

JSC_FAST double js_as_double(jsval v) {
  double d;
  __builtin_memcpy(&d, &v, sizeof d);
  return d;
}
// A double's bits as they are: for one that can't be NaN.
JSC_FAST jsval jsc_double_bits(double d) {
  jsval v;
  __builtin_memcpy(&v, &d, sizeof v);
  return v;
}
JSC_FAST jsval jsc_box(double d) { return d != d ? JS_CANON_NAN : jsc_double_bits(d); }
JSC_FAST jsval jsc_bool(int b) { return b ? JS_TRUE : JS_FALSE; }
JSC_FAST double jsc_bits_double(jsval v) { return js_as_double(v); }
JSC_FAST int jsc_number(jsval a) { return a < JSC_SPECIAL; }
JSC_FAST int jsc_numbers(jsval a, jsval b) { return (a > b ? a : b) < JSC_SPECIAL; }

JSC_FAST void jsos_stack_check(void) {
  if ((uintptr_t)__builtin_frame_address(0) < tsos_stack_limit) tsos_stack_overflow();
}

// ------------------------------------------------------------ cells, functions, properties

// Slot i of a box or an environment; and what a store of `v` into one asks for.
#define JSC_SLOT(cell, i) (tsos_slots(cell)[i])
#define js_as_cell(v) (v)
JSC_FAST void jsc_wb(jsval cell, jsval v) {
  if (!jsc_number(v)) tsos_wrote(cell);
}

#define jsos_closure_new(function, env) tsos_closure_new(*(function), env)
#define jsos_class_new(function, env, fields) tsos_class_new(*(function), env, fields)

#define jsosf_get_ic tsos_get_cached
#define jsosn_get_ic tsos_get_cached
#define jsosf_get_length tsos_get_cached
#define jsosn_get_length tsos_get_cached
#define jsosf_set_ic tsos_set_cached
#define jsosn_set_ic tsos_set_cached
#define jsos_define_ic tsos_define_cached
#define jsosf_get_elem tsos_get_keyed
#define jsosn_get_elem tsos_get_keyed
#define jsosf_set_elem tsos_set_keyed
#define jsosn_set_elem tsos_set_keyed
#define jsosf_for_of_next tsos_for_of_next
#define jsosn_for_of_next tsos_for_of_next

// A typed array's view, whose kind is known: its data and length, or none.
JSC_FAST struct tsos_view jsc_view(jsval v) {
  struct tsos_view w = {0, 0, 0};
  if (!tsos_view(v, TSOS_KINDS, &w)) w.data = 0, w.length = 0;
  return w;
}

// ------------------------------------------------------------ numbers

typedef int8_t __attribute__((may_alias)) jsc_i8;
typedef uint8_t __attribute__((may_alias)) jsc_u8;
typedef int16_t __attribute__((may_alias)) jsc_i16;
typedef uint16_t __attribute__((may_alias)) jsc_u16;
typedef int32_t __attribute__((may_alias)) jsc_i32;
typedef uint32_t __attribute__((may_alias)) jsc_u32;
typedef float __attribute__((may_alias)) jsc_f32;
typedef double __attribute__((may_alias)) jsc_f64;

// (An instruction, with -fno-math-errno.)
#define jsc_sqrt(x) __builtin_sqrt(x)

JSC_FAST double js_to_number(jsval a) { return js_as_double(tsos_to_number(a)); }

// ToInt32 of a double.
JSC_FAST int32_t jsosf_f64_to_i32(double x) {
  if (__builtin_fabs(x) < 9223372036854775808.0) return (int32_t)(uint32_t)(uint64_t)(int64_t)x;
  uint64_t bits = jsc_double_bits(x);
  uint64_t e = ((bits >> 52) & 2047) - 1075;
  uint64_t mant = (bits & 0xFFFFFFFFFFFFFull) | 0x10000000000000ull;
  uint64_t big = e < 64 ? mant << e : 0;
  if ((int64_t)bits < 0) big = -big;
  return (int32_t)(uint32_t)big;
}
// ToUint8Clamp.
JSC_FAST uint8_t jsc_clamp_u8(double x) { return (uint8_t)__builtin_roundeven(!(x > 0.0) ? 0.0 : x > 255.0 ? 255.0 : x); }

JSC_FAST double jsosf_to_double(jsval a) { return jsc_number(a) ? js_as_double(a) : js_to_number(a); }
JSC_FAST double jsosf_to_double_mix(jsval a) { return jsc_number(a) ? js_as_double(a) : tsos_to_number_mix(a); }
JSC_FAST double jsosf_to_double_ushr(jsval a) { return jsc_number(a) ? js_as_double(a) : tsos_to_number_ushr(a); }
JSC_FAST int32_t jsosf_to_i32(jsval a) { return jsosf_f64_to_i32(jsosf_to_double(a)); }

// `%` of integers below 2^53, in place; the kernel's for any others, and for
// powers (ECMAScript's, which aren't C's).
JSC_FAST int jsc_int_mod(double x, double y, double *r) {
  const double lim = 9007199254740992.0;
  if (!(__builtin_fabs(x) < lim && __builtin_fabs(y) < lim && (y < 0 || y > 0))) return 0;
  int64_t xi = (int64_t)x, yi = (int64_t)y;
  if ((double)xi != x || (double)yi != y) return 0;
  *r = __builtin_copysign((double)(xi % yi), x);
  return 1;
}
JSC_FAST double jsosf_fmod(double x, double y) {
  double r;
  return jsc_int_mod(x, y, &r) ? r : js_as_double(tsos_mod(jsc_box(x), jsc_box(y)));
}
JSC_FAST double jsos_pow(double x, double y) { return js_as_double(tsos_exp(jsc_box(x), jsc_box(y))); }

// Math's functions that aren't worked out in place: called, while Math is as it was made.
JSC_OUTLINE double jsc_math(jsval math, jsval name, uint64_t n, const double *x) {
  jsval argv[2];
  for (uint64_t i = 0; i < n; i++) argv[i] = jsc_box(x[i]);
  return js_as_double(tsos_call(tsos_get(math, name), math, n, argv));
}

// ------------------------------------------------------------ operators

#define JSC_ARITH(name, op)                                                                               \
  JSC_FAST jsval jsosf_##name(jsval a, jsval b) {                                                         \
    if (__builtin_expect(jsc_numbers(a, b), 1)) return jsc_box(js_as_double(a) op js_as_double(b));     \
    return tsos_##name(a, b);                                                                               \
  }
JSC_ARITH(add, +)
JSC_ARITH(sub, -)
JSC_ARITH(mul, *)
JSC_ARITH(div, /)

JSC_FAST jsval jsosf_mod(jsval a, jsval b) {
  double r;
  if (jsc_numbers(a, b) && jsc_int_mod(js_as_double(a), js_as_double(b), &r)) return jsc_double_bits(r);
  return tsos_mod(a, b);
}

#define JSC_COMPARE(name, test)                                   \
  JSC_FAST jsval jsosf_##name(jsval a, jsval b) {                 \
    if (__builtin_expect(jsc_numbers(a, b), 1)) {                 \
      double x = js_as_double(a), y = js_as_double(b);              \
      return jsc_bool(test);                                      \
    }                                                               \
    return tsos_##name(a, b);                                       \
  }
JSC_COMPARE(lt, x < y)
JSC_COMPARE(gt, x > y)
JSC_COMPARE(le, x <= y)
JSC_COMPARE(ge, x >= y)
JSC_COMPARE(loose_eq, x == y)
JSC_COMPARE(loose_ne, x != y)

// === and !==: values with the same bits are the same, but NaN, a number; two
// with other bits may be too (strings), unless one's a number or a constant.
JSC_FAST int jsc_plain(jsval a) { return a <= JS_HOLE; }
JSC_FAST jsval jsosf_strict_eq(jsval a, jsval b) {
  if (jsc_numbers(a, b)) return jsc_bool(js_as_double(a) == js_as_double(b));
  if (a == b) return JS_TRUE;
  if (jsc_plain(a) || jsc_plain(b)) return JS_FALSE;
  return tsos_strict_eq(a, b);
}
JSC_FAST jsval jsosf_strict_ne(jsval a, jsval b) {
  if (jsc_numbers(a, b)) return jsc_bool(js_as_double(a) != js_as_double(b));
  if (a == b) return JS_FALSE;
  if (jsc_plain(a) || jsc_plain(b)) return JS_TRUE;
  return tsos_strict_ne(a, b);
}

#define JSC_BITWISE(name, expr, conv)                                                 \
  JSC_FAST jsval jsosf_##name(jsval a, jsval b) {                                     \
    if (jsc_numbers(a, b)) {                                                          \
      double xd = js_as_double(a), yd = js_as_double(b);                                \
      if (__builtin_fabs(xd) < 9223372036854775808.0 && __builtin_fabs(yd) < 9223372036854775808.0) { \
        int32_t x = (int32_t)(uint32_t)(uint64_t)(int64_t)xd;                           \
        int32_t y = (int32_t)(uint32_t)(uint64_t)(int64_t)yd;                           \
        return jsc_double_bits((double)(conv)(expr));                                 \
      }                                                                                 \
    }                                                                                   \
    return tsos_##name(a, b);                                                           \
  }
JSC_BITWISE(bit_and, x & y, int32_t)
JSC_BITWISE(bit_or, x | y, int32_t)
JSC_BITWISE(bit_xor, x ^ y, int32_t)
JSC_BITWISE(shl, (uint32_t)x << (y & 31), int32_t)
JSC_BITWISE(sar, x >> (y & 31), int32_t)
JSC_BITWISE(shr, (uint32_t)x >> (y & 31), uint32_t)

JSC_FAST jsval jsosf_neg(jsval a) { return jsc_number(a) ? jsc_box(-js_as_double(a)) : tsos_neg(a); }
JSC_FAST jsval jsosf_to_number(jsval a) { return jsc_number(a) ? a : tsos_to_number(a); }
JSC_FAST jsval jsosf_to_numeric(jsval a) { return jsc_number(a) ? a : tsos_to_numeric(a); }
JSC_FAST jsval jsosf_inc(jsval a) { return jsc_number(a) ? jsc_box(js_as_double(a) + 1.0) : tsos_inc(a); }
JSC_FAST jsval jsosf_dec(jsval a) { return jsc_number(a) ? jsc_box(js_as_double(a) - 1.0) : tsos_dec(a); }
JSC_FAST jsval jsosf_bit_not(jsval a) {
  if (jsc_number(a)) {
    double x = js_as_double(a);
    if (__builtin_fabs(x) < 9223372036854775808.0) return jsc_double_bits((double)~(int32_t)(uint32_t)(uint64_t)(int64_t)x);
  }
  return tsos_bit_not(a);
}

JSC_FAST int jsosf_truthy(jsval a) {
  if (jsc_number(a)) {
    double x = js_as_double(a);
    return x < 0 || x > 0;
  }
  return jsc_plain(a) ? a == JS_TRUE : tsos_truthy(a) != 0;
}
JSC_FAST jsval jsosf_not(jsval a) { return jsc_bool(!jsosf_truthy(a)); }

// ------------------------------------------------------------ out of line

#define JSC_N2(name) JSC_OUTLINE jsval jsosn_##name(jsval a, jsval b) { return jsosf_##name(a, b); }
#define JSC_N1(name) JSC_OUTLINE jsval jsosn_##name(jsval a) { return jsosf_##name(a); }
JSC_N2(add)
JSC_N2(sub)
JSC_N2(mul)
JSC_N2(div)
JSC_N2(mod)
JSC_N2(lt)
JSC_N2(gt)
JSC_N2(le)
JSC_N2(ge)
JSC_N2(loose_eq)
JSC_N2(loose_ne)
JSC_N2(strict_eq)
JSC_N2(strict_ne)
JSC_N2(bit_and)
JSC_N2(bit_or)
JSC_N2(bit_xor)
JSC_N2(shl)
JSC_N2(sar)
JSC_N2(shr)
JSC_N1(neg)
JSC_N1(to_number)
JSC_N1(to_numeric)
JSC_N1(inc)
JSC_N1(dec)
JSC_N1(bit_not)
JSC_N1(not)
JSC_OUTLINE int jsosn_truthy(jsval a) { return jsosf_truthy(a); }
JSC_OUTLINE double jsosn_to_double(jsval a) { return jsosf_to_double(a); }
JSC_OUTLINE double jsosn_to_double_mix(jsval a) { return jsosf_to_double_mix(a); }
JSC_OUTLINE double jsosn_to_double_ushr(jsval a) { return jsosf_to_double_ushr(a); }
JSC_OUTLINE int32_t jsosn_to_i32(jsval a) { return jsosf_to_i32(a); }
JSC_OUTLINE int32_t jsosn_f64_to_i32(double x) { return jsosf_f64_to_i32(x); }
JSC_OUTLINE double jsosn_fmod(double x, double y) { return jsosf_fmod(x, y); }

#endif
