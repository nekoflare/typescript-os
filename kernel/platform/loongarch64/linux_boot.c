// The LoongArch Linux boot protocol (Linux's
// Documentation/arch/loongarch/booting.rst) as QEMU's -kernel follows it,
// once paging is on (entry.S: in the higher half, on kernel_stack, .bss
// zeroed, the low half still a window onto physical memory): $a0 says the
// protocol is EFI's, $a1 is the command line and $a2 an EFI system table
// (both physical), whose configuration tables have the device tree. Builds
// the memory map from the tree (fdt_memmap.c), maps RAM at JSOS_HHDM_BASE +
// its physical address, and closes the window. Fills jsos_boot.
#include <stdint.h>
#include <memory.h>
#include "../bootinfo.h"
#include "../fdt.h"
#include "loongarch64.h"
#include "mmu.h"

extern char __image_start[], __boot_end[];

static void warn(const char *w) {
  if (!jsos_boot.warning) jsos_boot.warning = w;
}

// EFI's configuration table GUID for a device tree, as it's laid out in
// memory (b1b621d5-f19c-41a5-830b-d9152c69aae0).
static const uint8_t DEVICE_TREE_GUID[16] = {0xd5, 0x21, 0xb6, 0xb1, 0x9c, 0xf1, 0xa5, 0x41,
                                             0x83, 0x0b, 0xd9, 0x15, 0x2c, 0x69, 0xaa, 0xe0};

// The device tree in an EFI system table (its physical address), or 0.
static uint64_t dtb_of(uint64_t systab) {
  if (!systab || (systab & 7)) return 0;
  const uint64_t *st = (const uint64_t *)systab;  // through the window
  if (st[0] != 0x5453595320494249ull) return 0;  // "IBI SYST"
  uint64_t count = st[13], tables = st[14];
  if (!tables || count > 64) return 0;
  for (uint64_t i = 0; i < count; i++) {
    const uint8_t *entry = (const uint8_t *)(tables + i * 24);
    if (!memcmp(entry, DEVICE_TREE_GUID, 16)) return *(const uint64_t *)(entry + 16);
  }
  return 0;
}

static void finish(void) {
  jsos_loongarch_flush_tlb();
  jsos_loongarch_mmu_offset(JSOS_HHDM_BASE);
  csr_write(CSR_DMW0, 0);
  jsos_loongarch_flush_tlb();
}

void jsos_linux_boot(uint64_t efi, uint64_t cmdline, uint64_t systab, uint64_t phys) {
  uint64_t kernel_size = (uint64_t)(__boot_end - __image_start);
  jsos_boot.kernel_phys = phys;
  jsos_boot.kernel_virt = (uint64_t)__image_start;
  jsos_boot.hhdm = JSOS_HHDM_BASE;
  if (cmdline) jsos_boot_set_cmdline((const char *)cmdline, 4096);
  uint64_t dtb = efi ? dtb_of(systab) : 0;
  if (!dtb || (dtb & 7)) {
    warn("no device tree (in the EFI system table at $a2)");
    // What the kernel is in, at least, so that its tables are reached.
    jsos_loongarch_map(JSOS_HHDM_BASE + phys, phys, (kernel_size + 0xfff) & ~0xfffull, JSOS_MAP_NORMAL);
    finish();
    return;
  }
  struct jsos_fdt t;
  const char *err = jsos_fdt_init(&t, (const void *)dtb, 0x200000);
  if (err) {
    warn(err);
    jsos_loongarch_map(JSOS_HHDM_BASE + phys, phys, (kernel_size + 0xfff) & ~0xfffull, JSOS_MAP_NORMAL);
    finish();
    return;
  }
  jsos_boot.dtb = dtb;
  struct jsos_fdt_node chosen;
  if (!cmdline && jsos_fdt_path(&t, "/chosen", &chosen)) {
    uint32_t len = 0;
    const uint8_t *args = jsos_fdt_prop(&chosen, "bootargs", &len);
    if (args) jsos_boot_set_cmdline((const char *)args, len);
  }
  jsos_fdt_memory_map(&t, phys, kernel_size, dtb);
  for (uint32_t i = 0; i < jsos_boot.memmap_count; i++) {
    const struct jsos_mem_range *r = &jsos_boot.memmap[i];
    if (r->type == JSOS_MEM_RESERVED_NOMAP) continue;
    uint64_t b = r->base & ~0xfffull, e = (r->base + r->length + 0xfff) & ~0xfffull;
    if (jsos_loongarch_map(JSOS_HHDM_BASE + b, b, e - b, JSOS_MAP_NORMAL)) {
      jsos_boot.warning = "out of boot page tables: the direct map is incomplete";
      break;
    }
  }
  finish();
}
