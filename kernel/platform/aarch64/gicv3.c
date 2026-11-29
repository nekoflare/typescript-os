// GICv3 and v4 (QEMU virt with gic-version=3, Qualcomm SoCs): reg[0] the
// distributor, then #redistributor-regions regions of redistributors (one
// per CPU, `redistributor-stride` apart or as GICR_TYPER says), and the CPU
// interface as system registers. Everything is Group 1 Non-secure: the
// kernel runs at EL1 in the Non-secure state, with or without firmware or
// a hypervisor (Qualcomm's) in the Secure state or at EL2 beside it; under
// a hypervisor the distributor may be emulated, so MMIO is single
// accesses (aarch64.h).
#include <stdint.h>
#include "aarch64.h"
#include "gic.h"

#define GICD_CTLR_RWP (1u << 31)
#define GICD_CTLR_ENABLE (0x13u)  // ARE (ARE_NS), EnableGrp1A (EnableGrp1), EnableGrp0 (EnableGrp1NS)
#define GICD_IROUTER 0x6000

#define GICR_CTLR 0x0000
#define GICR_CTLR_RWP (1u << 3)
#define GICR_TYPER 0x0008
#define GICR_TYPER_VLPIS (1ull << 1)
#define GICR_TYPER_LAST (1ull << 4)
#define GICR_WAKER 0x0014
#define GICR_WAKER_SLEEP (1u << 1)
#define GICR_WAKER_ASLEEP (1u << 2)
#define GICR_SGI 0x10000  // the SGI and PPI frame, after the control frame

#define ICC_SRE_EL1 "s3_0_c12_c12_5"
#define ICC_PMR_EL1 "s3_0_c4_c6_0"
#define ICC_BPR1_EL1 "s3_0_c12_c12_3"
#define ICC_CTLR_EL1 "s3_0_c12_c12_4"
#define ICC_IGRPEN1_EL1 "s3_0_c12_c12_7"
#define ICC_IAR1_EL1 "s3_0_c12_c12_0"
#define ICC_EOIR1_EL1 "s3_0_c12_c12_1"

#define SYSREG_READ(r, v) __asm__ volatile("mrs %0, " r : "=r"(v)::"memory")
#define SYSREG_WRITE(r, v) __asm__ volatile("msr " r ", %0" ::"r"((uint64_t)(v)) : "memory")

static volatile void *gicd, *sgi;  // the distributor; this CPU's SGI/PPI frame
static volatile void *gicr;        // this CPU's redistributor's control frame

static void wait_rwp(volatile void *base, uint32_t bit) {
  for (uint32_t i = 0; i < 10000000 && (jsos_read32(base, 0) & bit); i++) __asm__ volatile("yield");
}

// This CPU's redistributor: the one whose GICR_TYPER affinity is MPIDR's.
static const char *find_redistributor(const struct jsos_fdt_node *n, uint64_t mpidr) {
  uint32_t aff = (uint32_t)((mpidr >> 8 & 0xff000000) | (mpidr & 0xffffff));
  uint32_t regions = jsos_fdt_u32(n, "#redistributor-regions", 1);
  uint64_t stride = jsos_fdt_u64(n, "redistributor-stride", 0);
  for (uint32_t r = 0; r < regions; r++) {
    uint64_t pa, size;
    if (!jsos_fdt_reg_phys(n, 1 + r, &pa, &size) || !size) return "GICv3: a redistributor region is missing or can't be translated";
    volatile uint8_t *base = jsos_aarch64_mmio(pa, size);
    if (!base) return "GICv3: its redistributors can't be mapped";
    for (uint64_t off = 0; off + 0x20000 <= size;) {
      uint64_t typer = jsos_read64(base + off, GICR_TYPER);
      if ((uint32_t)(typer >> 32) == aff) {
        gicr = base + off;
        sgi = base + off + GICR_SGI;
        return 0;
      }
      if (typer & GICR_TYPER_LAST) break;
      off += stride ? stride : typer & GICR_TYPER_VLPIS ? 0x40000 : 0x20000;
    }
  }
  return "GICv3: no redistributor for this CPU";
}

static const char *init(const struct jsos_fdt_node *n, uint32_t *line_count) {
  uint64_t pa, size, mpidr, sre;
  if (!jsos_fdt_reg_phys(n, 0, &pa, &size)) return "GICv3: the distributor's address is missing or can't be translated";
  gicd = jsos_aarch64_mmio(pa, size ? size : 0x10000);
  if (!gicd) return "GICv3: its registers can't be mapped";
  __asm__ volatile("mrs %0, mpidr_el1" : "=r"(mpidr));
  const char *err = find_redistributor(n, mpidr);
  if (err) return err;

  // The distributor: SPIs Group 1, disabled, level, routed to this CPU.
  jsos_write32(gicd, GICD_CTLR, 0);
  wait_rwp(gicd, GICD_CTLR_RWP);
  uint32_t lines = jsos_gic_lines(jsos_read32(gicd, GICD_TYPER));
  *line_count = lines;
  for (uint32_t i = 32; i < lines; i += 32) {
    jsos_write32(gicd, GICD_IGROUPR + i / 8, ~0u);
    jsos_write32(gicd, GICD_ICENABLER + i / 8, ~0u);
    jsos_write32(gicd, GICD_ICPENDR + i / 8, ~0u);
  }
  for (uint32_t i = 32; i < lines; i += 4) jsos_write32(gicd, GICD_IPRIORITYR + i, GIC_PRIORITY * 0x01010101u);
  for (uint32_t i = 32; i < lines; i += 16) jsos_write32(gicd, GICD_ICFGR + i / 4, 0);
  uint64_t route = (mpidr & 0xff00000000ull) | (mpidr & 0xffffff);  // Aff3.Aff2.Aff1.Aff0, this CPU only
  for (uint32_t i = 32; i < lines; i++) jsos_write64(gicd, GICD_IROUTER + 8 * i, route);
  wait_rwp(gicd, GICD_CTLR_RWP);
  jsos_write32(gicd, GICD_CTLR, GICD_CTLR_ENABLE);
  wait_rwp(gicd, GICD_CTLR_RWP);

  // The redistributor: awake, SGIs and PPIs Group 1 and disabled.
  jsos_write32(gicr, GICR_WAKER, jsos_read32(gicr, GICR_WAKER) & ~GICR_WAKER_SLEEP);
  for (uint32_t i = 0; i < 10000000 && (jsos_read32(gicr, GICR_WAKER) & GICR_WAKER_ASLEEP); i++) __asm__ volatile("yield");
  if (jsos_read32(gicr, GICR_WAKER) & GICR_WAKER_ASLEEP) return "GICv3: the redistributor doesn't wake";
  jsos_write32(sgi, GICD_IGROUPR, ~0u);
  jsos_write32(sgi, GICD_ICENABLER, ~0u);
  jsos_write32(sgi, GICD_ICPENDR, ~0u);
  wait_rwp(gicr, GICR_CTLR_RWP);
  for (uint32_t i = 0; i < 32; i += 4) jsos_write32(sgi, GICD_IPRIORITYR + i, GIC_PRIORITY * 0x01010101u);

  // The CPU interface, through system registers (EL2 allowed EL1 them: entry.S).
  SYSREG_READ(ICC_SRE_EL1, sre);
  SYSREG_WRITE(ICC_SRE_EL1, sre | 1);
  __asm__ volatile("isb");
  SYSREG_READ(ICC_SRE_EL1, sre);
  if (!(sre & 1)) return "GICv3: the CPU interface's system registers are disabled (ICC_SRE_EL2.Enable)";
  SYSREG_WRITE(ICC_PMR_EL1, GIC_PMR);
  SYSREG_WRITE(ICC_BPR1_EL1, 0);
  SYSREG_WRITE(ICC_CTLR_EL1, 0);  // EOImode 0: EOIR both drops priority and deactivates
  SYSREG_WRITE(ICC_IGRPEN1_EL1, 1);
  __asm__ volatile("isb");
  return 0;
}

static uint32_t ack(void) {
  uint64_t iar;
  SYSREG_READ(ICC_IAR1_EL1, iar);
  __asm__ volatile("dsb sy" ::: "memory");  // the device's writes before what its interrupt says
  return (uint32_t)iar;
}

static void eoi(uint32_t iar) {
  SYSREG_WRITE(ICC_EOIR1_EL1, iar);
  __asm__ volatile("isb");
}

static void enable(uint32_t intid, int on) {
  uint32_t reg = on ? GICD_ISENABLER : GICD_ICENABLER, bit = 1u << (intid % 32);
  if (intid < 32) {
    jsos_write32(sgi, reg, bit);
    if (!on) wait_rwp(gicr, GICR_CTLR_RWP);
  } else {
    jsos_write32(gicd, reg + intid / 32 * 4, bit);
    if (!on) wait_rwp(gicd, GICD_CTLR_RWP);
  }
}

static void configure(uint32_t intid, int edge) {
  uint32_t off = GICD_ICFGR + intid / 16 * 4, bit = 2u << (intid % 16 * 2);
  uint32_t v = jsos_read32(gicd, off);
  jsos_write32(gicd, off, edge ? v | bit : v & ~bit);
}

static void pend(uint32_t intid) {
  if (intid < 32) jsos_write32(sgi, GICD_ISPENDR, 1u << intid);
  else jsos_write32(gicd, GICD_ISPENDR + intid / 32 * 4, 1u << (intid % 32));
}

static const char *const COMPATIBLE[] = {"arm,gic-v3", 0};
const struct jsos_gic_driver jsos_gicv3 = {"GICv3", COMPATIBLE, init, ack, 0xffffff, eoi, enable, configure, pend, 3};
