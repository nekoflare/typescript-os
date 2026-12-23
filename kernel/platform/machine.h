// The machine (machine.c).
#ifndef JSOS_MACHINE_H
#define JSOS_MACHINE_H

#include <stddef.h>
#include <stdint.h>

// The tick counter's rate, the RTC. Early: everything else may use time.
void jsos_machine_init(void);
// Milliseconds since jsos_machine_init.
double jsos_time_ms(void);
// The tick count (cpu.h jsos_ticks) at `ms` milliseconds since boot (as jsos_time_ms counts).
uint64_t jsos_ticks_at(double ms);
// Ticks a second.
uint64_t jsos_ticks_hz(void);
// Usable RAM in bytes (boot.c sets it from the memory map).
extern uint64_t jsos_usable_memory;
// What of it is one piece, which all that's allocated comes from (boot.c).
extern uint64_t jsos_heap_memory;
// Bytes jsos_platform_alloc has left, and how many of them apps' agents
// don't get (boot.c): an eighth of them, so that an app that wants
// everything runs out (and ends: agent.c) before the system does.
uint64_t jsos_memory_free(void);
uint64_t jsos_memory_reserve(void);
// jsos_platform_alloc, but what's in it is whatever was there.
void *jsos_memory_take(size_t bytes, size_t align);
// Zeroed memory for a device that reaches only what's below `limit` (a physical
// address), whole pages, never given back; 0 when what's kept for that is out.
void *jsos_low_alloc(size_t bytes, uint64_t limit);

#endif
