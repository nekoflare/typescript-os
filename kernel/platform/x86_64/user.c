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
#include <memory.h>
#include "../../runtime/src/platform.h"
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
#define IA32_GS_BASE 0xC0000101
#define IA32_EFER 0xC0000080

// A segment descriptor's bits.
#define D_PRESENT (1ull << 47)
#define D_DPL3 (3ull << 45)
#define D_SEGMENT (1ull << 44)
#define D_CODE (1ull << 43)
#define D_CONFORMING (1ull << 42)
#define D_RW (1ull << 41)
#define D_LONG (1ull << 53)
#define D_BIG (1ull << 54)

static uint64_t kernel_root;
int jsos_x86_fsgsbase;
// The LDT loaded, and GS's base as it is (the kernel doesn't use GS).
static uint64_t loaded_ldt, loaded_gsbase = ~0ull;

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
  jsos_x86_load_ldt(0);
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
    // FSGSBASE: programs set FS's and GS's bases themselves, too.
    if (r[1] & 1u) {
      cr4 |= 1ull << 16;
      jsos_x86_fsgsbase = 1;
    }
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

// The descriptor a program's selector names (0: none): one of its segments
// in the GDT, or one of its LDT's.
static uint64_t descriptor(const struct jsos_user *u, uint16_t sel) {
  if (sel & 4) return u->ldt ? ((const volatile uint64_t *)u->ldt)[sel >> 3] : 0;
  switch (sel & ~7) {
    case JSOS_USER_CS32 & ~7: return JSOS_USER_CS32_DESCRIPTOR;
    case JSOS_USER_DS32 & ~7: return JSOS_USER_DS32_DESCRIPTOR;
    case JSOS_USER_CS & ~7: return JSOS_USER_CS_DESCRIPTOR;
    case JSOS_USER_SS & ~7: return JSOS_USER_SS_DESCRIPTOR;
  }
  return 0;
}

// What its code and stack segments can't be, as iretq would find (the
// exception, its error the selector, or 0 for where it was to go on), or 0.
static uint32_t check_cs_ss(struct jsos_user *u, uint16_t cs, uint16_t ss) {
  uint64_t d = descriptor(u, cs);
  u->error = cs & ~3;
  if ((cs & 3) != 3 || (d & (D_SEGMENT | D_CODE | D_CONFORMING | D_DPL3)) != (D_SEGMENT | D_CODE | D_DPL3) ||
      (d & (D_LONG | D_BIG)) == (D_LONG | D_BIG))
    return 13;
  if (!(d & D_PRESENT)) return 11;
  // (Code that isn't 64-bit goes on within its segment's limit.)
  uint64_t limit = (d & 0xFFFF) | (d >> 32 & 0xF0000);
  if (d >> 55 & 1) limit = limit << 12 | 0xFFF;
  if (!(d & D_LONG) && u->regs[16] > limit) {
    u->error = 0;
    return 13;
  }
  d = descriptor(u, ss);
  u->error = ss & ~3;
  if ((ss & 3) != 3 || (d & (D_SEGMENT | D_CODE | D_RW | D_DPL3)) != (D_SEGMENT | D_RW | D_DPL3)) return 13;
  if (!(d & D_PRESENT)) return 12;
  return 0;
}

// A data segment's selector as it can be loaded: as it is, or null.
static uint16_t data_selector(const struct jsos_user *u, uint16_t sel) {
  if (!(sel & ~3)) return sel;
  uint64_t d = descriptor(u, sel);
  if ((d & (D_PRESENT | D_SEGMENT | D_DPL3)) != (D_PRESENT | D_SEGMENT | D_DPL3)) return 0;
  if ((d & (D_CODE | D_RW)) == D_CODE) return 0;
  return sel;
}

// Its segments, from its LDT, and FS's and GS's bases, which no selector
// of FS or GS that's loaded after them changes. (The kernel's FS base goes,
// so nothing after this uses thread-locals until jsos_set_thread_pointer.)
static void load_segments(struct jsos_user *u) {
  if (u->ldt != loaded_ldt) {
    jsos_x86_load_ldt(u->ldt);
    loaded_ldt = u->ldt;
  }
  uint16_t ds = data_selector(u, u->ds), es = data_selector(u, u->es);
  uint16_t fs = data_selector(u, u->fs), gs = data_selector(u, u->gs);
  // (Null ones that are there stay; the rest are loaded, as what they name may have changed.)
  uint16_t s;
  __asm__ volatile("mov %%ds, %0" : "=r"(s));
  if (ds & ~3 || s != ds) __asm__ volatile("mov %0, %%ds" ::"r"(ds));
  __asm__ volatile("mov %%es, %0" : "=r"(s));
  if (es & ~3 || s != es) __asm__ volatile("mov %0, %%es" ::"r"(es));
  __asm__ volatile("mov %%fs, %0" : "=r"(s));
  if (fs & ~3 || s != fs) __asm__ volatile("mov %0, %%fs" ::"r"(fs));
  __asm__ volatile("mov %%gs, %0" : "=r"(s));
  if (gs & ~3 || s != gs) {
    __asm__ volatile("mov %0, %%gs" ::"r"(gs));
    loaded_gsbase = ~0ull;
  }
  uint64_t fsbase = canonical(u->fsbase) ? u->fsbase : 0;
  uint64_t gsbase = canonical(u->gsbase) ? u->gsbase : 0;
  if (jsos_x86_fsgsbase) {
    __asm__ volatile("wrfsbase %0" ::"r"(fsbase));
    if (gsbase != loaded_gsbase) __asm__ volatile("wrgsbase %0" ::"r"(gsbase));
  } else {
    wrmsr(IA32_FS_BASE, fsbase);
    if (gsbase != loaded_gsbase) wrmsr(IA32_GS_BASE, gsbase);
  }
  loaded_gsbase = gsbase;
}

void jsos_arch_user_run(struct jsos_user *u, uint64_t root) {
  // What would fail as it's loaded, in the kernel's name, fails in the program's. (No page of
  // a program's is the last one there could be, so pc is never right past it.)
  if (u->regs[16] >> 47) {
    u->reason = JSOS_USER_FAULT;
    u->code = 4;
    u->address = u->regs[16];
    u->error = 0x14;  // (a #PF's: an instruction's fetch, the program's)
    return;
  }
  // (CS and SS 0: its 64-bit code, and its stack. What iretq would fail at
  // fails in the program's name, too: as if it had.)
  if (!u->cs) u->cs = JSOS_USER_CS;
  if (!u->ss) u->ss = JSOS_USER_SS;
  if (u->cs != JSOS_USER_CS || u->ss != JSOS_USER_SS) {
    uint32_t vector = check_cs_ss(u, u->cs, u->ss);
    if (vector) {
      u->reason = JSOS_USER_EXCEPTION;
      u->code = vector;
      return;
    }
    u->quick = 0;
  }
  if (u->regs[4] >> 47 || !jsos_user_has_sysexit) u->quick = 0;
  if (root != (read_cr3() & PTE_ADDR)) write_cr3(root);
  uintptr_t tp = jsos_agent_thread_pointer();
  jsos_x86_fp_sanitize(u->fp);
  load_segments(u);
  jsos_user_enter(u);
  // (A call: sysenter, from its 64-bit code. Anything else saved them as it came, irq.c.)
  if (u->reason == JSOS_USER_CALL && !jsos_user_fp_failed) {
    u->cs = JSOS_USER_CS;
    u->ss = JSOS_USER_SS;
    jsos_x86_user_left(u);
  }
  loaded_gsbase = u->gsbase;
  jsos_set_thread_pointer(tp);
  uint64_t xcr0 = jsos_x86_xcr0;
  uint32_t lo = (uint32_t)xcr0, hi = (uint32_t)(xcr0 >> 32);
  if (jsos_user_fp_failed) {
    // What its area said couldn't be loaded (a #GP, which it hears of): its
    // registers are as a program's start, and nothing of it is in the CPU's.
    jsos_user_fp_failed = 0;
    memcpy(u->fp, jsos_x86_fp_initial, JSOS_X86_FP_MIN);
    u->reason = JSOS_USER_EXCEPTION;
    u->code = 13;
    u->error = 0;
  } else if (xcr0) {
    __asm__ volatile("xsave64 (%0)" ::"r"(u->fp), "a"(lo), "d"(hi) : "memory");
  } else {
    __asm__ volatile("fxsave64 (%0)" ::"r"(u->fp) : "memory");
    // (The header says what XSAVE's would: x87 and SSE state in it.)
    memset(u->fp + 512, 0, JSOS_X86_FP_MIN - 512);
    u->fp[512] = 3;
  }
  // The kernel's, from now on: every component in its initial configuration,
  // MXCSR as compiled code expects it.
  if (xcr0)
    __asm__ volatile("xrstor64 (%0)" ::"r"(jsos_x86_fp_initial), "a"(lo), "d"(hi) : "memory");
  else
    __asm__ volatile("fxrstor64 (%0)" ::"r"(jsos_x86_fp_initial) : "memory");
}
