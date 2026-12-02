// Device registers, for the platform's C drivers of what a device tree
// describes (serial.c's UARTs, fw_cfg.c; aarch64's GIC): mapped by the
// architecture (jsos_arch_mmio), read and written by these accessors, one
// instruction each.
#ifndef JSOS_MMIO_H
#define JSOS_MMIO_H

#include <stdint.h>

// A device's registers, physical [pa, pa + len), mapped uncached at their
// direct-map address (platform/ARCH/hw.c): the pointer, or 0 if they can't
// be. Works from the first thing kmain does (the console's).
volatile void *jsos_arch_mmio(uint64_t pa, uint64_t len);

#if defined(__aarch64__)

// A plain volatile access may be split or merged by the compiler into forms
// (pre/post-indexed, pairs) that a hypervisor can't emulate when it traps
// device accesses; these are single ldr/str.
static inline uint8_t jsos_read8(volatile void *base, uint32_t off) {
  uint32_t v;
  __asm__ volatile("ldrb %w0, [%1]" : "=r"(v) : "r"((volatile uint8_t *)base + off) : "memory");
  return (uint8_t)v;
}
static inline void jsos_write8(volatile void *base, uint32_t off, uint8_t v) {
  __asm__ volatile("strb %w0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}
static inline void jsos_write16(volatile void *base, uint32_t off, uint16_t v) {
  __asm__ volatile("strh %w0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}
static inline uint32_t jsos_read32(volatile void *base, uint32_t off) {
  uint32_t v;
  __asm__ volatile("ldr %w0, [%1]" : "=r"(v) : "r"((volatile uint8_t *)base + off) : "memory");
  return v;
}
static inline void jsos_write32(volatile void *base, uint32_t off, uint32_t v) {
  __asm__ volatile("str %w0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}
static inline uint64_t jsos_read64(volatile void *base, uint32_t off) {
  uint64_t v;
  __asm__ volatile("ldr %0, [%1]" : "=r"(v) : "r"((volatile uint8_t *)base + off) : "memory");
  return v;
}
static inline void jsos_write64(volatile void *base, uint32_t off, uint64_t v) {
  __asm__ volatile("str %0, [%1]" ::"rZ"(v), "r"((volatile uint8_t *)base + off) : "memory");
}

#elif defined(__loongarch__)

// LoongArch's loads and stores have one form (base and offset, no
// write-back), so a volatile access is one instruction already.
#define JSOS_MMIO_ACCESSORS(bits)                                                        \
  static inline uint##bits##_t jsos_read##bits(volatile void *base, uint32_t off) {     \
    return *(volatile uint##bits##_t *)((volatile uint8_t *)base + off);                \
  }                                                                                      \
  static inline void jsos_write##bits(volatile void *base, uint32_t off, uint##bits##_t v) { \
    *(volatile uint##bits##_t *)((volatile uint8_t *)base + off) = v;                    \
  }
JSOS_MMIO_ACCESSORS(8)
JSOS_MMIO_ACCESSORS(16)
JSOS_MMIO_ACCESSORS(32)
JSOS_MMIO_ACCESSORS(64)
#undef JSOS_MMIO_ACCESSORS

#else
#error "mmio.h: device register accessors for this architecture"
#endif

#endif
