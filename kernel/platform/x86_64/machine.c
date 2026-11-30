// x86-64's machine: the TSC's rate (against the PIT), the CMOS real-time
// clock, boot options from QEMU's fw_cfg ports, and the CPU's brand string.
#include <stddef.h>
#include <stdint.h>
#include "../../../runtime/src/jsstring.h"
#include "../../../runtime/src/object.h"
#include "../../../runtime/src/platform.h"
#include "../arch.h"
#include "../bootinfo.h"
#include "../cpu.h"
#include "io.h"

// Counts TSC ticks while PIT channel 2 counts down 50 ms (no interrupts:
// the channel's output is read from port 0x61). Repeated, keeping the
// fastest, so a vCPU preempted mid-way doesn't skew it.
uint64_t jsos_arch_ticks_hz(void) {
  const uint32_t pit_hz = 1193182, latch = pit_hz / 20;
  uint64_t best = 0;
  for (int i = 0; i < 3; i++) {
    outb(0x61, (inb(0x61) & ~0x02) | 0x01);  // gate on, speaker off
    outb(0x43, 0xB0);                        // channel 2, lo/hi byte, mode 0
    outb(0x42, latch & 0xFF);
    outb(0x42, latch >> 8);
    uint64_t t0 = jsos_ticks();
    while (!(inb(0x61) & 0x20)) {}
    uint64_t ticks = jsos_ticks() - t0;
    if (!best || ticks < best) best = ticks;
  }
  // No PIT: assume 1 GHz rather than divide by 0.
  return best ? best * 20 : 1000000000;
}

static uint8_t cmos(uint8_t reg) {
  outb(0x70, reg);
  return inb(0x71);
}

// Days from 1970-01-01 to y-m-d (proleptic Gregorian; Howard Hinnant's days_from_civil).
static int64_t days_from_civil(int64_t y, unsigned m, unsigned d) {
  y -= m <= 2;
  int64_t era = (y >= 0 ? y : y - 399) / 400;
  unsigned yoe = (unsigned)(y - era * 400);
  unsigned doy = (153 * (m + (m > 2 ? -3 : 9)) + 2) / 5 + d - 1;
  unsigned doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
  return era * 146097 + (int64_t)doe - 719468;
}

// The RTC's date and time, read twice until two reads agree (it may tick
// in between), as milliseconds since the Unix epoch. Whatever the RTC keeps
// (QEMU: UTC unless -rtc base=localtime).
double jsos_arch_rtc_ms(void) {
  uint8_t r[7], prev[7];
  const uint8_t regs[7] = {0x00, 0x02, 0x04, 0x07, 0x08, 0x09, 0x32};
  for (int tries = 0; tries < 10; tries++) {
    while (cmos(0x0A) & 0x80) {}  // update in progress
    for (int i = 0; i < 7; i++) r[i] = cmos(regs[i]);
    if (tries && __builtin_memcmp(r, prev, 7) == 0) break;
    __builtin_memcpy(prev, r, 7);
  }
  uint8_t b = cmos(0x0B);
  int pm = !(b & 0x02) && (r[2] & 0x80);
  if (!(b & 0x04)) {  // BCD
    for (int i = 0; i < 7; i++) {
      uint8_t v = i == 2 ? r[i] & 0x7F : r[i];
      r[i] = (uint8_t)((v >> 4) * 10 + (v & 0x0F));
    }
  } else {
    r[2] &= 0x7F;
  }
  if (!(b & 0x02)) r[2] = (uint8_t)(r[2] % 12 + (pm ? 12 : 0));  // 12-hour clock
  int century = r[6] >= 19 && r[6] <= 21 ? r[6] : 20;
  int64_t days = days_from_civil(century * 100 + r[5], r[4], r[3]);
  return ((double)days * 86400 + r[2] * 3600 + r[1] * 60 + r[0]) * 1000;
}

// ---------------------------------------------------------------- fw_cfg

// QEMU's firmware configuration device: named blobs the VM was started
// with (-fw_cfg name=opt/jsos/NAME,string=VALUE). Absent on real hardware.
#define FW_CFG_SELECTOR 0x510
#define FW_CFG_DATA 0x511

static int fw_cfg_present(void) {
  outw(FW_CFG_SELECTOR, 0x0000);  // signature
  return inb(FW_CFG_DATA) == 'Q' && inb(FW_CFG_DATA) == 'E' && inb(FW_CFG_DATA) == 'M' && inb(FW_CFG_DATA) == 'U';
}

static uint32_t read_be32(void) {
  uint32_t v = 0;
  for (int i = 0; i < 4; i++) v = v << 8 | inb(FW_CFG_DATA);
  return v;
}

// The file `want` (a full name, "opt/jsos/..."): its contents (at most `max`
// bytes, trailing NULs dropped) in buf; the length, or -1 if there's no such
// file or no fw_cfg.
static int read_file(const char *want, uint8_t *buf, uint32_t max) {
  if (!fw_cfg_present()) return -1;
  size_t len = 0;
  while (want[len]) len++;
  if (len >= 56) return -1;
  outw(FW_CFG_SELECTOR, 0x0019);  // the file directory
  uint32_t count = read_be32();
  for (uint32_t i = 0; i < count; i++) {
    uint32_t size = read_be32();
    uint16_t select = (uint16_t)(inb(FW_CFG_DATA) << 8);
    select |= inb(FW_CFG_DATA);
    inb(FW_CFG_DATA), inb(FW_CFG_DATA);  // reserved
    char name[56];
    for (int k = 0; k < 56; k++) name[k] = (char)inb(FW_CFG_DATA);
    if (__builtin_memcmp(name, want, len + 1) != 0) continue;
    if (size > max) size = max;
    outw(FW_CFG_SELECTOR, select);
    for (uint32_t k = 0; k < size; k++) buf[k] = inb(FW_CFG_DATA);
    while (size && buf[size - 1] == 0) size--;  // a NUL from string=
    return (int)size;
  }
  return -1;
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

int jsos_arch_boot_option_set(const char *name) {
  uint8_t b;
  return read_file(name, &b, 0) >= 0;
}

// ---------------------------------------------------------------- randomness

// RDSEED (CPUID.7:EBX[18]) gives conditioned entropy; RDRAND
// (CPUID.1:ECX[30]) a DRBG's output reseeded from it. Either may run dry for
// a moment: a few retries, then give up on that word.
size_t jsos_arch_entropy(uint64_t *words, size_t n) {
  uint32_t r[4];
  cpuid(0, 0, r);
  int seed = 0, rand = 0;
  if (r[0] >= 7) {
    cpuid(7, 0, r);
    seed = (r[1] >> 18) & 1;
  }
  cpuid(1, 0, r);
  rand = (r[2] >> 30) & 1;
  size_t got = 0;
  while (got < n && (seed || rand)) {
    uint64_t v;
    unsigned char ok = 0;
    for (int tries = 0; tries < 16 && !ok; tries++) {
      if (seed) __asm__ volatile("rdseed %0; setc %1" : "=r"(v), "=qm"(ok)::"cc");
      else __asm__ volatile("rdrand %0; setc %1" : "=r"(v), "=qm"(ok)::"cc");
      if (!ok) jsos_cpu_relax();
    }
    if (!ok) {
      if (seed) seed = 0;  // fall back to RDRAND
      else break;
      continue;
    }
    words[got++] = v;
  }
  return got;
}

// ---------------------------------------------------------------- the CPU

// CPUID's brand string (often right-aligned: machine.c skips the spaces).
void jsos_arch_cpu_name(char *buf, size_t size) {
  uint32_t r[4];
  char brand[49] = {0};
  cpuid(0x80000000, 0, r);
  if (r[0] >= 0x80000004) {
    for (uint32_t i = 0; i < 3; i++) {
      cpuid(0x80000002 + i, 0, r);
      __builtin_memcpy(brand + 16 * i, r, 16);
    }
  }
  size_t n = 0;
  for (; n + 1 < size && brand[n]; n++) buf[n] = brand[n];
  buf[n] = 0;
}
