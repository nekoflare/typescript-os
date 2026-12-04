// Math on doubles that would otherwise come from libm. Freestanding.
#ifndef JSOS_JSMATH_H
#define JSOS_JSMATH_H

#include <stdint.h>

// The square root, which is the instruction on every architecture, as long
// as nothing asks for errno, which would take libm's sqrt: the runtime and
// what jsosc writes are compiled with -fno-math-errno.
#ifndef __NO_MATH_ERRNO__
#error "compile with -fno-math-errno: the square root is the instruction, never libm's sqrt"
#endif
#define jsos_sqrt(x) __builtin_sqrt(x)

// C fmod, which is exactly ECMAScript Number::remainder.
double jsos_fmod(double x, double y);

// C pow: Arm's algorithm from musl (glibc uses it too), within 0.54 ULP.
// Number::exponentiate differs for NaN exponents and for |base| == 1 with an
// infinite exponent; callers handle those.
double jsos_pow(double x, double y);

// The rest of Math's: musl's (fdlibm's, and Arm's exp and log), within 1 ULP.
double jsos_libm_sin(double x);
double jsos_libm_cos(double x);
double jsos_libm_tan(double x);
double jsos_libm_asin(double x);
double jsos_libm_acos(double x);
double jsos_libm_atan(double x);
double jsos_libm_atan2(double y, double x);
double jsos_libm_sinh(double x);
double jsos_libm_cosh(double x);
double jsos_libm_tanh(double x);
double jsos_libm_asinh(double x);
double jsos_libm_acosh(double x);
double jsos_libm_atanh(double x);
double jsos_libm_exp(double x);
double jsos_libm_expm1(double x);
double jsos_libm_log(double x);
double jsos_libm_log1p(double x);
double jsos_libm_log2(double x);
double jsos_libm_log10(double x);
double jsos_libm_cbrt(double x);
double jsos_libm_hypot(double x, double y);
// Of n numbers, none infinite or NaN.
double jsos_libm_hypotn(const double *xs, uint64_t n);

#endif
