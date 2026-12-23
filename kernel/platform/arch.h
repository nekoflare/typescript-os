// What the generic platform code (boot.c, hw.c, machine.c) asks of the
// architecture's (platform/ARCH/). cpu.h has the inline part.
#ifndef JSOS_ARCH_H
#define JSOS_ARCH_H

#include <stddef.h>
#include <stdint.h>

// First thing in kmain: CPU exceptions are reported from here on (the IDT;
// exception vectors).
void jsos_arch_init(void);

// The console: set up, then written with interrupts off (boot.c guards it).
void jsos_serial_init(void);
void jsos_serial_write(const char *s, size_t n);

// Asks an emulator to end with `code` (QEMU's isa-debug-exit); on real
// hardware nothing listens, and the caller halts.
void jsos_arch_exit(int code);

// hw.c: once the direct map's offset is known (jsos_boot.hhdm).
void jsos_arch_hw_init(void);
// How a page is mapped: RAM; device registers (uncached, in order); a
// framebuffer (uncached, but writes may be combined: WC).
enum { JSOS_PAGE_CACHED = 0, JSOS_PAGE_DEVICE = 1, JSOS_PAGE_WRITE_COMBINING = 2 };
// Maps the 4 KiB page at physical `page` at page + hhdm, as `kind`
// (JSOS_PAGE_*), unless something maps it already.
void jsos_arch_map_page(uint64_t page, int kind);
// The same, write-combined: whether it is now (else something maps it
// already, and another way; or the architecture can't tell).
#if defined(__x86_64__)
int jsos_arch_map_combined(uint64_t page);
#else
static inline int jsos_arch_map_combined(uint64_t page) { return (void)page, 0; }
#endif
// Maps the `bytes` of memory at physical `phys` for a stack: what's below it
// isn't mapped. Where, or 0 if it can't.
void *jsos_arch_map_stack(uint64_t phys, uint64_t bytes);
// Makes the page at `at`, the lowest of agent 0's stack, one nobody can
// touch, where that can be done.
void jsos_arch_guard_page(void *at);
// Room for libraries' thread-local variables below every agent's TLS block
// (runtime/src/library.h), of all libraries there are together: x86-64 has
// libraries (x86_64/library.c). It's addresses, which an agent has memory at
// only where the libraries are that it uses (jsos_arch_tls_room, false when
// there's none left). So the block isn't used where its memory is, but where
// it's mapped (jsos_arch_map_tls: 0 if it can't be), until the agent ends
// (jsos_arch_unmap_tls, which gives back the room's memory, not the block's).
#if defined(__x86_64__)
#define JSOS_LIBRARY_TLS ((size_t)32 << 20)
void *jsos_arch_map_tls(void *memory, size_t bytes);
void jsos_arch_unmap_tls(void *at);
int jsos_arch_tls_room(void *at, size_t bytes);
#else
static inline void *jsos_arch_map_tls(void *memory, size_t bytes) { return (void)bytes, memory; }
static inline void jsos_arch_unmap_tls(void *at) { (void)at; }
static inline int jsos_arch_tls_room(void *at, size_t bytes) { return (void)at, (void)bytes, 0; }
#endif
// Whether the scheduler's timer fires at a tick count (else irqWait spins
// for a deadline).
int jsos_arch_deadline_timer(void);

// machine.c: ticks of jsos_ticks a second; the wall clock at boot in
// milliseconds since 1970 (0 if there's no clock); the CPU's name.
uint64_t jsos_arch_ticks_hz(void);
double jsos_arch_rtc_ms(void);
void jsos_arch_cpu_name(char *buf, size_t size);
// Up to `n` words from the CPU's random number instruction (RDSEED/RDRAND,
// RNDR): how many it gave (0 without one).
size_t jsos_arch_entropy(uint64_t *words, size_t n);
// Whether QEMU was given the fw_cfg file `name` ("opt/jsos/..."), without
// allocating (machine.c asks before seeding the random generator).
int jsos_arch_boot_option_set(const char *name);

#endif
