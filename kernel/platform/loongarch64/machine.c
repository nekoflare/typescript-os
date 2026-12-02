// loongarch64's part of machine.c: the stable counter's rate (CPUCFG), the
// CPU's name (its IOCSRs' vendor and model, and PRID), the RTC (the
// LS7A's, from the device tree), and no random number instruction. Boot
// options are fw_cfg's (fw_cfg.c).
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/platform.h"
#include "../arch.h"
#include "../fdt.h"
#include "../mmio.h"
#include "loongarch64.h"

// The stable counter (RDTIME.D) counts the constant clock times CC_MUL / CC_DIV.
uint64_t jsos_arch_ticks_hz(void) {
  uint64_t freq = cpucfg(4), muldiv = cpucfg(5), mul = muldiv & 0xffff, div = muldiv >> 16 & 0xffff;
  if (!freq || !mul || !div) jsos_trap("the stable counter's frequency is unknown (CPUCFG 4 and 5)");
  return freq * mul / div;
}

static void append(char *buf, size_t size, size_t *n, const char *s, size_t max) {
  for (size_t i = 0; i < max && s[i] && *n + 1 < size; i++) buf[(*n)++] = s[i];
  buf[*n] = 0;
}

// "Loongson 3A5000 (PRID 0x14c010)": what the IOCSRs say of the package,
// and the core's processor ID.
void jsos_arch_cpu_name(char *buf, size_t size) {
  uint64_t vendor = iocsr_read64(IOCSR_VENDOR), model = iocsr_read64(IOCSR_CPUNAME);
  char v[9], m[9];
  __builtin_memcpy(v, &vendor, 8);
  __builtin_memcpy(m, &model, 8);
  v[8] = m[8] = 0;
  size_t n = 0;
  buf[0] = 0;
  append(buf, size, &n, v[0] ? v : "LoongArch", 8);
  if (m[0]) {
    append(buf, size, &n, " ", 1);
    append(buf, size, &n, m, 8);
  }
  char prid[24] = " (PRID 0x";
  size_t p = 9;
  uint32_t id = cpucfg(0);
  int shift = 28;
  while (shift > 0 && !(id >> shift & 15)) shift -= 4;
  for (; shift >= 0; shift -= 4) prid[p++] = "0123456789abcdef"[id >> shift & 15];
  prid[p++] = ')';
  prid[p] = 0;
  append(buf, size, &n, prid, sizeof prid);
}

// LoongArch has no random number instruction.
size_t jsos_arch_entropy(uint64_t *words, size_t n) {
  (void)words, (void)n;
  return 0;
}

// ---------------------------------------------------------------- the RTC

#define TOY_READ0 0x2c  // month, day, hour, minute, second
#define TOY_READ1 0x30  // years since 1900
#define RTC_CTRL 0x40
#define RTC_CTRL_TOYEN (1u << 11)
#define RTC_CTRL_EO (1u << 8)  // the oscillator

// Days since 1970-01-01 of a proleptic Gregorian date (Howard Hinnant's days_from_civil).
static int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
  y -= m <= 2;
  int64_t era = (y >= 0 ? y : y - 399) / 400;
  unsigned yoe = (unsigned)(y - era * 400);
  unsigned doy = (153 * (m > 2 ? m - 3 : m + 9) + 2) / 5 + d - 1;
  unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + (int64_t)doe - 719468;
}

// The LS7A bridge's time-of-year counter (QEMU's virt; Loongson's 7A
// chipsets), turned on if it isn't. Seconds since 1970, or -1.
static double ls7a(const struct jsos_fdt_node *n) {
  uint64_t pa, size;
  if (!jsos_fdt_reg_phys(n, 0, &pa, &size)) return -1;
  volatile void *r = jsos_arch_mmio(pa, size ? size : 0x100);
  if (!r) return -1;
  uint32_t ctrl = jsos_read32(r, RTC_CTRL);
  if ((ctrl & (RTC_CTRL_TOYEN | RTC_CTRL_EO)) != (RTC_CTRL_TOYEN | RTC_CTRL_EO))
    jsos_write32(r, RTC_CTRL, ctrl | RTC_CTRL_TOYEN | RTC_CTRL_EO);
  uint32_t t = jsos_read32(r, TOY_READ0), year = jsos_read32(r, TOY_READ1) + 1900;
  unsigned mon = t >> 26 & 0x3f, day = t >> 21 & 0x1f, hour = t >> 16 & 0x1f, min = t >> 10 & 0x3f, sec = t >> 4 & 0x3f;
  if (mon < 1 || mon > 12 || day < 1 || day > 31) return -1;
  return (double)days_from_civil(year, mon, day) * 86400 + hour * 3600 + min * 60 + sec;
}

double jsos_arch_rtc_ms(void) {
  struct jsos_fdt t;
  struct jsos_fdt_node n;
  if (!jsos_fdt_boot_tree(&t) || !jsos_fdt_find_compatible(&t, "loongson,ls7a-rtc", &n)) return 0;
  double s = ls7a(&n);
  return s >= 0 ? s * 1000 : 0;
}
