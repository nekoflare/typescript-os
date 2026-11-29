// The machine: time (the TSC, calibrated against the PIT, and the CMOS
// real-time clock), boot options from QEMU's fw_cfg, and what the
// kernel knows about the CPU and memory. Behind kernel-internal intrinsics.
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/gc.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "io.h"
#include "machine.h"

// ---------------------------------------------------------------- time

static uint64_t tsc_hz, tsc_boot;
static double epoch_ms_at_boot;  // the RTC's time when tsc_boot was read

// Counts TSC ticks while PIT channel 2 counts down 50 ms (no interrupts:
// the channel's output is read from port 0x61). Repeated, keeping the
// fastest, so a vCPU preempted mid-way doesn't skew it.
static void calibrate_tsc(void) {
  const uint32_t pit_hz = 1193182, latch = pit_hz / 20;
  uint64_t best = 0;
  for (int i = 0; i < 3; i++) {
    outb(0x61, (inb(0x61) & ~0x02) | 0x01);  // gate on, speaker off
    outb(0x43, 0xB0);                        // channel 2, lo/hi byte, mode 0
    outb(0x42, latch & 0xFF);
    outb(0x42, latch >> 8);
    uint64_t t0 = rdtsc();
    while (!(inb(0x61) & 0x20)) {}
    uint64_t ticks = rdtsc() - t0;
    if (!best || ticks < best) best = ticks;
  }
  tsc_hz = best * 20;
  if (!tsc_hz) tsc_hz = 1000000000;  // no PIT: assume 1 GHz rather than divide by 0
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
static double read_rtc(void) {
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

double jsos_time_ms(void) { return (double)(rdtsc() - tsc_boot) * 1000.0 / (double)tsc_hz; }
double jsos_platform_time_ms(void) { return jsos_time_ms(); }

uint64_t jsos_tsc_hz(void) { return tsc_hz; }

uint64_t jsos_tsc_at(double ms) {
  if (ms <= 0) return tsc_boot;
  return tsc_boot + (uint64_t)(ms * (double)tsc_hz / 1000.0);
}

// timeNow(): milliseconds since boot, from the TSC (fractional).
jsval jsos_intrinsic_timeNow(void) { return js_from_double(jsos_time_ms()); }

// wallClock(): milliseconds since 1970 by the RTC (read at boot) and the TSC since.
jsval jsos_intrinsic_wallClock(void) { return js_from_double(epoch_ms_at_boot + jsos_time_ms()); }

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

// bootOption(name): the string QEMU passed as opt/jsos/<name>, or undefined.
jsval jsos_intrinsic_bootOption(jsval vname) {
  if (!fw_cfg_present()) return JS_UNDEFINED;
  char want[56] = "opt/jsos/";
  size_t n = 9;
  jsval s = jsos_to_string(vname);
  size_t len = jsos_string_to_utf8(s, 0);
  if (n + len >= sizeof want) return JS_UNDEFINED;
  jsos_string_to_utf8(s, want + n);
  want[n + len] = 0;
  outw(FW_CFG_SELECTOR, 0x0019);  // the file directory
  uint32_t count = read_be32();
  for (uint32_t i = 0; i < count; i++) {
    uint32_t size = read_be32();
    uint16_t select = (uint16_t)(inb(FW_CFG_DATA) << 8);
    select |= inb(FW_CFG_DATA);
    inb(FW_CFG_DATA), inb(FW_CFG_DATA);  // reserved
    char name[56];
    for (int k = 0; k < 56; k++) name[k] = (char)inb(FW_CFG_DATA);
    if (__builtin_memcmp(name, want, n + len + 1) != 0) continue;
    if (size > 4096) size = 4096;
    uint8_t buf[4096];
    outw(FW_CFG_SELECTOR, select);
    for (uint32_t k = 0; k < size; k++) buf[k] = inb(FW_CFG_DATA);
    while (size && buf[size - 1] == 0) size--;  // a NUL from string=
    return jsos_string_latin1(buf, size);
  }
  return JS_UNDEFINED;
}

// ---------------------------------------------------------------- what we're running on

static char cpu_brand[49];
uint64_t jsos_usable_memory;  // set by boot.c

JSOS_STATIC_STRING(s_cpu, "cpu");
JSOS_STATIC_STRING(s_memory, "memory");
JSOS_STATIC_STRING(s_tsc_hz, "tscHz");
JSOS_STATIC_STRING(s_heap, "heap");
JSOS_STATIC_STRING(s_live, "live");
JSOS_STATIC_STRING(s_peak_live, "peakLive");
JSOS_STATIC_STRING(s_in_use, "inUse");
JSOS_STATIC_STRING(s_collections, "collections");
JSOS_STATIC_STRING(s_pause_ms, "pauseMs");
JSOS_STATIC_STRING(s_sweep_ms, "sweepMs");
JSOS_STATIC_STRING(s_max_pause_ms, "maxPauseMs");
JSOS_STATIC_STRING(s_max_sweep_ms, "maxSweepMs");
JSOS_STATIC_STRING(s_last_pause_ms, "lastPauseMs");

// machineInfo(): {cpu, memory (usable bytes), tscHz}.
jsval jsos_intrinsic_machineInfo(void) {
  jsval o = jsos_object_new();
  size_t n = 0;
  const char *b = cpu_brand;
  while (*b == ' ') b++;  // brand strings are often right-aligned
  while (b[n]) n++;
  jsos_define(o, JSOS_STR(s_cpu), jsos_string_latin1((const uint8_t *)b, (uint32_t)n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_memory), js_from_double((double)jsos_usable_memory), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tsc_hz), js_from_double((double)tsc_hz), JSOS_ATTR_DEFAULT);
  return o;
}

// gcStats(): {heap, live, peakLive, inUse, collections, pauseMs, sweepMs, maxPauseMs,
// maxSweepMs, lastPauseMs} (bytes, a count, and collection times).
jsval jsos_intrinsic_gcStats(void) {
  struct jsos_gc_stats st;
  jsos_gc_stats(&st);
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_heap), js_from_double((double)st.heap_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_live), js_from_double((double)st.live_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_peak_live), js_from_double((double)st.peak_live_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_in_use), js_from_double((double)st.in_use_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_collections), js_from_double((double)st.collections), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_pause_ms), js_from_double(st.pause_ms), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_sweep_ms), js_from_double(st.sweep_ms), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_max_pause_ms), js_from_double(st.max_pause_ms), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_max_sweep_ms), js_from_double(st.max_sweep_ms), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_last_pause_ms), js_from_double(st.last_pause_ms), JSOS_ATTR_DEFAULT);
  return o;
}

void jsos_machine_init(void) {
  calibrate_tsc();
  tsc_boot = rdtsc();
  epoch_ms_at_boot = read_rtc();
  uint32_t r[4];
  cpuid(0x80000000, 0, r);
  if (r[0] >= 0x80000004) {
    for (uint32_t i = 0; i < 3; i++) {
      cpuid(0x80000002 + i, 0, r);
      __builtin_memcpy(cpu_brand + 16 * i, r, 16);
    }
  }
}
