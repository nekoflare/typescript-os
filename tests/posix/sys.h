// System calls (ports/ABI.md), and printing, for programs without a libc.
#include <stdint.h>
#include "../../ports/abi/tsos/abi.h"

typedef long i64;
typedef unsigned long u64;

/** A call: its result, or minus the error number. */
static inline i64 sys6(i64 n, i64 a, i64 b, i64 c, i64 d, i64 e, i64 f) {
  register i64 a7 __asm__("a7") = n, a0 __asm__("a0") = a, a1 __asm__("a1") = b, a2 __asm__("a2") = c, a3 __asm__("a3") = d, a4 __asm__("a4") = e, a5 __asm__("a5") = f;
  __asm__ volatile("ecall" : "+r"(a0), "+r"(a1) : "r"(a7), "r"(a2), "r"(a3), "r"(a4), "r"(a5) : "memory");
  return a1 != 0 ? -a1 : a0;
}
#define sys(name, ...) SYS(TSOS_CALL_##name, ##__VA_ARGS__, 0, 0, 0, 0, 0, 0)
#define SYS(n, a, b, c, d, e, f, ...) sys6(n, (i64)(a), (i64)(b), (i64)(c), (i64)(d), (i64)(e), (i64)(f))

static inline i64 getpid(void) { return sys(get_pid); }
static inline i64 fork(void) { return sys(fork); }
static inline void quit(int status) { sys(exit, status); }
/** Waits for a child: what's become of it. */
static siginfo_t waited;
static inline i64 wait_for(i64 pid) { return sys(wait, pid < 0 ? P_ALL : P_PID, pid < 0 ? 0 : pid, &waited, WEXITED, 0); }
/** Where signal handlers are entered: calls them, and goes back. */
void signal_entry(void);
__asm__(".text\nsignal_entry:\n  mv s0, a2\n  jalr a3\n  mv a0, s0\n  li a7, 62\n  ecall\n");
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
__asm__(".text\n.globl _start\n_start:\n  mv a0, sp\n  andi sp, sp, -16\n  call start\n");
