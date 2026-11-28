// The machine (machine.c) and input (input.c).
#ifndef JSOS_MACHINE_H
#define JSOS_MACHINE_H

#include <stdint.h>

// Calibrates the TSC and reads the RTC. Early: everything else may use time.
void jsos_machine_init(void);
// Milliseconds since jsos_machine_init.
double jsos_time_ms(void);
// Usable RAM in bytes (boot.c sets it from Limine's memory map).
extern uint64_t jsos_usable_memory;

// Sets up the PS/2 keyboard and mouse (and QEMU's vmmouse, if there is one).
// After jsos_fb_init: the pointer starts in the middle of the screen.
void jsos_input_init(void);

#endif
