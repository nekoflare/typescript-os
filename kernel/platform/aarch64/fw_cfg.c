// QEMU's firmware configuration device, memory-mapped on virt (the device
// tree's qemu,fw-cfg-mmio): named blobs the VM was started with (-fw_cfg
// name=opt/jsos/NAME,string=VALUE), for bootOption and the test exit.
// Absent on real hardware. The data register is read a byte at a time; the
// selector is a big-endian 16-bit register.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/jsstring.h"
#include "../../../runtime/src/object.h"
#include "../../../runtime/src/value.h"
#include "../bootinfo.h"
#include "../fdt.h"
#include "aarch64.h"

#define DATA 0x0
#define SELECTOR 0x8
#define SIGNATURE 0x0000
#define FILE_DIR 0x0019

static volatile void *regs;
static int probed;

static volatile void *device(void) {
  if (probed) return regs;
  probed = 1;
  struct jsos_fdt t;
  struct jsos_fdt_node n;
  uint64_t pa, size;
  if (!jsos_fdt_boot_tree(&t) || !jsos_fdt_find_compatible(&t, "qemu,fw-cfg-mmio", &n) || !jsos_fdt_reg_phys(&n, 0, &pa, &size))
    return 0;
  volatile void *r = jsos_aarch64_mmio(pa, size ? size : 0x18);
  if (!r) return 0;
  regs = r;
  static const char sig[4] = {'Q', 'E', 'M', 'U'};
  __asm__ volatile("strh %w0, [%1]" ::"r"((uint32_t)__builtin_bswap16(SIGNATURE)), "r"((volatile uint8_t *)r + SELECTOR) : "memory");
  for (int i = 0; i < 4; i++)
    if (jsos_read8(r, DATA) != sig[i]) regs = 0;
  return regs;
}

static void select_item(uint16_t item) {
  __asm__ volatile("strh %w0, [%1]" ::"r"((uint32_t)__builtin_bswap16(item)), "r"((volatile uint8_t *)regs + SELECTOR) : "memory");
}
static uint8_t read8(void) { return jsos_read8(regs, DATA); }
static uint32_t read_be32(void) {
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) v = v << 8 | read8();
  return v;
}

// The file named `name`: its contents (at most `max` bytes, trailing NULs
// dropped) in buf; the length, or -1 if there's no such file.
static int read_file(const char *name, uint8_t *buf, uint32_t max) {
  if (!device()) return -1;
  size_t len = 0;
  while (name[len]) len++;
  if (len >= 56) return -1;
  select_item(FILE_DIR);
  uint32_t count = read_be32();
  for (uint32_t i = 0; i < count; i++) {
    uint32_t size = read_be32();
    uint16_t item = (uint16_t)(read8() << 8);
    item |= read8();
    read8(), read8();  // reserved
    char entry[56];
    for (int k = 0; k < 56; k++) entry[k] = (char)read8();
    if (__builtin_memcmp(entry, name, len + 1) != 0) continue;
    if (size > max) size = max;
    select_item(item);
    for (uint32_t k = 0; k < size; k++) buf[k] = read8();
    while (size && buf[size - 1] == 0) size--;  // a NUL from string=
    return (int)size;
  }
  return -1;
}

// Whether the file `name` holds exactly `value` (hw.c's exit).
int jsos_aarch64_fw_cfg_flag(const char *name, const char *value) {
  uint8_t buf[64];
  int n = read_file(name, buf, sizeof buf);
  if (n < 0) return 0;
  for (int i = 0; i < n; i++)
    if (!value[i] || value[i] != (char)buf[i]) return 0;
  return !value[n];
}

int jsos_arch_boot_option_set(const char *name) {
  uint8_t b;
  return read_file(name, &b, 0) >= 0;
}

// bootOption(name): the string QEMU passed as opt/jsos/<name>, or the command
// line has as <name>=..., or undefined.
jsval jsos_intrinsic_bootOption(jsval vname) {
  char want[56] = "opt/jsos/";
  size_t n = 9;
  jsval s = jsos_to_string(vname);
  size_t len = jsos_string_to_utf8(s, 0);
  if (n + len >= sizeof want) return JS_UNDEFINED;
  jsos_string_to_utf8(s, want + n);
  want[n + len] = 0;
  static uint8_t buf[4096];
  int size = read_file(want, buf, sizeof buf);
  if (size >= 0) return jsos_string_latin1(buf, (size_t)size);
  const char *value;
  size = jsos_boot_cmdline_value(want + 9, &value);
  return size < 0 ? JS_UNDEFINED : jsos_string_latin1((const uint8_t *)value, (size_t)size);
}
