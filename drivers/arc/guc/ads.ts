// The Additional Data Struct: what GuC reads as it starts (xe/xe_guc_ads.c,
// xe/xe_guc_fwif.h). One stretch of video memory, zeroed; addresses in it
// are GGTT ones. The offsets are the packed C structs', as a C compiler has
// them (kernel/tests/arc/guctest.mjs has its list).
//
//   0        guc_ads, and the structs after it (AFTER)
//   21820    the registers it keeps, 16 bytes each, an engine after the other
//   0xc000   the engines' first contexts, a class after the other
//   0x18000  workarounds' keys; a page
//   0x19000  an empty list, for all it might capture of a hang; a page
//   0x1a000  its private data
import { COMPUTE } from "../engines";
import type { Engine } from "../engines";
import { CCS_MODE } from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import type { GucFile } from "./file";
import { memoryOf, pages, post, share, zero } from "./memory";
import type { Shared } from "./memory";
import type { SavedRegister } from "./guc";

export const CLASSES = 16;
export const INSTANCES = 32;
/** struct guc_ads, and what follows it. */
export const ADS = {
  /** {u32 address, u16 count, u16 0} for each class and instance. */
  registers: 0,
  policies: 4100,
  systemInfo: 4104,
  goldenContexts: 4116,
  goldenSizes: 4180,
  privateData: 4244,
  faultQueues: 4248,
  captureInstance: 4252,
  captureClass: 4380,
  captureGlobal: 4508,
  keysLow: 4516,
  keysHigh: 4520,
  keysSize: 4524,
  size: 4572,
} as const;
/** The structs after it, from the block's beginning. */
export const AFTER = {
  policies: 4572,
  systemInfo: 4668,
  engineUsage: 5308,
  faultParameters: 21692,
  registerLists: 21820,
} as const;
/** And the rest, whose places Linux works out and here are always the same. */
export const REST = {
  goldens: 0xc000,
  keys: 0x18000,
  capture: 0x19000,
  privateData: 0x1a000,
} as const;
/** In guc_policies: after 16 words of queues' depths (0). */
const POLICY = { promote: 64, valid: 68, items: 72 } as const;
/** In guc_gt_system_info: a byte for each class and logical instance; then a word for each class. */
const INFO = { mapping: 0, enabled: 512 } as const;
/** In guc_um_init_params: 64 bits of timeout, and three queues of 32 bytes: {u64 address in video memory, u32 in the GGTT, u32 bytes}. */
const FAULT = { timeout: 0, queues: 32, queueBytes: 32 } as const;

/** Workarounds it's told of, each a key without a value (xe/xe_guc_ads.c:328, those for 20.01): 18024947630, 16022287689, 14022293748 with 22019794406, 16026508708. Multi-queue's (0x5001) isn't sent: Linux's default is on. */
export const WORKAROUND_KEYS = [0x9005, 0x9007, 0x9009, 0x900b] as const;

/** A page fault's, its answer's, and access counters'. */
const FAULT_QUEUES = 3;
const FAULT_QUEUE_BYTES = 65536;
/** A context's image before the engine's own state: 96 words that are the ring's (xe/xe_lrc.c xe_lrc_reg_size). GuC restores what's after them. */
const RING_STATE_BYTES = 384;
/** Its status page, which is in the golden image, too. */
const STATUS_BYTES = 4096;
/** What's written to a list's flags (xe/abi/guc_capture_abi.h:54). */
const MASKED = 1;
const STEERED = 2;

export type Ads = Shared;

/** The block (the same one for each load), zeroed again: what GuC left there is of no use to it after a reset. */
function empty(card: Card, f: GucFile): Ads {
  const m = memoryOf(card)!;
  if (m.ads === null)
    m.ads = share(card, REST.privateData + pages(f.privateData), "GuC's ADS");
  else zero(card, m.ads);
  return m.ads;
}

/** What both have: policies, no engines, its private data (9 MiB). */
function begin(card: Card, f: GucFile): Ads {
  const ads = empty(card, f);
  const { words } = ads;
  const at = ads.mapped.at;
  const set = (offset: number, v: number): void => {
    words[offset / 4] = v;
  };
  set(ADS.policies, at + AFTER.policies);
  set(ADS.systemInfo, at + AFTER.systemInfo);
  set(ADS.privateData, at + REST.privateData);
  set(AFTER.policies + POLICY.promote, 500000);
  set(AFTER.policies + POLICY.items, 15);
  set(AFTER.policies + POLICY.valid, 1);
  // 32 is no instance.
  for (let i = 0; i < (CLASSES * INSTANCES) / 4; i++)
    words[(AFTER.systemInfo + INFO.mapping) / 4 + i] = 0x20202020;
  return ads;
}

/** Bare: for the load that only says the hardware's table. */
export function firstAds(card: Card, f: GucFile): Ads {
  const ads = begin(card, f);
  post(card);
  return ads;
}

/** Where each class's golden context is in the block, and its bytes: those of `engines`, in the order of GuC's numbers. */
export function goldenPlaces(
  engines: readonly Engine[],
): Map<number, { at: number; size: number }> {
  const places = new Map<number, { at: number; size: number }>();
  let at: number = REST.goldens;
  for (let c = 0; c < CLASSES; c++) {
    const e = engines.find((x) => x.gucClass === c);
    if (e === undefined) continue;
    const size = STATUS_BYTES + e.state;
    places.set(c, { at, size });
    at += pages(size);
  }
  if (at > REST.keys) throw new ArcError("the golden contexts are too big");
  return places;
}

/** What GuC keeps for an engine: what was set (setUpEngines), each once, and those Linux adds itself (xe/xe_guc_ads.c:828): the status page's address, the interrupts' mask, the idle delay, and on the first of render's domain CCS_MODE, which is set only after this. */
export function keptRegisters(
  e: Engine,
  engines: readonly Engine[],
  saved: readonly SavedRegister[],
): SavedRegister[] {
  const kept = new Map<number, SavedRegister>();
  for (const s of saved) kept.set(s.at, s);
  const plain = (at: number, masked: boolean): void => {
    if (!kept.has(at)) kept.set(at, { at, masked, group: null, instance: 0 });
  };
  plain(e.regs.statusPage.at, false);
  plain(e.regs.interruptMask.at, false);
  plain(e.regs.idleDelay.at, false);
  if (
    e.name === "rcs0" &&
    engines.filter((x) => x.gucClass === COMPUTE).length > 1
  )
    plain(CCS_MODE.at, true);
  return [...kept.values()];
}

/** Whole: the engines with their logical numbers (bcs8 is instance 8 and logical 1), the registers it saves for each, and queues for page faults, which never come. Capture lists are one page of zeroes. */
export function fullAds(
  card: Card,
  f: GucFile,
  engines: readonly Engine[],
  saved: ReadonlyMap<Engine, readonly SavedRegister[]>,
): Ads {
  const ads = begin(card, f);
  const { words } = ads;
  const base = ads.mapped.at;
  const set = (offset: number, v: number): void => {
    words[offset / 4] = v;
  };

  // The engines there are: a mask by the hardware's numbers, and those by
  // the logical ones. (Bytes, put together here: a byte is never read back
  // from video memory to change its word.)
  const enabled = new Array<number>(CLASSES).fill(0);
  const mapping = new Uint8Array(CLASSES * INSTANCES).fill(INSTANCES);
  for (const e of engines) {
    enabled[e.gucClass] |= 1 << e.instance;
    const i = e.gucClass * INSTANCES + e.logical;
    if (mapping[i] !== INSTANCES)
      throw new ArcError(`two engines are ${e.gucClass}'s number ${e.logical}`);
    mapping[i] = e.instance;
  }
  const mappingWords = new Uint32Array(mapping.buffer);
  mappingWords.forEach((v, i) =>
    set(AFTER.systemInfo + INFO.mapping + i * 4, v),
  );
  enabled.forEach((v, i) =>
    set(AFTER.systemInfo + INFO.enabled + i * 4, v >>> 0),
  );

  // What it sets again after an engine's reset. One that's missing here is a
  // workaround that's lost then.
  let at: number = AFTER.registerLists;
  for (const e of engines) {
    const list = keptRegisters(e, engines, saved.get(e) ?? []);
    const header = ADS.registers + (e.gucClass * INSTANCES + e.instance) * 8;
    set(header, base + at);
    set(header + 4, list.length);
    if (at + list.length * 16 > REST.goldens)
      throw new ArcError("too many registers for GuC to keep");
    for (const r of list) {
      set(at, r.at);
      set(
        at + 8,
        (r.masked ? MASKED : 0) |
          (r.group !== null
            ? STEERED | (r.group << 12) | (r.instance << 20)
            : 0),
      );
      at += 16;
    }
    card.log.say(`GuC keeps ${list.length} registers of ${e.name}`);
  }

  // Zeroes until giveGoldens.
  for (const [c, place] of goldenPlaces(engines)) {
    set(ADS.goldenContexts + c * 4, base + place.at);
    set(ADS.goldenSizes + c * 4, place.size - STATUS_BYTES - RING_STATE_BYTES);
  }

  WORKAROUND_KEYS.forEach((k, i) => set(REST.keys + i * 4, k * 65536));
  set(ADS.keysLow, base + REST.keys);
  set(ADS.keysHigh, 0);
  set(ADS.keysSize, WORKAROUND_KEYS.length * 4);

  // Physical functions' and virtual ones' (0, 1), of the 6 classes capture has.
  for (let owner = 0; owner < 2; owner++) {
    for (let c = 0; c < 6; c++) {
      const i = (owner * CLASSES + c) * 4;
      set(ADS.captureClass + i, base + REST.capture);
      set(ADS.captureInstance + i, base + REST.capture);
    }
    set(ADS.captureGlobal + owner * 4, base + REST.capture);
  }

  // The hardware writes these itself, not GuC: uncached, as Linux has them
  // (XE_BO_FLAG_NEEDS_UC).
  const m = memoryOf(card)!;
  m.faults ??= share(
    card,
    FAULT_QUEUES * FAULT_QUEUE_BYTES,
    "page faults",
    "display",
    FAULT_QUEUE_BYTES,
  );
  const faults = AFTER.faultParameters;
  set(ADS.faultQueues, base + faults);
  set(faults + FAULT.timeout, 0xffffffff);
  set(faults + FAULT.timeout + 4, 0xffffffff);
  for (let i = 0; i < FAULT_QUEUES; i++) {
    const q = faults + FAULT.queues + i * FAULT.queueBytes;
    const v = m.faults.block.at + i * FAULT_QUEUE_BYTES;
    set(q, v % 4294967296);
    set(q + 4, Math.floor(v / 4294967296));
    set(q + 8, m.faults.mapped.at + i * FAULT_QUEUE_BYTES);
    set(q + 12, FAULT_QUEUE_BYTES);
  }
  post(card);
  return ads;
}
