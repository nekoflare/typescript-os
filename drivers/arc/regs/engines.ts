// The engines' registers: those each has, at its own base, and those the
// render engine's workarounds change (../engines.ts). The workarounds are
// xe/xe_wa.c's engine_was and xe/xe_tuning.c's engine_tunings, those for
// 20.01. What's in a context's image only (its LRIs) isn't here: the driver
// never writes those registers itself.
import { ALL, each, reg } from "./reg";
import type { Domain, Reg } from "./reg";

export type EngineName = "rcs0" | "bcs0" | "bcs8" | "ccs0" | "ccs1";

const at = (name: EngineName, base: number, needs: Domain) => {
  const read = (
    n: string,
    off: number,
    from: string,
    o: Partial<Reg> = {},
  ): Reg => reg(`${n}(${name})`, base + off, from, { needs, ...o });
  const set = (n: string, off: number, from: string): Reg =>
    read(n, off, from, { write: "gpu", bits: ALL });
  const masked = (n: string, off: number, from: string, bits: number): Reg =>
    read(n, off, from, { write: "gpu", bits, masked: true });
  return {
    base,
    needs,
    // What it's at: only read, for the log.
    tail: read("RING_TAIL", 0x30, "xe/regs/xe_engine_regs.h:50"),
    head: read("RING_HEAD", 0x34, "xe/regs/xe_engine_regs.h:53"),
    start: read("RING_START", 0x38, "xe/regs/xe_engine_regs.h:56"),
    ctl: read("RING_CTL", 0x3c, "xe/regs/xe_engine_regs.h:58"),
    activeHeadUpper: read(
      "RING_ACTHD_UDW",
      0x5c,
      "xe/regs/xe_engine_regs.h:71",
    ),
    command: read("RING_IPEHR", 0x68, "xe/regs/xe_engine_regs.h:73"),
    done: read("RING_INSTDONE", 0x6c, "xe/regs/xe_engine_regs.h:74"),
    activeHead: read("RING_ACTHD", 0x74, "xe/regs/xe_engine_regs.h:75"),
    error: read("RING_EIR", 0xb0, "xe/regs/xe_engine_regs.h:91"),
    errorState: read("RING_ESR", 0xb8, "xe/regs/xe_engine_regs.h:93"),
    batch: read("RING_BBADDR", 0x140, "xe/regs/xe_engine_regs.h:132"),
    batchUpper: read("RING_BBADDR_UDW", 0x168, "xe/regs/xe_engine_regs.h:133"),
    statusLow: read(
      "RING_EXECLIST_STATUS_LO",
      0x234,
      "xe/regs/xe_engine_regs.h:151",
    ),
    statusHigh: read(
      "RING_EXECLIST_STATUS_HI",
      0x238,
      "xe/regs/xe_engine_regs.h:152",
    ),
    context: read("RING_CURRENT_LRCA", 0x240, "xe/regs/xe_engine_regs.h:158"),
    /** Its clock, which the timestamps of DRM's ENGINE_CYCLES are. */
    timestamp: read("RING_TIMESTAMP", 0x358, "xe/regs/xe_engine_regs.h:178"),
    timestampUpper: read(
      "RING_TIMESTAMP_UDW",
      0x35c,
      "xe/regs/xe_engine_regs.h:180",
    ),
    maxCount: read("RING_PWRCTX_MAXCNT", 0x54, "xe/regs/xe_engine_regs.h:68"),
    // What setUpEngines() writes.
    /** Where its status page is, in the GGTT. */
    statusPage: set("RING_HWS_PGA", 0x80, "xe/regs/xe_engine_regs.h:77"),
    statusMask: set("RING_HWSTAM", 0x98, "xe/regs/xe_engine_regs.h:78"),
    /** GuC restores it, so it's in its list; never written here. */
    interruptMask: read("RING_IMR", 0xa8, "xe/regs/xe_engine_regs.h:86"),
    /** 12 on (16023105232). */
    psmi: masked("RING_PSMI_CTL", 0x50, "xe/regs/xe_engine_regs.h:63", 1 << 12),
    /** 13:8 and 6:1: the MOCS index of commands that give none. */
    commandCache: masked(
      "RING_CMD_CCTL",
      0xc4,
      "xe/regs/xe_engine_regs.h:98",
      0x3f7e,
    ),
    /** 7, 14 and 15 on (16021639441). */
    chicken: masked(
      "CSFE_CHICKEN1",
      0xd4,
      "xe/regs/xe_engine_regs.h:115",
      0xc080,
    ),
    /** 31 off, and 20:0 shorter than maxCount and 5 µs at least (16023105232, 14025941587). */
    idleDelay: set("RING_IDLEDLY", 0x23c, "xe/regs/xe_engine_regs.h:154"),
    /** 3: no legacy mode. */
    mode: masked("GFX_MODE", 0x29c, "xe/regs/xe_engine_regs.h:168", 1 << 3),
    /** What programs' batches may write, of what they otherwise mayn't. */
    allowed: each(
      `RING_FORCE_TO_NONPRIV_#(${name})`,
      base + 0x4d0,
      4,
      12,
      "xe/regs/xe_engine_regs.h:188",
      { needs, write: "gpu", bits: ALL },
    ),
  };
};
export type EngineRegs = ReturnType<typeof at>;

/** Their bases: xe/regs/xe_engine_regs.h:18-43. bcs8 is at 0x3ee000, which isn't the media GT's (that ends at 0x3c0000). */
export const ENGINE_REGS: Readonly<Record<EngineName, EngineRegs>> = {
  rcs0: at("rcs0", 0x2000, "render"),
  bcs0: at("bcs0", 0x22000, "gt"),
  bcs8: at("bcs8", 0x3ee000, "gt"),
  ccs0: at("ccs0", 0x1a000, "render"),
  ccs1: at("ccs1", 0x1c000, "render"),
};

// -------------------------------------------------- the compute engines'

/** 0: there are compute engines; 1: which slices each has is CCS_MODE's to say. */
export const RCU_MODE = reg("RCU_MODE", 0x14800, "xe/regs/xe_gt_regs.h:602", {
  write: "gpu",
  bits: 0x3,
  masked: true,
  needs: "render",
});
/** Three bits a slice: the engine that has it, 7: none. After GuC is loaded, before the first compute job. */
export const CCS_MODE = reg("CCS_MODE", 0x14804, "xe/regs/xe_gt_regs.h:612", {
  write: "gpu",
  bits: 0xfff,
  masked: true,
  needs: "render",
});

// --------------------------------------------- the cores', for all engines

const core = (bits: number, masked = true) =>
  ({ write: "gpu", bits, masked, steered: true, needs: "render" }) as const;
/** 6 (14021402888). */
export const HALF_SLICE_CHICKEN7 = reg(
  "HALF_SLICE_CHICKEN7",
  0xe194,
  "xe/regs/xe_gt_regs.h:514",
  core(1 << 6),
);
/** 9 (18034896535). */
export const ROW_CHICKEN4 = reg(
  "ROW_CHICKEN4",
  0xe48c,
  "xe/regs/xe_gt_regs.h:522",
  core(1 << 9),
);
/** 14 (14020338487). */
export const ROW_CHICKEN3 = reg(
  "ROW_CHICKEN3",
  0xe49c,
  "xe/regs/xe_gt_regs.h:531",
  core(1 << 14),
);
/** 6 (13012615864) and 12 (14021821874). */
export const TDL_TSL_CHICKEN = reg(
  "TDL_TSL_CHICKEN",
  0xe4c4,
  "xe/regs/xe_gt_regs.h:536",
  core(0x1040),
);
/** 1 (16018737384). */
export const ROW_CHICKEN = reg(
  "ROW_CHICKEN",
  0xe4f0,
  "xe/regs/xe_gt_regs.h:544",
  core(1 << 1),
);
/** 10: a tuning. */
export const RT_CTRL = reg(
  "RT_CTRL",
  0xe530,
  "xe/regs/xe_gt_regs.h:558",
  core(1 << 10, false),
);
/** 5 (18041344222), only where a group of cores between others is missing. */
export const TDL_CHICKEN = reg(
  "TDL_CHICKEN",
  0xe5f4,
  "xe/regs/xe_gt_regs.h:568",
  core(1 << 5),
);
/** 13 (18032247524) and 26 (14019811474). */
export const LSC_CHICKEN_BIT_0 = reg(
  "LSC_CHICKEN_BIT_0",
  0xe7c8,
  "xe/regs/xe_gt_regs.h:573",
  core(0x04002000, false),
);
/** 8 (16025250150, one of the GT's), 12 (14018471104) and 15 (16018712365). */
export const LSC_CHICKEN_BIT_0_UDW = reg(
  "LSC_CHICKEN_BIT_0_UDW",
  0xe7cc,
  "xe/regs/xe_gt_regs.h:580",
  core(0x00009100, false),
);
