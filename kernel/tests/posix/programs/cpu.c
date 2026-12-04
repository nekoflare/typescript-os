// Programs run by the CPU itself: what they keep while others run, what they may not do, and
// what comes of that; and code that writes code.
#include "../sys.h"

#define PAGE 4096
static char *map(int prot) { return (char *)sys(mmap, 0, PAGE, prot, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0); }

#if defined(__x86_64__)
/** Whether the CPU has AVX, and the kernel keeps it (a baseline CPU has SSE alone). */
static int avx(void) {
  unsigned a, b, c, d;
  __asm__ volatile("cpuid" : "=a"(a), "=b"(b), "=c"(c), "=d"(d) : "a"(1), "c"(0));
  if (!(c & 1u << 27) || !(c & 1u << 28)) return 0; // OSXSAVE, AVX
  __asm__ volatile("xgetbv" : "=a"(a), "=d"(d) : "c"(0));
  return (a & 6) == 6;
}
#endif

/** Fills registers of every kind with what's derived from `v`, waits until it's another's turn a few times, and looks whether they're the same. */
static int keeps(u64 v) {
  u64 in[4] = {v, v * 3, v * 5, v * 7}, out[4] = {0}, whole[4];
  for (int i = 0; i < 4; i++) whole[i] = v * (u64)(11 + i);
  u64 back[4] = {0};
  u64 turns = 1ull << 24;
#if defined(__x86_64__)
  if (avx())
    __asm__ volatile(
        "vmovdqu %[whole], %%ymm9\n mov %[a], %%r12\n mov %[b], %%r13\n fldl %[c]\n"
        "1: dec %[n]\n jnz 1b\n"
        "mov %%r12, %[x]\n mov %%r13, %[y]\n fstpl %[z]\n vmovdqu %%ymm9, %[back]\n"
        : [x] "=m"(out[0]), [y] "=m"(out[1]), [z] "=m"(out[2]), [back] "=m"(back), [n] "+r"(turns)
        : [a] "m"(in[0]), [b] "m"(in[1]), [c] "m"(in[2]), [whole] "m"(whole)
        : "r12", "r13", "xmm9", "st", "cc");
  else {
    __asm__ volatile(
        "movdqu %[whole], %%xmm9\n mov %[a], %%r12\n mov %[b], %%r13\n fldl %[c]\n"
        "1: dec %[n]\n jnz 1b\n"
        "mov %%r12, %[x]\n mov %%r13, %[y]\n fstpl %[z]\n movdqu %%xmm9, %[back]\n"
        : [x] "=m"(out[0]), [y] "=m"(out[1]), [z] "=m"(out[2]), [back] "=m"(*(u64(*)[2])back), [n] "+r"(turns)
        : [a] "m"(in[0]), [b] "m"(in[1]), [c] "m"(in[2]), [whole] "m"(*(u64(*)[2])whole)
        : "r12", "r13", "xmm9", "st", "cc");
    back[2] = whole[2], back[3] = whole[3];
  }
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
#if defined(__x86_64__)
/** What the frame said of the exception and the code segment; what code segment to go on in (0: the 64-bit one). */
static volatile u64 trapno, err, was_cs, next_cs;
#endif
static void failed(int signal, siginfo_t *info, void *context) {
  ucontext_t *u = context;
  got = *info;
  fails = signal;
  u->uc_mcontext.__pc = (u64)go_on;
#if defined(__x86_64__)
  u->uc_mcontext.__gregs[4] = stack; // a call that fails has put its return address there
  trapno = u->uc_mcontext.__trapno, err = u->uc_mcontext.__err, was_cs = u->uc_mcontext.__cs;
  u->uc_mcontext.__cs = next_cs ? next_cs : 0x4b;
  next_cs = 0;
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

/**
 * A breakpoint's handler, which finds xmm9 (q9) where the frame says, puts
 * something else there, and (x86-64) puts in what XRSTOR would fault for, which
 * the kernel mustn't load: what's reserved in the header and MXCSR, a state
 * there isn't, the compacted format's bit.
 */
static volatile int seen;
static void vectors(int signal, siginfo_t *info, void *context) {
  ucontext_t *u = context;
#if defined(__x86_64__)
  unsigned char *area = u->uc_mcontext.__fpregs;
  u64 size = u->uc_mcontext.__fpsize, *x9 = (u64 *)(area + 160 + 9 * 16);
  seen = ((u64)area & 63) == 0 && size >= 576 && size % 64 == 0 && x9[0] == 0x1111 && x9[1] == 0x2222;
  x9[0] = 0x3333, x9[1] = 0x4444;
  u64 *header = (u64 *)(area + 512);
  header[0] |= 1ull << 62, header[1] = 1ull << 63, header[2] = ~0ull;
  *(unsigned *)(area + 24) |= 0xffff0000u;
#else
  u64 *q9 = (u64 *)&u->uc_mcontext.__fpregs[18];
  seen = q9[0] == 0x1111 && q9[1] == 0x2222;
  q9[0] = 0x3333, q9[1] = 0x4444;
  u->uc_mcontext.__pc += 4;
#endif
}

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

#if defined(__x86_64__)
static i64 sysarch(int op, void *parms) { return sys(sysarch, op, parms); }

/**
 * A page below 4 GiB with code that goes into 32-bit code and back, as Wine
 * does: a 64-bit function (at 0) that keeps its stack pointer (at 0x800),
 * takes one in the page, and goes where 0x810 says in the code segment 0x808
 * says, from which 32-bit code comes back to 0x200, which returns. 32-bit
 * code: what's at 0x900 and one more (0x100); FS from the LDT, through a
 * moment that's another's (0x140); an instruction there isn't (0x180); an
 * interrupt that isn't the program's (0x190).
 */
static unsigned char *low;
static void emit(unsigned at, const unsigned char *code, unsigned n) {
  for (unsigned i = 0; i < n; i++) low[at + i] = code[i];
}
static void emit32(unsigned at, u64 v) {
  for (int i = 0; i < 4; i++) low[at + i] = (unsigned char)(v >> 8 * i);
}
static int make_low(void) {
  low = (unsigned char *)sys(mmap, 0x20000000, PAGE, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
  if (low != (unsigned char *)0x20000000) return 0;
  u64 p = (u64)low;
  static const unsigned char enter[] = {0x48, 0x89, 0x24, 0x25, 0, 0, 0, 0, 0x48, 0xc7, 0xc4, 0, 0, 0, 0, 0xff, 0x34, 0x25, 0, 0, 0, 0, 0xff, 0x34, 0x25, 0, 0, 0, 0, 0x48, 0xcb};
  emit(0, enter, sizeof enter);
  emit32(4, p + 0x800), emit32(11, p + 0x1000), emit32(18, p + 0x808), emit32(25, p + 0x810);
  static const unsigned char back[] = {0x48, 0x8b, 0x24, 0x25, 0, 0, 0, 0, 0xc3};
  emit(0x200, back, sizeof back);
  emit32(0x204, p + 0x800);
  static const unsigned char plus[] = {0x66, 0xb8, 0x53, 0, 0x8e, 0xd8, 0xa1, 0, 0, 0, 0, 0x40, 0xea, 0, 0, 0, 0, 0x4b, 0};
  emit(0x100, plus, sizeof plus);
  emit32(0x107, p + 0x900), emit32(0x10d, p + 0x200);
  static const unsigned char fs[] = {0x66, 0xb8, 0x17, 0, 0x8e, 0xe0, 0xb9, 0, 0, 0, 1, 0x49, 0x75, 0xfd, 0x64, 0xa1, 4, 0, 0, 0, 0xea, 0, 0, 0, 0, 0x4b, 0};
  emit(0x140, fs, sizeof fs);
  emit32(0x155, p + 0x200);
  static const unsigned char ud2[] = {0x0f, 0x0b}, int80[] = {0xcd, 0x80};
  emit(0x180, ud2, sizeof ud2);
  emit(0x190, int80, sizeof int80);
  ((u64 *)(low + 0x900))[0] = 41 | 7ull << 32;
  return 1;
}
static int call32(u64 cs, unsigned at) {
  ((u64 *)(low + 0x808))[0] = cs, ((u64 *)(low + 0x808))[1] = (u64)low + at;
  return ((int (*)(void))low)();
}
/** A descriptor of a segment of the program's: 32-bit, present, ring 3's. */
static u64 descriptor(u64 base, u64 limit, unsigned type, int pages) {
  return (limit & 0xffff) | (base & 0xffffff) << 16 | (u64)(0x10 | type) << 40 | 3ull << 45 | 1ull << 47 |
         (limit >> 16 & 15) << 48 | 1ull << 54 | (u64)pages << 55 | (base >> 24 & 0xff) << 56;
}
static i64 set_ldt(unsigned start, u64 d) {
  struct i386_ldt_args a = {start, 1, &d};
  return sysarch(I386_SET_LDT, &a);
}
static int fsgsbase(void) {
  unsigned a, b, c, d;
  __asm__ volatile("cpuid" : "=a"(a), "=b"(b), "=c"(c), "=d"(d) : "a"(0), "c"(0));
  if (a < 7) return 0;
  __asm__ volatile("cpuid" : "=a"(a), "=b"(b), "=c"(c), "=d"(d) : "a"(7), "c"(0));
  return b & 1;
}
#endif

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
  TRY(nowhere, *(volatile char *)unmapped() = 1);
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

  // What a handler finds of the vectors, and changes.
  struct sigaction v = {.sa_handler = vectors, .sa_mask = 0, .sa_flags = SA_SIGINFO};
  sys(sigaction, SIGTRAP, &v, 0);
  u64 before[2] = {0x1111, 0x2222}, after[2] = {0};
#if defined(__x86_64__)
  __asm__ volatile("movdqu %[b], %%xmm9\n int3\n movdqu %%xmm9, %[a]" : [a] "=m"(after) : [b] "m"(before) : "xmm9", "memory");
#else
  __asm__ volatile("ldr q9, %[b]\n brk #0\n str q9, %[a]" : [a] "=Q"(after) : [b] "Q"(before) : "v9", "memory");
#endif
  show("vectors", seen && after[0] == 0x3333 && after[1] == 0x4444);
  v.sa_handler = 0; // SIG_DFL
  sys(sigaction, SIGTRAP, &v, 0);

  // 32-bit code besides, as Wine runs Windows' programs: in the GDT's segment, and in one of an
  // LDT's (with FS from it, which stays as it is while others run); what fails there; segments
  // and bases that can't be; FS's and GS's bases.
#if defined(__x86_64__)
  sys(sigaction, SIGSEGV, &a, 0);
  show("low", make_low());
  show("32-bit code", call32(0x3b, 0x100));
  show("code of the LDT's", set_ldt(1, descriptor(0, 0xfffff, 0xa, 1)));
  show("data of the LDT's", set_ldt(2, descriptor((u64)low + 0x900, 0xfff, 2, 0)));
  show("32-bit code", call32(0x0f, 0x100));
  show("FS of the LDT's", call32(0x0f, 0x140));
  sysarch(AMD64_SET_FSBASE, &(void *){&word[0]});
  show("thread pointer", pointed_at());
  pid = fork();
  if (pid == 0) quit(call32(0x0f, 0x100) == 42);
  wait_for(pid);
  show("forked", waited.si_status);
  TRY(no_instruction_32, call32(0x3b, 0x180));
  show("in", was_cs == 0x3b && trapno == 6);
  TRY(not_its_interrupt, call32(0x3b, 0x190));
  show("in", was_cs == 0x3b && trapno == 13 && err == (0x80 << 3 | 2));
  TRY(no_segment, call32(0x27, 0x100));
  show("error", trapno == 13 && err == 0x24);
  next_cs = 0x2b;
  TRY(the_kernels_segment, __asm__ volatile("ud2"));
  show("error", was_cs == 0x2b && trapno == 13 && err == 0x28);
  show("gate", set_ldt(3, descriptor(0, 0, 0xc, 0) & ~(1ull << 44)) == -EINVAL);
  show("ring 0's", set_ldt(3, descriptor(0, 0xfffff, 2, 1) & ~(3ull << 45)) == -EACCES);
  show("conforming", set_ldt(3, descriptor(0, 0xfffff, 0xe, 1)) == -EACCES);
  u64 got_back[2];
  struct i386_ldt_args g = {1, 2, got_back};
  show("got", sysarch(I386_GET_LDT, &g) == 2 && got_back[0] == (descriptor(0, 0xfffff, 0xa, 1) | 1ull << 40));
  static u64 gsword = 0x5151;
  void *at = &gsword, *was = 0;
  show("gs base", sysarch(AMD64_SET_GSBASE, &at));
  u64 in_gs;
  __asm__ volatile("mov %%gs:0, %0" : "=r"(in_gs));
  sysarch(AMD64_GET_GSBASE, &was);
  show("gs", in_gs == 0x5151 && was == at);
  show("the kernel's", sysarch(AMD64_SET_GSBASE, &(void *){(void *)0xffff800000000000ull}) == -EINVAL);
  int own = 1;
  if (fsgsbase()) {
    static u64 other = 0x6161;
    __asm__ volatile("wrgsbase %0" ::"r"(&other));
    for (volatile int i = 0; i < 1 << 24; i++) {}
    __asm__ volatile("mov %%gs:0, %0" : "=r"(in_gs));
    own = in_gs == 0x6161;
  }
  show("its own", own);
  sys(sigaction, SIGSEGV, &b, 0);
#else
  static const char *const same[][2] = {
      {"low", "1"}, {"32-bit code", "42"}, {"code of the LDT's", "1"}, {"data of the LDT's", "2"},
      {"32-bit code", "42"}, {"FS of the LDT's", "7"}, {"thread pointer", "42"}, {"forked", "1"},
      {"no_instruction_32", "4, 1"}, {"in", "1"}, {"not_its_interrupt", "11, 1"}, {"in", "1"},
      {"no_segment", "11, 1"}, {"error", "1"}, {"the_kernels_segment", "11, 1"}, {"error", "1"},
      {"gate", "1"}, {"ring 0's", "1"}, {"conforming", "1"}, {"got", "1"}, {"gs base", "0"},
      {"gs", "1"}, {"the kernel's", "1"}, {"its own", "1"}};
  for (unsigned i = 0; i < sizeof same / sizeof same[0]; i++) put(same[i][0]), put(": "), put(same[i][1]), put("\n");
#endif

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
