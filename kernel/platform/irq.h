// Interrupts and CPU exceptions (irq.c).
#ifndef JSOS_IRQ_H
#define JSOS_IRQ_H

#include <stdint.h>

// Loads the IDT: CPU exceptions are reported and stop the machine.
void jsos_idt_init(void);

// A device interrupt arrived on `vector` (32-255): in interrupt context.
void jsos_irq(uint64_t vector);

// What the TypeScript side (through hw.c's intrinsics) shares with the
// interrupt entry: vectors that arrived and haven't been taken (a bit each),
// the local APIC's registers (for EOI; mapped by TypeScript), and for each
// vector of a level-triggered line its IOAPIC and redirection register (to
// mask it on arrival).
extern volatile uint64_t jsos_irq_pending[4];
extern volatile uint32_t *jsos_lapic;
struct jsos_level_line {
  volatile uint32_t *ioapic;
  uint32_t reg;
};
extern struct jsos_level_line jsos_irq_level[256];

static inline int jsos_irq_any_pending(void) {
  return (jsos_irq_pending[0] | jsos_irq_pending[1] | jsos_irq_pending[2] | jsos_irq_pending[3]) != 0;
}

// The sampling profiler (make perf): samples every `period` TSC ticks on
// the LAPIC timer; the dump prints the counts and stops it.
void jsos_profile_start(uint64_t period);
void jsos_profile_dump(void);
// Whether the profiler has the LAPIC timer (the scheduler leaves it alone).
int jsos_profiling(void);

// Agent 0's stack (boot.c), in .bss with no guard page: running past
// its end overwrites what lies below it (deep recursion with try blocks
// needs about 220 bytes a call in compiled code). Other agents' stacks are
// agent.c's. Stack walks (irq.c) stay inside the current agent's.
#include "stack.h"  // KERNEL_STACK_SIZE
extern uint8_t kernel_stack[KERNEL_STACK_SIZE];

// For reports: a line on COM1 (boot.c).
void jsos_serial_puts(const char *s);

#endif
