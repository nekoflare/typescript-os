// System calls (ports/ABI.md), and printing, for programs without a libc.
#include <stdint.h>
#include "../../../ports/abi/tsos/abi.h"

typedef long i64;
typedef unsigned long u64;

/** A call: its result, or minus the error number. */
static inline i64 sys6(i64 n, i64 a, i64 b, i64 c, i64 d, i64 e, i64 f) {
#if defined(__x86_64__)
  register i64 r8 __asm__("r8") = e, r9 __asm__("r9") = f, error __asm__("r10");
  __asm__ volatile("mov %%rsp, %%r10\n lea 1f(%%rip), %%r11\n sysenter\n 1:" : "+a"(n), "=&r"(error), "+d"(c), "+c"(d) : "D"(a), "S"(b), "r"(r8), "r"(r9) : "r11", "memory");
  return error != 0 ? -error : n;
#else
  register i64 x8 __asm__("x8") = n, x0 __asm__("x0") = a, x1 __asm__("x1") = b, x2 __asm__("x2") = c, x3 __asm__("x3") = d, x4 __asm__("x4") = e, x5 __asm__("x5") = f;
  __asm__ volatile("svc #0" : "+r"(x0), "+r"(x1) : "r"(x8), "r"(x2), "r"(x3), "r"(x4), "r"(x5) : "memory");
  return x1 != 0 ? -x1 : x0;
#endif
}
#define sys(name, ...) SYS(TSOS_CALL_##name, ##__VA_ARGS__, 0, 0, 0, 0, 0, 0)
#define SYS(n, a, b, c, d, e, f, ...) sys6(n, (i64)(a), (i64)(b), (i64)(c), (i64)(d), (i64)(e), (i64)(f))

static inline i64 getpid(void) { return sys(get_pid); }
// Address 8, where nothing is mapped, out of the compiler's sight (GCC takes
// a write to a small constant address for one out of an array's bounds).
static inline void *unmapped(void) {
  void *p = (void *)8;
  __asm__("" : "+r"(p));
  return p;
}
static inline i64 fork(void) { return sys(fork); }
static inline void quit(int status) { sys(exit, status); }
/** Waits for a child: what's become of it. */
static siginfo_t waited;
static inline i64 wait_for(i64 pid) { return sys(wait, pid < 0 ? P_ALL : P_PID, pid < 0 ? 0 : pid, &waited, WEXITED, 0); }
/** Where signal handlers are entered: calls them, and goes back. */
void signal_entry(void);
#if defined(__x86_64__)
__asm__(".text\nsignal_entry:\n mov %rdx, %rbx\n call *%rcx\n mov %rbx, %rdi\n mov $62, %eax\n mov %rsp, %r10\n lea 1f(%rip), %r11\n sysenter\n 1: ud2\n");
#else
__asm__(".text\nsignal_entry:\n mov x19, x2\n blr x3\n mov x0, x19\n mov x8, #62\n svc #0\n brk #0\n");
#endif
_Static_assert(TSOS_CALL_signal_return == 62, "signal_entry");
static inline void on(int signal, void (*handler)(int)) {
  struct sigaction a = {handler, 0, 0};
  sys(signal_entry, signal_entry);
  sys(sigaction, signal, &a, 0);
}

static size_t length(const char *s) {
  size_t n = 0;
  while (s[n]) n++;
  return n;
}
static void put(const char *s) { sys(write, 1, s, length(s)); }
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
__attribute__((used)) static void start(u64 *sp) { sys(exit, main((int)sp[0], (char **)(sp + 1))); }
#if defined(__x86_64__)
__asm__(".text\n.globl _start\n_start:\n mov %rsp, %rdi\n xor %ebp, %ebp\n call start\n");
#else
__asm__(".text\n.globl _start\n_start:\n mov x0, sp\n mov x29, #0\n bl start\n");
#endif
