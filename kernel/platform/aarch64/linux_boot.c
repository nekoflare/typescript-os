// The aarch64 Linux boot protocol, once the MMU is on (entry.S: in the
// higher half, on kernel_stack, .bss zeroed): maps the device tree, builds
// the memory map from it (fdt_memmap.c) and maps RAM at JSOS_HHDM_BASE +
// its physical address, all of it but no-map reservations (a Qualcomm
// phone's splash framebuffer write-combining: qcom_fb.c). Fills jsos_boot.
#include <stdint.h>
#include "../bootinfo.h"
#include "../fdt.h"
#include "mmu.h"

void jsos_qcom_splash_fb(const struct jsos_fdt *t, uint64_t pa_limit);  // qcom_fb.c

#define SZ_2M 0x200000ull

static void warn(const char *w) {
  if (!jsos_boot.warning) jsos_boot.warning = w;
}

// Maps the 2 MiB block holding `pa` into the direct map: what the protocol
// promises about the device tree's (it may be mapped cacheable in blocks).
static int map_block(uint64_t pa) {
  uint64_t b = pa & ~(SZ_2M - 1);
  if (jsos_aarch64_map(JSOS_HHDM_BASE + b, b, SZ_2M, JSOS_MAP_NORMAL)) return -1;
  jsos_aarch64_flush_tlb();
  return 0;
}

void jsos_linux_boot(uint64_t dtb) {
  jsos_aarch64_mmu_on();
  uint64_t kernel_size, pa_limit = 1ull << jsos_aarch64_pa_bits();
  jsos_aarch64_kernel(&jsos_boot.kernel_phys, &jsos_boot.kernel_virt, &kernel_size);
  jsos_boot.hhdm = JSOS_HHDM_BASE;
  if (!dtb || (dtb & 7) || dtb >= pa_limit) {
    warn("no device tree (x0 at entry)");
    return;
  }
  if (map_block(dtb)) {
    warn("out of boot page tables: the direct map is incomplete");
    return;
  }
  const uint8_t *blob = (const uint8_t *)(JSOS_HHDM_BASE + dtb);
  uint32_t size = jsos_fdt_totalsize(blob);
  if (size > SZ_2M) {
    warn("the device tree is bigger than the protocol's 2 MiB");
    return;
  }
  if (size && (dtb & (SZ_2M - 1)) + size > SZ_2M && map_block(dtb + SZ_2M)) {
    warn("out of boot page tables: the direct map is incomplete");
    return;
  }
  struct jsos_fdt t;
  const char *err = jsos_fdt_init(&t, blob, SZ_2M);
  if (err) {
    warn(err);
    return;
  }
  jsos_boot.dtb = dtb;

  struct jsos_fdt_node chosen;
  if (jsos_fdt_path(&t, "/chosen", &chosen)) {  // the initrd, reserved in the memory map (and so mapped)
    uint64_t start = jsos_fdt_u64(&chosen, "linux,initrd-start", 0), end = jsos_fdt_u64(&chosen, "linux,initrd-end", 0);
    if (end > start) jsos_boot.initramfs_phys = start, jsos_boot.initramfs_size = end - start;
  }
  jsos_fdt_memory_map(&t, jsos_boot.kernel_phys, kernel_size, dtb);
  // Before RAM: a framebuffer in it must be mapped write-combining first.
  jsos_qcom_splash_fb(&t, pa_limit);
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (r->type == JSOS_MEM_RESERVED_NOMAP) continue;
    uint64_t b = r->base, e = r->base + r->length;
    if (e > pa_limit) {
      warn("RAM beyond the CPU's physical address size is left out");
      if (b >= pa_limit) continue;
      e = pa_limit;
    }
    if (jsos_aarch64_map(JSOS_HHDM_BASE + b, b, e - b, JSOS_MAP_NORMAL)) {
      jsos_boot.warning = "out of boot page tables: the direct map is incomplete";
      break;
    }
  }
  jsos_aarch64_flush_tlb();
}
