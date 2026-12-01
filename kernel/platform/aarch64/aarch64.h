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

// A device's registers, physical [pa, pa + len), mapped as Device-nGnRE at
// their direct-map address (hw.c): the pointer, or 0 if it can't be mapped.
// Works from the first thing kmain does (the console's).
volatile void *jsos_aarch64_mmio(uint64_t pa, uint64_t len);

// MMIO accessors: a plain volatile access may be split or merged by the
// compiler into forms (pre/post-indexed, pairs) that a hypervisor can't
// emulate when it traps device accesses; these are single ldr/str.
static inline uint32_t jsos_read32(volatile void *base, uint32_t off) {
  uint32_t v;
  __asm__ volatile("ldr %w0, [%1]" : "=r"(v) : "r"((volatile uint8_t *)base + off) : "memory");
  return v;
}
static inline void jsos_write32(volatile void *base, uint32_t off, uint32_t v) {
  __asm__ volatile("str %w0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}
static inline uint8_t jsos_read8(volatile void *base, uint32_t off) {
  uint32_t v;
  __asm__ volatile("ldrb %w0, [%1]" : "=r"(v) : "r"((volatile uint8_t *)base + off) : "memory");
  return (uint8_t)v;
}
static inline void jsos_write8(volatile void *base, uint32_t off, uint8_t v) {
  __asm__ volatile("strb %w0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}
static inline uint64_t jsos_read64(volatile void *base, uint32_t off) {
  uint64_t v;
  __asm__ volatile("ldr %0, [%1]" : "=r"(v) : "r"((volatile uint8_t *)base + off) : "memory");
  return v;
}
static inline void jsos_write64(volatile void *base, uint32_t off, uint64_t v) {
  __asm__ volatile("str %0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}

#endif
