// Host (Linux userspace) platform layer, for the compiler's tests: entry
// point, intrinsics, traps. The kernel's is platform/.
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/random.h>
#include <time.h>
#include "../src/exception.h"
#include "../src/gc.h"
#include "../src/jsstring.h"
#include "../src/platform.h"
#include "../src/tls.h"
#include "../src/value.h"

void jsos_main(void);

// The program's ELF header, which the linker defines; libc set up the
// thread's TLS block (the one agent's) from what its program headers say.
extern const char __ehdr_start[] __attribute__((visibility("hidden")));

int main(void) {
  struct jsos_tls_image tls;
  void *lo, *hi;
  if (!jsos_tls_image_from_elf(__ehdr_start, &tls)) jsos_trap("no TLS segment");
  jsos_tls_block_range(&tls, jsos_thread_pointer(), &lo, &hi);
  jsos_gc_init(__builtin_frame_address(0), lo, hi);
  // The main thread's stack goes down as far as RLIMIT_STACK lets it (less
  // what's above main: the environment, the arguments; a MiB covers it).
  struct rlimit r;
  size_t size = 8 << 20;
  if (getrlimit(RLIMIT_STACK, &r) == 0 && r.rlim_cur != RLIM_INFINITY && r.rlim_cur < size) size = r.rlim_cur;
  jsos_stack_floor((char *)__builtin_frame_address(0) - (size - (1 << 20)));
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
// (Whoever registers a library here has memory where it says its variables are.)
int jsos_platform_tls_room(void *at, size_t bytes) {
  (void)at, (void)bytes;
  return 1;
}

double jsos_platform_time_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_MONOTONIC, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

double jsos_platform_wall_ms(void) {
  struct timespec ts;
  clock_gettime(CLOCK_REALTIME, &ts);
  return (double)ts.tv_sec * 1000.0 + (double)ts.tv_nsec / 1e6;
}

int jsos_platform_entropy(void *buf, size_t n) {
  for (size_t got = 0; got < n;) {
    ssize_t r = getrandom((char *)buf + got, n - got, 0);
    if (r <= 0) jsos_trap("getrandom failed");
    got += (size_t)r;
  }
  return 1;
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
  if (!buf) jsos_out_of_memory("out of memory (print)");
  jsos_string_to_utf8(s, buf);
  buf[n] = '\n';
  fwrite(buf, 1, n + 1, stdout);
  free(buf);
  return JS_UNDEFINED;
}
