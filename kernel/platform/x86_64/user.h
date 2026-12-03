// x86-64's user mode: the segments, in the order sysenter and sysexit count
// on: the kernel's code (which Limine's GDT has) and stack, then programs'
// 32-bit code and data (sysexit's 32-bit form's, and what programs that run
// 32-bit code use: kernel/src/posix/abi.ts's GUCODE32_SEL), then their 64-bit
// code and their stack, which is a flat 32-bit data segment too. Then the TSS
// and the LDT a process may have (each two entries).
#ifndef JSOS_X86_USER_H
#define JSOS_X86_USER_H

#define JSOS_KERNEL_CS 0x28
#define JSOS_KERNEL_SS 0x30
#define JSOS_USER_CS32 0x3b
#define JSOS_USER_DS32 0x43
#define JSOS_USER_CS 0x4b
#define JSOS_USER_SS 0x53
#define JSOS_TSS_SEL 0x58
#define JSOS_LDT_SEL 0x68
// A process's LDT: so many descriptors (64 KiB), all a selector can name.
#define JSOS_X86_LDT_ENTRIES 8192

#ifndef __ASSEMBLER__
#include <stdint.h>
#include "../user.h"

// user_entry.S
void jsos_user_enter(struct jsos_user *u);
extern char jsos_user_return[], jsos_user_sysenter[], jsos_sysenter_stack[];
extern char jsos_user_xrstor[], jsos_user_fxrstor[], jsos_user_fp_fault[];
extern uint64_t jsos_user_sp, *jsos_user_rsp0, jsos_user_has_sysexit, jsos_user_fp_failed;
extern struct jsos_user *jsos_user_current;
// irq.c: where the CPU finds the stack for what interrupts a program; the
// LDT (0: none), loaded.
extern uint64_t *jsos_tss_rsp0;
void jsos_x86_load_ldt(uint64_t ldt);
// user.c: the CPU has FSGSBASE's instructions, and programs may use them.
extern int jsos_x86_fsgsbase;
// Programs' segments in the GDT, as irq.c makes them.
#define JSOS_USER_CS32_DESCRIPTOR 0x00CFFB000000FFFFull
#define JSOS_USER_DS32_DESCRIPTOR 0x00CFF3000000FFFFull
#define JSOS_USER_CS_DESCRIPTOR 0x00AFFB000000FFFFull
#define JSOS_USER_SS_DESCRIPTOR 0x00CFF3000000FFFFull

// What a program that stopped had in its segment registers and FS's and
// GS's bases (while they're still its), and FS's base as its thread
// pointer while FS is null (as programs set it with FSGSBASE's
// instructions too). CS and SS are the caller's to save.
static inline void jsos_x86_user_left(struct jsos_user *u) {
  uint16_t s;
  __asm__ volatile("mov %%ds, %0" : "=r"(s));
  u->ds = s;
  __asm__ volatile("mov %%es, %0" : "=r"(s));
  u->es = s;
  __asm__ volatile("mov %%fs, %0" : "=r"(s));
  u->fs = s;
  __asm__ volatile("mov %%gs, %0" : "=r"(s));
  u->gs = s;
  if (jsos_x86_fsgsbase) {
    __asm__ volatile("rdfsbase %0" : "=r"(u->fsbase));
    __asm__ volatile("rdgsbase %0" : "=r"(u->gsbase));
  } else {
    uint32_t lo, hi;
    __asm__ volatile("rdmsr" : "=a"(lo), "=d"(hi) : "c"(0xC0000100));
    u->fsbase = (uint64_t)hi << 32 | lo;
    __asm__ volatile("rdmsr" : "=a"(lo), "=d"(hi) : "c"(0xC0000101));
    u->gsbase = (uint64_t)hi << 32 | lo;
  }
  if (!(u->fs & ~3)) u->tp = u->fsbase;
}
#endif
#endif
