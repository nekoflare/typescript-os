// The Limine boot protocol (any architecture: x86-64's ISO, and aarch64's
// and riscv64's from UEFI): its requests, and its responses copied into
// jsos_boot (bootinfo.h), which is all the rest of the kernel reads.
#include <stddef.h>
#include <stdint.h>
#include <limine.h>
#include <memory.h>
#include "bootinfo.h"

#define REQUEST __attribute__((used, section(".limine_requests"))) static volatile

__attribute__((used, section(".limine_requests_start"))) static volatile uint64_t
    requests_start[] = LIMINE_REQUESTS_START_MARKER;
__attribute__((used, section(".limine_requests_end"))) static volatile uint64_t
    requests_end[] = LIMINE_REQUESTS_END_MARKER;

REQUEST uint64_t base_revision[] = LIMINE_BASE_REVISION(6);
REQUEST struct limine_hhdm_request hhdm_request = {.id = LIMINE_HHDM_REQUEST_ID};
REQUEST struct limine_memmap_request memmap_request = {.id = LIMINE_MEMMAP_REQUEST_ID};
REQUEST struct limine_executable_address_request kernel_request = {.id = LIMINE_EXECUTABLE_ADDRESS_REQUEST_ID};
REQUEST struct limine_executable_file_request file_request = {.id = LIMINE_EXECUTABLE_FILE_REQUEST_ID};
REQUEST struct limine_framebuffer_request framebuffer_request = {.id = LIMINE_FRAMEBUFFER_REQUEST_ID};
REQUEST struct limine_rsdp_request rsdp_request = {.id = LIMINE_RSDP_REQUEST_ID};
REQUEST struct limine_executable_cmdline_request cmdline_request = {.id = LIMINE_EXECUTABLE_CMDLINE_REQUEST_ID};
REQUEST struct limine_dtb_request dtb_request = {.id = LIMINE_DTB_REQUEST_ID};
REQUEST struct limine_date_at_boot_request date_request = {.id = LIMINE_DATE_AT_BOOT_REQUEST_ID};
REQUEST struct limine_firmware_type_request firmware_request = {.id = LIMINE_FIRMWARE_TYPE_REQUEST_ID};

// Limine's types are bootinfo.h's (the same order).
_Static_assert(JSOS_MEM_FRAMEBUFFER == LIMINE_MEMMAP_FRAMEBUFFER, "memory map types");

// Older base revisions gave the RSDP and DTB as direct-map addresses.
static uint64_t physical(uint64_t a) { return a >= jsos_boot.hhdm ? a - jsos_boot.hhdm : a; }

// The `digits` lowest hexadecimal ones of v, at `at`: what comes after them.
static char *hex(char *at, uint32_t v, int digits) {
  for (int i = digits - 1; i >= 0; i--) *at++ = "0123456789ABCDEF"[v >> (4 * i) & 15];
  return at;
}

// jsos_boot.partition, from what Limine says of the kernel's file.
static void boot_partition(const struct limine_file *f) {
  char *at = jsos_boot.partition;
  const struct limine_uuid *u = &f->gpt_part_uuid;
  uint8_t any = 0;
  for (size_t i = 0; i < sizeof *u; i++) any |= ((const uint8_t *)u)[i];
  if (any) {
    memcpy(at, "UUID=", 5);
    at = hex(at + 5, u->a, 8), *at++ = '-';
    at = hex(at, u->b, 4), *at++ = '-';
    at = hex(at, u->c, 4), *at++ = '-';
    for (int i = 0; i < 8; i++) {
      if (i == 2) *at++ = '-';
      at = hex(at, u->d[i], 2);
    }
  } else if (f->mbr_disk_id && f->partition_index >= 1 && f->partition_index <= 99) {
    memcpy(at, "MBRID=", 6);
    at = hex(at + 6, f->mbr_disk_id, 8), *at++ = '-';
    *at++ = (char)('0' + f->partition_index / 10);
    *at++ = (char)('0' + f->partition_index % 10);
  }
  *at = 0;
}

const char *jsos_limine_boot_info(void) {
  if (!LIMINE_BASE_REVISION_SUPPORTED(base_revision)) return "Limine base revision 6 not supported";
  if (!hhdm_request.response || !memmap_request.response) return "Limine gave no memory map";
  jsos_boot.hhdm = hhdm_request.response->offset;
  struct limine_memmap_response *mm = memmap_request.response;
  for (uint64_t i = 0; i < mm->entry_count; i++) {
    if (jsos_boot.memmap_count == JSOS_BOOT_MEMMAP_MAX) {
      jsos_boot.memmap_dropped++;
      jsos_boot.warning = "Limine's memory map has more entries than fit (JSOS_BOOT_MEMMAP_MAX)";
      continue;
    }
    struct limine_memmap_entry *e = mm->entries[i];
    jsos_boot.memmap[jsos_boot.memmap_count++] =
        (struct jsos_mem_range){.base = e->base, .length = e->length, .type = (uint32_t)e->type};
  }
  if (kernel_request.response) {
    jsos_boot.kernel_phys = kernel_request.response->physical_base;
    jsos_boot.kernel_virt = kernel_request.response->virtual_base;
  }
  if (rsdp_request.response && rsdp_request.response->address)
    jsos_boot.rsdp = physical((uint64_t)rsdp_request.response->address);
  if (dtb_request.response && dtb_request.response->dtb_ptr)
    jsos_boot.dtb = physical((uint64_t)dtb_request.response->dtb_ptr);
  if (date_request.response && date_request.response->timestamp > 0) jsos_boot.time = date_request.response->timestamp;
  if (firmware_request.response) {
    uint64_t f = firmware_request.response->firmware_type;
    jsos_boot.firmware = f == LIMINE_FIRMWARE_TYPE_X86BIOS ? JSOS_FIRMWARE_BIOS
                         : f == LIMINE_FIRMWARE_TYPE_EFI32 || f == LIMINE_FIRMWARE_TYPE_EFI64 ? JSOS_FIRMWARE_UEFI
                                                                                              : JSOS_FIRMWARE_UNKNOWN;
  }
  if (file_request.response && file_request.response->executable_file) boot_partition(file_request.response->executable_file);
  if (cmdline_request.response && cmdline_request.response->cmdline)
    jsos_boot_set_cmdline(cmdline_request.response->cmdline, sizeof jsos_boot.cmdline);
  struct limine_framebuffer_response *fr = framebuffer_request.response;
  if (fr && fr->framebuffer_count) {
    struct limine_framebuffer *f = fr->framebuffers[0];
    jsos_boot.fb.phys = (uint64_t)f->address - jsos_boot.hhdm;
    jsos_boot.fb.width = (uint32_t)f->width;
    jsos_boot.fb.height = (uint32_t)f->height;
    jsos_boot.fb.pitch = (uint32_t)f->pitch;
    jsos_boot.fb.bpp = f->bpp;
    jsos_boot.fb.memory_rgb = f->memory_model == LIMINE_FRAMEBUFFER_RGB;
    jsos_boot.fb.red_size = f->red_mask_size, jsos_boot.fb.red_shift = f->red_mask_shift;
    jsos_boot.fb.green_size = f->green_mask_size, jsos_boot.fb.green_shift = f->green_mask_shift;
    jsos_boot.fb.blue_size = f->blue_mask_size, jsos_boot.fb.blue_shift = f->blue_mask_shift;
    // (Limine's copy is in memory that's reclaimed.)
    if (f->edid && f->edid_size) {
      uint64_t n = f->edid_size < sizeof jsos_boot.fb.edid ? f->edid_size : sizeof jsos_boot.fb.edid;
      memcpy(jsos_boot.fb.edid, (const void *)f->edid, n);
      jsos_boot.fb.edid_size = (uint32_t)n;
    }
  }
  return 0;
}
