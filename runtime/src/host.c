// Host (Linux userspace) platform layer: entry point, intrinsics, traps.
// The kernel will provide its own version of this file.
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <time.h>
#include "gc.h"
#include "jsstring.h"
#include "platform.h"
#include "value.h"

void jsos_main(void);

int main(void) {
  jsos_gc_init(__builtin_frame_address(0));
  jsos_main();
  return 0;
}

void *jsos_platform_alloc(size_t bytes, size_t align) {
  // Over-map by `align`, then unmap the misaligned head and the tail.
  size_t len = bytes + align;
  char *p = mmap(0, len, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (p == MAP_FAILED) return 0;
  uintptr_t start = (uintptr_t)p, a = (start + align - 1) & ~(uintptr_t)(align - 1);
  if (a > start) munmap(p, a - start);
  if (start + len > a + bytes) munmap((void *)(a + bytes), start + len - (a + bytes));
  return (void *)a;
}

void jsos_platform_free(void *p, size_t bytes) { munmap(p, bytes); }

double jsos_platform_time_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

_Noreturn void jsos_trap(const char *msg) {
  fflush(stdout);
  fprintf(stderr, "jsos trap: %s\n", msg);
  abort();
}

// Prints ToString(v) as UTF-8 and a newline.
jsval jsos_intrinsic_print(jsval v) {
  jsval s = jsos_to_string(v);
  size_t n = jsos_string_to_utf8(s, 0);
  char *buf = malloc(n + 1);
  if (!buf) jsos_trap("out of memory (print)");
  jsos_string_to_utf8(s, buf);
  buf[n] = '\n';
  fwrite(buf, 1, n + 1, stdout);
  free(buf);
  return JS_UNDEFINED;
}
