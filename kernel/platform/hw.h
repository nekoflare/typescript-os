// Raw hardware access for the kernel's TypeScript (hw.c).
#ifndef JSOS_HW_H
#define JSOS_HW_H

#include <stdint.h>

// Before anything maps physical memory: Limine's direct-map offset.
void jsos_hw_init(uint64_t hhdm_offset);

#endif
