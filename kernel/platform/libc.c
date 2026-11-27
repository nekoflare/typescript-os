// The few libc functions clang emits calls to even with -ffreestanding.
// Written with `rep movsb/stosb` (fast with ERMS on x86-64-v3 CPUs), so the
// compiler can't turn their loops back into calls to themselves.
#include <stddef.h>

void *memcpy(void *restrict dst, const void *restrict src, size_t n) {
  void *d = dst;
  __asm__ volatile("rep movsb" : "+D"(d), "+S"(src), "+c"(n) : : "memory");
  return dst;
}

void *memset(void *dst, int c, size_t n) {
  void *d = dst;
  __asm__ volatile("rep stosb" : "+D"(d), "+c"(n) : "a"(c) : "memory");
  return dst;
}

void *memmove(void *dst, const void *src, size_t n) {
  if ((char *)dst <= (const char *)src || (char *)dst >= (const char *)src + n) return memcpy(dst, src, n);
  // Overlapping with dst above src: copy backwards.
  char *d = (char *)dst + n - 1;
  const char *s = (const char *)src + n - 1;
  __asm__ volatile("std; rep movsb; cld" : "+D"(d), "+S"(s), "+c"(n) : : "memory");
  return dst;
}

int memcmp(const void *a, const void *b, size_t n) {
  const unsigned char *x = a, *y = b;
  for (size_t i = 0; i < n; i++) {
    if (x[i] != y[i]) return x[i] - y[i];
  }
  return 0;
}
