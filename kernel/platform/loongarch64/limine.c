// loongarch64's Limine route (entry.S's _start, from the disk image by
// UEFI): Limine's boot info (limine_boot.c), then tables of the kernel's own
// (mmu.c) take Limine's place: the kernel where it's linked, the memory
// Limine mapped at JSOS_HHDM_BASE (the framebuffer weakly-ordered
// uncached), and its refill handler. As on aarch64 the direct map moves
// there whatever Limine chose: the runtime keeps a cell's address in 48
// bits and sign-extends it back (runtime/src/value.h). Limine's window onto
// physical memory (DMW0) closes, so the lower half has nothing.
#include <stdint.h>
#include "../bootinfo.h"
#include "../limine.h"
#include "loongarch64.h"
#include "mmu.h"

const char *jsos_limine_boot_info(void);  // limine_boot.c

extern char __boot_tables[], __boot_tables_end[];

// What Limine maps in its direct map (base revision 4 and up), and so what
// its tables and responses are in.
static int mapped(uint32_t type) {
  return type == LIMINE_MEMMAP_USABLE || type == LIMINE_MEMMAP_ACPI_RECLAIMABLE || type == LIMINE_MEMMAP_ACPI_NVS ||
         type == LIMINE_MEMMAP_BOOTLOADER_RECLAIMABLE || type == LIMINE_MEMMAP_EXECUTABLE_AND_MODULES ||
         type == LIMINE_MEMMAP_FRAMEBUFFER || type == LIMINE_MEMMAP_RESERVED_MAPPED;
}

const char *jsos_loongarch_limine_boot(void) {
  const char *err = jsos_limine_boot_info();
  if (err) return err;
  if (!jsos_boot.kernel_virt) return "Limine gave no executable address";
  uint64_t to_phys = jsos_boot.kernel_phys - jsos_boot.kernel_virt;
  // The boot pool is in the kernel, which Limine's direct map has.
  jsos_loongarch_mmu_init((uint64_t)__boot_tables + to_phys, (uint64_t)__boot_tables_end + to_phys, jsos_boot.hhdm);
  if (jsos_loongarch_map_kernel(jsos_boot.kernel_phys, jsos_boot.kernel_virt)) return "out of boot page tables";
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (!mapped(r->type)) continue;
    uint64_t b = r->base & ~0xfffull, e = (r->base + r->length + 0xfff) & ~0xfffull;
    int mat = r->type == LIMINE_MEMMAP_FRAMEBUFFER ? JSOS_MAP_WC : JSOS_MAP_NORMAL;
    if (jsos_loongarch_map(JSOS_HHDM_BASE + b, b, e - b, mat)) return "out of boot page tables: no direct map";
  }
  jsos_loongarch_mmu_install(jsos_boot.kernel_phys);
  csr_write(CSR_DMW0, 0);
  csr_write(CSR_DMW1, 0);
  jsos_loongarch_flush_tlb();
  jsos_loongarch_mmu_offset(JSOS_HHDM_BASE);
  jsos_boot.hhdm = JSOS_HHDM_BASE;
  return 0;
}
