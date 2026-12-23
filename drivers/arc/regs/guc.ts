// Registers of GuC, the microcontroller that hands work to the engines
// (../guc/).
import { ALL, each, reg } from "./reg";

const guc = { write: "gpu", bits: ALL, needs: "gt" } as const;
const read = { needs: "gt" } as const;

/** 31:30 whether its signature's right, 18:16 its core, 15:8 how far its kernel is (0xf0: ready), 7:1 its boot ROM, 0: it's in reset. */
export const GUC_STATUS = reg(
  "GUC_STATUS",
  0xc000,
  "xe/regs/xe_guc_regs.h:29",
  read,
);
export const BOOT_HASH_CHK = reg(
  "BOOT_HASH_CHK",
  0xc010,
  "xe/regs/xe_guc_regs.h:43",
  read,
);
export const GUC_HEADER_INFO = reg(
  "GUC_HEADER_INFO",
  0xc014,
  "xe/regs/xe_guc_regs.h:46",
  read,
);
/** 31:12 how much of WOPCM is GuC's (one value, as what's written stays); 0: it can't be changed any more, until the power's off. */
export const GUC_WOPCM_SIZE = reg(
  "GUC_WOPCM_SIZE",
  0xc050,
  "xe/regs/xe_guc_regs.h:48",
  { ...guc, only: [0x7f3000] },
);
/** 31:14 where that begins; 0: it's valid (and can't be changed). */
export const DMA_GUC_WOPCM_OFFSET = reg(
  "DMA_GUC_WOPCM_OFFSET",
  0xc340,
  "xe/regs/xe_guc_regs.h:84",
  { ...guc, only: [0x4000] },
);
export const GUC_SHIM_CONTROL = reg(
  "GUC_SHIM_CONTROL",
  0xc064,
  "xe/regs/xe_guc_regs.h:52",
  { ...guc, only: [0x03008602] },
);
/** 0 is GuC's own; 1 to 14 are its parameters, which it reads once, as it starts. */
export const SOFT_SCRATCH = each(
  "SOFT_SCRATCH_#",
  0xc180,
  4,
  15,
  "xe/regs/xe_guc_regs.h:63",
  guc,
);
/** What it says of a crash while it started. */
export const SOFT_SCRATCH_15 = reg(
  "SOFT_SCRATCH_15",
  0xc1bc,
  "xe/regs/xe_guc_regs.h:63",
  { ...guc, only: [0] },
);
/** Where the signature is, in the GGTT: this key is too big for the registers that follow. */
export const UOS_RSA_SCRATCH0 = reg(
  "UOS_RSA_SCRATCH0",
  0xc200,
  "xe/regs/xe_guc_regs.h:69",
  guc,
);
export const DMA_ADDR_0_LOW = reg(
  "DMA_ADDR_0_LOW",
  0xc300,
  "xe/regs/xe_guc_regs.h:72",
  guc,
);
/** 20:16 the address space: 8 the GGTT, 7 WOPCM. */
export const DMA_ADDR_0_HIGH = reg(
  "DMA_ADDR_0_HIGH",
  0xc304,
  "xe/regs/xe_guc_regs.h:73",
  { ...guc, only: [0x00080000] },
);
export const DMA_ADDR_1_LOW = reg(
  "DMA_ADDR_1_LOW",
  0xc308,
  "xe/regs/xe_guc_regs.h:74",
  { ...guc, only: [0x2000] },
);
export const DMA_ADDR_1_HIGH = reg(
  "DMA_ADDR_1_HIGH",
  0xc30c,
  "xe/regs/xe_guc_regs.h:75",
  { ...guc, only: [0x00070000] },
);
export const DMA_COPY_SIZE = reg(
  "DMA_COPY_SIZE",
  0xc310,
  "xe/regs/xe_guc_regs.h:79",
  guc,
);
/** Masked: 4 it's GuC's kernel that's moved, 0 begin (and 0 again when it's done). */
export const DMA_CTRL = reg("DMA_CTRL", 0xc314, "xe/regs/xe_guc_regs.h:80", {
  ...guc,
  bits: 0x0011,
  masked: true,
});
/** Bit 9 off: a timer of the GT's wakes GuC. */
export const PMINTRMSK = reg("PMINTRMSK", 0xa168, "xe/regs/xe_gt_regs.h:371", {
  ...guc,
  bits: 1 << 9,
});
/** Bit 0: doorbells are on, as Linux has it, though none is used. */
export const GT_PM_CONFIG = reg(
  "GT_PM_CONFIG",
  0x13816c,
  "xe/regs/xe_guc_regs.h:115",
  {
    write: "gpu",
    bits: ALL,
    only: [1],
  },
);

// ------------------------------------------------------- talking with it

/** Whatever's written tells GuC to look: at the four registers below, or at the channel. */
export const GUC_HOST_INTERRUPT = reg(
  "GUC_HOST_INTERRUPT",
  0x1901f0,
  "xe/regs/xe_guc_regs.h:118",
  { write: "gpu", bits: ALL, only: [0] },
);
/** A message of four words at most, and its answer, before there's a channel. */
export const VF_SW_FLAG = each(
  "VF_SW_FLAG_#",
  0x190240,
  4,
  4,
  "xe/regs/xe_guc_regs.h:120",
  { write: "gpu", bits: ALL },
);
