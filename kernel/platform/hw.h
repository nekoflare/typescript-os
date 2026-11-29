// Raw hardware access for the kernel's TypeScript (hw.c).
#ifndef JSOS_HW_H
#define JSOS_HW_H

#include <stdint.h>

// Before anything maps physical memory: the direct map's offset (jsos_boot.hhdm).
void jsos_hw_init(uint64_t hhdm_offset);

#endif
