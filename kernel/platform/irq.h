// Interrupts and CPU exceptions (irq.c).
#ifndef JSOS_IRQ_H
#define JSOS_IRQ_H

#include <stdint.h>

// Loads the IDT: CPU exceptions are reported and stop the machine.
void jsos_idt_init(void);

// A device interrupt arrived on `vector` (32-255): in interrupt context.
void jsos_irq(uint64_t vector);

// For reports: a line on COM1 (boot.c).
void jsos_serial_puts(const char *s);

#endif
