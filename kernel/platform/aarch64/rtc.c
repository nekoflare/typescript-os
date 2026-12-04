// The wall clock at boot (arch.h's jsos_arch_rtc_ms): the first available
// RTC in the device tree a driver here knows. Arm's PL031 (QEMU virt) only,
// yet: a Raspberry Pi 5's is the firmware's (its mailbox), a Qualcomm
// phone's the PMIC's (over SPMI); UEFI may keep it to itself, and has it
// disabled in the device tree.
#include <stddef.h>
#include <stdint.h>
#include "../arch.h"
#include "../fdt.h"
#include "aarch64.h"

// Seconds since 1970, or -1.
static double pl031(const struct jsos_fdt_node *n) {
  uint64_t pa, size;
  if (!jsos_fdt_reg_phys(n, 0, &pa, &size)) return -1;
  volatile void *r = jsos_arch_mmio(pa, size ? size : 0x1000);
  return r ? (double)jsos_read32(r, 0x000) : -1;  // RTCDR
}

static const struct {
  const char *compatible;
  double (*seconds)(const struct jsos_fdt_node *n);
} DRIVERS[] = {{"arm,pl031", pl031}};

double jsos_arch_rtc_ms(void) {
  struct jsos_fdt t;
  struct jsos_fdt_node n;
  if (!jsos_fdt_boot_tree(&t)) return 0;
  for (size_t i = 0; i < sizeof DRIVERS / sizeof DRIVERS[0]; i++) {
    if (!jsos_fdt_find_compatible(&t, DRIVERS[i].compatible, &n)) continue;
    double s = DRIVERS[i].seconds(&n);
    if (s >= 0) return s * 1000;
  }
  return 0;
}
