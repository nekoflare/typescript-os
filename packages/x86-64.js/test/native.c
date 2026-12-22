// Runs snippets of code on the real CPU, for native.js to compare with:
// struct cases on standard input, the same with what they became on
// standard output. Each is run by returning from a signal's handler into it,
// and ends at an int3 (or whatever it fails at), which is the next signal.
#define _GNU_SOURCE
#include <signal.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <ucontext.h>
#include <unistd.h>

#define CODE 0x10000000ul
#define DATA 0x20000000ul
#define PAGES 3
#define WINDOW (DATA + 0x1000 - 256)

struct test {
  uint64_t regs[16], rip, rflags;
  uint32_t signal;
  uint16_t length, at;
  uint8_t code[104];
  uint8_t ymm[16][32];
  uint32_t mxcsr, unused[3];
  uint8_t fx[160];
  uint8_t unused2[80];
  uint8_t memory[512];
};
_Static_assert(sizeof(struct test) == 1536, "struct test");

static struct test test;
static const int where[16] = {REG_RAX, REG_RCX, REG_RDX, REG_RBX, REG_RSP, REG_RBP, REG_RSI, REG_RDI, REG_R8, REG_R9, REG_R10, REG_R11, REG_R12, REG_R13, REG_R14, REG_R15};

static void whole(int out, void *p, size_t n) {
  for (size_t done = 0; done < n;) {
    ssize_t r = out ? write(1, (char *)p + done, n - done) : read(0, (char *)p + done, n - done);
    if (r <= 0) _exit(out ? 1 : 0);
    done += r;
  }
}

static void handler(int signal, siginfo_t *info, void *context) {
  (void)info;
  ucontext_t *u = context;
  greg_t *r = u->uc_mcontext.gregs;
  uint8_t *fp = (uint8_t *)u->uc_mcontext.fpregs;
  if (signal != SIGUSR1) {
    for (int i = 0; i < 16; i++) test.regs[i] = r[where[i]];
    test.rip = r[REG_RIP];
    test.rflags = r[REG_EFL];
    test.signal = signal;
    uint64_t have = *(uint64_t *)(fp + 512);
    for (int i = 0; i < 16; i++) {
      memcpy(test.ymm[i], fp + 160 + 16 * i, 16);
      if (have & 4) memcpy(test.ymm[i] + 16, fp + 576 + 16 * i, 16);
      else memset(test.ymm[i] + 16, 0, 16);
    }
    test.mxcsr = *(uint32_t *)(fp + 24);
    memcpy(test.fx, fp, 160);
    memcpy(test.memory, (void *)WINDOW, 512);
    whole(1, &test, sizeof test);
  }
  whole(0, &test, sizeof test);
  memset((void *)DATA, 0, PAGES * 4096);
  memcpy((void *)WINDOW, test.memory, 512);
  memset((void *)CODE, 0xcc, PAGES * 4096);
  memcpy((void *)(CODE + test.at), test.code, test.length);
  for (int i = 0; i < 16; i++) r[where[i]] = test.regs[i];
  r[REG_RIP] = CODE + test.at;
  r[REG_EFL] = test.rflags;
  memcpy(fp, test.fx, 160);
  *(uint32_t *)(fp + 24) = test.mxcsr;
  *(uint32_t *)(fp + 28) = 0xffff;
  *(uint64_t *)(fp + 512) |= 7;
  for (int i = 0; i < 16; i++) {
    memcpy(fp + 160 + 16 * i, test.ymm[i], 16);
    memcpy(fp + 576 + 16 * i, test.ymm[i] + 16, 16);
  }
}

int main(void) {
  mmap((void *)CODE, PAGES * 4096, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
  mmap((void *)DATA, PAGES * 4096, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED, -1, 0);
  stack_t s = {.ss_sp = malloc(1 << 16), .ss_size = 1 << 16};
  sigaltstack(&s, 0);
  struct sigaction a = {.sa_sigaction = handler, .sa_flags = SA_SIGINFO | SA_ONSTACK | SA_NODEFER};
  int signals[] = {SIGUSR1, SIGTRAP, SIGSEGV, SIGBUS, SIGFPE, SIGILL};
  for (int i = 0; i < 6; i++) sigaction(signals[i], &a, 0);
  raise(SIGUSR1);
  return 1;
}
