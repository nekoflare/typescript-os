// Registers of the card as a whole and of the main GT: what it is, its
// firmware's word, forcewake, steering, fuses, clocks, temperatures, resets,
// interrupts, and what the GT's workarounds change (../gt.ts, ../look.ts,
// ../pcode.ts, ../irq.ts).
import { ALL, each, reg } from "./reg";
import type { Reg } from "./reg";

// ---------------------------------------------------------- what it is

/** Bit 0: it's a virtual function, which this isn't. Writing 0 to it is how what was written to video memory gets there (Linux's xe_device_wmb). */
export const VF_CAP_REG = reg("VF_CAP_REG", 0x1901f8, "xe/regs/xe_regs.h:62", {
  write: "display",
  drain: true,
});
/** Graphics' version: 31:22 architecture, 21:14 release, 5:0 revision. Writing 0 to it makes the card finish the GGTT entries written before (Wa_22019338487). It's a GT register that is there without forcewake. */
export const GMD_ID = reg("GMD_ID", 0xd8c, "xe/regs/xe_gt_regs.h:38", {
  write: "display",
  drain: true,
});
/** The media GT's: GMD_ID at +0x380000, all that's ever touched of that GT. */
export const GMD_ID_MEDIA = reg(
  "GMD_ID_MEDIA",
  0x380d8c,
  "xe/regs/xe_gt_regs.h:38",
);
/** Display's version, the same fields. */
export const GMD_ID_DISPLAY = reg(
  "GMD_ID_DISPLAY",
  0x510a0,
  "display/intel_display_regs.h:1769",
);
/** Bit 7: video memory is initialized. Bit 31 would reset the function, and wipe it: never written. */
export const GU_CNTL = reg("GU_CNTL", 0x101010, "xe/regs/xe_regs.h:17");
/** Bit 9: there's a display. Linux's flash code uses it, so it's never written. */
export const GU_CNTL_PROTECTED = reg(
  "GU_CNTL_PROTECTED",
  0x10100c,
  "xe/regs/xe_regs.h:14",
);
/** Bits 3:1: how the card's boot went; 4 is a critical failure, 7 another. */
export const PCODE_SCRATCH0 = reg(
  "PCODE_SCRATCH0",
  0x138320,
  "xe/xe_pcode_api.h:89",
);

/** A bit that's written goes off (look.ts clearErrors). */
const latched = { write: "display", bits: ALL } as const;
/** Errors the hardware had, a bit a source: 17 is the card's own firmware's. Read, never cleared. */
export const DEV_ERR_STAT_FATAL = reg(
  "DEV_ERR_STAT_FATAL",
  0x100174,
  "xe/regs/xe_hw_error_regs.h:39",
  latched,
);
export const DEV_ERR_STAT_NONFATAL = reg(
  "DEV_ERR_STAT_NONFATAL",
  0x100178,
  "xe/regs/xe_hw_error_regs.h:37",
  latched,
);
export const DEV_ERR_STAT_CORRECTABLE = reg(
  "DEV_ERR_STAT_CORRECTABLE",
  0x10017c,
  "xe/regs/xe_hw_error_regs.h:38",
  latched,
);

// ------------------------------------------- the power controller's mailbox

/** The one command there is here: DGFX_PCODE_STATUS (0x7e), "is initialization done?", with bit 31 to run it. */
export const PCODE_STATUS_COMMAND = 0x8000007e;
export const PCODE_MAILBOX = reg(
  "PCODE_MAILBOX",
  0x138124,
  "xe/xe_pcode_api.h:13",
  {
    write: "gpu",
    bits: ALL,
    only: [PCODE_STATUS_COMMAND],
  },
);
export const PCODE_DATA0 = reg(
  "PCODE_DATA0",
  0x138128,
  "xe/xe_pcode_api.h:28",
  {
    write: "gpu",
    bits: ALL,
    only: [0],
  },
);
export const PCODE_DATA1 = reg(
  "PCODE_DATA1",
  0x13812c,
  "xe/xe_pcode_api.h:29",
  {
    write: "gpu",
    bits: ALL,
    only: [0],
  },
);

// ------------------------------------------------ temperatures and clocks

/** Bits 7:0: degrees Celsius. */
export const BMG_PACKAGE_TEMPERATURE = reg(
  "BMG_PACKAGE_TEMPERATURE",
  0x138434,
  "xe/regs/xe_pcode_regs.h:28",
);
export const BMG_VRAM_TEMPERATURE = reg(
  "BMG_VRAM_TEMPERATURE",
  0x1382c0,
  "xe/regs/xe_pcode_regs.h:25",
);
/** Each channel of memory's: 30:8 degrees, 31 the sign; 0: there's none. */
export const BMG_VRAM_TEMPERATURE_N = each(
  "BMG_VRAM_TEMPERATURE_#",
  0x138260,
  4,
  12,
  "xe/regs/xe_pcode_regs.h:24",
);
/** 8:0 the GT's clock now, in 50/3 MHz (0: it sleeps); 12:9 its state. */
export const MTL_MIRROR_TARGET_WP1 = reg(
  "MTL_MIRROR_TARGET_WP1",
  0xc60,
  "xe/regs/xe_gt_regs.h:20",
);
/** 8:0 the highest clock the fuses allow (RP0), 24:16 the lowest (RPn), in 50/3 MHz. */
export const MTL_RP_STATE_CAP = reg(
  "MTL_RP_STATE_CAP",
  0x138000,
  "xe/regs/xe_regs.h:47",
);
export const MTL_GT_RPA_FREQUENCY = reg(
  "MTL_GT_RPA_FREQUENCY",
  0x138008,
  "xe/regs/xe_regs.h:49",
);
export const MTL_GT_RPE_FREQUENCY = reg(
  "MTL_GT_RPE_FREQUENCY",
  0x13800c,
  "xe/regs/xe_regs.h:50",
);
/** Why it's slower than it might be: the bits of 0xde3. */
export const GT0_PERF_LIMIT_REASONS = reg(
  "GT0_PERF_LIMIT_REASONS",
  0x1381a8,
  "xe/regs/xe_gt_regs.h:637",
);
/** The clock that was asked for (31:23, in 50/3 MHz), and by whom it's set: only read. */
export const RPNSWREQ = reg("RPNSWREQ", 0xa008, "xe/regs/xe_gt_regs.h:355", {
  needs: "gt",
});
export const RP_CONTROL = reg(
  "RP_CONTROL",
  0xa024,
  "xe/regs/xe_gt_regs.h:358",
  {
    needs: "gt",
  },
);
/** 5:3 the crystal, 2:1 how far the timestamps' clock is divided from it. */
export const RPM_CONFIG0 = reg(
  "RPM_CONFIG0",
  0xd00,
  "xe/regs/xe_gt_regs.h:26",
  {
    needs: "gt",
  },
);

// ------------------------------------------------------------- forcewake

/** What's written to wake a domain, and to let it sleep: bit 0, with its mask. */
export const WAKE = 0x00010001;
export const SLEEP = 0x00010000;
export const FORCEWAKE_GT = reg(
  "FORCEWAKE_GT",
  0xa188,
  "xe/regs/xe_gt_regs.h:375",
  {
    write: "gpu",
    bits: ALL,
    only: [WAKE, SLEEP],
  },
);
/** Bit 0: it's awake. (0x130044 is older cards'.) */
export const FORCEWAKE_ACK_GT_MTL = reg(
  "FORCEWAKE_ACK_GT_MTL",
  0xdfc,
  "xe/regs/xe_gt_regs.h:50",
);
export const FORCEWAKE_RENDER = reg(
  "FORCEWAKE_RENDER",
  0xa278,
  "xe/regs/xe_gt_regs.h:384",
  { write: "gpu", bits: ALL, only: [WAKE, SLEEP] },
);
export const FORCEWAKE_ACK_RENDER = reg(
  "FORCEWAKE_ACK_RENDER",
  0xd84,
  "xe/regs/xe_gt_regs.h:36",
);

// -------------------------------------------------------------- steering

/** Reads as 1 to whom it's given: reading takes it, writing 1 gives it back. The card's firmware waits for it, too. */
export const STEER_SEMAPHORE = reg(
  "STEER_SEMAPHORE",
  0xfd0,
  "xe/regs/xe_gt_regs.h:52",
  { write: "gpu", bits: ALL, only: [1], needs: "gt", touchy: true },
);
/** Which copy of a steered register is meant: 31 all of them, 12:8 group, 3:0 instance. */
export const MTL_MCR_SELECTOR = reg(
  "MTL_MCR_SELECTOR",
  0xfd4,
  "xe/regs/xe_gt_regs.h:53",
  { write: "gpu", bits: ALL, needs: "gt" },
);

// ----------------------------------------------------------------- fuses

/** 19:16 the compute engines there are; 20: preemption within a thread isn't. */
export const XEHP_FUSE4 = reg(
  "XEHP_FUSE4",
  0x9114,
  "xe/regs/xe_gt_regs.h:233",
  {
    needs: "gt",
  },
);
/** 31:16 the L3 nodes there are, 7:4 the banks in each. */
export const MIRROR_FUSE3 = reg(
  "MIRROR_FUSE3",
  0x9118,
  "xe/regs/xe_gt_regs.h:238",
  {
    needs: "gt",
  },
);
/** Bit 2: it's a card as it's sold. */
export const FUSE2 = reg("FUSE2", 0x9120, "xe/regs/xe_gt_regs.h:251", {
  needs: "gt",
});
/** The EUs in each core, a bit each. */
export const XELP_EU_ENABLE = reg(
  "XELP_EU_ENABLE",
  0x9134,
  "xe/regs/xe_gt_regs.h:257",
  {
    needs: "gt",
  },
);
/** The cores that draw, a bit each, in three registers; and those that compute. */
export const GEOMETRY_DSS = [
  reg("GEOMETRY_DSS_0", 0x913c, "xe/regs/xe_gt_regs.h:260", {
    needs: "gt",
  }),
  reg("GEOMETRY_DSS_1", 0x9150, "xe/regs/xe_gt_regs.h:269", { needs: "gt" }),
  reg("GEOMETRY_DSS_2", 0x9154, "xe/regs/xe_gt_regs.h:270", { needs: "gt" }),
] as const;
export const COMPUTE_DSS = [
  reg("COMPUTE_DSS_0", 0x9144, "xe/regs/xe_gt_regs.h:266", {
    needs: "gt",
  }),
  reg("COMPUTE_DSS_1", 0x9148, "xe/regs/xe_gt_regs.h:267", {
    needs: "gt",
  }),
  reg("COMPUTE_DSS_2", 0x914c, "xe/regs/xe_gt_regs.h:268", { needs: "gt" }),
] as const;

// ----------------------------------------------------------------- reset

/** Bit 0 resets the whole GT, bit 3 GuC alone; the bit goes when it's done. Neither touches the display. */
export const GRDOM_FULL = 1;
export const GRDOM_GUC = 8;
export const GDRST = reg("GDRST", 0x941c, "xe/regs/xe_gt_regs.h:277", {
  write: "gpu",
  bits: ALL,
  only: [GRDOM_FULL, GRDOM_GUC],
  needs: "gt",
});

// ------------------------------------------- the GT's workarounds and tuning

// (xe/xe_wa.c's gt_was and xe/xe_tuning.c's gt_tunings, those for 20.01.)
const gt = (bits: number) =>
  ({ write: "gpu", bits, needs: "gt", steered: true }) as const;
/** 3:0 = 0: no compression format for what has no state. */
export const STATELESS_COMPRESSION_CTRL = reg(
  "STATELESS_COMPRESSION_CTRL",
  0x4148,
  "xe/regs/xe_gt_regs.h:89",
  gt(0x0000000f),
);
/** 18 off, 23 on. */
export const CCCHKNREG1 = reg(
  "CCCHKNREG1",
  0x8828,
  "xe/regs/xe_gt_regs.h:228",
  gt(0x00840000),
);
/** Five weights of 1 (16025250150). */
export const LSN_VC_REG2 = reg(
  "LSN_VC_REG2",
  0xb0c8,
  "xe/regs/xe_gt_regs.h:428",
  gt(0xfffff000),
);
/** 20 on. */
export const L3SQCREG2 = reg(
  "L3SQCREG2",
  0xb104,
  "xe/regs/xe_gt_regs.h:440",
  gt(1 << 20),
);
/** 28 on. */
export const L3SQCREG3 = reg(
  "L3SQCREG3",
  0xb108,
  "xe/regs/xe_gt_regs.h:445",
  gt(1 << 28),
);
/** 9:0 = 0x7f. */
export const XEHP_L3SQCREG5 = reg(
  "XEHP_L3SQCREG5",
  0xb158,
  "xe/regs/xe_gt_regs.h:451",
  gt(0x000003ff),
);

// ------------------------------------------------------------ interrupts

const irq = { write: "gpu", bits: ALL } as const;
/** 31 on, 0 the tile's: the first that's asked, the last that's let on. */
export const DG1_MSTR_TILE_INTR = reg(
  "DG1_MSTR_TILE_INTR",
  0x190008,
  "xe/regs/xe_irq_regs.h:14",
  irq,
);
/** 0 and 1 the GT's banks, 16 the display's, 26 to 28 errors (correctable, others, fatal). What's written goes. */
export const GFX_MSTR_IRQ = reg(
  "GFX_MSTR_IRQ",
  0x190010,
  "xe/regs/xe_irq_regs.h:18",
  latched,
);
/** Which engines of a bank. */
export const GT_INTR_DW = each(
  "GT_INTR_DW#",
  0x190018,
  4,
  2,
  "xe/regs/xe_irq_regs.h:34",
  irq,
);
export const RENDER_COPY_INTR_ENABLE = reg(
  "RENDER_COPY_INTR_ENABLE",
  0x190030,
  "xe/regs/xe_irq_regs.h:45",
  irq,
);
export const VCS_VECS_INTR_ENABLE = reg(
  "VCS_VECS_INTR_ENABLE",
  0x190034,
  "xe/regs/xe_irq_regs.h:46",
  irq,
);
export const GUC_SG_INTR_ENABLE = reg(
  "GUC_SG_INTR_ENABLE",
  0x190038,
  "xe/regs/xe_irq_regs.h:47",
  irq,
);
export const GPM_WGBOXPERF_INTR_ENABLE = reg(
  "GPM_WGBOXPERF_INTR_ENABLE",
  0x19003c,
  "xe/regs/xe_irq_regs.h:50",
  irq,
);
export const CRYPTO_RSVD_INTR_ENABLE = reg(
  "CRYPTO_RSVD_INTR_ENABLE",
  0x190040,
  "xe/regs/xe_irq_regs.h:51",
  irq,
);
export const GUNIT_GSC_INTR_ENABLE = reg(
  "GUNIT_GSC_INTR_ENABLE",
  0x190044,
  "xe/regs/xe_irq_regs.h:52",
  irq,
);
export const CCS_RSVD_INTR_ENABLE = reg(
  "CCS_RSVD_INTR_ENABLE",
  0x190048,
  "xe/regs/xe_irq_regs.h:53",
  irq,
);
/** Who it was, once a bank's bit is chosen: 31 it's there, 25:20 instance, 18:16 class, 15:0 what for. */
export const INTR_IDENTITY_REG = each(
  "INTR_IDENTITY_REG#",
  0x190060,
  4,
  2,
  "xe/regs/xe_irq_regs.h:55",
  irq,
);
export const IIR_REG_SELECTOR = each(
  "IIR_REG_SELECTOR#",
  0x190070,
  4,
  2,
  "xe/regs/xe_irq_regs.h:65",
  irq,
);
export const RCS0_RSVD_INTR_MASK = reg(
  "RCS0_RSVD_INTR_MASK",
  0x190090,
  "xe/regs/xe_irq_regs.h:66",
  irq,
);
export const BCS_RSVD_INTR_MASK = reg(
  "BCS_RSVD_INTR_MASK",
  0x1900a0,
  "xe/regs/xe_irq_regs.h:67",
  irq,
);
export const VCS0_VCS1_INTR_MASK = reg(
  "VCS0_VCS1_INTR_MASK",
  0x1900a8,
  "xe/regs/xe_irq_regs.h:68",
  irq,
);
export const VCS2_VCS3_INTR_MASK = reg(
  "VCS2_VCS3_INTR_MASK",
  0x1900ac,
  "xe/regs/xe_irq_regs.h:69",
  irq,
);
export const VECS0_VECS1_INTR_MASK = reg(
  "VECS0_VECS1_INTR_MASK",
  0x1900d0,
  "xe/regs/xe_irq_regs.h:72",
  irq,
);
export const HECI2_RSVD_INTR_MASK = reg(
  "HECI2_RSVD_INTR_MASK",
  0x1900e4,
  "xe/regs/xe_irq_regs.h:74",
  irq,
);
export const GUC_SG_INTR_MASK = reg(
  "GUC_SG_INTR_MASK",
  0x1900e8,
  "xe/regs/xe_irq_regs.h:75",
  irq,
);
export const GPM_WGBOXPERF_INTR_MASK = reg(
  "GPM_WGBOXPERF_INTR_MASK",
  0x1900ec,
  "xe/regs/xe_irq_regs.h:76",
  irq,
);
export const CRYPTO_RSVD_INTR_MASK = reg(
  "CRYPTO_RSVD_INTR_MASK",
  0x1900f0,
  "xe/regs/xe_irq_regs.h:77",
  irq,
);
export const GUNIT_GSC_INTR_MASK = reg(
  "GUNIT_GSC_INTR_MASK",
  0x1900f4,
  "xe/regs/xe_irq_regs.h:78",
  irq,
);
export const CCS0_CCS1_INTR_MASK = reg(
  "CCS0_CCS1_INTR_MASK",
  0x190100,
  "xe/regs/xe_irq_regs.h:79",
  irq,
);
export const CCS2_CCS3_INTR_MASK = reg(
  "CCS2_CCS3_INTR_MASK",
  0x190104,
  "xe/regs/xe_irq_regs.h:80",
  irq,
);
export const XEHPC_BCS7_BCS8_INTR_MASK = reg(
  "XEHPC_BCS7_BCS8_INTR_MASK",
  0x19011c,
  "xe/regs/xe_irq_regs.h:84",
  irq,
);
/** Units with registers of the old kind: their state (which is only read), mask, what happened (what's written goes) and what of it interrupts, 4 bytes apart. */
const old = (name: string, at: number, from: string): readonly Reg[] => [
  reg(`${name}_ISR`, at, from),
  ...each(`${name}_#`, at + 4, 4, 3, from, irq, ["IMR", "IIR", "IER"]),
];
export const PCU_IRQ = old("PCU", 0x444e0, "xe/regs/xe_irq_regs.h:10");
export const GU_MISC_IRQ = old("GU_MISC", 0x444f0, "xe/regs/xe_irq_regs.h:11");
