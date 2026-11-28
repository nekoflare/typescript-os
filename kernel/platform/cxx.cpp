// What C++ in the kernel (Yoga, layout.cpp) needs from a C++ runtime and
// libc, built without exceptions or RTTI against the host's libstdc++
// headers: allocation on the kernel heap (libc.c), the hooks libstdc++ calls
// where it would throw (they trap), fmod, and the stdio Yoga's default
// logger writes with (the format string goes to serial unformatted).
#include <cstdio>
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
void __throw_length_error(const char *) { jsos_trap("C++: length_error"); }
void __throw_out_of_range_fmt(const char *, ...) { jsos_trap("C++: out_of_range"); }
void __throw_bad_function_call() { jsos_trap("C++: bad_function_call"); }
}  // namespace std

extern "C" {

double fmod(double x, double y) { return jsos_fmod(x, y); }

FILE *stdout, *stderr;

int vfprintf(FILE *, const char *format, va_list) {
  size_t n = 0;
  while (format[n]) n++;
  while (n && format[n - 1] == '\n') n--;
  jsos_intrinsic_print(jsos_string_latin1((const uint8_t *)format, (uint32_t)n));
  return 0;
}
// (glibc's headers make vprintf an inline call to vfprintf.)

}  // extern "C"
