// Processes: fork, copy on write, pipes, waiting, signals, exec, threads, files, shared memory.
#include "../sys.h"

static int global = 1;
static volatile int signals, word;
static void on_signal(int s) { signals = signals * 100 + s; }
static u64 stack[512];
static char big[3 << 20];

static volatile int number;
static void ending(void *arg) { sys(thread_exit, &number); }
struct mutex {
  void *next;
  volatile unsigned word;
  volatile int locked;
};
static volatile int done;
static void thread(void *arg) {
  for (int i = 0; i < 1000; i++) __atomic_fetch_add((int *)arg, 1, __ATOMIC_SEQ_CST);
  done = 1;
  sys(atomic_notify, &done, 1);
  sys(thread_exit);
}

int main(int argc, char **argv) {
  if (argc > 1) {
    put("exec: ");
    put(argv[1]);
    put("\n");
    return 42;
  }
  int fds[2];
  i64 child = fork();
  if (child == 0) {
    global = 5;
    sys(exit, global + 10);
  }
  show("waited", wait_for(child));
  show("child", waited.si_pid == child && waited.si_code == CLD_EXITED);
  show("status", waited.si_status);
  show("global", global);

  sys(pipe, fds, 0);
  if (fork() == 0) {
    sys(close, fds[0]);
    for (int i = 0; i < 3; i++) sys(write, fds[1], "through a pipe\n", 15);
    sys(exit, 0);
  }
  sys(close, fds[1]);
  char b[256];
  i64 n, total = 0;
  while ((n = sys(read, fds[0], b, sizeof b)) > 0) total += n;
  show("piped", total);
  wait_for(-1);
  show("no children", wait_for(-1) == -ECHILD);

  on(SIGUSR1, on_signal);
  on(SIGUSR2, on_signal);
  sys(kill, getpid(), SIGUSR1);
  show("signals", signals);
  u64 block = 1ul << (SIGUSR1 - 1);
  show("mask", sys(sigmask, SIG_BLOCK, block));
  sys(kill, getpid(), SIGUSR1);
  sys(kill, getpid(), SIGUSR2);
  show("blocked", signals);
  show("pending", sys(sigpending) == (i64)block);
  show("mask", sys(sigmask, SIG_UNBLOCK, block) == (i64)block);
  show("unblocked", signals);
  child = fork();
  if (child == 0) *(volatile int *)unmapped() = 1;
  wait_for(child);
  show("fault", waited.si_code == CLD_DUMPED ? waited.si_status : -1);

  // A thread of another process's (its first, whose number is the process's), as kill allows.
  child = fork();
  if (child == 0)
    for (;;) sys(yield);
  show("not its thread", sys(thread_kill, child, getpid(), SIGTERM) == -ESRCH);
  show("its thread", sys(thread_kill, child, child, SIGTERM));
  wait_for(child);
  show("killed", waited.si_code == CLD_KILLED ? waited.si_status : -1);

  child = fork();
  if (child == 0) {
    char *args[] = {"process", "new program", 0}, *env[] = {0};
    sys(exec, AT_FDCWD, "/process", args, env);
    sys(exit, 1);
  }
  wait_for(child);
  show("exec status", waited.si_status);

  i64 fd = sys(open, AT_FDCWD, "/tmp/file", O_RDWR | O_CREAT | O_TRUNC, 0644);
  sys(write, fd, "hello, file", 11);
  char *map = (char *)sys(mmap, 0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  map[0] = 'J';
  sys(seek, fd, 0, 0);
  n = sys(read, fd, b, 11);
  b[n] = 0;
  put(b);
  put("\n");
  show("unlinked", sys(unlink, AT_FDCWD, "/tmp/file", 0));
  // (More than the kernel copies in one piece.)
  fd = sys(open, AT_FDCWD, "/tmp/big", O_RDWR | O_CREAT | O_TRUNC, 0644);
  big[sizeof big - 1] = 9;
  show("wrote", sys(write, fd, big, sizeof big));
  big[sizeof big - 1] = 0;
  sys(seek, fd, 0, 0);
  show("read", sys(read, fd, big, sizeof big));
  show("last", big[sizeof big - 1]);
  sys(unlink, AT_FDCWD, "/tmp/big", 0);
  show("not there", sys(open, AT_FDCWD, "/tmp/file", O_RDONLY, 0) == -ENOENT);

  int *shared = (int *)sys(mmap, 0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  if (fork() == 0) {
    *shared = 77;
    sys(atomic_notify, shared, 1);
    sys(exit, 0);
  }
  while (*(volatile int *)shared == 0) sys(atomic_wait, shared, 0, -1);
  show("shared", *shared);
  wait_for(-1);
  // Objects in shared memory, by name.
  fd = sys(shm_open, "/object", O_RDWR | O_CREAT | O_EXCL, 0600);
  sys(truncate, fd, 0, 8192);
  int *object = (int *)sys(mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
  if (fork() == 0) {
    i64 other = sys(shm_open, "/object", O_RDWR, 0);
    *(int *)sys(mmap, 0, 8192, PROT_READ | PROT_WRITE, MAP_SHARED, other, 0) = 88;
    quit(0);
  }
  wait_for(-1);
  show("object", *object);
  show("once", sys(shm_open, "/object", O_RDWR | O_CREAT | O_EXCL, 0600) == -EEXIST);
  show("unlinked", sys(shm_unlink, "/object"));
  // Clocks are nanoseconds.
  show("no clock", sys(sleep, 99, 0, 1000000l, 0) == -EINVAL);
  i64 t0 = sys(clock_get, CLOCK_MONOTONIC);
  sys(sleep, CLOCK_MONOTONIC, 0, 20000000l, 0);
  i64 took = sys(clock_get, CLOCK_MONOTONIC) - t0;
  show("slept", took >= 19000000l && took < 2000000000l);
  show("real", sys(clock_get, CLOCK_REALTIME) > 1700000000000000000l);
  // Files by their descriptors, and what forks and execs don't keep.
  struct stat st;
  fd = sys(open, AT_FDCWD, "/tmp", O_SEARCH | O_DIRECTORY, 0);
  i64 f = sys(open, fd, "x", O_RDWR | O_CREAT | O_CLOFORK, 0640);
  sys(write, f, "four", 4);
  show("stat", sys(stat, f, 0, &st, 0));
  show("size", st.st_size * 10000 + (st.st_mode & 0777));
  child = fork();
  if (child == 0) quit(sys(read, f, b, 1) == -EBADF && sys(read, fd, b, 1) == -EBADF);
  wait_for(child);
  show("not kept", waited.si_status);
  sys(unlink, fd, "x", 0);
  show("gone", sys(stat, fd, "x", &st, 0) == -ENOENT);


  show("thread", sys(thread_create, thread, &word, stack + 512, 0) == 0);
  for (int i = 0; i < 1000; i++) __atomic_fetch_add(&word, 1, __ATOMIC_SEQ_CST);
  while (!done) sys(atomic_wait, &done, 0, CLOCK_MONOTONIC, 0, -1);
  show("counted", word);
  // One whose number is known before it runs, and which says when it's off its stack.
  show("thread", sys(thread_create, ending, 0, stack + 512, 0, &number) == 0);
  while (number) sys(atomic_wait, &number, number, CLOCK_MONOTONIC, 0, -1);
  show("ended", number);
  show("in time", sys(atomic_wait, &done, 1, CLOCK_REALTIME, 0, 1000000) == -ETIMEDOUT);
  show("too late", sys(atomic_wait, &done, 1, CLOCK_MONOTONIC, TIMER_ABSTIME, 1) == -ETIMEDOUT);
  // A robust mutex in shared memory, whose owner ends.
  struct mutex *m = (struct mutex *)sys(mmap, 0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED | MAP_ANONYMOUS, -1, 0);
  child = fork();
  if (child == 0) {
    struct tsos_robust_list list = {&m->next, (long)&m->word - (long)&m->next, 0};
    m->next = &list;
    m->word = 0x80000000u | (unsigned)sys(thread_self);
    sys(thread_robust, &list);
    m->locked = 1;
    sys(atomic_notify, &m->locked, 1);
    sys(kill, getpid(), SIGKILL);
  }
  while (!m->locked) sys(atomic_wait, &m->locked, 0, CLOCK_MONOTONIC, 0, 1000000);
  for (unsigned v; (v = __atomic_load_n(&m->word, __ATOMIC_SEQ_CST)) & 0x3fffffff;) sys(atomic_wait, &m->word, v, CLOCK_MONOTONIC, 0, -1);
  showx("robust", m->word);
  wait_for(child);
  show("bad call", sys6(5000, 0, 0, 0, 0, 0, 0) == -ENOSYS);
  show("bad address", sys(write, 1, 16, 4) == -EFAULT);
  return 3;
}
