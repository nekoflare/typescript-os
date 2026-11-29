// GICv2 (QEMU virt's default, the Raspberry Pi 4 and 5's GIC-400): reg[0]
// the distributor, reg[1] the CPU interface, both memory-mapped. SGIs' and
// PPIs' registers are banked per CPU in the distributor.
#include <stdint.h>
#include "aarch64.h"
#include "gic.h"

#define GICD_ITARGETSR 0x800
#define GICC_CTLR 0x000
#define GICC_PMR 0x004
#define GICC_BPR 0x008
#define GICC_IAR 0x00c
#define GICC_EOIR 0x010

static volatile void *gicd, *gicc;

static const char *init(const struct jsos_fdt_node *n, uint32_t *line_count) {
  uint64_t dpa, dsize, cpa, csize;
  if (!jsos_fdt_reg_phys(n, 0, &dpa, &dsize) || !jsos_fdt_reg_phys(n, 1, &cpa, &csize))
    return "GICv2: the distributor's or CPU interface's address is missing or can't be translated";
  gicd = jsos_aarch64_mmio(dpa, dsize ? dsize : 0x1000);
  gicc = jsos_aarch64_mmio(cpa, csize ? csize : 0x2000);
  if (!gicd || !gicc) return "GICv2: its registers can't be mapped";

  jsos_write32(gicd, GICD_CTLR, 0);
  uint32_t lines = jsos_gic_lines(jsos_read32(gicd, GICD_TYPER));
  *line_count = lines;
  // ITARGETSR0-7 read as this CPU's own bit (they're banked, for SGIs).
  uint32_t self = jsos_read32(gicd, GICD_ITARGETSR) & 0xff;
  self |= self << 8, self |= self << 16;
  for (uint32_t i = 0; i < lines; i += 32) {
    jsos_write32(gicd, GICD_ICENABLER + i / 8, ~0u);
    jsos_write32(gicd, GICD_ICPENDR + i / 8, ~0u);
  }
  for (uint32_t i = 0; i < lines; i += 4) {
    jsos_write32(gicd, GICD_IPRIORITYR + i, GIC_PRIORITY * 0x01010101u);
    if (i >= 32) jsos_write32(gicd, GICD_ITARGETSR + i, self);
  }
  for (uint32_t i = 32; i < lines; i += 16) jsos_write32(gicd, GICD_ICFGR + i / 4, 0);  // level
  jsos_write32(gicd, GICD_CTLR, 1);

  jsos_write32(gicc, GICC_PMR, GIC_PMR);
  jsos_write32(gicc, GICC_BPR, 0);
  jsos_write32(gicc, GICC_CTLR, 1);
  return 0;
}

static uint32_t ack(void) { return jsos_read32(gicc, GICC_IAR); }
static void eoi(uint32_t iar) { jsos_write32(gicc, GICC_EOIR, iar); }

static void enable(uint32_t intid, int on) {
  jsos_write32(gicd, (on ? GICD_ISENABLER : GICD_ICENABLER) + intid / 32 * 4, 1u << (intid % 32));
}

static void configure(uint32_t intid, int edge) {
  uint32_t off = GICD_ICFGR + intid / 16 * 4, bit = 2u << (intid % 16 * 2);
  uint32_t v = jsos_read32(gicd, off);
  jsos_write32(gicd, off, edge ? v | bit : v & ~bit);
}

static void pend(uint32_t intid) { jsos_write32(gicd, GICD_ISPENDR + intid / 32 * 4, 1u << (intid % 32)); }

static const char *const COMPATIBLE[] = {"arm,gic-400", "arm,cortex-a15-gic", "arm,cortex-a9-gic", "arm,cortex-a7-gic", 0};
const struct jsos_gic_driver jsos_gicv2 = {"GICv2", COMPATIBLE, init, ack, 0x3ff, eoi, enable, configure, pend, 2};
