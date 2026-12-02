// Interrupts and CPU exceptions: what the architecture's entry
// (platform/ARCH/: x86_64/irq.c, aarch64/exceptions.c) shares with the
// rest.
#ifndef JSOS_IRQ_H
#define JSOS_IRQ_H

#include <stdint.h>

// What the TypeScript side (through hw.c's intrinsics) shares with the
// interrupt entry: vectors that arrived and haven't been taken (a bit
// each). x86-64's are 0-255; aarch64's the GIC's INTIDs, 0-1019 (SPIs on
// Qualcomm SoCs go past 600), and agent.h's JSOS_TIMER_VECTOR.
#define JSOS_IRQ_WORDS 16
extern volatile uint64_t jsos_irq_pending[JSOS_IRQ_WORDS];

#define JSOS_IRQ_VECTORS (64 * JSOS_IRQ_WORDS)

// Which agent each vector's interrupts are for: the one whose driver has
// it (src/hw/irq/irq.ts says, irqOwner), agent 0 otherwise. irqTake gives an
// agent only its own; an interrupt wakes only its agent.
extern volatile int32_t jsos_irq_owner[JSOS_IRQ_VECTORS];

// Whether a vector of agent `id`'s has arrived and not been taken.
static inline int jsos_irq_pending_for(int id) {
  for (int w = 0; w < JSOS_IRQ_WORDS; w++) {
    uint64_t bits = jsos_irq_pending[w];
    while (bits) {
      int b = __builtin_ctzll(bits);
      if (jsos_irq_owner[w * 64 + b] == id) return 1;
      bits &= bits - 1;
    }
  }
  return 0;
}

// The architecture's (x86_64/hw.c, aarch64/gic.c): vector's handlers have
// run, so a line the entry held off (an IOAPIC's level-triggered pin, a
// GIC interrupt) may interrupt again.
void jsos_arch_irq_done(uint32_t vector);

// The sampling profiler (make perf): samples every `period` ticks on the
// timer; the dump prints the counts and stops it (x86-64 only, yet).
void jsos_profile_start(uint64_t period);
void jsos_profile_dump(void);
// Whether the profiler has the timer (the scheduler leaves it alone).
int jsos_profiling(void);

// Agent 0's stack (boot.c), in .bss with no guard page: running past
// its end overwrites what lies below it (deep recursion with try blocks
// needs about 220 bytes a call in compiled code). Other agents' stacks are
// agent.c's. Stack walks (irq.c) stay inside the current agent's.
#include "stack.h"  // KERNEL_STACK_SIZE
extern uint8_t kernel_stack[KERNEL_STACK_SIZE];

// For reports: a line on the console (boot.c).
void jsos_serial_puts(const char *s);

#endif
