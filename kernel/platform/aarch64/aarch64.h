// What aarch64's platform files (platform/aarch64/) share.
#ifndef JSOS_AARCH64_H
#define JSOS_AARCH64_H

#include <stdint.h>

// The interrupt controller (gic.c), from an IRQ exception: acknowledges what
// is pending, records it for TypeScript (jsos_irq_pending) unless it's the
// timer's PPI, signals the end of it, and says whether it was the timer.
int jsos_aarch64_irq(void);

#endif
