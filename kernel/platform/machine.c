// The machine: time (a tick counter, cpu.h, at the rate the architecture
// says, and its real-time clock read at boot), and what the kernel knows
// about the CPU and memory. Behind kernel-internal intrinsics. The
// architecture's part (arch.h) is in platform/ARCH/machine.c, boot options
// (bootOption) too.
#include <stddef.h>
#include <stdint.h>
#include "../../runtime/src/gc.h"
#include "../../runtime/src/jsstring.h"
#include "../../runtime/src/object.h"
#include "../../runtime/src/platform.h"
#include "arch.h"
#include "cpu.h"
#include "machine.h"

// ---------------------------------------------------------------- time

static uint64_t ticks_hz, ticks_boot;
static double epoch_ms_at_boot;  // the RTC's time when ticks_boot was read

double jsos_time_ms(void) { return (double)(jsos_ticks() - ticks_boot) * 1000.0 / (double)ticks_hz; }
double jsos_platform_time_ms(void) { return jsos_time_ms(); }

uint64_t jsos_ticks_hz(void) { return ticks_hz; }

uint64_t jsos_ticks_at(double ms) {
  if (ms <= 0) return ticks_boot;
  return ticks_boot + (uint64_t)(ms * (double)ticks_hz / 1000.0);
}

// timeNow(): milliseconds since boot, from the tick counter (fractional).
jsval jsos_intrinsic_timeNow(void) { return js_from_double(jsos_time_ms()); }

// Milliseconds since 1970: the RTC, read once at boot (jsos_machine_init,
// before any JS runs), and the ticks since. Date's clock (Date.now(), new
// Date()) and wallClock().
double jsos_platform_wall_ms(void) { return epoch_ms_at_boot + jsos_time_ms(); }
jsval jsos_intrinsic_wallClock(void) { return js_from_double(jsos_platform_wall_ms()); }

// ---------------------------------------------------------------- what we're running on

static char cpu_brand[64];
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

// machineInfo(): {cpu, memory (usable bytes), tscHz (the tick counter's rate, whatever the architecture)}.
jsval jsos_intrinsic_machineInfo(void) {
  jsval o = jsos_object_new();
  size_t n = 0;
  const char *b = cpu_brand;
  while (*b == ' ') b++;  // brand strings are often right-aligned
  while (b[n]) n++;
  jsos_define(o, JSOS_STR(s_cpu), jsos_string_latin1((const uint8_t *)b, (uint32_t)n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_memory), js_from_double((double)jsos_usable_memory), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tsc_hz), js_from_double((double)ticks_hz), JSOS_ATTR_DEFAULT);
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
  ticks_hz = jsos_arch_ticks_hz();
  ticks_boot = jsos_ticks();
  epoch_ms_at_boot = jsos_arch_rtc_ms();
  jsos_arch_cpu_name(cpu_brand, sizeof cpu_brand);
}
