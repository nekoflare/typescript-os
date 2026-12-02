// What loongarch64's platform files (platform/loongarch64/) share: the
// control and status registers (CSRs) and IOCSRs they use, by number (the
// LoongArch Reference Manual's names), and the C entry points between them.
#ifndef JSOS_LOONGARCH64_H
#define JSOS_LOONGARCH64_H

// ---------------------------------------------------------------- CSRs

#define CSR_CRMD 0x0     // current mode: PLV, IE, DA, PG, DATF, DATM
#define CSR_PRMD 0x1     // before the exception: PPLV, PIE
#define CSR_EUEN 0x2     // FPE: FP instructions allowed (LSX, LASX: not used)
#define CSR_ECFG 0x4     // LIE: which of ESTAT.IS interrupt
#define CSR_ESTAT 0x5    // IS (pending interrupts), Ecode, EsubCode
#define CSR_ERA 0x6      // where the exception was
#define CSR_BADV 0x7     // the address that faulted
#define CSR_BADI 0x8     // the instruction that did
#define CSR_EENTRY 0xc   // exceptions' and interrupts' entry (virtual)
#define CSR_ASID 0x18
#define CSR_PGDL 0x19    // the lower half's top table (physical)
#define CSR_PGDH 0x1a    // the upper half's
#define CSR_PWCL 0x1c    // page walk: the table levels' bit positions
#define CSR_PWCH 0x1d
#define CSR_STLBPS 0x1e  // the page size of the set-associative TLB
#define CSR_CPUID 0x20
#define CSR_KS0 0x30     // scratch: the exception entry's (vectors.S)
#define CSR_KS1 0x31     // the stack limit (cpu.h's jsos_set_stack_limit)
#define CSR_KS2 0x32     // scratch: the entry's, out of stack
#define CSR_TCFG 0x41    // the timer: En, Periodic, InitVal
#define CSR_TVAL 0x42
#define CSR_TICLR 0x44   // writing 1 takes the timer's interrupt back
#define CSR_TLBRENTRY 0x88  // the TLB refill handler (physical)
#define CSR_TLBRSAVE 0x8b
#define CSR_TLBREHI 0x8e    // PS: the page size a refill fills in
#define CSR_MERRENTRY 0x93  // machine errors' entry (physical)
#define CSR_DMW0 0x180      // direct mapped windows
#define CSR_DMW1 0x181

#define CRMD_IE (1 << 2)
#define CRMD_DA (1 << 3)
#define CRMD_PG (1 << 4)
#define CRMD_DATF_CC (1 << 5)  // DA mode: fetches coherent cached
#define CRMD_DATM_CC (1 << 7)  // and loads and stores
#define PRMD_PIE (1 << 2)
#define EUEN_FPE 1

// ESTAT.IS and ECFG.LIE: software 0-1, hardware 0-7 (2-9), the PMU, the
// timer, IPIs.
#define INT_HWI(n) (1 << (2 + (n)))
#define INT_TI (1 << 11)

// ESTAT's Ecode.
#define ECODE_INT 0x0
#define ECODE_SYS 0xb

// ---------------------------------------------------------------- IOCSRs

#define IOCSR_FEATURES 0x8
#define IOCSR_FEATURE_EXTIOI (1 << 3)
#define IOCSR_VENDOR 0x10
#define IOCSR_CPUNAME 0x20
#define IOCSR_MISC_FUNC 0x420
#define IOCSR_MISC_EXTIOI_EN (1ull << 48)

#ifndef __ASSEMBLER__
#include <stdint.h>

// As asm volatile: clang's builtins for these are declared const, and a
// write whose old value goes unused could be dropped.
#define csr_read(csr)                                                         \
  ({                                                                          \
    uint64_t v_;                                                              \
    __asm__ volatile("csrrd %0, %1" : "=r"(v_) : "i"(csr) : "memory");        \
    v_;                                                                       \
  })
#define csr_write(csr, v)                                                     \
  do {                                                                        \
    uint64_t v_ = (uint64_t)(v);                                              \
    __asm__ volatile("csrwr %0, %1" : "+r"(v_) : "i"(csr) : "memory");        \
  } while (0)
static inline uint32_t iocsr_read32(uint64_t a) {
  uint32_t v;
  __asm__ volatile("iocsrrd.w %0, %1" : "=r"(v) : "r"(a) : "memory");
  return v;
}
static inline uint64_t iocsr_read64(uint64_t a) {
  uint64_t v;
  __asm__ volatile("iocsrrd.d %0, %1" : "=r"(v) : "r"(a) : "memory");
  return v;
}
static inline void iocsr_write32(uint64_t a, uint32_t v) { __asm__ volatile("iocsrwr.w %0, %1" ::"r"(v), "r"(a) : "memory"); }
static inline void iocsr_write64(uint64_t a, uint64_t v) { __asm__ volatile("iocsrwr.d %0, %1" ::"r"(v), "r"(a) : "memory"); }
static inline uint32_t cpucfg(uint32_t word) {
  uint32_t v;
  __asm__ volatile("cpucfg %0, %1" : "=r"(v) : "r"(word));
  return v;
}

// The extended I/O interrupt controller (eiointc.c), from an interrupt: takes
// what it has pending for this CPU, records it for TypeScript
// (jsos_irq_pending, by vector), and acknowledges it. A vector that's a
// level-triggered line (eiointcLine) is disabled as it's recorded, until its
// driver has dealt with the device (jsos_arch_irq_done).
void jsos_loongarch_eiointc_irq(void);
// Sets the controller up (all vectors to this CPU's HWI1, disabled), if the
// device tree has one: from jsos_arch_hw_init.
void jsos_loongarch_eiointc_init(void);
#endif

#endif
