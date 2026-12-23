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
// Bytes jsos_platform_alloc has left, and how many of them apps' agents
// don't get (boot.c): an eighth of them, so that an app that wants
// everything runs out (and ends: agent.c) before the system does.
uint64_t jsos_memory_free(void);
uint64_t jsos_memory_reserve(void);
// Whole pages below 4 GiB, zeroed, for devices with 32-bit addresses (0: there are none left). Never freed.
void *jsos_alloc_below_4g(size_t bytes);

#endif
