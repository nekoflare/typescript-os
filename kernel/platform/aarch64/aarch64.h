// What aarch64's platform files (platform/aarch64/) share.
#ifndef JSOS_AARCH64_H
#define JSOS_AARCH64_H

#include <stdint.h>

// The interrupt controller (gic.c), from an IRQ exception: acknowledges what
// is pending, records it for TypeScript (jsos_irq_pending, by INTID) unless
// it's the timer's PPI, signals the end of it, and says whether it was the
// timer. A device's interrupt is disabled as it's recorded (a level one
// would come straight back): its driver enables it again once it has dealt
// with the device (jsos_aarch64_irq_enable).
int jsos_aarch64_irq(void);
// Sets up the interrupt controller the device tree describes, and the
// timer's PPI: from jsos_arch_hw_init. Without one, the machine stops.
void jsos_aarch64_gic_init(void);
// A device's interrupt: edge- or level-triggered (SPIs only: PPIs' is
// fixed or the boot firmware's), routed to this CPU, then enabled.
void jsos_aarch64_irq_configure(uint32_t intid, int edge);
void jsos_aarch64_irq_enable(uint32_t intid);
void jsos_aarch64_irq_disable(uint32_t intid);

// A program (EL0) was stopped, by an interrupt or by what it did: what it was
// goes into its struct jsos_user, and the frame becomes one that goes on in
// the kernel, where jsos_user_enter returns (user.c).
struct jsos_frame;
void jsos_aarch64_leave_user(struct jsos_frame *f, int interrupt);

// Device registers (mmio.h): mapped as Device-nGnRE (hw.c).
#include "../mmio.h"

#endif
