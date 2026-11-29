// aarch64's part of hw.c: mapPhys's pages through mmu.c's tables (RAM
// cached, device registers Device-nGnRE), the C drivers' MMIO, the
// interrupt controller's setup and the exit.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "aarch64.h"
#include "mmu.h"

// Page tables past the boot pool: the platform allocator's pages, zeroed
// and in the direct map.
static void *table_page(void) { return jsos_platform_alloc(4096, 4096); }

void jsos_arch_hw_init(void) {
  jsos_aarch64_table_alloc = table_page;
  jsos_aarch64_gic_init();
}

volatile void *jsos_aarch64_mmio(uint64_t pa, uint64_t len) {
  uint64_t b = pa & ~0xfffull, e = (pa + len + 0xfff) & ~0xfffull;
  if (!len || !jsos_boot.hhdm || e < b) return 0;
  if (jsos_aarch64_map(jsos_boot.hhdm + b, b, e - b, JSOS_MAP_DEVICE)) return 0;
  jsos_aarch64_flush_tlb();
  return (volatile void *)(jsos_boot.hhdm + pa);
}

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

// QEMU's virt has no isa-debug-exit: with -semihosting and the boot option
// opt/jsos/exit=semihosting, SYS_EXIT ends QEMU with `code` as its status
// (as isa-debug-exit would, (code << 1) | 1). Otherwise nothing: on real
// hardware the report stays on the screen, as on x86-64. (The HLT would be
// an undefined instruction without a debugger or emulator to take it,
// hence the opt-in.)
int jsos_aarch64_fw_cfg_flag(const char *name, const char *value);  // fw_cfg.c

void jsos_arch_exit(int code) {
  if (!jsos_aarch64_fw_cfg_flag("opt/jsos/exit", "semihosting")) return;
  uint64_t block[2] = {0x20026, (uint64_t)((code << 1) | 1)};  // ADP_Stopped_ApplicationExit, status
  register uint64_t op __asm__("x0") = 0x18, arg __asm__("x1") = (uint64_t)block;  // SYS_EXIT
  __asm__ volatile("hlt #0xf000" : "+r"(op) : "r"(arg) : "memory");
}
