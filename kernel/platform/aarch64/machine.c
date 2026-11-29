// aarch64's part of machine.c: the generic timer's rate and the CPU's name
// (MIDR_EL1). The real-time clock and boot options are devices: rtc.c,
// fw_cfg.c.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../arch.h"
#include "../fdt.h"

// CNTFRQ_EL0, which firmware sets; the device tree's /timer may say
// otherwise with clock-frequency, and then that's right (it's there for
// firmware that sets CNTFRQ wrong, as Linux takes it).
uint64_t jsos_arch_ticks_hz(void) {
  struct jsos_fdt t;
  struct jsos_fdt_node timer;
  if (jsos_fdt_boot_tree(&t) &&
      (jsos_fdt_find_compatible(&t, "arm,armv8-timer", &timer) || jsos_fdt_find_compatible(&t, "arm,armv7-timer", &timer))) {
    uint32_t hz = jsos_fdt_u32(&timer, "clock-frequency", 0);
    if (hz) return hz;
  }
  uint64_t hz;
  __asm__ volatile("mrs %0, cntfrq_el0" : "=r"(hz));
  if (!(hz & 0xffffffff)) jsos_trap("the generic timer's frequency is unknown (CNTFRQ_EL0 is 0, no /timer clock-frequency)");
  return hz & 0xffffffff;
}

// Cores by MIDR_EL1's implementer and part number (the common ones).
static const struct {
  uint8_t implementer;
  uint16_t part;
  const char *name;
} CORES[] = {
    {0x41, 0xd03, "Arm Cortex-A53"},      {0x41, 0xd04, "Arm Cortex-A35"},  {0x41, 0xd05, "Arm Cortex-A55"},
    {0x41, 0xd07, "Arm Cortex-A57"},      {0x41, 0xd08, "Arm Cortex-A72"},  {0x41, 0xd09, "Arm Cortex-A73"},
    {0x41, 0xd0a, "Arm Cortex-A75"},      {0x41, 0xd0b, "Arm Cortex-A76"},  {0x41, 0xd0c, "Arm Neoverse N1"},
    {0x41, 0xd0d, "Arm Cortex-A77"},      {0x41, 0xd40, "Arm Neoverse V1"}, {0x41, 0xd41, "Arm Cortex-A78"},
    {0x41, 0xd44, "Arm Cortex-X1"},       {0x41, 0xd46, "Arm Cortex-A510"}, {0x41, 0xd47, "Arm Cortex-A710"},
    {0x41, 0xd48, "Arm Cortex-X2"},       {0x41, 0xd49, "Arm Neoverse N2"}, {0x41, 0xd4d, "Arm Cortex-A715"},
    {0x41, 0xd4e, "Arm Cortex-X3"},       {0x41, 0xd4f, "Arm Neoverse V2"}, {0x41, 0xd80, "Arm Cortex-A520"},
    {0x41, 0xd81, "Arm Cortex-A720"},     {0x41, 0xd82, "Arm Cortex-X4"},   {0x41, 0xd85, "Arm Cortex-X925"},
    {0x41, 0xd87, "Arm Cortex-A725"},     {0x51, 0x001, "Qualcomm Oryon"},  {0x51, 0x800, "Qualcomm Kryo 2xx Gold"},
    {0x51, 0x801, "Qualcomm Kryo 2xx Silver"}, {0x51, 0x802, "Qualcomm Kryo 3xx Gold"},
    {0x51, 0x803, "Qualcomm Kryo 3xx Silver"}, {0x51, 0x804, "Qualcomm Kryo 4xx Gold"},
    {0x51, 0x805, "Qualcomm Kryo 4xx Silver"}, {0x00, 0x051, "QEMU max"},
};

static void append(char *buf, size_t size, size_t *n, const char *s) {
  while (*s && *n + 1 < size) buf[(*n)++] = *s++;
  buf[*n] = 0;
}
static void append_hex(char *buf, size_t size, size_t *n, uint32_t v, int digits) {
  char d[9];
  for (int i = 0; i < digits; i++) d[i] = "0123456789abcdef"[v >> 4 * (digits - 1 - i) & 15];
  d[digits] = 0;
  append(buf, size, n, d);
}

// "Arm Cortex-A76 r4p1"; one it doesn't know by its numbers.
void jsos_arch_cpu_name(char *buf, size_t size) {
  uint64_t midr;
  __asm__ volatile("mrs %0, midr_el1" : "=r"(midr));
  uint32_t implementer = (uint32_t)(midr >> 24) & 0xff, variant = (uint32_t)(midr >> 20) & 15;
  uint32_t part = (uint32_t)(midr >> 4) & 0xfff, revision = (uint32_t)midr & 15;
  size_t n = 0;
  buf[0] = 0;
  const char *name = 0;
  for (size_t i = 0; i < sizeof CORES / sizeof CORES[0]; i++)
    if (CORES[i].implementer == implementer && CORES[i].part == part) name = CORES[i].name;
  if (name) {
    append(buf, size, &n, name);
  } else {
    append(buf, size, &n, "aarch64 CPU, implementer 0x");
    append_hex(buf, size, &n, implementer, 2);
    append(buf, size, &n, " part 0x");
    append_hex(buf, size, &n, part, 3);
  }
  char rp[5] = {' ', 'r', (char)('0' + variant), 'p', 0};
  append(buf, size, &n, rp);
  append_hex(buf, size, &n, revision, 1);
}

// RNDR (FEAT_RNG, ID_AA64ISAR0_EL1.RNDR): a DRBG's output, reseeded from
// the hardware's entropy. NZCV.Z is set when it has none to give just then.
// By encoding (s3_3_c2_c4_0), so the assembler needn't know FEAT_RNG.
size_t jsos_arch_entropy(uint64_t *words, size_t n) {
  uint64_t isar0;
  __asm__ volatile("mrs %0, id_aa64isar0_el1" : "=r"(isar0));
  if (!(isar0 >> 60)) return 0;
  size_t got = 0;
  while (got < n) {
    uint64_t v, nzcv = 0;
    int tries = 0;
    for (; tries < 16; tries++) {
      __asm__ volatile("mrs %0, s3_3_c2_c4_0; mrs %1, nzcv" : "=r"(v), "=r"(nzcv)::"cc");
      if (!(nzcv & (1ull << 30))) break;
    }
    if (tries == 16) break;
    words[got++] = v;
  }
  return got;
}
