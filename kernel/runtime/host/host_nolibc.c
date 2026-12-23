// Host platform layer without libc: host.c's job (entry point, memory,
// print, traps) over raw Linux system calls, for running the test cases on
// other architectures under qemu-user (compiler/tests/run.ts), where there
// is no libc to link. aarch64, riscv64 and loongarch64 share Linux's generic syscall
// numbers.
#include <stddef.h>
#include <stdint.h>
#include "../src/exception.h"
#include "../src/gc.h"
#include "../src/jsstring.h"
#include "../src/platform.h"
#include "../src/tls.h"
#include "../src/value.h"

enum { SYS_write = 64, SYS_exit_group = 94, SYS_clock_gettime = 113, SYS_munmap = 215, SYS_mmap = 222, SYS_getrandom = 278 };

static long syscall6(long n, long a, long b, long c, long d, long e, long f) {
#if defined(__aarch64__)
  register long x8 __asm__("x8") = n, x0 __asm__("x0") = a, x1 __asm__("x1") = b, x2 __asm__("x2") = c;
  register long x3 __asm__("x3") = d, x4 __asm__("x4") = e, x5 __asm__("x5") = f;
  __asm__ volatile("svc #0" : "+r"(x0) : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x0;
#elif defined(__riscv) && __riscv_xlen == 64
  register long a7 __asm__("a7") = n, a0 __asm__("a0") = a, a1 __asm__("a1") = b, a2 __asm__("a2") = c;
  register long a3 __asm__("a3") = d, a4 __asm__("a4") = e, a5 __asm__("a5") = f;
  __asm__ volatile("ecall" : "+r"(a0) : "r"(a7), "r"(a1), "r"(a2), "r"(a3), "r"(a4), "r"(a5) : "memory");
  return a0;
#elif defined(__loongarch__) && __loongarch_grlen == 64
  register long a7 __asm__("$a7") = n, a0 __asm__("$a0") = a, a1 __asm__("$a1") = b, a2 __asm__("$a2") = c;
  register long a3 __asm__("$a3") = d, a4 __asm__("$a4") = e, a5 __asm__("$a5") = f;
  __asm__ volatile("syscall 0"
                   : "+r"(a0)
                   : "r"(a7), "r"(a1), "r"(a2), "r"(a3), "r"(a4), "r"(a5)
                   : "$t0", "$t1", "$t2", "$t3", "$t4", "$t5", "$t6", "$t7", "$t8", "memory");
  return a0;
#else
#error "host_nolibc.c: Linux system calls for this architecture (on x86-64, host.c with libc is used)"
#endif
}

_Noreturn static void exit_group(int status) {
  syscall6(SYS_exit_group, status, 0, 0, 0, 0, 0);
  __builtin_unreachable();
}

static void write_all(int fd, const char *s, size_t n) {
  while (n > 0) {
    long w = syscall6(SYS_write, fd, (long)s, (long)n, 0, 0, 0);
    if (w <= 0) return;
    s += w, n -= (size_t)w;
  }
}

// What compiled code and the runtime call. no_builtin: so clang doesn't
// turn the loops back into calls to themselves.
__attribute__((no_builtin)) void *memcpy(void *restrict dst, const void *restrict src, size_t n) {
  unsigned char *d = dst;
  const unsigned char *s = src;
  while (n--) *d++ = *s++;
  return dst;
}
__attribute__((no_builtin)) void *memmove(void *dst, const void *src, size_t n) {
  unsigned char *d = dst;
  const unsigned char *s = src;
  if (d <= s)
    while (n--) *d++ = *s++;
  else
    while (n--) d[n] = s[n];
  return dst;
}
__attribute__((no_builtin)) void *memset(void *dst, int c, size_t n) {
  unsigned char *d = dst;
  while (n--) *d++ = (unsigned char)c;
  return dst;
}
__attribute__((no_builtin)) int memcmp(const void *a, const void *b, size_t n) {
  const unsigned char *x = a, *y = b;
  for (; n--; x++, y++)
    if (*x != *y) return *x - *y;
  return 0;
}
__attribute__((no_builtin)) size_t strlen(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  return n;
}

void jsos_main(void);

extern const char __ehdr_start[] __attribute__((visibility("hidden")));

// Without libc nothing set up a TLS block: make the one agent's from the
// program headers and point the thread pointer at it.
void _start(void) {
  struct jsos_tls_image tls;
  if (!jsos_tls_image_from_elf(__ehdr_start, &tls)) jsos_trap("no TLS segment");
  size_t bytes = (jsos_tls_block_size(&tls) + 4095) & ~(size_t)4095, align = jsos_tls_block_align(&tls);
  void *block = jsos_platform_alloc(bytes, align < 4096 ? 4096 : align);
  if (!block) jsos_out_of_memory("out of memory (TLS block)");
  uintptr_t tp = jsos_tls_block_init(&tls, block);
#if defined(__aarch64__)
  __asm__ volatile("msr tpidr_el0, %0" ::"r"(tp));
#elif defined(__riscv)
  __asm__ volatile("mv tp, %0" ::"r"(tp));
#elif defined(__loongarch__)
  __asm__ volatile("move $tp, %0" ::"r"(tp));
#endif
  void *lo, *hi;
  jsos_tls_block_range(&tls, tp, &lo, &hi);
  jsos_gc_init(__builtin_frame_address(0), lo, hi);
  // qemu-user gives the program an 8 MiB stack; half of it is plenty.
  jsos_stack_floor((char *)__builtin_frame_address(0) - (4 << 20));
  jsos_main();
  exit_group(0);
}

void *jsos_platform_alloc(size_t bytes, size_t align) {
  // Over-map by `align`, then unmap the misaligned head and the tail.
  enum { PROT_RW = 3, MAP_PRIVATE_ANON = 0x22 };
  size_t len = bytes + align;
  long p = syscall6(SYS_mmap, 0, (long)len, PROT_RW, MAP_PRIVATE_ANON, -1, 0);
  if (p < 0 && p > -4096) return 0;
  uintptr_t start = (uintptr_t)p, a = (start + align - 1) & ~(uintptr_t)(align - 1);
  if (a > start) syscall6(SYS_munmap, (long)start, (long)(a - start), 0, 0, 0, 0);
  if (start + len > a + bytes) syscall6(SYS_munmap, (long)(a + bytes), (long)(start + len - (a + bytes)), 0, 0, 0, 0);
  return (void *)a;
}

void jsos_platform_free(void *p, size_t bytes) { syscall6(SYS_munmap, (long)p, (long)bytes, 0, 0, 0, 0); }
// (Whoever registers a library here has memory where it says its variables are.)
int jsos_platform_tls_room(void *at, size_t bytes) {
  (void)at, (void)bytes;
  return 1;
}

double jsos_platform_time_ms(void) {
  enum { CLOCK_MONOTONIC = 1 };
  struct {
    long tv_sec, tv_nsec;
  } ts;
  syscall6(SYS_clock_gettime, CLOCK_MONOTONIC, (long)&ts, 0, 0, 0, 0);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

double jsos_platform_wall_ms(void) {
  enum { CLOCK_REALTIME = 0 };
  struct {
    long tv_sec, tv_nsec;
  } ts;
  syscall6(SYS_clock_gettime, CLOCK_REALTIME, (long)&ts, 0, 0, 0, 0);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

int jsos_platform_entropy(void *buf, size_t n) {
  for (size_t got = 0; got < n;) {
    long r = syscall6(SYS_getrandom, (long)((char *)buf + got), (long)(n - got), 0, 0, 0, 0);
    if (r <= 0) jsos_trap("getrandom failed");
    got += (size_t)r;
  }
  return 1;
}

_Noreturn void jsos_trap(const char *msg) {
  write_all(2, "jsos trap: ", 11);
  write_all(2, msg, strlen(msg));
  write_all(2, "\n", 1);
  exit_group(134);  // what abort() exits with in a shell
}

// Prints ToString(v) as UTF-8 and a newline.
jsval jsos_intrinsic_print(jsval v) {
  jsval s = jsos_to_string(v);
  size_t n = jsos_string_to_utf8(s, 0);
  size_t bytes = (n + 1 + 4095) & ~(size_t)4095;
  char *buf = jsos_platform_alloc(bytes, 4096);
  if (!buf) jsos_out_of_memory("out of memory (print)");
  jsos_string_to_utf8(s, buf);
  buf[n] = '\n';
  write_all(1, buf, n + 1);
  jsos_platform_free(buf, bytes);
  return JS_UNDEFINED;
}
