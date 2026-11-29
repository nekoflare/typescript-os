// What x86-64's platform files (platform/x86_64/) share.
#ifndef JSOS_X86_H
#define JSOS_X86_H

#include <stdint.h>

// A device interrupt arrived on `vector` (32-255): in interrupt context (irq.c).
void jsos_irq(uint64_t vector);

// What hw.c's intrinsics tell the interrupt entry (irq.c): the local APIC's
// registers (for EOI; mapped by TypeScript), and for each vector of a
// level-triggered line its IOAPIC and redirection register (to mask it on
// arrival).
extern volatile uint32_t *jsos_lapic;
struct jsos_level_line {
  volatile uint32_t *ioapic;
  uint32_t reg;
};
extern struct jsos_level_line jsos_irq_level[256];

#endif
