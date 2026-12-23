// What the bootloader told the kernel, whatever the boot protocol: Limine's
// (limine_boot.c: x86-64, and aarch64 or riscv64 from the ISO) or Linux's
// (the Image's entry: platform/aarch64/). The protocol's code fills
// jsos_boot before kmain runs; everything after reads only this.
#ifndef JSOS_BOOTINFO_H
#define JSOS_BOOTINFO_H

#include <stdint.h>

// Limine's memory map types, which the Linux route maps onto: the device
// tree's /memory is USABLE, its /reserved-memory, /memreserve/ and the
// initrd RESERVED, the device tree itself BOOTLOADER_RECLAIMABLE, the Image
// KERNEL (fdt_memmap.c). And one of its own: reserved-memory marked no-map,
// which must not be mapped at all (even cacheable mappings nobody uses can
// be speculated into, and on some SoCs that's a fatal bus error).
enum {
  JSOS_MEM_USABLE,
  JSOS_MEM_RESERVED,
  JSOS_MEM_ACPI_RECLAIMABLE,
  JSOS_MEM_ACPI_NVS,
  JSOS_MEM_BAD,
  JSOS_MEM_BOOTLOADER_RECLAIMABLE,
  JSOS_MEM_KERNEL,
  JSOS_MEM_FRAMEBUFFER,
  JSOS_MEM_RESERVED_NOMAP = 0x100,  // outside Limine's numbers
};

struct jsos_mem_range {
  uint64_t base, length;  // physical, page-aligned for USABLE
  uint32_t type;          // JSOS_MEM_*
};

#define JSOS_BOOT_MEMMAP_MAX 256

enum { JSOS_FIRMWARE_UNKNOWN, JSOS_FIRMWARE_BIOS, JSOS_FIRMWARE_UEFI };

struct jsos_boot_info {
  // The higher-half direct map: physical address p is at virtual p + hhdm,
  // for the memory map's USABLE, BOOTLOADER_RECLAIMABLE, KERNEL and
  // FRAMEBUFFER ranges at least (hw.c's mapPhys maps anything else).
  uint64_t hhdm;
  // Sorted by base, not overlapping. Ranges past JSOS_BOOT_MEMMAP_MAX are
  // dropped (memmap_dropped says how many).
  uint32_t memmap_count, memmap_dropped;
  struct jsos_mem_range memmap[JSOS_BOOT_MEMMAP_MAX];
  // Physical addresses, 0 when there is none.
  uint64_t rsdp;  // ACPI
  uint64_t dtb;   // the flattened device tree
  // When it was booted, as the firmware told the bootloader: seconds since
  // 1970, 0 if nobody says.
  int64_t time;
  // The command line (limine.conf's, or the device tree's /chosen bootargs):
  // words "name=value", where bootOption looks after QEMU's fw_cfg.
  char cmdline[1024];
  // Where the kernel is: linked at kernel_virt, loaded at kernel_phys.
  uint64_t kernel_phys, kernel_virt;
  // A linear framebuffer, mapped at phys + hhdm (phys 0: none).
  struct {
    uint64_t phys;
    uint32_t width, height, pitch, bpp;  // pitch in bytes
    uint8_t memory_rgb;                  // channels as below (Limine's RGB model)
    uint8_t red_size, red_shift, green_size, green_shift, blue_size, blue_shift;
    // The monitor's EDID as the firmware read it (VBE's, or UEFI's EDID
    // protocol), copied: edid_size bytes (0: none).
    uint32_t edid_size;
    uint8_t edid[1024];
  } fb;
  // What started the bootloader: JSOS_FIRMWARE_* (UNKNOWN when it doesn't say).
  uint8_t firmware;
  // The partition the kernel was read from, as root= would name it
  // (src/fs/disks.ts): "UUID=..." a GPT's, "MBRID=SSSSSSSS-NN" an MBR's; ""
  // when the bootloader doesn't say.
  char partition[48];
  // Something the protocol's code noticed but could carry on past (a
  // memory map it couldn't take whole, say), for kmain to report once it
  // can print; 0 if nothing.
  const char *warning;
};

extern struct jsos_boot_info jsos_boot;

// Keeps a command line (at most so many bytes; as much as fits).
void jsos_boot_set_cmdline(const char *s, uint64_t max);
// The value of the command line's word "name=...": its length, or -1 without one.
int jsos_boot_cmdline_value(const char *name, const char **value);

#endif
