// Programs run by the CPU itself: what they keep while others run, what they may not do, and
// what comes of that; and code that writes code.
#include "../sys.h"

#define PAGE 4096
static char *map(int prot) { return (char *)sys(mmap, 0, PAGE, prot, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0); }

/** Fills registers of every kind with what's derived from `v`, waits until it's another's turn a few times, and looks whether they're the same. */
static int keeps(u64 v) {
  u64 in[4] = {v, v * 3, v * 5, v * 7}, out[4] = {0}, whole[4];
  for (int i = 0; i < 4; i++) whole[i] = v * (u64)(11 + i);
  u64 back[4] = {0};
  u64 turns = 1ull << 24;
#if defined(__x86_64__)
  __asm__ volatile(
      "vmovdqu %[whole], %%ymm9\n mov %[a], %%r12\n mov %[b], %%r13\n fldl %[c]\n"
      "1: dec %[n]\n jnz 1b\n"
      "mov %%r12, %[x]\n mov %%r13, %[y]\n fstpl %[z]\n vmovdqu %%ymm9, %[back]\n"
      : [x] "=m"(out[0]), [y] "=m"(out[1]), [z] "=m"(out[2]), [back] "=m"(back), [n] "+r"(turns)
      : [a] "m"(in[0]), [b] "m"(in[1]), [c] "m"(in[2]), [whole] "m"(whole)
      : "r12", "r13", "xmm9", "st", "cc");
  out[3] = in[3];
#else
  __asm__ volatile(
      "ldp q8, q9, %[whole]\n ldp x20, x21, %[a]\n ldr d17, %[c]\n"
      "1: subs %[n], %[n], #1\n b.ne 1b\n"
      "stp x20, x21, %[x]\n str d17, %[z]\n stp q8, q9, %[back]\n"
      : [x] "=Q"(*(u64(*)[2])out), [z] "=m"(out[2]), [back] "=Q"(back), [n] "+r"(turns)
      : [a] "Q"(*(u64(*)[2])in), [c] "m"(in[2]), [whole] "Q"(whole)
      : "x20", "x21", "v8", "v9", "v17", "cc");
  out[3] = in[3];
#endif
  for (int i = 0; i < 4; i++)
    if (in[i] != out[i] || whole[i] != back[i]) return 0;
  return 1;
}

static volatile siginfo_t got;
static void *volatile go_on;
static volatile u64 stack; // as it was before
static volatile int fails;
static void failed(int signal, siginfo_t *info, void *context) {
  ucontext_t *u = context;
  got = *info;
  fails = signal;
  u->uc_mcontext.__pc = (u64)go_on;
#if defined(__x86_64__)
  u->uc_mcontext.__gregs[4] = stack; // a call that fails has put its return address there
#endif
}
#if defined(__x86_64__)
#define KEEP_STACK() __asm__ volatile("mov %%rsp, %0" : "=m"(stack))
#else
#define KEEP_STACK()
#endif
/** Does something that fails: which signal came of it, and why; or whether one did. */
#define TRY(what, ...) TRY_(what, (dec(fails), put(", "), dec(fails ? got.si_code : 0)), __VA_ARGS__)
#define REFUSED(what, ...) TRY_(what, dec(fails == SIGILL || fails == SIGSEGV), __VA_ARGS__)
#define TRY_(what, PRINT, ...)                                                 \
  do {                                                                         \
    fails = 0;                                                                 \
    go_on = &&after_##what;                                                    \
    KEEP_STACK();                                                              \
    __asm__ volatile("" ::: "memory");                                         \
    if (go_on != 0) { __VA_ARGS__; }                                           \
    __asm__ goto("" :::: after_##what);                                        \
  after_##what:                                                                \
    put(#what ": ");                                                           \
    PRINT;                                                                     \
    put("\n");                                                                 \
  } while (0)

static void out(int signal) { quit(77); }
static volatile u64 reached;
static void count(int signal) { reached++; }

static long deep(long n) {
  volatile char room[2048];
  room[0] = (char)n;
  return n < 0 ? 0 : deep(n + 1) + room[0];
}

/** A call: what it leaves where results are, and errors. */
static i64 raw(i64 n, i64 a, i64 b, i64 c, i64 *error) {
#if defined(__x86_64__)
  register i64 r10 __asm__("r10");
  __asm__ volatile("mov %%rsp, %%r10\n lea 1f(%%rip), %%r11\n sysenter\n 1:" : "+a"(n), "=&r"(r10), "+d"(c) : "D"(a), "S"(b) : "rcx", "r11", "memory");
  *error = r10;
  return n;
#else
  register i64 x8 __asm__("x8") = n, x0 __asm__("x0") = a, x1 __asm__("x1") = b, x2 __asm__("x2") = c;
  __asm__ volatile("svc #0" : "+r"(x0), "+r"(x1) : "r"(x8), "r"(x2) : "memory");
  *error = x1;
  return x0;
#endif
}

/** Sets the thread pointer; what's where it points. */
static void thread_pointer(u64 *at) {
#if defined(__x86_64__)
  sys(thread_pointer, at);
#else
  __asm__ volatile("msr tpidr_el0, %0" ::"r"(at));
#endif
}
static u64 pointed_at(void) {
  u64 v;
#if defined(__x86_64__)
  __asm__ volatile("mov %%fs:0, %0" : "=r"(v));
#else
  __asm__ volatile("mrs %0, tpidr_el0\n ldr %0, [%0]" : "=r"(v));
#endif
  return v;
}

int main(int argc, char **argv) {
  // Two that run at the same time, and neither notices.
  i64 pid = fork();
  int kept = 1;
  for (int i = 1; i <= 6; i++) kept &= keeps((u64)(pid == 0 ? 0x1234567 : 0x7654321) * (u64)i);
  if (pid == 0) quit(kept);
  wait_for(pid);
  show("kept", kept && waited.si_status);

  // One that never gives way is stopped all the same.
  pid = fork();
  if (pid == 0)
    for (;;) __asm__ volatile("");
  struct timespec moment = {0, 20000000};
  (void)moment;
  sys(sleep, CLOCK_MONOTONIC, 0, 20000000, 0);
  show("kill", sys(kill, pid, SIGKILL));
  wait_for(pid);
  show("status", waited.si_status);

  // The thread pointer, which is a thread's own.
  static u64 word[2] = {42, 43};
  thread_pointer(&word[0]);
  pid = fork();
  if (pid == 0) {
    int its = pointed_at() == 42;
    thread_pointer(&word[1]);
    sys(yield);
    quit(its && pointed_at() == 43);
  }
  wait_for(pid);
  show("thread pointer", waited.si_status && pointed_at() == 42);

  // Calls that fail, and some that don't: the result, and the error's number.
  i64 error = 7;
  char name[64];
  show("no such call", raw(999, 0, 0, 0, &error));
  show("is", error == ENOSYS);
  show("get_pid", raw(TSOS_CALL_get_pid, 0, 0, 0, &error) == getpid());
  show("is", error == 0);
  show("close", raw(TSOS_CALL_close, 99, 0, 0, &error));
  show("is", error == EBADF);
  show("mmap", raw(TSOS_CALL_mmap, 0, 0, PROT_READ, &error));
  show("is", error == EINVAL);
  show("getcwd", raw(TSOS_CALL_getcwd, (i64)name, 1, 0, &error));
  show("is", error == ERANGE);
  show("getcwd", raw(TSOS_CALL_getcwd, (i64)name, sizeof name, 0, &error) == (i64)name && name[0] == '/');
  show("is", error == 0);
  show("sleep", raw(TSOS_CALL_sleep, CLOCK_MONOTONIC, 0, -1, &error) == EINVAL);
  show("is", error == EINVAL);
  show("ttyname", raw(TSOS_CALL_ttyname, 99, (i64)name, sizeof name, &error) == EBADF);
  show("is", error == EBADF);

  // What isn't allowed.
  sys(signal_entry, signal_entry);
  struct sigaction a = {.sa_handler = failed, .sa_mask = 0, .sa_flags = SA_SIGINFO};
  for (int s = 1; s < 32; s++)
    if (s != SIGKILL && s != SIGSTOP && s != SIGCHLD) sys(sigaction, s, &a, 0);
  char *ro = map(PROT_READ), *rw = map(PROT_READ | PROT_WRITE), *none = map(PROT_NONE);
  rw[0] = 1;
  TRY(nowhere, *(volatile char *)8 = 1);
  show("at", (i64)got.si_addr);
  TRY(read_only, *(volatile char *)ro = 1);
  show("there", got.si_addr == (void *)ro);
  TRY(no_access, *(volatile char *)none);
  TRY(not_code, ((void (*)(void))rw)());
  TRY(the_kernels, *(volatile u64 *)0xffff800000001000ull);
  TRY(the_kernels_code, ((void (*)(void))0xffffffff80000000ull)());
  TRY(no_address, *(volatile u64 *)0x7000000000000000ull);
#if defined(__x86_64__)
  REFUSED(privileged, __asm__ volatile("mov %%cr3, %%rax" ::: "rax"));
  REFUSED(interrupts_off, __asm__ volatile("cli"));
  TRY(no_instruction, __asm__ volatile("ud2"));
  TRY(breakpoint, __asm__ volatile("int3"));
#else
  REFUSED(privileged, __asm__ volatile("mrs x9, ttbr1_el1" ::: "x9"));
  REFUSED(interrupts_off, __asm__ volatile("msr daifset, #2"));
  TRY(no_instruction, __asm__ volatile("udf #0"));
  TRY(breakpoint, __asm__ volatile("brk #0"));
#endif

  // A stack that has no end, and a handler on another.
  static char other[16384] __attribute__((aligned(16)));
  stack_t ss = {.ss_sp = other, .ss_size = sizeof other};
  sys(sigaltstack, &ss, 0);
  struct sigaction b = {.sa_handler = out, .sa_flags = SA_ONSTACK};
  sys(sigaction, SIGSEGV, &b, 0);
  pid = fork();
  if (pid == 0) quit(deep(0) != 0);
  wait_for(pid);
  show("no end", waited.si_status);
  b.sa_handler = 0; // SIG_DFL
  sys(sigaction, SIGSEGV, &b, 0);

  // Signals that come whenever they like.
  on(SIGALRM, count);
  sys(alarm, 1000000, 1000000, 0);
  // (kept may have been in a register, which what failed above says nothing of.)
  kept = 1;
  for (int i = 1; i <= 6; i++) kept &= keeps(0x89abcdefull * (u64)i);
  sys(alarm, 0, 0, 0);
  show("kept", kept && reached > 0);

  // Code that writes code, once where it may be written and run, and once where it's one after the other.
  for (int k = 0; k < 4; k++) {
    unsigned char *code = (unsigned char *)sys(mmap, 0, PAGE, PROT_READ | PROT_WRITE | (k < 2 ? PROT_EXEC : 0), MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    for (int j = 1; j <= 2; j++) {
      if (k >= 2) sys(mprotect, code, PAGE, PROT_READ | PROT_WRITE);
      int v = 11 * (j + k);
#if defined(__x86_64__)
      code[0] = 0xb8, code[1] = (unsigned char)v, code[2] = code[3] = code[4] = 0, code[5] = 0xc3;
#else
      ((unsigned *)code)[0] = 0x52800000u | (unsigned)v << 5, ((unsigned *)code)[1] = 0xd65f03c0u;
      if (k < 2) __asm__ volatile("dc cvau, %0\n dsb ish\n ic ivau, %0\n dsb ish\n isb" ::"r"(code) : "memory");
#endif
      if (k >= 2) sys(mprotect, code, PAGE, PROT_READ | PROT_EXEC);
      show("wrote", ((int (*)(void))code)());
    }
  }
  return 0;
}
