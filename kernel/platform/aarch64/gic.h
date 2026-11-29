// Arm's Generic Interrupt Controller, one driver per architecture version
// (gicv2.c, gicv3.c), behind what gic.c needs of it. INTIDs are the GIC's:
// 0-15 SGIs, 16-31 this CPU's PPIs, 32-1019 SPIs.
#ifndef JSOS_AARCH64_GIC_H
#define JSOS_AARCH64_GIC_H

#include <stdint.h>
#include "../fdt.h"

#define GIC_SPURIOUS 1020  // INTIDs from 1020 up: nothing to take
#define GIC_PRIORITY 0xa0  // every interrupt's: one level, no preemption
#define GIC_PMR 0xf0       // the CPU takes everything above this

struct jsos_gic_driver {
  const char *name;
  const char *const *compatible;  // 0-terminated
  // Sets up the distributor (every SPI disabled, level, lowest-common
  // priority, routed to this CPU), this CPU's redistributor or banked
  // registers (every SGI and PPI disabled) and its CPU interface: 0, or
  // what's wrong. `lines`: how many INTIDs the distributor has.
  const char *(*init)(const struct jsos_fdt_node *n, uint32_t *lines);
  // The interrupt being taken (IAR: its INTID in intid_mask's bits), and its end.
  uint32_t (*ack)(void);
  uint32_t intid_mask;
  void (*eoi)(uint32_t iar);
  void (*enable)(uint32_t intid, int on);
  // An SPI's trigger (while it's disabled).
  void (*configure)(uint32_t intid, int edge);
  // Makes it pending, as if its device had raised it (the self-test's).
  void (*pend)(uint32_t intid);
  int version;  // 2 or 3
};

extern const struct jsos_gic_driver jsos_gicv2, jsos_gicv3;

// What both share: the distributor's per-interrupt registers.
#define GICD_CTLR 0x000
#define GICD_TYPER 0x004
#define GICD_IGROUPR 0x080
#define GICD_ISENABLER 0x100
#define GICD_ICENABLER 0x180
#define GICD_ISPENDR 0x200
#define GICD_ICPENDR 0x280
#define GICD_IPRIORITYR 0x400
#define GICD_ICFGR 0xc00

// The number of INTIDs the distributor has (TYPER.ITLinesNumber).
static inline uint32_t jsos_gic_lines(uint32_t typer) {
  uint32_t n = 32 * ((typer & 0x1f) + 1);
  return n > GIC_SPURIOUS ? GIC_SPURIOUS : n;
}

#endif
