// aarch64's part of hw.c: mapPhys's pages through mmu.c's tables (RAM
// cached, device registers Device-nGnRE), the timer, and the exit.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "mmu.h"

// Page tables past the boot pool: the platform allocator's pages, zeroed
// and in the direct map.
static void *table_page(void) { return jsos_platform_alloc(4096, 4096); }

void jsos_arch_hw_init(void) { jsos_aarch64_table_alloc = table_page; }

// Memory the device tree reserved with no-map must never be mapped
// cacheable (a speculative fill can be a fatal bus error on some SoCs):
// asked to, it's mapped as device memory instead.
static int no_map(uint64_t page) {
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (r->type == JSOS_MEM_RESERVED_NOMAP && page - r->base < r->length) return 1;
  }
  return 0;
}

void jsos_arch_map_page(uint64_t page, int uncached) {
  int mem = uncached || no_map(page) ? JSOS_MAP_DEVICE : JSOS_MAP_NORMAL;
  if (jsos_aarch64_map(jsos_boot.hhdm + page, page, 4096, mem)) jsos_trap("mapPhys: out of memory, or beyond the physical address size");
  jsos_aarch64_flush_tlb();
}

// The generic timer fires at a count (CNTV_CVAL_EL0): always.
int jsos_arch_deadline_timer(void) { return 1; }

// Nothing to tell: QEMU's virt has no isa-debug-exit (TODO.md: PSCI
// SYSTEM_OFF, semihosting).
void jsos_arch_exit(int code) { (void)code; }
