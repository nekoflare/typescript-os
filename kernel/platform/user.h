// Programs in user mode: what a thread of one is while it isn't running, and
// what each architecture does with it (platform/ARCH/user.c).
#ifndef JSOS_USER_H
#define JSOS_USER_H

// Where struct jsos_user's fields are, for assembly (src/posix/cpu.ts knows them, too).
#define JSOS_USER_TP 272
#define JSOS_USER_REASON 280
#define JSOS_USER_CODE 284
#define JSOS_USER_ADDRESS 288
#define JSOS_USER_ERROR 296
#define JSOS_USER_QUICK 304
#define JSOS_USER_FSBASE 312
#define JSOS_USER_GSBASE 320
#define JSOS_USER_LDT 328
#define JSOS_USER_SEG_CS 340
#define JSOS_USER_SEG_SS 342
#define JSOS_USER_FP 512

// Why it stopped running: an interrupt came; it's at a system call (its pc is
// the instruction's); it can't reach memory (`address`, `code` being 1 to
// read, 2 to write, 4 to run); any other exception (`code` is the
// architecture's number for it, `error` what goes with that).
#define JSOS_USER_INTERRUPT 0
#define JSOS_USER_CALL 1
#define JSOS_USER_FAULT 2
#define JSOS_USER_EXCEPTION 3

#ifndef __ASSEMBLER__
#include <stdint.h>
struct jsos_user {
  // x86-64: rax, rcx, rdx, rbx, rsp, rbp, rsi, rdi, r8-r15, rip, rflags;
  // aarch64: x0-x30, sp, pc, pstate.
  uint64_t regs[34];
  uint64_t tp;
  uint32_t reason, code;
  uint64_t address, error;
  // x86-64: it's at the end of a call, whose result is in: sysexit will do.
  uint32_t quick;
  uint32_t unused0;
  // x86-64: FS's and GS's bases as they are (tp is FS's while FS is null),
  // the process's LDT (JSOS_X86_LDT_ENTRIES descriptors; 0: none), and the
  // segment registers (CS and SS 0: the 64-bit user ones).
  uint64_t fsbase, gsbase, ldt;
  uint32_t unused1;
  uint16_t cs, ss, ds, es, fs, gs;
  uint32_t unused[40];
  // x86-64: an XSAVE area, in its standard format (x86_64/fpu.c), as big as
  // the CPU's components take; aarch64: q0-q31, FPCR, FPSR.
  __attribute__((aligned(64))) uint8_t fp[];
};
_Static_assert(__builtin_offsetof(struct jsos_user, tp) == JSOS_USER_TP, "user.h: tp");
_Static_assert(__builtin_offsetof(struct jsos_user, reason) == JSOS_USER_REASON, "user.h: reason");
_Static_assert(__builtin_offsetof(struct jsos_user, quick) == JSOS_USER_QUICK, "user.h: quick");
_Static_assert(__builtin_offsetof(struct jsos_user, fsbase) == JSOS_USER_FSBASE, "user.h: fsbase");
_Static_assert(__builtin_offsetof(struct jsos_user, gsbase) == JSOS_USER_GSBASE, "user.h: gsbase");
_Static_assert(__builtin_offsetof(struct jsos_user, ldt) == JSOS_USER_LDT, "user.h: ldt");
_Static_assert(__builtin_offsetof(struct jsos_user, cs) == JSOS_USER_SEG_CS, "user.h: cs");
_Static_assert(__builtin_offsetof(struct jsos_user, ss) == JSOS_USER_SEG_SS, "user.h: ss");
_Static_assert(__builtin_offsetof(struct jsos_user, fp) == JSOS_USER_FP, "user.h: fp");

// The CPU can run programs from now on (asked once): what a thread's struct
// jsos_user takes, its FP/SIMD state included, a multiple of 64 (0: it can't
// run them).
uint32_t jsos_arch_user_init(void);
// The page at `table` is a top table of a program's: what it needs of the kernel's is put there.
void jsos_arch_user_root(uint64_t *table);
// Runs it, with the tables whose top one is at physical `root`, until
// something stops it. (Interrupts are off before and after.)
void jsos_arch_user_run(struct jsos_user *u, uint64_t root);
// No program has those tables any more.
void jsos_arch_user_forget(uint64_t root);
// What's cached of where `address` is (of all addresses) in the tables loaded goes.
void jsos_arch_user_flush(uint64_t address);
void jsos_arch_user_flush_all(void);
// The page at `page` was written, and is about to be run by programs.
void jsos_arch_user_code(uint64_t page);

#endif
#endif
