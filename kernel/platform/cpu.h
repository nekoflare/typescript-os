// The CPU, inline: the few instructions the generic platform code needs,
// for each architecture.
#ifndef JSOS_CPU_H
#define JSOS_CPU_H

#include <stdint.h>

#if defined(__x86_64__)

// Shared C state (the platform allocator, malloc, serial) is guarded by
// turning interrupts off: on one CPU nothing else then runs.
static inline uint64_t jsos_irq_save(void) {
  uint64_t flags;
  __asm__ volatile("pushfq; pop %0; cli" : "=r"(flags)::"memory");
  return flags;
}
static inline void jsos_irq_restore(uint64_t flags) {
  if (flags & 0x200) __asm__ volatile("sti" ::: "memory");
}
static inline void jsos_irq_enable(void) { __asm__ volatile("sti" ::: "memory"); }
static inline void jsos_irq_disable(void) { __asm__ volatile("cli" ::: "memory"); }

// The tick counter time and the scheduler's timer count in (the TSC).
static inline uint64_t jsos_ticks(void) {
  uint32_t lo, hi;
  __asm__ volatile("rdtsc" : "=a"(lo), "=d"(hi));
  return (uint64_t)hi << 32 | lo;
}

static inline void jsos_cpu_relax(void) { __asm__ volatile("pause"); }

// The thread pointer compiled code reaches TLS through (the FS base).
static inline void jsos_set_thread_pointer(uintptr_t tp) {
  __asm__ volatile("wrmsr" ::"c"(0xC0000100), "a"((uint32_t)tp), "d"((uint32_t)(tp >> 32)) : "memory");
}

// Every memory access before it (DMA memory, device registers) before every one after.
static inline void jsos_memory_barrier(void) { __asm__ volatile("mfence" ::: "memory"); }

// (A stack's end is a page that isn't mapped, and a double fault's has its own: irq.c.)
static inline void jsos_set_stack_limit(uint64_t limit) { (void)limit; }

_Noreturn static inline void jsos_halt(void) {
  for (;;) __asm__ volatile("cli; hlt");
}

#elif defined(__aarch64__)

// DAIF's I and F: interrupts and fast interrupts masked.
static inline uint64_t jsos_irq_save(void) {
  uint64_t flags;
  __asm__ volatile("mrs %0, daif; msr daifset, #3" : "=r"(flags)::"memory");
  return flags;
}
static inline void jsos_irq_restore(uint64_t flags) { __asm__ volatile("msr daif, %0" ::"r"(flags) : "memory"); }
static inline void jsos_irq_enable(void) { __asm__ volatile("msr daifclr, #3" ::: "memory"); }
static inline void jsos_irq_disable(void) { __asm__ volatile("msr daifset, #3" ::: "memory"); }

// The generic timer's virtual count (what CNTV_CVAL_EL0 compares with; at
// EL1 under a hypervisor the physical one may not be ours). The isb keeps
// it from being read early, ahead of what comes before it.
static inline uint64_t jsos_ticks(void) {
  uint64_t v;
  __asm__ volatile("isb; mrs %0, cntvct_el0" : "=r"(v)::"memory");
  return v;
}

static inline void jsos_cpu_relax(void) { __asm__ volatile("yield"); }

// TPIDR_EL0: what clang's TLS code reads (a program has its own meanwhile: aarch64/user.c).
static inline void jsos_set_thread_pointer(uintptr_t tp) { __asm__ volatile("msr tpidr_el0, %0" ::"r"(tp) : "memory"); }

// TPIDRRO_EL0: how far down the stack in use goes (vectors.S; 0: wherever).
static inline void jsos_set_stack_limit(uint64_t limit) { __asm__ volatile("msr tpidrro_el0, %0; isb" ::"r"(limit) : "memory"); }

static inline void jsos_memory_barrier(void) { __asm__ volatile("dsb sy" ::: "memory"); }

_Noreturn static inline void jsos_halt(void) {
  for (;;) __asm__ volatile("msr daifset, #0xf; wfi");
}

#elif defined(__loongarch__)

// CRMD.IE: interrupts on. CSRXCHG sets the bits of the mask to the value's,
// and gives the old CSR.
static inline uint64_t jsos_loongarch_crmd_ie(uint64_t ie) {
  __asm__ volatile("csrxchg %0, %1, 0x0" : "+r"(ie) : "r"(4ull) : "memory");
  return ie & 4;
}
static inline uint64_t jsos_irq_save(void) { return jsos_loongarch_crmd_ie(0); }
static inline void jsos_irq_restore(uint64_t flags) { jsos_loongarch_crmd_ie(flags); }
static inline void jsos_irq_enable(void) { jsos_loongarch_crmd_ie(4); }
static inline void jsos_irq_disable(void) { jsos_loongarch_crmd_ie(0); }

// The stable counter (what the timer counts down at the rate of: agent.c).
static inline uint64_t jsos_ticks(void) {
  uint64_t v;
  __asm__ volatile("rdtime.d %0, $zero" : "=r"(v)::"memory");
  return v;
}

static inline void jsos_cpu_relax(void) { __asm__ volatile("nop"); }

// $tp: what clang's TLS code reads (exception frames keep each agent's).
static inline void jsos_set_thread_pointer(uintptr_t tp) { __asm__ volatile("move $tp, %0" ::"r"(tp) : "memory"); }

// KS1, a scratch CSR: how far down the stack in use goes (vectors.S; 0: wherever).
static inline void jsos_set_stack_limit(uint64_t limit) { __asm__ volatile("csrwr %0, 0x31" : "+r"(limit)::"memory"); }

static inline void jsos_memory_barrier(void) { __asm__ volatile("dbar 0" ::: "memory"); }

_Noreturn static inline void jsos_halt(void) {
  for (;;) {
    jsos_irq_disable();
    __asm__ volatile("idle 0" ::: "memory");
  }
}

#else
#error "cpu.h: interrupts off/on, a tick counter, relax, the thread pointer, a barrier and halt for this architecture"
#endif

#endif
