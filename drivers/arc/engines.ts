// The engines there are, and what each needs set before anything runs on it.
import { COMMAND_BUS_MASTER } from "@/hw/pci/pci";
import { MOCS_CACHED, MOCS_UNCACHED } from "./cache";
import { steeringOf } from "./gt";
import type { SavedRegister } from "./guc/guc";
import {
  CCS_MODE,
  ENGINE_REGS,
  HALF_SLICE_CHICKEN7,
  LSC_CHICKEN_BIT_0,
  LSC_CHICKEN_BIT_0_UDW,
  RCU_MODE,
  ROW_CHICKEN,
  ROW_CHICKEN3,
  ROW_CHICKEN4,
  RPM_CONFIG0,
  RT_CTRL,
  TDL_CHICKEN,
  TDL_TSL_CHICKEN,
} from "./regs";
import type { EngineName, EngineRegs, Reg } from "./regs";
import { ArcError } from "./types";
import type { Card, Mapped, Topology } from "./types";

/** GuC's numbers for their kinds, which aren't Linux's or DRM's. */
export const RENDER = 0;
export const COPY = 3;
export const COMPUTE = 4;

export type Engine = {
  readonly name: EngineName;
  readonly regs: EngineRegs;
  readonly gucClass: typeof RENDER | typeof COPY | typeof COMPUTE;
  /** The hardware's number of it in its class, and GuC's. */
  readonly instance: number;
  readonly logical: number;
  /** Bytes of a context's registers (xe/xe_lrc.c:93). */
  readonly state: number;
  /** Who may have work done by it: programs (rcs0, bcs0, ccs0), the driver alone (bcs8, as Linux keeps the last copy engine), or nobody (ccs1: ccs0 has all slices). GuC is told of all. */
  readonly use: "programs" | "driver" | "nobody";
};

const PAGE = 4096;

/** `ccs`: the fuses' compute engines (Topology.ccs). */
export function enginesOf(ccs: number): Engine[] {
  const all: Engine[] = [
    {
      name: "rcs0",
      regs: ENGINE_REGS.rcs0,
      gucClass: RENDER,
      instance: 0,
      logical: 0,
      state: 3 * PAGE,
      use: "programs",
    },
    {
      name: "bcs0",
      regs: ENGINE_REGS.bcs0,
      gucClass: COPY,
      instance: 0,
      logical: 0,
      state: PAGE,
      use: "programs",
    },
    // (The first of the others there are: bcs1 to bcs7 aren't on this card.)
    {
      name: "bcs8",
      regs: ENGINE_REGS.bcs8,
      gucClass: COPY,
      instance: 8,
      logical: 1,
      state: PAGE,
      use: "driver",
    },
  ];
  let logical = 0;
  for (const [instance, name] of (["ccs0", "ccs1"] as const).entries()) {
    if ((ccs & (1 << instance)) === 0) continue;
    all.push({
      name,
      regs: ENGINE_REGS[name],
      gucClass: COMPUTE,
      instance,
      logical,
      state: 2 * PAGE,
      use: logical === 0 ? "programs" : "nobody",
    });
    logical++;
  }
  return all;
}

/** Bits of LSC_CHICKEN_BIT_0 and its upper half, by their workarounds: 18032247524 and 14019811474; 16018712365 and 14018471104. */
const LSC_BITS = (1 << 13) | (1 << 26);
const LSC_UPPER_BITS = (1 << 15) | (1 << 12);
/** RING_FORCE_TO_NONPRIV's first two on the render engine (14024997852, xe/xe_reg_whitelist.c:93): FF_MODE and VFLSKPD, which Mesa sets. Reads and writes, one register each. */
const ALLOWED = [0x6210, 0x62a8] as const;

/** A tick of the idle delay is 8 of the timestamps' (xe/xe_hw_engine.c:597), whose length is the crystal's to say (xe/xe_gt_clock.c:18), in picoseconds. */
const TIMESTAMP_PS = [83333, 52083, 52083, 80000] as const;
/** RING_PWRCTX_MAXCNT's unit, and the least the idle delay may be (14025941587), in nanoseconds. */
const MAXCOUNT_NS = 640;
const IDLE_NS = 5000;

/**
 * What RING_IDLEDLY has to be: 5 µs at least (14025941587), but shorter
 * than RING_PWRCTX_MAXCNT, and without bit 31 (16023105232, which comes
 * first): xe/xe_hw_engine.c:593. The same as it was where nothing's wrong
 * with it.
 */
export function idleDelay(
  value: number,
  maxCount: number,
  crystal: number,
): number {
  const tick = 8 * TIMESTAMP_PS[crystal & 3];
  const most = (maxCount & 0xfffff) * MAXCOUNT_NS;
  const inhibits = value >= 0x80000000;
  let ns = Math.round(((value & 0x1fffff) * tick) / 1000);
  let change = inhibits;
  let clamped = false;
  if (ns < IDLE_NS) {
    ns = IDLE_NS;
    change = true;
  }
  if (ns >= most) {
    ns = most === 0 ? 0 : most - 1;
    clamped = change = true;
  }
  if (!change) return value;
  let ticks = clamped
    ? Math.floor((ns * 1000) / tick)
    : Math.ceil((ns * 1000) / tick);
  // (Rounded up it may be too long again.)
  if (!clamped && ticks * tick >= most * 1000)
    ticks = Math.floor(((most - 1) * 1000) / tick);
  return ((value & 0x7fe00000) | (ticks & 0x1fffff)) >>> 0;
}

/** Whether a group of four cores between others has none (xe/xe_gt_topology.c:337): Linux counts from -1, so the first one's counts, too. */
export function groupsMissing(t: Topology): boolean {
  let last = -1;
  for (let core = 0; core < 96; core++) {
    const bit = 1 << (core % 32);
    const word = core >>> 5;
    if ((((t.geometry[word] ?? 0) | (t.compute[word] ?? 0)) & bit) === 0)
      continue;
    const group = core >>> 2;
    if (group - last > 1) return true;
    last = group;
  }
  return false;
}

/** The step `fuses`'. */
export function topologyOf(card: Card): Topology {
  if (card.topology === null) throw new ArcError("the fuses weren't read");
  return card.topology;
}

/** (It's done again if cores turn out to be grouped otherwise: arc.ts.) */
const pagesOf = new WeakMap<Card, Mapped>();
function statusPages(card: Card, count: number): Mapped {
  let mapped = pagesOf.get(card);
  if (mapped === undefined) {
    const b = card.vram.take(count * PAGE, PAGE, "status pages");
    card.vram.clear(b);
    const piece = { at: b.at, size: b.size, system: false };
    mapped = card.ggtt.map([piece], "cached", "status pages");
    pagesOf.set(card, mapped);
  }
  return mapped;
}

/**
 * Step `engines`: each one's registers (xe/xe_hw_engine.c's engine_sr, the
 * workarounds of engine_was and engine_tunings, a status page, the idle
 * delay of 16023105232 and 14025941587, what programs may write), read back.
 * What's returned is what GuC sets again after an engine's reset: every
 * register that was set here, RING_IMR, and CCS_MODE, which computeMode() sets.
 */
export function setUpEngines(
  card: Card,
  engines: readonly Engine[],
): Map<Engine, SavedRegister[]> {
  const { regs, log } = card;
  const topology = topologyOf(card);
  const saved = new Map<Engine, SavedRegister[]>();
  const mapped = statusPages(card, engines.length);
  const crystal = (regs.read(RPM_CONFIG0) >>> 3) & 7;
  if (crystal >= TIMESTAMP_PS.length)
    throw new ArcError(`RPM_CONFIG0 has a crystal nobody knows (${crystal})`);

  for (const [i, e] of engines.entries()) {
    const list: SavedRegister[] = [];
    saved.set(e, list);
    const save = (r: Reg): void => {
      if (list.some((s) => s.at === r.at)) return;
      const to = r.steered ? steeringOf(topology, r) : null;
      if (r.steered && to === null)
        throw new ArcError(`${r.name}: nobody knows where to read it`);
      list.push({
        at: r.at,
        masked: r.masked,
        group: to?.group ?? null,
        instance: to?.instance ?? 0,
      });
    };
    /** Those bits on, in a masked register or another. */
    const on = (r: Reg, bits: number): void => {
      if (r.masked) regs.masked(r, bits, bits);
      else regs.modify(r, 0, bits);
      const now = regs.read(r);
      // A workaround that isn't taken isn't the end of it, but it's told.
      if ((now & bits) !== (bits | 0))
        log.say(`${r.name} didn't take ${hex(bits)}: it's ${hex(now)}`);
      save(r);
    };
    const { regs: r } = e;
    // The MOCS index of commands that give none: uncached, but what compute
    // reads (xe/xe_hw_engine.c:400).
    const reads = e.gucClass === COMPUTE ? MOCS_CACHED : MOCS_UNCACHED;
    regs.masked(r.commandCache, 0x3f7e, (MOCS_UNCACHED << 8) | (reads << 1));
    save(r.commandCache);
    regs.write(r.statusMask, 0xffffffff);
    save(r.statusMask);
    on(r.mode, 1 << 3);
    on(r.chicken, (1 << 7) | (1 << 14) | (1 << 15));
    on(r.psmi, 1 << 12);
    if (e.gucClass === RENDER) {
      // Compute engines on, each with the slices CCS_MODE gives it.
      on(RCU_MODE, 0x3);
      on(LSC_CHICKEN_BIT_0, LSC_BITS);
      on(LSC_CHICKEN_BIT_0_UDW, LSC_UPPER_BITS);
      on(ROW_CHICKEN3, 1 << 14);
      on(ROW_CHICKEN4, 1 << 9);
      on(ROW_CHICKEN, 1 << 1);
      on(TDL_TSL_CHICKEN, (1 << 6) | (1 << 12));
      on(HALF_SLICE_CHICKEN7, 1 << 6);
      on(RT_CTRL, 1 << 10);
      if (groupsMissing(topology)) on(TDL_CHICKEN, 1 << 5);
      ALLOWED.forEach((at, slot) => {
        regs.write(r.allowed[slot], at);
        save(r.allowed[slot]);
      });
    }

    const page = mapped.at + i * PAGE;
    regs.write(r.statusPage, page);
    // (Linux only writes it: that it reads otherwise is told, and no more.)
    const is = regs.read(r.statusPage);
    if (is !== page)
      log.say(`${r.statusPage.name} reads ${hex(is)}, not ${hex(page)}`);
    save(r.statusPage);
    save(r.interruptMask);
    if (e.gucClass === RENDER && engines.some((x) => x.gucClass === COMPUTE))
      save(CCS_MODE);

    const was = regs.read(r.idleDelay);
    const most = regs.read(r.maxCount);
    const delay = idleDelay(was, most, crystal);
    if (delay !== was) regs.write(r.idleDelay, delay);
    save(r.idleDelay);
    log.say(
      `${e.name}: status page ${hex(page)}, idle delay ${hex(was)} > ${hex(delay)} (at most ${hex(most)}), ${list.length} registers for GuC`,
    );
  }
  return saved;
}

/** CCS_MODE's lower half: every slice there is is the first compute engine's (xe/xe_gt_ccs_mode.c:19), three bits each; 7 is nobody's. */
export function sliceModes(ccs: number): number {
  let mode = 0xfff;
  let first = 0;
  while (first < 4 && (ccs & (1 << first)) === 0) first++;
  for (let slice = 0; slice < 4; slice++)
    if ((ccs & (1 << slice)) !== 0)
      mode = (mode & ~(7 << (slice * 3))) | (first << (slice * 3));
  return mode;
}

/** All slices are ccs0's: after GuC is loaded, before the first compute job (which shows whether it was taken; Linux only writes it). */
export function computeMode(card: Card): void {
  const { ccs } = topologyOf(card);
  if (ccs === 0) return;
  const mode = sliceModes(ccs);
  card.regs.masked(CCS_MODE, 0xfff, mode);
  const is = card.regs.read(CCS_MODE) & 0xfff;
  if (is !== mode) card.log.say(`CCS_MODE reads ${hex(is)}, not ${hex(mode)}`);
}

export const hex = (n: number): string =>
  `0x${(n >>> 0).toString(16).padStart(8, "0")}`;

/** Everything an engine says of itself, for the log of a hang. */
export function dumpEngine(card: Card, e: Engine): void {
  const { regs, log } = card;
  const r = e.regs;
  const command = card.dev.pci?.config.u16(4) ?? 0;
  log.say(
    `${e.name} (bus master ${(command & COMMAND_BUS_MASTER) !== 0 ? "on" : "off"}):`,
  );
  const lines: readonly (readonly Reg[])[] = [
    [r.head, r.tail, r.start, r.ctl],
    [r.activeHeadUpper, r.activeHead, r.batchUpper, r.batch],
    [r.command, r.done, r.error, r.errorState],
    [r.statusLow, r.statusHigh, r.context, r.mode],
  ];
  for (const line of lines)
    try {
      const values = regs.quietly(() => line.map((x) => regs.read(x)));
      log.say(
        line
          .map((x, i) => `${x.name.replace(/\(.*/, "")} ${hex(values[i])}`)
          .join(", "),
      );
    } catch (error) {
      log.say(`it can't be read: ${(error as Error).message}`);
      return;
    }
}
