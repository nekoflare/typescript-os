// aarch64's part of user.c: the CPU's setup for programs (EL0), what's
// loaded for one and put back after, and the TLB.
//
// Programs' halves of the address space are TTBR0's, all with the same ASID:
// what's cached of one goes when another is loaded. The kernel is TTBR1's,
// and never reaches through a program's half (PAN sees to that, where there
// is one).
//
// Built with -mgeneral-regs-only, as what stops a program comes by way of it.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../agent.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "../user.h"
#include "aarch64.h"
#include "frame.h"

#define ASID (1ull << 48)
#define ADDR 0x0000fffffffff000ull

// SCTLR_EL1: what programs may do themselves (dc zva, reading CTR_EL0, cache
// maintenance by address, wfe) and what they may not (wfi, the interrupt
// masks); their stack pointer is aligned; exceptions set PAN.
#define SCTLR_SET (1ull << 14 | 1ull << 15 | 1ull << 26 | 1ull << 18 | 1ull << 4)
#define SCTLR_CLEAR (1ull << 16 | 1ull << 9 | 1ull << 24 | 1ull << 23)
// TCR_EL1's lower half, TTBR0's: 48 bits, 4 KiB pages, walks as TTBR1's; no
// A1 (the ASID is TTBR0's), no tags in addresses (TBI0), no flags the CPU
// sets by itself (HA, HD).
#define TCR_SET (16ull | 1ull << 8 | 1ull << 10 | 3ull << 12)
#define TCR_CLEAR (0xffffull | 1ull << 22 | 1ull << 37 | 3ull << 39)

static struct jsos_user *running;
static __attribute__((aligned(4096))) uint64_t no_tables[512];
static uint64_t no_root, loaded, pan;

static void load(uint64_t root) {
  loaded = root;
  __asm__ volatile(
      "msr ttbr0_el1, %0\n"
      "isb\n"
      "tlbi aside1is, %1\n"
      "dsb ish\n"
      "isb\n" ::"r"(root | ASID), "r"(ASID)
      : "memory");
}

uint32_t jsos_arch_user_init(void) {
  if (!jsos_boot.kernel_virt) return 0;
  uint64_t flags = jsos_irq_save(), v;
  no_root = (uint64_t)no_tables - jsos_boot.kernel_virt + jsos_boot.kernel_phys;
  __asm__ volatile("msr ttbr0_el1, %0; isb" ::"r"(no_root | ASID) : "memory");
  __asm__ volatile("mrs %0, tcr_el1" : "=r"(v));
  __asm__ volatile("msr tcr_el1, %0; isb" ::"r"((v & ~TCR_CLEAR) | TCR_SET) : "memory");
  // (Nothing the firmware or the bootloader had there is to be found.)
  __asm__ volatile("tlbi vmalle1is; dsb ish; isb" ::: "memory");
  __asm__ volatile("mrs %0, sctlr_el1" : "=r"(v));
  __asm__ volatile("msr sctlr_el1, %0; isb" ::"r"((v & ~SCTLR_CLEAR) | SCTLR_SET) : "memory");
  __asm__ volatile("mrs %0, id_aa64mmfr1_el1" : "=r"(v));
  pan = v >> 20 & 0xf ? 1ull << 22 : 0;
  // The virtual count can be read; no other timer, no performance counters.
  __asm__ volatile("msr cntkctl_el1, %0; isb" ::"r"(2ull) : "memory");
  loaded = no_root;
  jsos_irq_restore(flags);
  return (JSOS_USER_FP + JSOS_FP_STATE_BYTES + 63) & ~63u;
}

// (TTBR1's half is the kernel's.)
void jsos_arch_user_root(uint64_t *table) {
  for (int i = 0; i < 512; i++) table[i] = 0;
  __asm__ volatile("dsb ishst" ::: "memory");
}

void jsos_arch_user_forget(uint64_t root) {
  if (root == loaded) load(no_root);
}

void jsos_arch_user_flush(uint64_t address) {
  __asm__ volatile("dsb ishst; tlbi vaae1is, %0; dsb ish; isb" ::"r"(address >> 12) : "memory");
}
void jsos_arch_user_flush_all(void) { __asm__ volatile("dsb ishst; tlbi aside1is, %0; dsb ish; isb" ::"r"(ASID) : "memory"); }

// The data cache's lines go to where instruction fetches see them, and what
// the instruction cache has goes away.
void jsos_arch_user_code(uint64_t page) {
  uint64_t ctr;
  __asm__("mrs %0, ctr_el0" : "=r"(ctr));
  uint64_t line = 4ull << ((ctr >> 16) & 15);
  for (uint64_t p = page; p < page + 4096; p += line) __asm__ volatile("dc cvau, %0" ::"r"(p) : "memory");
  __asm__ volatile("dsb ish; ic ialluis; dsb ish; isb" ::: "memory");
}

void jsos_user_enter(struct jsos_user *u);  // user_entry.S
extern char jsos_user_return[];

void jsos_arch_user_run(struct jsos_user *u, uint64_t root) {
  __asm__ volatile("dsb ishst" ::: "memory");  // what was written in its tables
  if (root != loaded) load(root);
  uintptr_t tp = jsos_agent_thread_pointer();
  uint64_t limit;
  __asm__ volatile("mrs %0, tpidrro_el0" : "=r"(limit));
  running = u;
  // (Programs can read it, and it's the kernel's: what stops one puts it back.)
  __asm__ volatile("msr tpidrro_el0, xzr; isb" ::: "memory");
  jsos_user_enter(u);
  jsos_set_thread_pointer(tp);
  jsos_set_stack_limit(limit);
}

// Exception classes.
enum { EC_SVC64 = 0x15, EC_INSTRUCTION = 0x20, EC_DATA = 0x24 };

void jsos_aarch64_leave_user(jsos_frame *f, int interrupt) {
  struct jsos_user *u = running;
  for (int i = 0; i < 31; i++) u->regs[i] = f->x[i];
  uint64_t v;
  __asm__ volatile("mrs %0, sp_el0" : "=r"(v));
  u->regs[31] = v;
  u->regs[32] = f->elr;
  u->regs[33] = f->spsr;
  __asm__ volatile("mrs %0, tpidr_el0" : "=r"(v));
  u->tp = v;
  u->reason = JSOS_USER_INTERRUPT;
  if (!interrupt) {
    uint64_t esr, far;
    __asm__ volatile("mrs %0, esr_el1; mrs %1, far_el1" : "=r"(esr), "=r"(far));
    uint32_t ec = (uint32_t)(esr >> 26) & 0x3f, status = (uint32_t)esr & 0x3f;
    u->error = esr;
    u->address = far;
    u->code = ec;
    if (ec == EC_SVC64) {
      u->reason = JSOS_USER_CALL;
      u->regs[32] -= 4;
    } else if ((ec == EC_INSTRUCTION || ec == EC_DATA) && (status & 0x3c) >= 4 && (status & 0x3c) <= 0xc) {
      // Translation, access flag and permission faults. (Cache maintenance is said to write.)
      u->reason = JSOS_USER_FAULT;
      u->code = ec == EC_INSTRUCTION ? 4 : esr & 1u << 6 && !(esr & 1u << 8) ? 2 : 1;
    } else {
      u->reason = JSOS_USER_EXCEPTION;
    }
  }
  f->elr = (uint64_t)jsos_user_return;
  f->spsr = JSOS_SPSR_EL1H_MASKED | pan;
}
