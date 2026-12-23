// The machine: time (a tick counter, cpu.h, at the rate the architecture
// says, and its real-time clock read at boot), and what the kernel knows
// about the CPU and memory. Behind kernel-internal intrinsics. The
// architecture's part (arch.h) is in platform/ARCH/machine.c, boot options
// (bootOption) too.
#include <stddef.h>
#include <stdint.h>
#include "../runtime/src/gc.h"
#include "../runtime/src/jsstring.h"
#include "../runtime/src/object.h"
#include "../runtime/src/platform.h"
#include "arch.h"
#include "bootinfo.h"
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

// ---------------------------------------------------------------- randomness

// Timing jitter: how long a few scattered memory accesses take, read off the
// tick counter, 64 times folded into a word. Caches, TLBs, interrupts and
// (in a VM) the host make the low bits wander; random.c absorbs all of it,
// so a word needn't be full entropy. The weakest source, so it's mixed into
// every word, never relied on alone when the CPU has an instruction. Coarse
// on aarch64, whose generic timer may tick at only tens of MHz.
static volatile uint8_t jitter_scratch[4096];
static uint64_t jitter_word(void) {
  uint64_t acc = 0;
  for (int i = 0; i < 64; i++) {
    uint64_t t0 = jsos_ticks();
    for (int k = 0; k < 16; k++) jitter_scratch[(uint32_t)(t0 * 2654435761u + (uint64_t)k * 67) & 4095]++;
    uint64_t d = jsos_ticks() - t0;
    acc = (acc << 7 | acc >> 57) ^ d;
  }
  return acc;
}

// The random generator's seed (platform.h): the CPU's random number
// instruction where there is one, timing jitter in every word, the tick
// counter and the RTC. None in the scripted test session (opt/jsos/script),
// which must make the same numbers every boot.
int jsos_platform_entropy(void *buf, size_t n) {
  static int reproducible = -1;
  if (reproducible < 0) {
    uint64_t flags = jsos_irq_save();  // fw_cfg's selector is shared: no other agent mid-read
    reproducible = jsos_arch_boot_option_set("opt/jsos/script");
    jsos_irq_restore(flags);
  }
  if (reproducible) return 0;
  uint64_t w[64] = {0};
  size_t words = n / 8 < 64 ? n / 8 : 64;
  jsos_arch_entropy(w, words);
  for (size_t i = 0; i < words; i++) w[i] ^= jitter_word();
  if (words > 1) w[0] ^= jsos_ticks(), w[1] ^= (uint64_t)epoch_ms_at_boot;
  uint8_t *out = buf;
  for (size_t i = 0; i < n; i++) out[i] = i / 8 < words ? (uint8_t)(w[i / 8] >> (i % 8 * 8)) : 0;
  for (size_t i = 0; i < 64; i++) ((volatile uint64_t *)w)[i] = 0;
  return 1;
}

// ---------------------------------------------------------------- what we're running on

static char cpu_brand[64];
uint64_t jsos_usable_memory, jsos_heap_memory;  // set by boot.c

JSOS_STATIC_STRING(s_cpu, "cpu");
JSOS_STATIC_STRING(s_memory, "memory");
JSOS_STATIC_STRING(s_largest, "largest");
JSOS_STATIC_STRING(s_tsc_hz, "tscHz");
JSOS_STATIC_STRING(s_firmware, "firmware");
JSOS_STATIC_STRING(s_bios, "bios");
JSOS_STATIC_STRING(s_uefi, "uefi");
JSOS_STATIC_STRING(s_partition, "bootPartition");
JSOS_STATIC_STRING(s_heap, "heap");
JSOS_STATIC_STRING(s_live, "live");
JSOS_STATIC_STRING(s_peak_live, "peakLive");
JSOS_STATIC_STRING(s_in_use, "inUse");
JSOS_STATIC_STRING(s_collections, "collections");
JSOS_STATIC_STRING(s_full_collections, "fullCollections");
JSOS_STATIC_STRING(s_pause_ms, "pauseMs");
JSOS_STATIC_STRING(s_sweep_ms, "sweepMs");
JSOS_STATIC_STRING(s_max_pause_ms, "maxPauseMs");
JSOS_STATIC_STRING(s_max_sweep_ms, "maxSweepMs");
JSOS_STATIC_STRING(s_last_pause_ms, "lastPauseMs");

// machineInfo(): {cpu, memory (usable bytes), largest (the piece of them that's allocated from), tscHz (the tick counter's rate, whatever the architecture),
// firmware ("bios", "uefi", or null when the bootloader didn't say),
// bootPartition (the kernel's file's, as root= would name it, or null)}.
jsval jsos_intrinsic_machineInfo(void) {
  jsval o = jsos_object_new();
  size_t n = 0;
  const char *b = cpu_brand;
  while (*b == ' ') b++;  // brand strings are often right-aligned
  while (b[n]) n++;
  jsos_define(o, JSOS_STR(s_cpu), jsos_string_latin1((const uint8_t *)b, (uint32_t)n), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_memory), js_from_double((double)jsos_usable_memory), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_largest), js_from_double((double)jsos_heap_memory), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_tsc_hz), js_from_double((double)ticks_hz), JSOS_ATTR_DEFAULT);
  jsval f = jsos_boot.firmware == JSOS_FIRMWARE_BIOS   ? JSOS_STR(s_bios)
            : jsos_boot.firmware == JSOS_FIRMWARE_UEFI ? JSOS_STR(s_uefi)
                                                       : JS_NULL;
  jsos_define(o, JSOS_STR(s_firmware), f, JSOS_ATTR_DEFAULT);
  uint32_t len = 0;
  while (jsos_boot.partition[len]) len++;
  jsos_define(o, JSOS_STR(s_partition), len ? jsos_string_latin1((const uint8_t *)jsos_boot.partition, len) : JS_NULL, JSOS_ATTR_DEFAULT);
  return o;
}

// gcStats(): {heap, live, peakLive, inUse, collections, fullCollections, pauseMs, sweepMs,
// maxPauseMs, maxSweepMs, lastPauseMs} (bytes, counts, and collection times).
jsval jsos_intrinsic_gcStats(void) {
  struct jsos_gc_stats st;
  jsos_gc_stats(&st);
  jsval o = jsos_object_new();
  jsos_define(o, JSOS_STR(s_heap), js_from_double((double)st.heap_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_live), js_from_double((double)st.live_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_peak_live), js_from_double((double)st.peak_live_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_in_use), js_from_double((double)st.in_use_bytes), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_collections), js_from_double((double)st.collections), JSOS_ATTR_DEFAULT);
  jsos_define(o, JSOS_STR(s_full_collections), js_from_double((double)st.full_collections), JSOS_ATTR_DEFAULT);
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
  // (A few seconds late at the most.)
  if (epoch_ms_at_boot == 0) epoch_ms_at_boot = (double)jsos_boot.time * 1000;
  jsos_arch_cpu_name(cpu_brand, sizeof cpu_brand);
}
