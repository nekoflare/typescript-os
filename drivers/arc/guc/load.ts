// Getting GuC to run (xe/xe_guc.c:981 to 1187, xe/xe_wopcm.c,
// xe/xe_uc_fw.c:865).
import { timeNow } from "jsos:intrinsics";
import { sleep } from "@/hw/wait";
import { hex8 } from "../log";
import {
  BOOT_HASH_CHK,
  DMA_ADDR_0_HIGH,
  DMA_ADDR_0_LOW,
  DMA_ADDR_1_HIGH,
  DMA_ADDR_1_LOW,
  DMA_COPY_SIZE,
  DMA_CTRL,
  DMA_GUC_WOPCM_OFFSET,
  GDRST,
  GRDOM_GUC,
  GT0_PERF_LIMIT_REASONS,
  GT_PM_CONFIG,
  GUC_HEADER_INFO,
  GUC_SHIM_CONTROL,
  GUC_STATUS,
  GUC_WOPCM_SIZE,
  MTL_MIRROR_TARGET_WP1,
  PMINTRMSK,
  RPNSWREQ,
  SOFT_SCRATCH,
  SOFT_SCRATCH_15,
  UOS_RSA_SCRATCH0,
} from "../regs";
import type { Reg } from "../regs";
import { ArcError } from "../types";
import type { Card, Mapped } from "../types";
import { HEADER_BYTES } from "./file";
import type { GucFile } from "./file";
import { LOG, memoryOf, post } from "./memory";

// ---------------------------------------------------------------- WOPCM

const KIB = 1024;
/** All of it, for GuC to have its part of (xe/xe_wopcm.c:182, :192: 8 MiB either way on this card). */
const WOPCM_BYTES = 8192 * KIB;
/** At its end, for contexts of the hardware's; at its beginning, for nobody; and at GuC's beginning, with its stack. */
const CONTEXTS_BYTES = 36 * KIB;
const RESERVED_BYTES = 16 * KIB;
const GUC_RESERVED_BYTES = 16 * KIB;
const GUC_STACK_BYTES = 8 * KIB;
/** GuC's part as Linux has it without a HuC. */
export const WOPCM_BASE = RESERVED_BYTES;
export const WOPCM_SIZE = WOPCM_BYTES - CONTEXTS_BYTES - WOPCM_BASE;

/**
 * Its part of WOPCM, the memory only it and the hardware have: 0x4000 and
 * 0x7f3000 bytes (xe/xe_wopcm.c:210). What's locked, by the firmware or a
 * boot before without the power off between, can't be changed any more: it's
 * taken as it is if the code fits, and logged. Where one of the two is
 * locked and the other isn't, the locked one has to be what would be written.
 */
export function wopcm(card: Card, f: GucFile): void {
  const { regs, log } = card;
  const wrong = (why: string): never => {
    throw new ArcError(`WOPCM: ${why}`);
  };
  const size = regs.read(GUC_WOPCM_SIZE);
  const base = regs.read(DMA_GUC_WOPCM_OFFSET);
  const sizeLocked = (size & 1) !== 0;
  const baseLocked = (base & 1) !== 0;
  const isBase = (base & 0xffffc000) >>> 0;
  const isSize = (size & 0xfffff000) >>> 0;
  const both = sizeLocked && baseLocked;
  const useBase = both ? isBase : WOPCM_BASE;
  const useSize = both ? isSize : WOPCM_SIZE;
  const needs = HEADER_BYTES + f.ucode + GUC_RESERVED_BYTES + GUC_STACK_BYTES;
  if (
    useBase < RESERVED_BYTES ||
    useBase + useSize > WOPCM_BYTES - CONTEXTS_BYTES
  )
    wrong(`GuC's part is ${hex8(useBase)}+${hex8(useSize)}, which can't be`);
  if (useSize < needs) wrong(`${useSize} bytes, and GuC needs ${needs}`);
  if (both) {
    log.say(
      `WOPCM is locked already: ${hex8(isBase)}+${hex8(isSize)}, which will do`,
    );
    return;
  }
  // Whatever's written stays until the power is off: nothing that couldn't
  // be right, and the second only if the first was taken.
  if (sizeLocked && isSize !== WOPCM_SIZE)
    wrong(`its size is locked at ${hex8(isSize)}, and its beginning isn't`);
  if (baseLocked && isBase !== WOPCM_BASE)
    wrong(`its beginning is locked at ${hex8(isBase)}, and its size isn't`);
  if (!sizeLocked) {
    regs.write(GUC_WOPCM_SIZE, WOPCM_SIZE);
    const is = regs.read(GUC_WOPCM_SIZE);
    if ((is & 0xfffff001) >>> 0 !== WOPCM_SIZE + 1)
      wrong(`its size is ${hex8(is)} after ${hex8(WOPCM_SIZE)} was written`);
  }
  if (!baseLocked) {
    // Bit 1, "a HuC is loaded by GuC", stays 0.
    regs.write(DMA_GUC_WOPCM_OFFSET, WOPCM_BASE);
    const is = regs.read(DMA_GUC_WOPCM_OFFSET);
    if ((is & 0xffffc003) >>> 0 !== WOPCM_BASE + 1)
      wrong(
        `its beginning is ${hex8(is)} after ${hex8(WOPCM_BASE)} was written`,
      );
  }
  log.say(`WOPCM: GuC has ${hex8(WOPCM_BASE)}+${hex8(WOPCM_SIZE)}, locked`);
}

// ---------------------------------------------------------------- reset

const IN_RESET = 1;

/** GDRST's GuC alone, 5 ms at most, unless it's in reset already. */
export async function resetGuc(card: Card): Promise<void> {
  const { regs, log } = card;
  const before = regs.read(GUC_STATUS);
  if ((before & IN_RESET) !== 0) {
    log.say(`GuC is in reset (${hex8(before)})`);
    return;
  }
  log.say(`GuC was ${describeStatus(before)}: reset`);
  regs.write(GDRST, GRDOM_GUC);
  await regs.wait(GDRST, GRDOM_GUC, 0, 5);
  const after = regs.read(GUC_STATUS);
  if ((after & IN_RESET) === 0)
    throw new ArcError(
      `GuC isn't in reset after its reset: ${describeStatus(after)}`,
    );
}

// ----------------------------------------------------------------- load

/** GuC's 14 parameters: SOFT_SCRATCH_1 to _14. */
export type Parameters = {
  /** GGTT addresses. */
  readonly log: number;
  readonly ads: number;
  /** 0x10 lets a context's ring grow while it runs; 0x04 is SLPC. 0 at the first load. */
  readonly features: number;
  /** 0x800 where there are compute engines; 0 at the first load. */
  readonly workarounds: number;
};
export const FEATURE_SLPC = 0x04;
export const FEATURE_LITE_RESTORE = 0x10;
/** Render's and compute's contexts of different spaces don't run at once: GuC sees to it, not the hardware, which would stall them unseen (xe/xe_guc.c:192). */
export const WA_DUAL_QUEUE = 0x800;

/** It's there, news when it's half full, capture in MiB; and how big its parts are, less 1: 4 pages of crash dump (5:4), 16 of events (9:6), 1 MiB of capture (11:10). */
const LOG_FLAGS = 0x3f7;
/** No events, as without Linux's debugging (nobody here could read them); a crash is dumped all the same. */
const LOG_EVENTS_OFF = 0x40;

/** The 14, from SOFT_SCRATCH_1 on (xe/xe_guc_fwif.h, GUC_CTL_*). */
export function parameterWords(revision: number, p: Parameters): number[] {
  const words = new Array<number>(14).fill(0);
  words[0] = p.log + LOG_FLAGS;
  words[1] = p.workarounds;
  words[2] = p.features;
  words[3] = LOG_EVENTS_OFF;
  words[4] = (p.ads / 4096) * 2;
  words[5] = 0xe20b * 65536 + revision;
  return words;
}

/** Caches for what it reads (bits 1, 9, 10), its clock off while it's idle (15), and MOCS's uncached entry (27:24 = 3). */
const SHIM = 0x03008602;
const SPACE_GGTT = 0x00080000;
const SPACE_WOPCM = 0x00070000;
/** Where the code goes in GuC's WOPCM: its stack is below. */
const CODE_AT = 0x2000;
const DMA_START = 0x0001;
const DMA_GUC = 0x0010;
const READY = 0xf0;
const LOAD_MS = 3000;
/** The clock over which loading isn't safe (22019338487, xe/xe_guc_pc.c BMG_MERT_FREQ_CAP). */
const LOAD_MOST_MHZ = 2133;

/** Clocks are said in 50/3 MHz. */
export const mhz = (raw: number): number => Math.round((raw * 50) / 3);
export const rawClock = (m: number): number => Math.round((m * 3) / 50);

/**
 * The parameters, GUC_SHIM_CONTROL and what goes with it, the signature's
 * address, the DMA (100 ms), and GUC_STATUS until it's 0xf0 (3 s, as the
 * clock isn't raised for it: that would be a write more). An ArcError says
 * its boot ROM's and its kernel's codes in words.
 */
export async function load(
  card: Card,
  f: GucFile,
  firmware: Mapped,
  p: Parameters,
): Promise<void> {
  const { regs, log } = card;
  const asked = mhz(regs.read(RPNSWREQ) >>> 23);
  log.say(`the GT runs at ${clock(card)} MHz (asked for: ${asked})`);
  if (asked > LOAD_MOST_MHZ)
    log.say(`that's over ${LOAD_MOST_MHZ}, which Linux doesn't load it at`);

  regs.write(SOFT_SCRATCH[0], 0);
  parameterWords(card.facts.revision, p).forEach((v, i) =>
    regs.write(SOFT_SCRATCH[i + 1], v),
  );
  regs.write(GUC_SHIM_CONTROL, SHIM);
  regs.write(GT_PM_CONFIG, 1);
  regs.modify(PMINTRMSK, 1 << 9, 0);
  // The key is over 256 bytes, so it's its address that's told (xe/xe_guc.c:1055).
  regs.write(UOS_RSA_SCRATCH0, firmware.at + HEADER_BYTES + f.ucode);

  post(card);
  const began = timeNow();
  regs.write(DMA_ADDR_0_LOW, firmware.at);
  regs.write(DMA_ADDR_0_HIGH, SPACE_GGTT);
  regs.write(DMA_ADDR_1_LOW, CODE_AT);
  regs.write(DMA_ADDR_1_HIGH, SPACE_WOPCM);
  regs.write(DMA_COPY_SIZE, HEADER_BYTES + f.ucode);
  regs.masked(DMA_CTRL, DMA_GUC | DMA_START, DMA_GUC | DMA_START);
  try {
    await regs.wait(DMA_CTRL, DMA_START, 0, 100);
  } catch (e) {
    dumpGuc(card);
    throw e;
  }
  regs.masked(DMA_CTRL, DMA_GUC, 0);

  let status = -1;
  for (;;) {
    const s = regs.quietly(() => regs.read(GUC_STATUS));
    const ms = Math.round(timeNow() - began);
    if (s !== status)
      log.say(`GUC_STATUS ${hex8(s)} after ${ms} ms: ${describeStatus(s)}`);
    status = s;
    const end = ended(s);
    if (end === "ready") {
      if (ms > 200)
        log.say(
          `that's slow: ${clock(card)} MHz, held back by ${hex8(regs.read(GT0_PERF_LIMIT_REASONS))}`,
        );
      return;
    }
    if (end === "failed" || ms > LOAD_MS) {
      dumpGuc(card);
      throw new ArcError(
        `GuC doesn't start${end === "failed" ? "" : ` in ${LOAD_MS} ms`}: ${describeStatus(s)}`,
      );
    }
    await sleep(ms < 50 ? 1 : 10);
  }
}

const clock = (card: Card): number =>
  mhz(card.regs.read(MTL_MIRROR_TARGET_WP1) & 0x1ff);

// --------------------------------------------------------------- status

type Code = { readonly text: string; readonly bad?: boolean };
/** What its kernel says of itself (xe/abi/guc_errors_abi.h:57). */
const KERNEL: Readonly<Record<number, Code>> = {
  0x00: { text: "its kernel hasn't begun" },
  0x01: { text: "its kernel begins" },
  0x02: { text: "it's not for this card", bad: true },
  0x03: { text: "it's for cards that aren't sold", bad: true },
  0x04: { text: "it's not for this kind of GuC", bad: true },
  0x05: { text: "reads the hardware's table" },
  0x06: { text: "has read the hardware's table" },
  0x07: { text: "can't read the hardware's table", bad: true },
  0x08: { text: "the boot ROM's version is wrong for it", bad: true },
  0x10: { text: "starting (GDT)" },
  0x20: { text: "starting (IDT)" },
  0x30: { text: "starting (its interrupts)" },
  0x40: { text: "starting (GuC's interrupts)" },
  0x50: { text: "nearly there" },
  0x60: { text: "it had an error in a call", bad: true },
  0x70: { text: "it had an exception", bad: true },
  0x71: { text: "its parameters or its ADS are wrong", bad: true },
  0x72: { text: "PXP's teardown is on" },
  0x73: { text: "its memory's bounds are wrong", bad: true },
  0x74: { text: "a register it's to keep isn't one it may", bad: true },
  0x75: { text: "a workaround's key is wrong", bad: true },
  0x76: { text: "a feature's flag is wrong", bad: true },
  0xf0: { text: "running" },
};
/** What the boot ROM says of the firmware (the same file, :86). */
const ROM: Readonly<Record<number, Code>> = {
  0x13: { text: "there's no key for it", bad: true },
  0x1a: { text: "its key was found" },
  0x2b: { text: "it's not for cards that are sold", bad: true },
  0x50: { text: "the signature's wrong", bad: true },
  0x73: { text: "PAVP's check failed", bad: true },
  0x74: { text: "WOPCM is wrong", bad: true },
  0x75: { text: "it's at a wrong place", bad: true },
  0x76: { text: "jumped to it" },
  0x77: { text: "couldn't jump to it", bad: true },
  0x79: { text: "RC6's context is wrong", bad: true },
  0x7a: { text: "its memory's map is wrong", bad: true },
  0x7e: { text: "the boot ROM had an exception", bad: true },
};
const kernelOf = (status: number): number => (status >>> 8) & 0xff;
const romOf = (status: number): number => (status >>> 1) & 0x7f;

function ended(status: number): "ready" | "failed" | null {
  // All ones isn't "running", nor anything else GuC says.
  if (status >>> 0 === 0xffffffff) return "failed";
  if (kernelOf(status) === READY) return "ready";
  if (KERNEL[kernelOf(status)]?.bad || ROM[romOf(status)]?.bad) return "failed";
  return null;
}

/** GUC_STATUS for people: "running", "the signature's wrong (0x50)". */
export function describeStatus(status: number): string {
  if (status >>> 0 === 0xffffffff) return "all ones: the card is gone";
  const code = (n: number): string => `0x${n.toString(16).padStart(2, "0")}`;
  const [kernel, rom] = [kernelOf(status), romOf(status)];
  if (kernel === READY) return "running";
  if (ROM[rom]?.bad) return `${ROM[rom].text} (${code(rom)})`;
  if (kernel !== 0)
    return `${KERNEL[kernel]?.text ?? "its kernel is at something unknown"} (${code(kernel)})`;
  if ((status & IN_RESET) !== 0) return "in reset";
  if (rom !== 0)
    return `${ROM[rom]?.text ?? "its boot ROM is at something unknown"} (${code(rom)})`;
  return KERNEL[0].text;
}

/** What's looked at when it fails. SOFT_SCRATCH_13 is where it was, after an exception (xe/xe_guc.c:1125). */
const TELLING: readonly Reg[] = [
  GUC_STATUS,
  BOOT_HASH_CHK,
  GUC_HEADER_INFO,
  GUC_WOPCM_SIZE,
  DMA_GUC_WOPCM_OFFSET,
  UOS_RSA_SCRATCH0,
  DMA_ADDR_0_LOW,
  DMA_COPY_SIZE,
  DMA_CTRL,
  GUC_SHIM_CONTROL,
  SOFT_SCRATCH[1],
  SOFT_SCRATCH[5],
  SOFT_SCRATCH[13],
  SOFT_SCRATCH_15,
  GDRST,
  RPNSWREQ,
  MTL_MIRROR_TARGET_WP1,
  GT0_PERF_LIMIT_REASONS,
];

/** Everything there is to know of a GuC that failed, for the log: its registers, the channel's state, the crash dump's beginning. Never throws. */
export function dumpGuc(card: Card): void {
  const { regs, log } = card;
  /** Whether all of it is zeroes. */
  const words = (what: string, w: Uint32Array, at: number, n: number): void => {
    const row = Array.from(w.subarray(at, at + n));
    if (row.some((v) => v !== 0))
      log.say(`${what}: ${row.map(hex8).join(" ")}`);
  };
  try {
    log.say("GuC, as it is:");
    // Several in a line: this is what's photographed.
    const said: string[] = [];
    regs.quietly(() => {
      for (const r of TELLING)
        said.push(
          `${r.name} ${regs.gone || (r.needs !== "nothing" && !regs.held.has(r.needs)) ? "?" : hex8(regs.read(r))}`,
        );
    });
    for (let i = 0; i < said.length; i += 3)
      log.say(said.slice(i, i + 3).join("  "));
    const m = memoryOf(card);
    if (m === null || regs.gone) return;
    if (m.rings !== null) {
      words("ring to it (head, tail, status)", m.rings.words, 0, 3);
      words("ring from it", m.rings.words, 0x800 / 4, 3);
    }
    for (const line of m.said) log.say(line);
    // A crash writes both: how much there is, and it.
    words(
      "crash dump's state",
      m.log.words,
      LOG.state / 4 + LOG.stateWords,
      LOG.stateWords,
    );
    for (let i = 0; i < 64; i += 8)
      words(`crash dump +${hex8(i * 4)}`, m.log.words, LOG.crash / 4 + i, 8);
  } catch (e) {
    log.say(`no more can be said of it: ${e instanceof Error ? e.message : e}`);
  }
}
