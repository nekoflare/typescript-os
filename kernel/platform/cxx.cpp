// What C++ in the kernel (Yoga, layout.cpp) needs at run time, beyond the
// kernel's own C++ headers (platform/std/, built without exceptions or
// RTTI): allocation on the kernel heap (libc.c), std::terminate (a trap),
// fmod and fmodf (<cmath>), and the stdio Yoga's default logger writes with
// (<cstdio>: the format string goes to serial unformatted).
#include <cstdio>
#include <exception>
#include <new>

extern "C" {
#include "../../runtime/src/jsmath.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/platform.h"
#include "libc.h"
jsval jsos_intrinsic_print(jsval v);  // boot.c
}

void *operator new(std::size_t n) {
  void *p = malloc(n);
  if (!p) jsos_trap("out of memory (C++)");
  return p;
}
void *operator new[](std::size_t n) { return operator new(n); }
void operator delete(void *p) noexcept { free(p); }
void operator delete[](void *p) noexcept { free(p); }
void operator delete(void *p, std::size_t) noexcept { free(p); }
void operator delete[](void *p, std::size_t) noexcept { free(p); }

namespace std {
void terminate() noexcept { jsos_trap("C++: std::terminate"); }
}  // namespace std

extern "C" {

double fmod(double x, double y) { return jsos_fmod(x, y); }
float fmodf(float x, float y) { return (float)jsos_fmod(x, y); }

FILE *stdout, *stderr;

int vfprintf(FILE *, const char *format, va_list) {
  size_t n = 0;
  while (format[n]) n++;
  while (n && format[n - 1] == '\n') n--;
  jsos_intrinsic_print(jsos_string_latin1((const uint8_t *)format, (uint32_t)n));
  return 0;
}

int vprintf(const char *format, va_list args) { return vfprintf(stdout, format, args); }

}  // extern "C"
