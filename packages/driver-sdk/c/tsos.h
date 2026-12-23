// What the C that jsosc writes of a driver (--sdk) is compiled with: the
// kernel's functions (tsos-abi.h, whose names and meaning are a promise), and
// what's worked out in place, which goes into the driver's file. Nothing of how
// a kernel keeps things is here: a file built with this runs on every kernel
// that has interface TSOS_INTERFACE.
//
// jsosc writes the names it writes for the kernel (kernel/runtime/src/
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
// (jsosc declares what it may not use.)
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
#define JSOSC_SPECIAL 0xFFF9000000000000ull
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
// What it needs made, by calls, before it runs (jsosc's tables).
struct jsosc_text {
  const void *units;
  uint32_t length, wide;
};
struct jsosc_function {
  jsos_code code;
  uint32_t name, source;  // strings, by number
  uint32_t length, flags;
};

#define JSOSC_TLS __attribute__((tls_model("local-exec")))
// No tail calls: recursion without end has to run out of stack.
#ifdef __clang__
#define JSOSC_FN __attribute__((disable_tail_calls))
#else
#define JSOSC_FN __attribute__((optimize("no-optimize-sibling-calls")))
#endif
#define JSOSC_FAST static inline __attribute__((always_inline, unused))
#define JSOSC_OUTLINE static __attribute__((noinline, unused))

JSOSC_FAST double js_as_double(jsval v) {
  double d;
  __builtin_memcpy(&d, &v, sizeof d);
  return d;
}
// A double's bits as they are: for one that can't be NaN.
JSOSC_FAST jsval jsosc_double_bits(double d) {
  jsval v;
  __builtin_memcpy(&v, &d, sizeof v);
  return v;
}
JSOSC_FAST jsval jsosc_box(double d) { return d != d ? JS_CANON_NAN : jsosc_double_bits(d); }
JSOSC_FAST jsval jsosc_bool(int b) { return b ? JS_TRUE : JS_FALSE; }
JSOSC_FAST double jsosc_bits_double(jsval v) { return js_as_double(v); }
JSOSC_FAST int jsosc_number(jsval a) { return a < JSOSC_SPECIAL; }
JSOSC_FAST int jsosc_numbers(jsval a, jsval b) { return (a > b ? a : b) < JSOSC_SPECIAL; }

JSOSC_FAST void jsos_stack_check(void) {
  if ((uintptr_t)__builtin_frame_address(0) < tsos_stack_limit) tsos_stack_overflow();
}

// ------------------------------------------------------------ cells, functions, properties

// Slot i of a box or an environment; and what a store of `v` into one asks for.
#define JSOSC_SLOT(cell, i) (tsos_slots(cell)[i])
#define js_as_cell(v) (v)
JSOSC_FAST void jsosc_wb(jsval cell, jsval v) {
  if (!jsosc_number(v)) tsos_wrote(cell);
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
JSOSC_FAST struct tsos_view jsosc_view(jsval v) {
  struct tsos_view w = {0, 0, 0};
  if (!tsos_view(v, TSOS_KINDS, &w)) w.data = 0, w.length = 0;
  return w;
}

// ------------------------------------------------------------ numbers

typedef int8_t __attribute__((may_alias)) jsosc_i8;
typedef uint8_t __attribute__((may_alias)) jsosc_u8;
typedef int16_t __attribute__((may_alias)) jsosc_i16;
typedef uint16_t __attribute__((may_alias)) jsosc_u16;
typedef int32_t __attribute__((may_alias)) jsosc_i32;
typedef uint32_t __attribute__((may_alias)) jsosc_u32;
typedef float __attribute__((may_alias)) jsosc_f32;
typedef double __attribute__((may_alias)) jsosc_f64;

// (An instruction, with -fno-math-errno.)
#define jsosc_sqrt(x) __builtin_sqrt(x)

JSOSC_FAST double js_to_number(jsval a) { return js_as_double(tsos_to_number(a)); }

// ToInt32 of a double.
JSOSC_FAST int32_t jsosf_f64_to_i32(double x) {
  if (__builtin_fabs(x) < 9223372036854775808.0) return (int32_t)(uint32_t)(uint64_t)(int64_t)x;
  uint64_t bits = jsosc_double_bits(x);
  uint64_t e = ((bits >> 52) & 2047) - 1075;
  uint64_t mant = (bits & 0xFFFFFFFFFFFFFull) | 0x10000000000000ull;
  uint64_t big = e < 64 ? mant << e : 0;
  if ((int64_t)bits < 0) big = -big;
  return (int32_t)(uint32_t)big;
}
// ToUint8Clamp.
JSOSC_FAST uint8_t jsosc_clamp_u8(double x) { return (uint8_t)__builtin_roundeven(!(x > 0.0) ? 0.0 : x > 255.0 ? 255.0 : x); }

JSOSC_FAST double jsosf_to_double(jsval a) { return jsosc_number(a) ? js_as_double(a) : js_to_number(a); }
JSOSC_FAST double jsosf_to_double_mix(jsval a) { return jsosc_number(a) ? js_as_double(a) : tsos_to_number_mix(a); }
JSOSC_FAST double jsosf_to_double_ushr(jsval a) { return jsosc_number(a) ? js_as_double(a) : tsos_to_number_ushr(a); }
JSOSC_FAST int32_t jsosf_to_i32(jsval a) { return jsosf_f64_to_i32(jsosf_to_double(a)); }

// `%` of integers below 2^53, in place; the kernel's for any others, and for
// powers (ECMAScript's, which aren't C's).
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
  return jsosc_int_mod(x, y, &r) ? r : js_as_double(tsos_mod(jsosc_box(x), jsosc_box(y)));
}
JSOSC_FAST double jsos_pow(double x, double y) { return js_as_double(tsos_exp(jsosc_box(x), jsosc_box(y))); }

// Math's functions that aren't worked out in place: called, while Math is as it was made.
JSOSC_OUTLINE double jsosc_math(jsval math, jsval name, uint64_t n, const double *x) {
  jsval argv[2];
  for (uint64_t i = 0; i < n; i++) argv[i] = jsosc_box(x[i]);
  return js_as_double(tsos_call(tsos_get(math, name), math, n, argv));
}

// ------------------------------------------------------------ operators

#define JSOSC_ARITH(name, op)                                                                               \
  JSOSC_FAST jsval jsosf_##name(jsval a, jsval b) {                                                         \
    if (__builtin_expect(jsosc_numbers(a, b), 1)) return jsosc_box(js_as_double(a) op js_as_double(b));     \
    return tsos_##name(a, b);                                                                               \
  }
JSOSC_ARITH(add, +)
JSOSC_ARITH(sub, -)
JSOSC_ARITH(mul, *)
JSOSC_ARITH(div, /)

JSOSC_FAST jsval jsosf_mod(jsval a, jsval b) {
  double r;
  if (jsosc_numbers(a, b) && jsosc_int_mod(js_as_double(a), js_as_double(b), &r)) return jsosc_double_bits(r);
  return tsos_mod(a, b);
}

#define JSOSC_COMPARE(name, test)                                   \
  JSOSC_FAST jsval jsosf_##name(jsval a, jsval b) {                 \
    if (__builtin_expect(jsosc_numbers(a, b), 1)) {                 \
      double x = js_as_double(a), y = js_as_double(b);              \
      return jsosc_bool(test);                                      \
    }                                                               \
    return tsos_##name(a, b);                                       \
  }
JSOSC_COMPARE(lt, x < y)
JSOSC_COMPARE(gt, x > y)
JSOSC_COMPARE(le, x <= y)
JSOSC_COMPARE(ge, x >= y)
JSOSC_COMPARE(loose_eq, x == y)
JSOSC_COMPARE(loose_ne, x != y)

// === and !==: values with the same bits are the same, but NaN, a number; two
// with other bits may be too (strings), unless one's a number or a constant.
JSOSC_FAST int jsosc_plain(jsval a) { return a <= JS_HOLE; }
JSOSC_FAST jsval jsosf_strict_eq(jsval a, jsval b) {
  if (jsosc_numbers(a, b)) return jsosc_bool(js_as_double(a) == js_as_double(b));
  if (a == b) return JS_TRUE;
  if (jsosc_plain(a) || jsosc_plain(b)) return JS_FALSE;
  return tsos_strict_eq(a, b);
}
JSOSC_FAST jsval jsosf_strict_ne(jsval a, jsval b) {
  if (jsosc_numbers(a, b)) return jsosc_bool(js_as_double(a) != js_as_double(b));
  if (a == b) return JS_FALSE;
  if (jsosc_plain(a) || jsosc_plain(b)) return JS_TRUE;
  return tsos_strict_ne(a, b);
}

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
    return tsos_##name(a, b);                                                           \
  }
JSOSC_BITWISE(bit_and, x & y, int32_t)
JSOSC_BITWISE(bit_or, x | y, int32_t)
JSOSC_BITWISE(bit_xor, x ^ y, int32_t)
JSOSC_BITWISE(shl, (uint32_t)x << (y & 31), int32_t)
JSOSC_BITWISE(sar, x >> (y & 31), int32_t)
JSOSC_BITWISE(shr, (uint32_t)x >> (y & 31), uint32_t)

JSOSC_FAST jsval jsosf_neg(jsval a) { return jsosc_number(a) ? jsosc_box(-js_as_double(a)) : tsos_neg(a); }
JSOSC_FAST jsval jsosf_to_number(jsval a) { return jsosc_number(a) ? a : tsos_to_number(a); }
JSOSC_FAST jsval jsosf_to_numeric(jsval a) { return jsosc_number(a) ? a : tsos_to_numeric(a); }
JSOSC_FAST jsval jsosf_inc(jsval a) { return jsosc_number(a) ? jsosc_box(js_as_double(a) + 1.0) : tsos_inc(a); }
JSOSC_FAST jsval jsosf_dec(jsval a) { return jsosc_number(a) ? jsosc_box(js_as_double(a) - 1.0) : tsos_dec(a); }
JSOSC_FAST jsval jsosf_bit_not(jsval a) {
  if (jsosc_number(a)) {
    double x = js_as_double(a);
    if (__builtin_fabs(x) < 9223372036854775808.0) return jsosc_double_bits((double)~(int32_t)(uint32_t)(uint64_t)(int64_t)x);
  }
  return tsos_bit_not(a);
}

JSOSC_FAST int jsosf_truthy(jsval a) {
  if (jsosc_number(a)) {
    double x = js_as_double(a);
    return x < 0 || x > 0;
  }
  return jsosc_plain(a) ? a == JS_TRUE : tsos_truthy(a) != 0;
}
JSOSC_FAST jsval jsosf_not(jsval a) { return jsosc_bool(!jsosf_truthy(a)); }

// ------------------------------------------------------------ out of line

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

#endif
