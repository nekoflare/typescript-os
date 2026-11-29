// Raw hardware access for the kernel's TypeScript (hw.c).
#ifndef JSOS_HW_H
#define JSOS_HW_H

#include <stdint.h>
#include "../../runtime/src/value.h"

// Before anything maps physical memory: the direct map's offset (jsos_boot.hhdm).
void jsos_hw_init(uint64_t hhdm_offset);

// ToNumber as a physical address or length: an integer in [0, 2^52), or a trap.
uint64_t jsos_to_phys(jsval v);

#endif
