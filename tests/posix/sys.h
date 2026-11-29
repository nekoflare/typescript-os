// Linux's riscv64 system calls, and printing, for programs without a libc.
#include <stddef.h>
#include <stdint.h>

typedef long i64;
typedef unsigned long u64;

static inline i64 sys6(i64 n, i64 a, i64 b, i64 c, i64 d, i64 e, i64 f) {
  register i64 a7 __asm__("a7") = n, a0 __asm__("a0") = a, a1 __asm__("a1") = b, a2 __asm__("a2") = c, a3 __asm__("a3") = d, a4 __asm__("a4") = e, a5 __asm__("a5") = f;
  __asm__ volatile("ecall" : "+r"(a0) : "r"(a7), "r"(a1), "r"(a2), "r"(a3), "r"(a4), "r"(a5) : "memory");
  return a0;
}
#define sys(...) SYS(__VA_ARGS__, 0, 0, 0, 0, 0, 0)
#define SYS(n, a, b, c, d, e, f, ...) sys6(n, (i64)(a), (i64)(b), (i64)(c), (i64)(d), (i64)(e), (i64)(f))
static inline i64 getpid(void);

enum {
  SYS_dup3 = 24, SYS_fcntl = 25, SYS_ioctl = 29, SYS_mkdirat = 34, SYS_unlinkat = 35, SYS_openat = 56, SYS_close = 57, SYS_pipe2 = 59,
  SYS_lseek = 62, SYS_read = 63, SYS_write = 64, SYS_ppoll = 73, SYS_newfstatat = 79, SYS_exit = 93, SYS_exit_group = 94, SYS_futex = 98,
  SYS_nanosleep = 101, SYS_clock_gettime = 113, SYS_kill = 129, SYS_rt_sigaction = 134, SYS_rt_sigprocmask = 135, SYS_setpgid = 154,
  SYS_setsid = 157, SYS_uname = 160, SYS_getpid = 172, SYS_getppid = 173, SYS_gettid = 178, SYS_socket = 198, SYS_socketpair = 199,
  SYS_bind = 200, SYS_listen = 201, SYS_accept = 202, SYS_connect = 203, SYS_getsockname = 204, SYS_getpeername = 205, SYS_sendto = 206,
  SYS_recvfrom = 207, SYS_setsockopt = 208, SYS_getsockopt = 209, SYS_shutdown = 210, SYS_sendmsg = 211, SYS_recvmsg = 212, SYS_brk = 214,
  SYS_munmap = 215, SYS_clone = 220, SYS_execve = 221, SYS_mmap = 222, SYS_mprotect = 226, SYS_madvise = 233, SYS_riscv_flush_icache = 259,
  SYS_wait4 = 260,
};
#define AT_FDCWD -100

static inline i64 getpid(void) { return sys(SYS_getpid); }
static size_t length(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  return n;
}
static void put(const char *s) { sys(SYS_write, 1, s, length(s)); }
static void hex(u64 v) {
  char b[17];
  int i = 16;
  b[i] = 0;
  do b[--i] = "0123456789abcdef"[v & 15];
  while (v >>= 4);
  put(b + i);
}
static void dec(i64 v) {
  char b[24];
  int i = 23;
  u64 u = v < 0 ? -(u64)v : (u64)v;
  b[i] = 0;
  do b[--i] = '0' + u % 10;
  while (u /= 10);
  if (v < 0) b[--i] = '-';
  put(b + i);
}
static void show(const char *what, i64 v) {
  put(what);
  put(": ");
  dec(v);
  put("\n");
}
static void showx(const char *what, u64 v) {
  put(what);
  put(": ");
  hex(v);
  put("\n");
}

__attribute__((used, weak)) void *memcpy(void *d, const void *s, size_t n) {
  char *p = d;
  const char *q = s;
  while (n--) *p++ = *q++;
  return d;
}
__attribute__((used, weak)) void *memset(void *d, int c, size_t n) {
  char *p = d;
  while (n--) *p++ = c;
  return d;
}

int main(int argc, char **argv);
__attribute__((used)) static void start(u64 *sp) { sys(SYS_exit_group, main((int)sp[0], (char **)(sp + 1))); }
__asm__(".text\n.globl _start\n_start:\n  mv a0, sp\n  andi sp, sp, -16\n  call start\n");
