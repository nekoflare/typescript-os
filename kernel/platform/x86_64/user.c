// x86-64's part of user.c: the CPU's setup for programs (the segments are
// irq.c's), what's loaded for one and put back after, and the TLB.
//
// Address spaces share the kernel's half, whose top table is filled here for
// good, so whichever is loaded does for the kernel too: one stays loaded
// until another program's is, and the kernel never reaches through the
// program's half of it (SMAP and SMEP see to that, where there are any).
//
// Built with -mgeneral-regs-only: what's in the FP/SIMD registers when a
// program stops is still its own.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../agent.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "fpu.h"
#include "io.h"
#include "user.h"

#define PTE_ADDR 0x000FFFFFFFFFF000ull
#define IA32_SYSENTER_CS 0x174
#define IA32_SYSENTER_ESP 0x175
#define IA32_SYSENTER_EIP 0x176
#define IA32_FS_BASE 0xC0000100
#define IA32_EFER 0xC0000080

static uint64_t kernel_root;

static inline uint64_t read_cr3(void) {
  uint64_t v;
  __asm__ volatile("mov %%cr3, %0" : "=r"(v));
  return v;
}
static inline void write_cr3(uint64_t v) { __asm__ volatile("mov %0, %%cr3" ::"r"(v) : "memory"); }
static inline void wrmsr(uint32_t msr, uint64_t v) {
  __asm__ volatile("wrmsr" ::"c"(msr), "a"((uint32_t)v), "d"((uint32_t)(v >> 32)) : "memory");
}
static inline uint64_t rdmsr(uint32_t msr) {
  uint32_t lo, hi;
  __asm__ volatile("rdmsr" : "=a"(lo), "=d"(hi) : "c"(msr));
  return (uint64_t)hi << 32 | lo;
}

uint32_t jsos_arch_user_init(void) {
  uint16_t cs, ss;
  __asm__ volatile("mov %%cs, %0; mov %%ss, %1" : "=r"(cs), "=r"(ss));
  if (cs != JSOS_KERNEL_CS || !jsos_tss_rsp0) return 0;
  (void)ss;
  // (What isn't to be run can't be told apart without it.)
  if (!(rdmsr(IA32_EFER) & 1u << 11)) return 0;
  uint64_t flags = jsos_irq_save();
  jsos_user_rsp0 = jsos_tss_rsp0;
  kernel_root = read_cr3() & PTE_ADDR;
  // Every address space's kernel half is this one's: what's mapped later is mapped in all.
  uint64_t *top = (uint64_t *)(kernel_root + jsos_boot.hhdm);
  for (int i = 256; i < 512; i++) {
    if (top[i] & 1) continue;
    uint64_t *t = jsos_platform_alloc(4096, 4096);
    if (!t) jsos_trap("out of memory (page tables)");
    top[i] = ((uint64_t)t - jsos_boot.hhdm) | 3;
  }
  // Selectors that aren't a program's would go when one is entered, and their bases perhaps with them.
  uint64_t tp = rdmsr(IA32_FS_BASE);
  __asm__ volatile("mov %0, %%ds; mov %0, %%es; mov %0, %%fs; mov %0, %%gs" ::"r"(0));
  wrmsr(IA32_FS_BASE, tp);
  wrmsr(IA32_SYSENTER_CS, JSOS_KERNEL_CS);
  wrmsr(IA32_SYSENTER_ESP, (uint64_t)jsos_sysenter_stack);
  wrmsr(IA32_SYSENTER_EIP, (uint64_t)jsos_user_sysenter);
  uint32_t r[4];
  cpuid(0, 0, r);
  if (r[0] >= 7) {
    uint64_t cr4;
    __asm__ volatile("mov %%cr4, %0" : "=r"(cr4));
    cpuid(7, 0, r);
    if (r[1] & 1u << 7) cr4 |= 1ull << 20;   // SMEP
    if (r[1] & 1u << 20) cr4 |= 1ull << 21;  // SMAP
    if (r[2] & 1u << 2) cr4 |= 1ull << 11;   // UMIP
    cr4 &= ~(1ull << 16);                    // FSGSBASE: the thread pointer is a call's to set
    __asm__ volatile("mov %0, %%cr4" ::"r"(cr4) : "memory");
    // (AC clear: nothing of programs' is to be reached. clac is SMAP's, and invalid without it.)
    if (r[1] & 1u << 20) __asm__ volatile("clac" ::: "memory");
  }
  jsos_irq_restore(flags);
  return JSOS_USER_FP + jsos_x86_user_fp_bytes;
}

void jsos_arch_user_root(uint64_t *table) {
  const uint64_t *top = (const uint64_t *)(kernel_root + jsos_boot.hhdm);
  for (int i = 0; i < 256; i++) table[i] = 0;
  for (int i = 256; i < 512; i++) table[i] = top[i];
}

void jsos_arch_user_forget(uint64_t root) {
  if ((read_cr3() & PTE_ADDR) == root) write_cr3(kernel_root);
}

void jsos_arch_user_flush(uint64_t address) { __asm__ volatile("invlpg (%0)" ::"r"(address) : "memory"); }
void jsos_arch_user_flush_all(void) { write_cr3(read_cr3()); }
// (Caches find out by themselves.)
void jsos_arch_user_code(uint64_t page) { (void)page; }

static inline int canonical(uint64_t v) { return (uint64_t)((int64_t)(v << 16) >> 16) == v; }

void jsos_arch_user_run(struct jsos_user *u, uint64_t root) {
  // What would fail as it's loaded, in the kernel's name, fails in the program's. (No page of
  // a program's is the last one there could be, so pc is never right past it.)
  if (u->regs[16] >> 47) {
    u->reason = JSOS_USER_FAULT;
    u->code = 4;
    u->address = u->regs[16];
    return;
  }
  if (u->regs[4] >> 47 || !jsos_user_has_sysexit) u->quick = 0;
  if (root != (read_cr3() & PTE_ADDR)) write_cr3(root);
  uintptr_t tp = jsos_agent_thread_pointer();
  wrmsr(IA32_FS_BASE, canonical(u->tp) ? u->tp : 0);
  jsos_x86_fp_sanitize(u->fp);
  jsos_user_enter(u);
  jsos_set_thread_pointer(tp);
  uint64_t xcr0 = jsos_x86_xcr0;
  uint32_t lo = (uint32_t)xcr0, hi = (uint32_t)(xcr0 >> 32);
  if (jsos_user_fp_failed) {
    // What its area said couldn't be loaded (a #GP, which it hears of): its
    // registers are as a program's start, and nothing of it is in the CPU's.
    jsos_user_fp_failed = 0;
    __builtin_memcpy(u->fp, jsos_x86_fp_initial, JSOS_X86_FP_MIN);
    u->reason = JSOS_USER_EXCEPTION;
    u->code = 13;
    u->error = 0;
  } else if (xcr0) {
    __asm__ volatile("xsave64 (%0)" ::"r"(u->fp), "a"(lo), "d"(hi) : "memory");
  } else {
    __asm__ volatile("fxsave64 (%0)" ::"r"(u->fp) : "memory");
    // (The header says what XSAVE's would: x87 and SSE state in it.)
    __builtin_memset(u->fp + 512, 0, JSOS_X86_FP_MIN - 512);
    u->fp[512] = 3;
  }
  // The kernel's, from now on: every component in its initial configuration,
  // MXCSR as compiled code expects it.
  if (xcr0)
    __asm__ volatile("xrstor64 (%0)" ::"r"(jsos_x86_fp_initial), "a"(lo), "d"(hi) : "memory");
  else
    __asm__ volatile("fxrstor64 (%0)" ::"r"(jsos_x86_fp_initial) : "memory");
}
