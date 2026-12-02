// loongarch64's part of hw.c: mapPhys's pages through mmu.c's tables (RAM
// coherent cached, device registers strongly-ordered uncached, framebuffers
// weakly-ordered uncached), the C drivers' MMIO, the interrupt controller's
// setup, and the exit.
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "../fdt.h"
#include "../fw_cfg.h"
#include "../irq.h"
#include "../mmio.h"
#include "loongarch64.h"
#include "mmu.h"

// Page tables past the boot pool: the platform allocator's pages, zeroed
// and in the direct map.
static void *table_page(void) { return jsos_platform_alloc(4096, 4096); }

void jsos_arch_hw_init(void) {
  jsos_loongarch_table_alloc = table_page;
  jsos_loongarch_eiointc_init();
  // The timer (agent.c's) and the EIOINTC's line; CRMD.IE turns them on.
  csr_write(CSR_ECFG, INT_TI | INT_HWI(1));
}

volatile void *jsos_arch_mmio(uint64_t pa, uint64_t len) {
  uint64_t b = pa & ~0xfffull, e = (pa + len + 0xfff) & ~0xfffull;
  if (!len || !jsos_boot.hhdm || e < b) return 0;
  if (jsos_loongarch_map(jsos_boot.hhdm + b, b, e - b, JSOS_MAP_DEVICE)) return 0;
  jsos_loongarch_flush_tlb();
  return (volatile void *)(jsos_boot.hhdm + pa);
}

// Memory the device tree reserved with no-map is never mapped cached:
// asked to, it's mapped as device memory instead.
static int no_map(uint64_t page) {
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (r->type == JSOS_MEM_RESERVED_NOMAP && page - r->base < r->length) return 1;
  }
  return 0;
}

void jsos_arch_map_page(uint64_t page, int kind) {
  int mat = kind == JSOS_PAGE_WRITE_COMBINING                ? JSOS_MAP_WC
            : kind == JSOS_PAGE_DEVICE || no_map(page) ? JSOS_MAP_DEVICE
                                                        : JSOS_MAP_NORMAL;
  if (jsos_loongarch_map(jsos_boot.hhdm + page, page, 4096, mat)) jsos_trap("mapPhys: out of memory for page tables");
  jsos_loongarch_flush_tlb();
}

// Agents' stacks, one above the other, a page apart.
#define STACK_BASE 0xfffff00000000000ull
static uint64_t next_stack = STACK_BASE;
void *jsos_arch_map_stack(uint64_t phys, uint64_t bytes) {
  uint64_t at = next_stack + 4096;
  if (jsos_loongarch_map(at, phys, bytes, JSOS_MAP_NORMAL)) return 0;
  next_stack = at + bytes;
  jsos_loongarch_flush_tlb();
  return (void *)at;
}

void jsos_arch_guard_page(void *at) {
  uint64_t flags = jsos_irq_save();
  if (jsos_loongarch_unmap_page((uint64_t)at)) jsos_serial_puts("no guard page for agent 0's stack\n");
  jsos_irq_restore(flags);
}

// The timer counts down to its interrupt from a value it's given (agent.c
// gives it the distance to a tick count): always.
int jsos_arch_deadline_timer(void) { return 1; }

// QEMU's virt has no isa-debug-exit: with the boot option
// opt/jsos/exit=poweroff the machine is powered off as the device tree's
// syscon-poweroff says (a write to the ACPI GED's sleep control: QEMU exits
// with status 0, whatever `code` was). Otherwise nothing: on real hardware
// the report stays on the screen, as on x86-64.
void jsos_arch_exit(int code) {
  (void)code;
  if (!jsos_fw_cfg_flag("opt/jsos/exit", "poweroff")) return;
  struct jsos_fdt t;
  struct jsos_fdt_node off, regmap;
  uint64_t pa, size;
  if (!jsos_fdt_boot_tree(&t) || !jsos_fdt_find_compatible(&t, "syscon-poweroff", &off) ||
      !jsos_fdt_phandle(&t, jsos_fdt_u32(&off, "regmap", 0), &regmap) || !jsos_fdt_reg_phys(&regmap, 0, &pa, &size))
    return;
  uint32_t offset = jsos_fdt_u32(&off, "offset", 0), value = jsos_fdt_u32(&off, "value", 0);
  volatile void *r = jsos_arch_mmio(pa, size ? size : 0x1000);
  if (!r) return;
  if (jsos_fdt_u32(&regmap, "reg-io-width", 4) == 1) jsos_write8(r, offset, (uint8_t)value);
  else jsos_write32(r, offset, value);
}
