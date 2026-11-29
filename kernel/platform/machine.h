// The machine (machine.c).
#ifndef JSOS_MACHINE_H
#define JSOS_MACHINE_H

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

#endif
