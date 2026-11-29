// Processes: fork, copy on write, pipes, waiting, signals, exec, threads, files, shared memory.
#include "../sys.h"

static int global = 1;
static volatile int signals, word;
struct sigaction { void (*handler)(int); u64 flags; u64 mask; };
static void on_signal(int s) { signals = signals * 100 + s; }
static u64 stack[512];
static char big[3 << 20];

static int thread(void) {
  for (int i = 0; i < 1000; i++) __atomic_fetch_add(&word, 1, __ATOMIC_SEQ_CST);
  return 0;
}
static i64 fork(void) { return sys(SYS_clone, 17, 0, 0, 0, 0); }

int main(int argc, char **argv) {
  if (argc > 1) {
    put("exec: ");
    put(argv[1]);
    put("\n");
    return 42;
  }
  int status = 0, fds[2];
  i64 child = fork();
  if (child == 0) {
    global = 5;
    sys(SYS_exit_group, global + 10);
  }
  show("waited", sys(SYS_wait4, child, &status, 0, 0) == child);
  show("status", status);
  show("global", global);

  sys(SYS_pipe2, fds, 0);
  if (fork() == 0) {
    sys(SYS_close, fds[0]);
    for (int i = 0; i < 3; i++) sys(SYS_write, fds[1], "through a pipe\n", 15);
    sys(SYS_exit_group, 0);
  }
  sys(SYS_close, fds[1]);
  char b[256];
  i64 n, total = 0;
  while ((n = sys(SYS_read, fds[0], b, sizeof b)) > 0) total += n;
  show("piped", total);
  sys(SYS_wait4, -1, &status, 0, 0);
  show("no children", sys(SYS_wait4, -1, &status, 0, 0));

  struct sigaction act = {on_signal, 0, 0};
  sys(SYS_rt_sigaction, 10, &act, 0, 8);
  sys(SYS_rt_sigaction, 12, &act, 0, 8);
  sys(SYS_kill, getpid(), 10);
  show("signals", signals);
  u64 block = 1ul << 9;
  sys(SYS_rt_sigprocmask, 0, &block, 0, 8);
  sys(SYS_kill, getpid(), 10);
  sys(SYS_kill, getpid(), 12);
  show("blocked", signals);
  sys(SYS_rt_sigprocmask, 1, &block, 0, 8);
  show("unblocked", signals);
  child = fork();
  if (child == 0) *(volatile int *)8 = 1;
  sys(SYS_wait4, child, &status, 0, 0);
  show("fault", status & 127);

  child = fork();
  if (child == 0) {
    char *args[] = {"process", "new program", 0}, *env[] = {0};
    sys(SYS_execve, "/process", args, env);
    sys(SYS_exit_group, 1);
  }
  sys(SYS_wait4, child, &status, 0, 0);
  show("exec status", status >> 8);

  i64 fd = sys(SYS_openat, AT_FDCWD, "/tmp/file", 0102 | 01000, 0644);
  sys(SYS_write, fd, "hello, file", 11);
  char *map = (char *)sys(SYS_mmap, 0, 4096, 3, 1, fd, 0);
  map[0] = 'J';
  sys(SYS_lseek, fd, 0, 0);
  n = sys(SYS_read, fd, b, 11);
  b[n] = 0;
  put(b);
  put("\n");
  show("unlinked", sys(SYS_unlinkat, AT_FDCWD, "/tmp/file", 0));
  // (More than the kernel copies in one piece.)
  fd = sys(SYS_openat, AT_FDCWD, "/tmp/big", 0102 | 01000, 0644);
  big[sizeof big - 1] = 9;
  show("wrote", sys(SYS_write, fd, big, sizeof big));
  big[sizeof big - 1] = 0;
  sys(SYS_lseek, fd, 0, 0);
  show("read", sys(SYS_read, fd, big, sizeof big));
  show("last", big[sizeof big - 1]);
  sys(SYS_unlinkat, AT_FDCWD, "/tmp/big", 0);
  show("not there", sys(SYS_openat, AT_FDCWD, "/tmp/file", 0, 0));

  int *shared = (int *)sys(SYS_mmap, 0, 4096, 3, 0x21, -1, 0);
  if (fork() == 0) {
    *shared = 77;
    sys(SYS_futex, shared, 1, 1);
    sys(SYS_exit_group, 0);
  }
  while (*(volatile int *)shared == 0) sys(SYS_futex, shared, 0, 0, 0);
  show("shared", *shared);
  sys(SYS_wait4, -1, 0, 0, 0);

  // A thread, which shows when it's done in the word the kernel clears.
  volatile int tid = 1;
  u64 *top = stack + 512;
  *--top = (u64)thread;
  i64 r;
  {
    register i64 a0 __asm__("a0") = 0x350f00 | 0x200000;
    register i64 a1 __asm__("a1") = (i64)top;
    register i64 a2 __asm__("a2") = 0, a3 __asm__("a3") = 0, a4 __asm__("a4") = (i64)&tid, a7 __asm__("a7") = SYS_clone;
    __asm__ volatile("ecall\n bnez a0, 1f\n ld t0, 0(sp)\n jalr t0\n li a7, 93\n ecall\n 1:" : "+r"(a0) : "r"(a1), "r"(a2), "r"(a3), "r"(a4), "r"(a7) : "memory", "t0", "ra");
    r = a0;
  }
  show("thread", r > 0);
  for (int i = 0; i < 1000; i++) __atomic_fetch_add(&word, 1, __ATOMIC_SEQ_CST);
  while (tid != 0) sys(SYS_futex, &tid, 0, 1, 0);
  show("counted", word);
  show("bad call", sys(5000));
  show("bad address", sys(SYS_write, 1, 16, 4));
  return 3;
}
