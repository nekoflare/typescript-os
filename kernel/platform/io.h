// x86 port I/O and a few instructions the platform layer uses. What
// includes it is x86-64's (boot.c, irq.c, hw.c) or has x86-64 parts
// (machine.c: the PIT, CMOS clock, QEMU's fw_cfg ports, the TSC, CPUID).
#ifndef JSOS_IO_H
#define JSOS_IO_H

#if !defined(__x86_64__)
#error "io.h is x86-64's: its users need another way to the hardware here"
#endif

#include <stdint.h>

static inline void outb(uint16_t port, uint8_t v) { __asm__ volatile("outb %0, %1" ::"a"(v), "Nd"(port)); }
static inline void outw(uint16_t port, uint16_t v) { __asm__ volatile("outw %0, %1" ::"a"(v), "Nd"(port)); }
static inline uint8_t inb(uint16_t port) {
  uint8_t v;
  __asm__ volatile("inb %1, %0" : "=a"(v) : "Nd"(port));
  return v;
}

static inline uint64_t rdtsc(void) {
  uint32_t lo, hi;
  __asm__ volatile("rdtsc" : "=a"(lo), "=d"(hi));
  return (uint64_t)hi << 32 | lo;
}

static inline void cpuid(uint32_t leaf, uint32_t sub, uint32_t r[4]) {
  __asm__ volatile("cpuid" : "=a"(r[0]), "=b"(r[1]), "=c"(r[2]), "=d"(r[3]) : "a"(leaf), "c"(sub));
}

static inline void cpu_relax(void) { __asm__ volatile("pause"); }

#endif
