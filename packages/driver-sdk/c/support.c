// What the C compiler may call without being asked to, for a driver's file,
// which has nothing else to call but the kernel (tsos-abi.h): compiled with the
// driver's flags, and linked into each file. x86-64.
#include <stddef.h>
#include <stdint.h>

void *memcpy(void *restrict to, const void *restrict from, size_t n) {
  void *p = to;
  __asm__ volatile("rep movsb" : "+D"(p), "+S"(from), "+c"(n) : : "memory");
  return to;
}

void *memmove(void *to, const void *from, size_t n) {
  if ((uintptr_t)to - (uintptr_t)from >= n) return memcpy(to, from, n);
  // Backwards: `to` is within what's copied.
  uint8_t *d = (uint8_t *)to + n - 1;
  const uint8_t *s = (const uint8_t *)from + n - 1;
  __asm__ volatile("std\n\trep movsb\n\tcld" : "+D"(d), "+S"(s), "+c"(n) : : "memory", "cc");
  return to;
}

void *memset(void *to, int byte, size_t n) {
  void *p = to;
  __asm__ volatile("rep stosb" : "+D"(p), "+c"(n) : "a"(byte) : "memory");
  return to;
}

int memcmp(const void *a, const void *b, size_t n) {
  const uint8_t *x = a, *y = b;
  for (size_t i = 0; i < n; i++)
    if (x[i] != y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

// Roundings, which are instructions only with SSE4.1. From 2^52 on (and NaN)
// there's no fraction; below it, the result has x's sign: floor(-0) is -0.
#define WHOLE(x) (!(__builtin_fabs(x) < 4503599627370496.0))

double trunc(double x) { return WHOLE(x) ? x : __builtin_copysign((double)(int64_t)x, x); }
double floor(double x) {
  if (WHOLE(x)) return x;
  double t = (double)(int64_t)x;
  return __builtin_copysign(t > x ? t - 1.0 : t, x);
}
double ceil(double x) {
  if (WHOLE(x)) return x;
  double t = (double)(int64_t)x;
  return __builtin_copysign(t < x ? t + 1.0 : t, x);
}
double roundeven(double x) {
  if (WHOLE(x)) return x;
  double half = __builtin_copysign(4503599627370496.0, x);
  double r = x + half;
  return __builtin_copysign(r - half, x);
}
