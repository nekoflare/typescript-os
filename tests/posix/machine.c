// What main.ts needs of the machine, on Linux (without libc: there's none
// for the other architectures').
#include <stdint.h>
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "../../runtime/src/value.h"

JSOS_STATIC_STRING(s_bytes, "bytes");
JSOS_STATIC_STRING(s_lo, "lo");
JSOS_STATIC_STRING(s_hi, "hi");

#if defined(__x86_64__)
enum { SYS_read = 0, SYS_close = 3, SYS_mmap = 9, SYS_openat = 257 };
static long sys(long n, long a, long b, long c, long d, long e, long f) {
  register long r10 __asm__("r10") = d, r8 __asm__("r8") = e, r9 __asm__("r9") = f;
  __asm__ volatile("syscall" : "+a"(n) : "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8), "r"(r9) : "rcx", "r11", "memory");
  return n;
}
#elif defined(__aarch64__)
enum { SYS_openat = 56, SYS_close = 57, SYS_read = 63, SYS_mmap = 222 };
static long sys(long n, long a, long b, long c, long d, long e, long f) {
  register long x8 __asm__("x8") = n, x0 __asm__("x0") = a, x1 __asm__("x1") = b, x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d, x4 __asm__("x4") = e, x5 __asm__("x5") = f;
  __asm__ volatile("svc #0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x0;
}
#else
#error "machine.c: Linux system calls for this architecture"
#endif

static void *map(uint64_t bytes, int prot) {
  long p = sys(SYS_mmap, 0, (long)bytes, prot, 0x4022, -1, 0);  // private, anonymous, no reserve
  return p < 0 && p > -4096 ? 0 : (void *)p;
}

static jsval memory(jsval bytes, int prot) {
  uint64_t n = ((uint64_t)js_to_number(bytes) + 4095) & ~4095ull;
  void *p = map(n, prot);
  if (!p) return JS_UNDEFINED;
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_bytes), jsos_typed_array_external(JSOS_TA_UINT8, p, n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_lo), js_from_double((double)(uint32_t)(uintptr_t)p), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_hi), js_from_double((double)(uint32_t)((uintptr_t)p >> 32)), JSOS_ATTR_DEFAULT);
  return o;
}
jsval jsos_intrinsic_rawMemory(jsval bytes) { return memory(bytes, 3); }
jsval jsos_intrinsic_execMemory(jsval bytes) { return memory(bytes, 7); }

jsval jsos_intrinsic_execSync(jsval lo, jsval hi, jsval bytes) {
#if defined(__aarch64__)
  uint64_t at = (uint64_t)jsos_to_uint32(hi) << 32 | jsos_to_uint32(lo), end = at + jsos_to_uint32(bytes), ctr;
  __asm__("mrs %0, ctr_el0" : "=r"(ctr));
  uint64_t dline = 4ull << ((ctr >> 16) & 15), iline = 4ull << (ctr & 15);
  for (uint64_t p = at & ~(dline - 1); p < end; p += dline) __asm__ volatile("dc cvau, %0" ::"r"(p) : "memory");
  __asm__ volatile("dsb ish" ::: "memory");
  for (uint64_t p = at & ~(iline - 1); p < end; p += iline) __asm__ volatile("ic ivau, %0" ::"r"(p) : "memory");
  __asm__ volatile("dsb ish; isb" ::: "memory");
#else
  (void)lo, (void)hi, (void)bytes;
#endif
  return JS_UNDEFINED;
}

jsval jsos_intrinsic_execCall(jsval lo, jsval hi, jsval arg_lo, jsval arg_hi) {
  uint64_t f = (uint64_t)jsos_to_uint32(hi) << 32 | jsos_to_uint32(lo);
  uint64_t a = (uint64_t)jsos_to_uint32(arg_hi) << 32 | jsos_to_uint32(arg_lo);
  return js_from_double((double)((int32_t (*)(void *))(uintptr_t)f)((void *)(uintptr_t)a));
}

jsval jsos_intrinsic_timeNow(void) { return js_from_double(jsos_platform_time_ms()); }
jsval jsos_intrinsic_wallClock(void) { return js_from_double(jsos_platform_wall_ms()); }

// A file's bytes (at most a MiB of them).
jsval jsos_intrinsic_imageFile(jsval name) {
  enum { ROOM = 1 << 20, AT_FDCWD = -100 };
  char path[256];
  jsval s = jsos_to_string(name);
  size_t n = jsos_string_to_utf8(s, 0);
  if (n >= sizeof path) return JS_UNDEFINED;
  jsos_string_to_utf8(s, path);
  path[n] = 0;
  long fd = sys(SYS_openat, AT_FDCWD, (long)path, 0, 0, 0, 0);
  if (fd < 0) return JS_UNDEFINED;
  uint8_t *b = map(ROOM, 3);
  size_t got = 0;
  for (long r; got < ROOM && (r = sys(SYS_read, fd, (long)(b + got), (long)(ROOM - got), 0, 0, 0)) > 0;) got += (size_t)r;
  sys(SYS_close, fd, 0, 0, 0, 0, 0);
  return jsos_typed_array_external(JSOS_TA_UINT8, b, got);
}
