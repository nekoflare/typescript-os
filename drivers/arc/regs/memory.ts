// Registers of video memory, of what caches it, and of the GGTT (../vram.ts,
// ../ggtt.ts, ../cache.ts). The GGTT's entries themselves aren't registers:
// they're BAR 0's upper 8 MiB, written by ggtt.ts alone.
import { ALL, each, reg } from "./reg";

/** 17:8 how much video memory there is, 7:1 where it begins, both in GiB. */
export const SG_TILE_ADDR_RANGE = reg(
  "SG_TILE_ADDR_RANGE",
  0x1083a0,
  "xe/regs/xe_regs.h:45",
);
/** Where "stolen" memory begins: 63:20. */
export const DSMBASE = reg("DSMBASE", 0x1080c0, "xe/regs/xe_regs.h:37", {
  wide: true,
});
/** Where the memory of the GGTT's entries begins. */
export const GSMBASE = reg("GSMBASE", 0x108100, "xe/regs/xe_regs.h:40", {
  wide: true,
});
/** 9:7 how big WOPCM is, at stolen memory's end: 0 to 3 is 1 << n MiB, 5 16, 6 32. */
export const STOLEN_RESERVED = reg(
  "STOLEN_RESERVED",
  0x1082c0,
  "xe/regs/xe_regs.h:42",
  { wide: true },
);
/** Where compression's state is kept, for each L3 node: 31:6 of its address (bit 0: it's on), and 39:32 of it. */
export const XE2_FLAT_CCS_BASE_RANGE_LOWER = reg(
  "XE2_FLAT_CCS_BASE_RANGE_LOWER",
  0x8800,
  "xe/regs/xe_gt_regs.h:219",
  { needs: "gt", steered: true },
);
export const XE2_FLAT_CCS_BASE_RANGE_UPPER = reg(
  "XE2_FLAT_CCS_BASE_RANGE_UPPER",
  0x8804,
  "xe/regs/xe_gt_regs.h:223",
  { needs: "gt", steered: true },
);

// ------------------------------------------------- what a cache index means

const pat = { write: "gpu", bits: ALL, needs: "gt", steered: true } as const;
/** The page attribute table: 28 entries, as Wa_16023588340 takes the last four away. */
export const PAT_INDEX = [
  ...each("PAT_INDEX_#", 0x4800, 4, 8, "xe/xe_pat.c:24", pat),
  ...each(
    "PAT_INDEX_#",
    0x4848,
    4,
    20,
    "xe/xe_pat.c:24",
    pat,
    Array.from({ length: 20 }, (_, i) => String(i + 8)),
  ),
] as const;
export const PAT_ATS = reg("PAT_ATS", 0x47fc, "xe/xe_pat.c:23", pat);
/** For page tables themselves. */
export const PAT_PTA = reg("PAT_PTA", 0x4820, "xe/xe_pat.c:27", pat);
/** The table MOCS indices are of: 16 entries. */
export const GLOBAL_MOCS = each(
  "GLOBAL_MOCS_#",
  0x4000,
  4,
  16,
  "xe/regs/xe_gt_regs.h:68",
  pat,
);

// ---------------------------------------------------------- Wa_16023588340

/** Bit 6: what the CPU writes to video memory goes through the L2. */
export const XE2_GAMREQSTRM_CTRL = reg(
  "XE2_GAMREQSTRM_CTRL",
  0x4194,
  "xe/regs/xe_gt_regs.h:92",
  { write: "gpu", bits: 1 << 6, needs: "gt", steered: true },
);
/** 0xf: the ways of the L2 that's for (class 3's). */
export const XEHPC_L3CLOS_MASK3 = reg(
  "XEHPC_L3CLOS_MASK3",
  0xb1ac,
  "xe/regs/xe_gt_regs.h:457",
  { write: "gpu", bits: ALL, only: [0xf], needs: "gt", steered: true },
);
/** 1 writes the L2 back and empties it; it's 0 again when that's done. */
export const XE2_GLOBAL_INVAL = reg(
  "XE2_GLOBAL_INVAL",
  0xb404,
  "xe/regs/xe_gt_regs.h:463",
  { write: "gpu", bits: ALL, only: [1], needs: "gt" },
);

// ------------------------------------- the GGTT's TLB, while GuC can't be asked

export const PVC_GUC_TLB_INV_DESC0 = reg(
  "PVC_GUC_TLB_INV_DESC0",
  0xcf7c,
  "xe/regs/xe_guc_regs.h:130",
  { write: "gpu", bits: ALL, only: [1], needs: "gt" },
);
/** Written first: bit 6, all of it. */
export const PVC_GUC_TLB_INV_DESC1 = reg(
  "PVC_GUC_TLB_INV_DESC1",
  0xcf80,
  "xe/regs/xe_guc_regs.h:132",
  { write: "gpu", bits: ALL, only: [0x40], needs: "gt" },
);
