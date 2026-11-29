// The Math object. Freestanding.
//
// The functions here are exact (correctly rounded or exact by definition).
// Transcendental ones (log, exp, sin, ...) are missing until there is a
// libm-quality implementation for them (see TODO.md).
#include "builtins.h"

JSOS_AGENT jsval jsos_global_Math;
// Whether Math is as the runtime made it: compiled code computes Math.sqrt
// and friends inline while it is (compiler/src/codegen/typed.rs). object.c
// clears it when anything changes the Math object.
JSOS_AGENT uint8_t jsos_math_pristine;

#define NUM(i) js_to_number(ARG(i))

static double floor_(double x) { return __builtin_floor(x); }

NATIVE(math_abs, "abs", 1) { return jsos_num(__builtin_fabs(NUM(0))); }
NATIVE(math_floor, "floor", 1) { return jsos_num(floor_(NUM(0))); }
NATIVE(math_ceil, "ceil", 1) { return jsos_num(__builtin_ceil(NUM(0))); }
NATIVE(math_trunc, "trunc", 1) { return jsos_num(__builtin_trunc(NUM(0))); }
// The instruction: __builtin_sqrt calls libm's sqrt (for errno) unless the
// build has -fno-math-errno, and the host test build doesn't.
static double sqrt_(double x) { return __builtin_elementwise_sqrt(x); }
NATIVE(math_sqrt, "sqrt", 1) { return jsos_num(sqrt_(NUM(0))); }
NATIVE(math_fround, "fround", 1) { return jsos_num((double)(float)NUM(0)); }
NATIVE(math_pow, "pow", 2) { return jsos_exp(ARG(0), ARG(1)); }

// Round half up (towards +Infinity), keeping -0 for -0.5 <= x < 0.
NATIVE(math_round, "round", 1) {
  double x = NUM(0);
  if (x != x || x == 0 || x == __builtin_inf() || x == -__builtin_inf()) return jsos_num(x);
  double r = floor_(x);
  if (x - r >= 0.5) r += 1;  // exact: x - r is in [0, 1) and x isn't huge here
  return jsos_num(r == 0 ? __builtin_copysign(0.0, x) : r);
}

NATIVE(math_sign, "sign", 1) {
  double x = NUM(0);
  if (x != x || x == 0) return jsos_num(x);
  return jsos_num(x > 0 ? 1 : -1);
}

// Every argument is converted first; NaN wins; +0 is bigger than -0.
static jsval min_max(uint64_t argc, const jsval *argv, int max) {
  double r = max ? -__builtin_inf() : __builtin_inf();
  int nan = 0;
  for (uint64_t i = 0; i < argc; i++) {
    double x = js_to_number(argv[i]);
    if (x != x) nan = 1;
    else if (max ? (x > r || (x == 0 && r == 0 && !__builtin_signbit(x))) : (x < r || (x == 0 && r == 0 && __builtin_signbit(x))))
      r = x;
  }
  return jsos_num(nan ? __builtin_nan("") : r);
}
NATIVE(math_max, "max", 2) { return min_max(argc, argv, 1); }
NATIVE(math_min, "min", 2) { return min_max(argc, argv, 0); }

NATIVE(math_clz32, "clz32", 1) {
  uint32_t x = jsos_to_uint32(ARG(0));
  return jsos_num(x ? __builtin_clz(x) : 32);
}

NATIVE(math_imul, "imul", 2) {
  uint32_t a = jsos_to_uint32(ARG(0)), b = jsos_to_uint32(ARG(1));
  return jsos_num((int32_t)(a * b));
}

// xorshift128+, with a fixed seed: runs are reproducible (there is no
// entropy source in the kernel yet).
static JSOS_AGENT uint64_t rng[2] = {0x9E3779B97F4A7C15ull, 0xBF58476D1CE4E5B9ull};
NATIVE(math_random, "random", 0) {
  uint64_t s1 = rng[0], s0 = rng[1];
  rng[0] = s0;
  s1 ^= s1 << 23;
  rng[1] = s1 ^ s0 ^ (s1 >> 17) ^ (s0 >> 26);
  return jsos_num((double)((rng[1] + s0) >> 11) * 0x1.0p-53);
}

static const jsos_fn_desc *const math_functions[] = {
    &math_abs_desc,   &math_ceil_desc, &math_clz32_desc, &math_floor_desc, &math_fround_desc,
    &math_imul_desc,  &math_max_desc,  &math_min_desc,   &math_pow_desc,   &math_random_desc,
    &math_round_desc, &math_sign_desc, &math_sqrt_desc,  &math_trunc_desc,
};

static void constant(jsval math, const char *name, double v) {
  uint32_t n = 0;
  while (name[n]) n++;
  jsos_define(math, jsos_string_latin1((const uint8_t *)name, n), jsos_num(v), 0);
}

void jsos_math_init(void) {
  jsos_gc_add_root(&jsos_global_Math);
  jsval math = jsos_global_Math = jsos_object_new();
  for (size_t i = 0; i < sizeof math_functions / sizeof math_functions[0]; i++) jsos_method(math, math_functions[i]);
  constant(math, "E", 2.718281828459045);
  constant(math, "LN10", 2.302585092994046);
  constant(math, "LN2", 0.6931471805599453);
  constant(math, "LOG10E", 0.4342944819032518);
  constant(math, "LOG2E", 1.4426950408889634);
  constant(math, "PI", 3.141592653589793);
  constant(math, "SQRT1_2", 0.7071067811865476);
  constant(math, "SQRT2", 1.4142135623730951);
  jsos_to_string_tag(math, "Math");
}
