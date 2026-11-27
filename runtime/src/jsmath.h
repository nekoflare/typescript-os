// Math on doubles that would otherwise come from libm. Freestanding.
#ifndef JSOS_JSMATH_H
#define JSOS_JSMATH_H

// C fmod, which is exactly ECMAScript Number::remainder.
double jsos_fmod(double x, double y);

// C pow: Arm's algorithm from musl (glibc uses it too), within 0.54 ULP.
// Number::exponentiate differs for NaN exponents and for |base| == 1 with an
// infinite exponent; callers handle those.
double jsos_pow(double x, double y);

#endif
