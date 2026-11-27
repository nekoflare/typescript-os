// Host (Linux userspace) platform layer: entry point, intrinsics, traps.
// The kernel will provide its own version of this file.
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include "gc.h"
#include "number.h"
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

_Noreturn void jsos_trap(const char *msg) {
  fflush(stdout);
  fprintf(stderr, "jsos trap: %s\n", msg);
  abort();
}

jsval jsos_intrinsic_print(jsval v) {
  char buf[64];
  if (js_is_number(v)) jsos_number_to_string(js_as_double(v), buf);
  else if (v == JS_UNDEFINED) strcpy(buf, "undefined");
  else if (v == JS_NULL) strcpy(buf, "null");
  else if (v == JS_TRUE) strcpy(buf, "true");
  else if (v == JS_FALSE) strcpy(buf, "false");
  else snprintf(buf, sizeof buf, "<value 0x%016llx>", (unsigned long long)v);
  puts(buf);
  return JS_UNDEFINED;
}
