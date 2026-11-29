// aarch64's Limine route (entry.S's _start, from Limine's ISO): Limine's
// boot info (limine_boot.c), then mmu.c takes over Limine's page tables, so
// jsos_aarch64_map (device registers, mapPhys) maps into them.
//
// The direct map moves: Limine's is wherever it chose (0xffff000000000000
// on QEMU's virt), but the runtime keeps a cell's address in 48 bits and
// sign-extends it back (runtime/src/value.h), so the heap has to be where
// bit 47 is set. So the memory Limine mapped is mapped again at
// JSOS_HHDM_BASE, as on the Linux route (the framebuffer write-combining),
// and that's jsos_boot.hhdm. Limine's own stays, unused.
#include <stdint.h>
#include "../bootinfo.h"
#include "../limine.h"
#include "mmu.h"

const char *jsos_limine_boot_info(void);  // limine_boot.c

// What Limine maps in its direct map (base revision 4 and up), and so what
// its tables and responses are in.
static int mapped(uint32_t type) {
  return type == LIMINE_MEMMAP_USABLE || type == LIMINE_MEMMAP_ACPI_RECLAIMABLE || type == LIMINE_MEMMAP_ACPI_NVS ||
         type == LIMINE_MEMMAP_BOOTLOADER_RECLAIMABLE || type == LIMINE_MEMMAP_EXECUTABLE_AND_MODULES ||
         type == LIMINE_MEMMAP_FRAMEBUFFER || type == LIMINE_MEMMAP_RESERVED_MAPPED;
}

const char *jsos_aarch64_limine_boot(void) {
  const char *err = jsos_limine_boot_info();
  if (err) return err;
  if (!jsos_boot.kernel_virt) return "Limine gave no executable address";
  jsos_aarch64_adopt(jsos_boot.hhdm, jsos_boot.kernel_phys, jsos_boot.kernel_virt);
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (!mapped(r->type)) continue;
    uint64_t b = r->base & ~0xfffull, e = (r->base + r->length + 0xfff) & ~0xfffull;
    int mem = r->type == LIMINE_MEMMAP_FRAMEBUFFER ? JSOS_MAP_NONCACHED : JSOS_MAP_NORMAL;
    if (jsos_aarch64_map(JSOS_HHDM_BASE + b, b, e - b, mem))
      return "out of boot page tables, or memory beyond the physical address size: no direct map";
  }
  jsos_aarch64_flush_tlb();
  jsos_aarch64_set_hhdm(JSOS_HHDM_BASE);
  jsos_boot.hhdm = JSOS_HHDM_BASE;
  return 0;
}
