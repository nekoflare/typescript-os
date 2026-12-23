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
#define LAPIC_EOI (0xB0 / 4)
#define LAPIC_TIMER_INITIAL (0x380 / 4)
#define LAPIC_TIMER_CURRENT (0x390 / 4)
#define LAPIC_TIMER_DIVIDE (0x3E0 / 4)
#define LAPIC_DIVIDE_BY_1 0xB
// What the LAPIC timer counts in a tick of the TSC, times 2^32 (0: not known yet).
extern uint64_t jsos_lapic_rate;
struct jsos_level_line {
  volatile uint32_t *ioapic;
  uint32_t reg;
};
extern struct jsos_level_line jsos_irq_level[256];

// Maps a library's page (library.c): code, or data, never both (hw.c).
void jsos_x86_map_library_page(uint64_t virt, uint64_t phys, int executable, int writable);

#endif
