// The Math object. Freestanding.
//
// The functions here are exact (correctly rounded or exact by definition),
// except the transcendental ones, which are musl's (jsmath.c), within 1 ULP.
#include "builtins.h"
#include "jsmath.h"

JSOS_AGENT jsval jsos_global_Math;
// Whether Math is as the runtime made it: compiled code computes Math.sqrt
// and friends inline while it is (compiler/src/typed.ts). object.c
// clears it when anything changes the Math object.
JSOS_AGENT uint8_t jsos_math_pristine;

double jsos_math_replaced(jsval f, uint64_t argc, const jsval *argv, const char *what, const char *not_number);
double jsos_math_replaced(jsval f, uint64_t argc, const jsval *argv, const char *what, const char *not_number) {
  jsval v = jsos_callee_code(f, what)(f, jsos_global_Math, argc, argv);
  if (!js_is_number(v)) jsos_trap(not_number);
  return js_to_number(v);
}

#define NUM(i) js_to_number(ARG(i))

static double floor_(double x) { return __builtin_floor(x); }

NATIVE(math_abs, "abs", 1) { return jsos_num(__builtin_fabs(NUM(0))); }
NATIVE(math_floor, "floor", 1) { return jsos_num(floor_(NUM(0))); }
NATIVE(math_ceil, "ceil", 1) { return jsos_num(__builtin_ceil(NUM(0))); }
NATIVE(math_trunc, "trunc", 1) { return jsos_num(__builtin_trunc(NUM(0))); }
NATIVE(math_sqrt, "sqrt", 1) { return jsos_num(jsos_sqrt(NUM(0))); }
NATIVE(math_fround, "fround", 1) { return jsos_num((double)(float)NUM(0)); }
NATIVE(math_pow, "pow", 2) { return jsos_exp(ARG(0), ARG(1)); }

#define LIBM1(name) \
  NATIVE(math_##name, #name, 1) { return jsos_num(jsos_libm_##name(NUM(0))); }
LIBM1(sin)
LIBM1(cos)
LIBM1(tan)
LIBM1(asin)
LIBM1(acos)
LIBM1(atan)
LIBM1(sinh)
LIBM1(cosh)
LIBM1(tanh)
LIBM1(asinh)
LIBM1(acosh)
LIBM1(atanh)
LIBM1(exp)
LIBM1(expm1)
LIBM1(log)
LIBM1(log1p)
LIBM1(log2)
LIBM1(log10)
LIBM1(cbrt)

// Both arguments are converted first (y, then x).
NATIVE(math_atan2, "atan2", 2) {
  double y = NUM(0), x = NUM(1);
  return jsos_num(jsos_libm_atan2(y, x));
}

// Every argument is converted, once each; an infinity wins over NaN. Two are
// musl's hypot, more jsmath.c's; past 32 (kept on the stack) they are summed
// here as scale * sqrt(ssq), rescaled whenever a bigger one comes.
NATIVE(math_hypot, "hypot", 2) {
  double xs[32], scale = 0, ssq = 1;
  int nan = 0, inf = 0;
  for (uint64_t i = 0; i < argc; i++) {
    double x = __builtin_fabs(NUM(i));
    if (i < 32) xs[i] = x;
    if (x == __builtin_inf()) inf = 1;
    else if (x != x) nan = 1;
    else if (x > scale) {
      double r = scale / x;
      ssq = 1 + ssq * r * r;
      scale = x;
    } else if (x != 0) {
      double r = x / scale;
      ssq += r * r;
    }
  }
  if (inf) return jsos_num(__builtin_inf());
  if (nan) return jsos_num(__builtin_nan(""));
  if (argc == 0) return jsos_num(0);
  if (argc == 1) return jsos_num(xs[0]);
  if (argc == 2) return jsos_num(jsos_libm_hypot(xs[0], xs[1]));
  if (argc <= 32) return jsos_num(jsos_libm_hypotn(xs, argc));
  return jsos_num(scale == 0 ? 0 : scale * jsos_sqrt(ssq));
}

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

// xorshift128+ (as V8's), seeded on an agent's first call from its random
// generator; in a reproducible run (random.c) from the fixed seed it had
// before there was an entropy source, so tests see the same numbers.
static JSOS_AGENT uint64_t rng[2];
NATIVE(math_random, "random", 0) {
  if (!(rng[0] | rng[1])) {
    if (!jsos_random_bytes(rng, sizeof rng) || !(rng[0] | rng[1]))
      rng[0] = 0x9E3779B97F4A7C15ull, rng[1] = 0xBF58476D1CE4E5B9ull;
  }
  uint64_t s1 = rng[0], s0 = rng[1];
  rng[0] = s0;
  s1 ^= s1 << 23;
  rng[1] = s1 ^ s0 ^ (s1 >> 17) ^ (s0 >> 26);
  return jsos_num((double)((rng[1] + s0) >> 11) * 0x1.0p-53);
}

static const jsos_fn_desc *const math_functions[] = {
    &math_abs_desc,   &math_acos_desc,  &math_acosh_desc, &math_asin_desc,  &math_asinh_desc, &math_atan_desc,
    &math_atan2_desc, &math_atanh_desc, &math_cbrt_desc,  &math_ceil_desc,  &math_clz32_desc, &math_cos_desc,
    &math_cosh_desc,  &math_exp_desc,   &math_expm1_desc, &math_floor_desc, &math_fround_desc, &math_hypot_desc,
    &math_imul_desc,  &math_log_desc,   &math_log10_desc, &math_log1p_desc, &math_log2_desc,  &math_max_desc,
    &math_min_desc,   &math_pow_desc,   &math_random_desc, &math_round_desc, &math_sign_desc, &math_sin_desc,
    &math_sinh_desc,  &math_sqrt_desc,  &math_tan_desc,   &math_tanh_desc,  &math_trunc_desc,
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
