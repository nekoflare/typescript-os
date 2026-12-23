// GuC, the microcontroller that hands contexts to the engines: what the rest
// of the driver has of it. It's given everything in video memory (its
// firmware, its log, its data, both ways of the channel), so that nothing of
// the machine's memory is touched by the card until the step `dma`.
//
//   file.ts     its firmware's file
//   memory.ts   its part of video memory
//   load.ts     getting it to run, twice: bare, for its hardware table, then whole
//   ads.ts      what it's given to read as it starts (the ADS)
//   channel.ts  messages both ways (the CTB), and those by registers before
//   submit.ts   contexts: registered, run, stopped
//   slpc.ts     clocks by it, if arc.slpc=on
//
// The media GT's GuC is never loaded, and no other firmware is (HuC, GSC,
// DMC, the fan's tables).
import { timeNow } from "jsos:intrinsics";
import { timer } from "@/hw/wait";
import { invalidateDirectly } from "../cache";
import { COMPUTE } from "../engines";
import type { Engine } from "../engines";
import { ArcError } from "../types";
import type { Card } from "../types";
import { firstAds, fullAds, goldenPlaces } from "./ads";
import { ROOM, askByRegisters, openChannel } from "./channel";
import type { Channel } from "./channel";
import type { GucFile } from "./file";
import {
  FEATURE_LITE_RESTORE,
  FEATURE_SLPC,
  WA_DUAL_QUEUE,
  dumpGuc,
  load,
  resetGuc,
  wopcm,
} from "./load";
import { makeMemory, memoryOf, post, zero } from "./memory";
import { contexts } from "./submit";
import type { Contexts } from "./submit";

/** For GuC, as Linux has them: 0 the kernel's own and urgent, 1 high, 2 ordinary (Linux gives ordinary queues this one), 3 low. */
export type Priority = 0 | 1 | 2 | 3;

export interface Guc {
  readonly file: GucFile;
  /** Its table of the hardware (hwconfig), which Mesa asks for. */
  readonly table: Uint8Array;
  /** A message that's answered: what's answered, 28 bits and the words after them. An ArcError if it's refused, or not answered in `ms` (1000). */
  ask(words: readonly number[], ms?: number): Promise<number[]>;
  /** One that isn't, or whose answer comes as news: `room` is the words that takes, kept free for it. Waits while there's no room. */
  tell(words: readonly number[], room?: number): Promise<void>;
  /** Reads what it said: at an interrupt. (It's looked every 100 ms besides, and every ms while something's expected.) */
  poll(): void;
  /** The TLB forgets the GGTT, or all of the address space of that number. Resolves when it says so; if it doesn't in 2250 ms, that's onLost, and it rejects: what was mapped stays taken then. */
  invalidate(what: "ggtt" | number): Promise<void>;
  /** A context: `descriptor` is of context.ts, `id` ours (0 to 65534), `mask` its engines of the class, by their logical numbers. */
  register(c: {
    id: number;
    gucClass: number;
    mask: number;
    descriptor: number;
    priority: Priority;
  }): Promise<void>;
  /** There's more in its ring; its tail is in the context already, and post()ed. */
  submit(id: number): Promise<void>;
  /** It's stopped (`now`: within 1 µs, which resets the engine if it has to) and forgotten: only then is its memory free. If it rejects, its memory never is. */
  stop(id: number, now: boolean): Promise<void>;
  /** GuC took a context off an engine by a reset, or its addresses led nowhere: it's banned, and has to be stopped. */
  onReset: (id: number, why: string) => void;
  /** GuC doesn't answer, or crashed. Once. */
  onLost: (why: string) => void;
  /** Reset, and loaded again, while it has no contexts (slpc.ts). Not once it's lost, but during trying(). */
  reload(slpc: boolean): Promise<void>;
  /** `f`, which it may not survive: if it's lost meanwhile, `f`'s promises say so, and not onLost, and it can be loaded again. */
  trying<T>(f: () => Promise<T>): Promise<T>;
  /** Whoever gives the GPU up calls this first: nothing's told or read any more, whoever waits hears why, and onLost isn't called. Doesn't wait. */
  close(why: string): void;
}

/** What GuC sets again after it reset an engine: a register, whether masked, and which copy. */
export type SavedRegister = {
  readonly at: number;
  readonly masked: boolean;
  /** Null: it isn't steered. */
  readonly group: number | null;
  readonly instance: number;
};

// ----------------------------------------------------- the hardware's table

const GET_TABLE = 0x4100;
const TABLE_MOST = 65536;

/** The table's entries: a number, how many words, and those (xe/xe_guc_hwconfig.c:123). Throws if they don't add up. */
export function tableEntries(table: Uint8Array): Map<number, number[]> {
  const w = new Uint32Array(table.length >>> 2);
  new Uint8Array(w.buffer).set(table.subarray(0, w.length * 4));
  const entries = new Map<number, number[]>();
  for (let i = 0; i < w.length;) {
    const n = w[i + 1];
    if (i + 2 > w.length || i + 2 + n > w.length)
      throw new ArcError(`the hardware's table ends in entry ${w[i]}`);
    entries.set(w[i], Array.from(w.subarray(i + 2, i + 2 + n)));
    i += 2 + n;
  }
  return entries;
}

async function readTable(card: Card): Promise<Uint8Array> {
  const { page } = memoryOf(card)!;
  const [size] = await askByRegisters(card, [GET_TABLE, 0, 0, 0]);
  if (size === 0 || size > TABLE_MOST || size % 4 !== 0)
    throw new ArcError(`the hardware's table has ${size} bytes`);
  await askByRegisters(card, [GET_TABLE, page.mapped.at, 0, size]);
  const words = page.words.slice(0, size / 4);
  const table = new Uint8Array(words.buffer);
  const entries = tableEntries(table);
  card.log.say(`the hardware's table: ${size} bytes, ${entries.size} entries`);
  let line = "";
  for (const [k, v] of entries) {
    line += ` ${k}=${v.map((x) => x.toString(16)).join(",")}`;
    if (line.length < 90) continue;
    card.log.say(line);
    line = "";
  }
  if (line !== "") card.log.say(line);
  return table;
}

// ----------------------------------------------------------- the two loads

/**
 * Step `guc-first`: WOPCM (wopcm() in load.ts), the TLB told, GuC in reset,
 * the firmware loaded with next to nothing in its ADS: it runs, and says its
 * hardware table, which is what's returned. The best boot to see alone.
 */
export async function firstLoad(card: Card, f: GucFile): Promise<Uint8Array> {
  wopcm(card, f);
  const m = makeMemory(card, f);
  const ads = firstAds(card, f);
  await card.ggtt.settled();
  await resetGuc(card);
  await load(card, f, m.firmware.mapped, {
    log: m.log.mapped.at,
    ads: ads.mapped.at,
    features: 0,
    workarounds: 0,
  });
  try {
    return await readTable(card);
  } catch (e) {
    dumpGuc(card);
    throw e;
  }
}

// Messages (xe/abi/guc_actions_abi.h).
const INVALIDATE = 0x7000;
/**
 * Everything in flight is done first (15:8 = 0), and caches are flushed (31);
 * 7:0 is what: 3, the GGTT for GuC; 1, addresses of a space: its number, where
 * they begin, and the power of two of the pages. Linux says nothing else on a
 * B580 (xe/xe_guc_tlb_inval.c:174, xe/xe_tlb_inval.c:356): there's a kind 0,
 * all, too, and a message 0x7002, which a B580's GuC doesn't know.
 */
const FLUSH = 0x80000000;
/** All 48 bits of addresses, in pages: 2^36. */
const SPACE_PAGES = 36;
const OPT_IN = 0x550e;
/** A bad address's type is said (0x4001), and a context waiting for a semaphore makes way for others (0x4003): xe/xe_guc.c:630. */
const OPT_INS = [0x40010000, 0x40030000] as const;
const SET_SCHEDULING = 0x0509;
/** Of each 80 ms, render has 20 % at least, whatever compute does (xe/xe_guc_submit.c:331). */
const RENDER_YIELD = [0x10010002, 80, 20] as const;

/** 250 ms for the hardware, and twice what a full ring takes (xe/xe_guc_tlb_inval.c:333). */
const TLB_MS = 2250;
/** Their numbers are 1 to this. */
const TLB_LAST = 0xfffff;

class Running implements Guc {
  onReset: (id: number, why: string) => void = () => {};
  onLost: (why: string) => void = () => {};

  private channel: Channel | null = null;
  private contexts: Contexts | null = null;
  private lost: string | null = null;
  private tlb = 0;
  private readonly forgetting = new Map<number, () => void>();
  /** Loading, or trying(): what goes wrong is whoever's that does it, not onLost's. */
  private loading = false;
  /** It was lost then, so it may be loaded again. */
  private again = false;

  constructor(
    readonly card: Card,
    readonly file: GucFile,
    readonly engines: readonly Engine[],
    private readonly saved: ReadonlyMap<Engine, readonly SavedRegister[]>,
    readonly table: Uint8Array,
  ) {}

  /** The channel, or an ArcError if there isn't one. */
  private get ring(): Channel {
    if (this.lost !== null) throw new ArcError(this.lost, this.card.regs.gone);
    if (this.channel === null) throw new ArcError("GuC isn't loaded");
    return this.channel;
  }

  async reload(slpc: boolean): Promise<void> {
    const { card, file, engines } = this;
    if (this.lost !== null && !this.again) throw new ArcError(this.lost);
    if (this.contexts !== null && this.contexts.count > 0)
      throw new ArcError("GuC has contexts: it can't be loaded again");
    this.loading = true;
    try {
      this.channel?.close("GuC is loaded again");
      this.contexts?.fail("GuC is loaded again");
      this.channel = null;
      this.contexts = null;
      this.lost = null;
      this.again = false;
      const m = makeMemory(card, file);
      card.ggtt.invalidate = () => invalidateDirectly(card);
      await resetGuc(card);
      zero(card, m.log);
      const ads = fullAds(card, file, engines, this.saved);
      await card.ggtt.invalidate();
      const computes = engines.some((e) => e.gucClass === COMPUTE);
      this.stillOurs();
      await load(card, file, m.firmware.mapped, {
        log: m.log.mapped.at,
        ads: ads.mapped.at,
        features: FEATURE_LITE_RESTORE | (slpc ? FEATURE_SLPC : 0),
        workarounds: computes ? WA_DUAL_QUEUE : 0,
      });
      this.stillOurs();
      try {
        await this.talk(computes);
      } catch (e) {
        // (If it was lost, that has dumped it.)
        if (this.lost === null) dumpGuc(card);
        throw e;
      }
    } catch (e) {
      const why = `GuC isn't loaded: ${e instanceof Error ? e.message : e}`;
      this.again = false;
      this.close(why);
      throw e;
    } finally {
      this.loading = false;
    }
  }

  /** Throws if close() was called while something was waited for. */
  private stillOurs(): void {
    if (this.lost !== null) throw new ArcError(this.lost);
  }

  async trying<T>(f: () => Promise<T>): Promise<T> {
    this.loading = true;
    try {
      return await f();
    } finally {
      this.loading = false;
    }
  }

  /** The channel, and what's told first. */
  private async talk(computes: boolean): Promise<void> {
    const { card } = this;
    const channel = await openChannel(card);
    this.channel = channel;
    channel.onBroken = (why) => this.lose(why);
    channel.news.set(0x7001, ([n]) => {
      const done = this.forgetting.get(n);
      if (done === undefined) card.log.say(`the TLB forgot ${n}, unasked`);
      else {
        this.forgetting.delete(n);
        done();
      }
    });
    channel.news.set(0x8004, () => this.lose("GuC crashed"));
    channel.news.set(0x8005, () => this.lose("GuC had an exception"));
    // Nobody reads its log or what it captured.
    channel.news.set(0x8002, () => {});
    channel.news.set(0x8003, () => {});
    this.contexts = contexts(
      channel,
      (id, why) => this.onReset(id, why),
      (why) => this.lose(why),
      (line) => card.log.say(line),
    );

    const { page } = memoryOf(card)!;
    OPT_INS.forEach((k, i) => (page.words[i] = k));
    post(card);
    await channel.ask([OPT_IN, page.mapped.at, 0, OPT_INS.length]);
    if (computes) await channel.ask([SET_SCHEDULING, ...RENDER_YIELD]);
    const began = timeNow();
    await this.invalidate("ggtt");
    card.log.say(
      `GuC told the TLB to forget the GGTT, in ${(timeNow() - began).toFixed(1)} ms`,
    );
    card.ggtt.invalidate = () => this.invalidate("ggtt");
  }

  async ask(words: readonly number[], ms?: number): Promise<number[]> {
    return this.ring.ask(words, ms);
  }
  async tell(words: readonly number[], room?: number): Promise<void> {
    return this.ring.tell(words, room);
  }
  poll(): void {
    this.channel?.poll();
  }

  async invalidate(what: "ggtt" | number): Promise<void> {
    const { ring } = this;
    do this.tlb = (this.tlb % TLB_LAST) + 1;
    while (this.forgetting.has(this.tlb));
    const n = this.tlb;
    const t = timer(TLB_MS);
    const forgot = new Promise<boolean>((done) =>
      this.forgetting.set(n, () => done(true)),
    );
    try {
      await ring.tell(
        what === "ggtt"
          ? [INVALIDATE, n, FLUSH + 3]
          : [INVALIDATE, n, FLUSH + 1, what, 0, 0, SPACE_PAGES],
        ROOM.tlb,
      );
      const did = await Promise.race([forgot, t.done.then(() => false)]);
      // lose() ends the wait, too.
      if (this.lost !== null) throw new ArcError(this.lost);
      if (!did) {
        const why = `the TLB doesn't forget in ${TLB_MS} ms`;
        this.lose(why);
        throw new ArcError(why);
      }
    } finally {
      this.forgetting.delete(n);
      t.cancel();
    }
  }

  async register(c: Parameters<Guc["register"]>[0]): Promise<void> {
    void this.ring;
    return this.contexts!.register(c);
  }
  async submit(id: number): Promise<void> {
    void this.ring;
    return this.contexts!.submit(id);
  }
  async stop(id: number, now: boolean): Promise<void> {
    void this.ring;
    return this.contexts!.stop(id, now);
  }

  /** GuC is of no use any more: what's known of it is logged, and onLost called. */
  private lose(why: string): void {
    if (this.lost !== null) return;
    this.card.log.say(`GuC is lost: ${why}`);
    // While it's loaded, whoever loads it hears of it.
    dumpGuc(this.card);
    this.close(why);
    this.again = this.loading;
    if (!this.loading) this.onLost(why);
  }

  close(why: string): void {
    this.again = false;
    if (this.lost !== null) return;
    this.lost = why;
    this.channel?.close(why);
    this.contexts?.fail(why);
    for (const done of [...this.forgetting.values()]) done();
  }

  golden(c: number, image: Uint8Array): void {
    const place = goldenPlaces(this.engines).get(c);
    if (place === undefined)
      throw new ArcError(`no engine of GuC's class ${c}`);
    if (image.length !== place.size)
      throw new ArcError(
        `class ${c}'s first context has ${image.length} bytes, not ${place.size}`,
      );
    const { ads } = memoryOf(this.card)!;
    this.card.vram.bytes(ads!.block).set(image, place.at);
  }
}

/**
 * Step `guc`: a reset, all of the ADS, the firmware again, the channel, what
 * Linux tells it then (opt-ins, how render and compute share), and a TLB
 * invalidation that's answered. With `slpc` its parameters say that it's to
 * have the clocks: it reads them once, as it starts, so that's decided here.
 */
export async function fullLoad(
  card: Card,
  f: GucFile,
  engines: readonly Engine[],
  saved: ReadonlyMap<Engine, readonly SavedRegister[]>,
  table: Uint8Array,
  slpc: boolean,
): Promise<Guc> {
  const g = new Running(card, f, engines, saved, table);
  await g.reload(slpc);
  return g;
}

/** The engines' first contexts (golden.ts), by GuC's class, with their status pages (4 KiB and Engine.state): from then on it can put them back after a reset. */
export function giveGoldens(
  g: Guc,
  images: ReadonlyMap<number, Uint8Array>,
): void {
  if (!(g instanceof Running)) throw new ArcError("whose GuC is that?");
  for (const c of new Set(g.engines.map((e) => e.gucClass))) {
    const image = images.get(c);
    if (image === undefined)
      throw new ArcError(`there's no first context for GuC's class ${c}`);
    g.golden(c, image);
  }
  post(g.card);
}
