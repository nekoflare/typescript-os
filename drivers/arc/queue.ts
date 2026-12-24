// Queues: a context each, and the jobs in its ring, done in order. A job is
// done when the number it writes says so, which completed() looks at, by an
// interrupt or a timer. One that takes 5 s has its queue banned, and its
// context stopped; the others go on. If GuC doesn't stop it, the GPU is lost.
import { timeNow } from "jsos:intrinsics";
import { dmaBarrier } from "@/hw/dma";
import { COMMAND_BUS_MASTER, pciCommand } from "@/hw/pci/pci";
import { sleep } from "@/hw/wait";
import { makeContext, pushRing, REG, RING_BYTES } from "./context";
import type { Context } from "./context";
import type { Copier } from "./copy";
import { dumpEngine, hex } from "./engines";
import type { Engine } from "./engines";
import { endGt } from "./gt";
import type { Guc, Priority } from "./guc/guc";
import { BEGUN_AT, CLOCK_AT, FINISHED_AT, jobWords } from "./ring";
import type { Job } from "./ring";
import { changedSpaces } from "./space";
import type { Space } from "./space";
import { ArcError } from "./types";
import type { Block, Card } from "./types";

export const HANG_MS = 5000;
/** How often it's looked what's done, while anything runs: without interrupts, and with them (one that's missed isn't the end). */
const POLL_MS = 1;
const POLL_SLOWLY_MS = 100;
/** GuC takes 65535; each takes 32 KiB and more of video memory. */
const QUEUES_MAX = 4096;

export interface Queue {
  readonly id: number;
  readonly context: Context;
  /** Why nothing's done for it any more. */
  banned: string | null;
  /** Called once, when it's banned: not if end() was called, or the GPU is lost. */
  onBanned: (why: string) => void;
  /** Resolves when it's done; rejects if the queue's banned, or the GPU's lost. Waits while the ring is full. In the order they come. */
  submit(j: Job): Promise<void>;
  /** Stopped and forgotten by GuC, and its memory given back. What isn't done yet is rejected. If the GPU's lost it resolves at once, and the memory stays taken. */
  end(): Promise<void>;
}

export interface Gpu {
  readonly card: Card;
  readonly guc: Guc;
  readonly engines: readonly Engine[];
  /** Null until the step `goldens`. By GuC's class. */
  goldens: ReadonlyMap<number, Uint8Array> | null;
  /** The driver's own copies; null until the step `copies`. */
  copier: Copier | null;
  /** Why it's of no use any more, for the rest of this boot. */
  lost: string | null;
  /** Interrupts say when to look (selftest.ts testInterrupts): it's polled seldom from then on. */
  interrupts: boolean;
  /**
   * `noStateCacheFix`: DRM's DISABLE_STATE_CACHE_PERF_FIX, on render. `user`:
   * one that hangs is banned; without, it's the driver's own, and the GPU is
   * lost with it. A RangeError if there's no memory, or there are too many.
   */
  open(
    e: Engine,
    space: Space | null,
    o: { priority: Priority; user: boolean; noStateCacheFix?: boolean },
  ): Promise<Queue>;
  /** Looks which jobs are done. */
  completed(): void;
  /**
   * How long each engine has worked, in ticks of the timestamps' clock, since
   * some time before: only the difference of two answers says something, and
   * only if there's no minute between them. It's the contexts' own clocks,
   * which go on while an engine has them. A job under way isn't in it until
   * the next one begins, or the engine is done.
   */
  worked(): ReadonlyMap<Engine, number>;
  /** Tables of a space that nothing leads to any more: they're given back once the TLB has forgotten them. If it doesn't, never. */
  retire(tables: readonly Block[]): void;
  /** Resolves once the TLB has forgotten all it knew before; rejects if the GPU is lost, and then what was mapped stays taken. */
  forget(): Promise<void>;
  /**
   * It's given up: all jobs, and whoever waits, fail with `why`; nothing is
   * submitted any more, and what the card might still write stays taken.
   * Then endGt(), which also ends hostL2 as far as that's known (flushL2
   * goes on as long as it's answered), and bus mastering is off. The screen
   * isn't touched: fb.c draws on it as before. Doesn't wait. Guc's onLost
   * hears of it, if it wasn't what said so.
   */
  giveUp(why: string): void;
}

type Entry = {
  readonly job: Job;
  /** Its number, and where the ring goes on after it, once it's in the ring. */
  n: number;
  end: number;
  done(): void;
  fail(why: Error): void;
};

/** How far `a` is after `b`, of numbers that begin again after 2^32 - 1. */
const after = (a: number, b: number): number => (a - b) | 0;

class RingQueue implements Queue {
  banned: string | null = null;
  onBanned: (why: string) => void = () => {};
  /** Those there's no room for yet, and those in the ring. */
  private waiting: Entry[] = [];
  private running: Entry[] = [];
  private last = 0;
  private finished = 0;
  /** Where the oldest job that isn't done begins in the ring. */
  private head = 0;
  /** Since when the oldest one is that, or has begun; and the context's clock when it was last looked at. */
  private since = 0;
  private begun = false;
  private sampled = -1;
  /** The context's clock, as far as it was counted (ran()). */
  private counted = 0;
  private telling = false;
  private more = false;
  private ending: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;

  constructor(
    private readonly g: EngineGpu,
    readonly id: number,
    readonly context: Context,
    private readonly user: boolean,
  ) {}

  get busy(): boolean {
    return this.running.length > 0;
  }
  /** Whether the engine has begun with its oldest job. */
  get runs(): boolean {
    return this.busy && this.begun;
  }

  submit(job: Job): Promise<void> {
    return new Promise((done, fail) => {
      const why = this.g.lost ?? this.banned;
      if (why !== null) return fail(new ArcError(why));
      this.waiting.push({ job, n: 0, end: 0, done, fail });
      this.fill();
    });
  }

  /** As many of those that wait as there's room for go into the ring, and GuC is told. */
  private fill(): void {
    if (this.banned !== null || this.g.lost !== null) return;
    const c = this.context;
    const { regs } = this.g.card;
    let any = false;
    while (this.waiting.length > 0) {
      const next = this.waiting[0];
      const n = (this.last + 1) >>> 0;
      const words = jobWords(c.engine, next.job, c.numbersAt, n);
      // (It's never quite full: that would be empty.)
      const used = (c.tail - this.head + RING_BYTES) % RING_BYTES;
      if (used + words.length * 4 >= RING_BYTES) break;
      this.waiting.shift();
      pushRing(c, words);
      this.last = next.n = n;
      next.end = c.tail;
      if (this.running.push(next) === 1) this.oldest();
      any = true;
    }
    if (!any) return;
    // What's in the ring is there before the tail says so, and that before
    // GuC is told: video memory is written in any order otherwise.
    regs.quietly(() => regs.post());
    c.state[REG.tail] = c.tail;
    regs.quietly(() => regs.post());
    this.tell();
    this.g.look();
  }

  private tell(): void {
    if (this.telling) {
      this.more = true;
      return;
    }
    this.telling = true;
    this.g.guc.submit(this.id).then(
      () => {
        this.telling = false;
        if (!this.more) return;
        this.more = false;
        if (this.banned === null && this.g.lost === null) this.tell();
      },
      (e: unknown) => {
        this.telling = false;
        // (One that's being stopped can't be told of more: nobody waits.)
        if (this.banned === null) this.g.giveUp(message(e));
      },
    );
  }

  private oldest(): void {
    this.since = timeNow();
    this.begun = false;
    this.sampled = -1;
  }

  /** What its numbers say. (Whoever calls has seen to it that they're read anew.) */
  look(now: number): void {
    if (this.running.length === 0) return;
    const { numbers } = this.context;
    const finished = numbers[FINISHED_AT / 4];
    const begun = numbers[BEGUN_AT / 4];
    if (after(finished, this.finished) < 0 || after(this.last, finished) < 0) {
      this.g.giveUp(
        `${this.context.engine.name}, context ${this.id}: ${hex(finished)} is done, after ${hex(this.finished)}, and the last was ${hex(this.last)}`,
      );
      return;
    }
    this.finished = finished;
    let any = false;
    while (this.running.length > 0 && after(finished, this.running[0].n) >= 0) {
      const e = this.running.shift()!;
      this.head = e.end;
      e.done();
      any = true;
    }
    if (any) {
      this.oldest();
      this.fill();
    }
    if (this.running.length === 0) return;
    if (!this.begun && after(begun, this.running[0].n) >= 0) {
      this.begun = true;
      this.since = now;
    }
    if (now - this.since <= HANG_MS || this.shares(now)) return;
    if (!this.begun && this.g.othersOn(this)) {
      // It's somebody else's that takes long, or hangs: that one ends, or is
      // banned, and then it's this one's turn.
      this.since = now;
      return;
    }
    this.hung(
      this.begun
        ? `a job hung: it isn't done after ${HANG_MS} ms`
        : `a job wasn't begun in ${HANG_MS} ms`,
    );
  }

  /**
   * Whether the oldest job only takes so long because others have the engine
   * in turn (xe/xe_guc_submit.c:1369): the context's clock, which is saved
   * whenever it's taken off, has gone on since it was last looked at, and it
   * ran less than it may.
   */
  private shares(now: number): boolean {
    if (!this.begun || !this.user) return false;
    const { state, numbers, engine } = this.context;
    const clock = state[REG.timestamp];
    const hz = this.g.card.topology?.clockHz ?? 0;
    if (clock === this.sampled || hz === 0) return false;
    const ran = (after(clock, numbers[CLOCK_AT / 4]) * 1000) / hz;
    if (ran < 0 || ran * 1.05 >= HANG_MS) return false;
    this.g.card.log.say(
      `${engine.name}, context ${this.id}: ${Math.round(ran)} ms of ${HANG_MS} ran, among others`,
    );
    this.sampled = clock;
    this.since = now;
    return true;
  }

  /** Ticks an engine had it since this was last asked. Its clock is in its image as it was when it was last taken off, and in its numbers as its last job began: what's later counts. */
  ran(): number {
    const { state, numbers } = this.context;
    const [off, begun] = [state[REG.timestamp], numbers[CLOCK_AT / 4]];
    const clock = after(begun, off) > 0 ? begun : off;
    const ticks = after(clock, this.counted);
    this.counted = clock;
    return Math.max(0, ticks);
  }

  private hung(why: string): void {
    const { engine, numbers, state, tail } = this.context;
    const { card } = this.g;
    card.log.say(
      `${engine.name}, context ${this.id}: ${why}. Begun ${numbers[BEGUN_AT / 4]}, done ${numbers[FINISHED_AT / 4]} of ${this.last}; ` +
        `ring ${hex(this.context.mapped.at)}, tail ${hex(tail)} (told ${hex(state[REG.tail])}), head as it was saved ${hex(state[REG.head])}`,
    );
    dumpEngine(card, engine);
    this.ban(why);
  }

  /** It hung, or GuC says so. */
  ban(why: string): void {
    if (this.banned !== null || this.g.lost !== null) return;
    if (!this.user) {
      this.g.giveUp(`${this.context.engine.name}, the driver's own: ${why}`);
      return;
    }
    this.g.card.log.say(
      `${this.context.engine.name}, context ${this.id}: banned: ${why}`,
    );
    this.fail(why);
    this.stop(true);
    this.onBanned(why);
  }

  /** All that isn't done, isn't. */
  fail(why: string): void {
    this.banned ??= why;
    const all = [...this.running, ...this.waiting];
    this.running = [];
    this.waiting = [];
    for (const e of all) e.fail(new ArcError(why));
  }

  private stop(now: boolean): Promise<void> {
    if (this.stopping === null) {
      this.stopping = this.g.guc.stop(this.id, now);
      this.stopping.catch((e: unknown) => this.g.giveUp(message(e)));
    }
    return this.stopping;
  }

  end(): Promise<void> {
    this.ending ??= this.finish();
    return this.ending;
  }
  private async finish(): Promise<void> {
    const { busy } = this;
    this.fail("the queue was ended");
    if (this.g.lost !== null) return;
    const { card } = this.g;
    try {
      await this.stop(busy);
      if (this.g.lost !== null) return;
      // (Its memory goes, and its clock with it.)
      this.g.count(this);
      await card.ggtt.unmap(this.context.mapped);
    } catch (e) {
      // GuC or the card may still write there: it's nobody's any more.
      this.g.giveUp(message(e));
      return;
    }
    if (this.g.lost !== null) return;
    card.vram.give(this.context.block);
    this.g.closed(this);
  }
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

class EngineGpu implements Gpu {
  goldens: ReadonlyMap<number, Uint8Array> | null = null;
  copier: Copier | null = null;
  lost: string | null = null;
  interrupts = false;
  private readonly queues = new Map<number, RingQueue>();
  private lastId = 0;
  private looking = false;
  /** Tables to be given back, and whether the TLB is being asked. */
  private retired: Block[] = [];
  private asking = false;
  /** What the TLB was asked to forget, and hasn't yet. */
  private readonly forgetting = new Set<Promise<void>>();
  /** What worked() says. */
  private readonly ticks = new Map<Engine, number>();

  constructor(
    readonly card: Card,
    readonly guc: Guc,
    readonly engines: readonly Engine[],
  ) {}

  async open(
    e: Engine,
    space: Space | null,
    o: { priority: Priority; user: boolean; noStateCacheFix?: boolean },
  ): Promise<Queue> {
    this.usable();
    if (this.queues.size >= QUEUES_MAX)
      throw new RangeError("too many contexts");
    const { card } = this;
    const golden = this.goldens?.get(e.gucClass) ?? null;
    const c = makeContext(card, e, space, golden, o.noStateCacheFix);
    // (The number that was given back longest ago.)
    do this.lastId = (this.lastId % QUEUES_MAX) + 1;
    while (this.queues.has(this.lastId));
    const id = this.lastId;
    const q = new RingQueue(this, id, c, o.user);
    this.queues.set(id, q);
    try {
      await card.ggtt.settled();
      this.usable();
      await this.guc.register({
        id,
        gucClass: e.gucClass,
        mask: 1 << e.logical,
        descriptor: c.descriptor,
        priority: o.priority,
      });
      this.usable();
    } catch (error) {
      // GuC may have it all the same: only a GPU that's lost, then.
      this.giveUp(message(error));
      throw error;
    }
    return q;
  }
  private usable(): void {
    if (this.lost !== null) throw new ArcError(this.lost);
  }
  closed(q: RingQueue): void {
    this.queues.delete(q.id);
  }

  completed(): void {
    if (this.lost !== null) return;
    // What the card wrote is read from its memory, and not what was read before.
    dmaBarrier();
    const now = timeNow();
    for (const q of [...this.queues.values()]) {
      q.look(now);
      if (this.lost !== null) return;
    }
  }

  worked(): ReadonlyMap<Engine, number> {
    if (this.lost === null) {
      dmaBarrier();
      for (const q of this.queues.values()) this.count(q);
    }
    return this.ticks;
  }
  count(q: RingQueue): void {
    const { engine } = q.context;
    this.ticks.set(engine, (this.ticks.get(engine) ?? 0) + q.ran());
  }

  /** Whether another queue's job runs on that one's engine. */
  othersOn(q: RingQueue): boolean {
    const { engine } = q.context;
    return [...this.queues.values()].some(
      (x) => x !== q && x.runs && x.context.engine === engine,
    );
  }

  /** Something runs: it's looked at until nothing does. */
  look(): void {
    if (this.looking) return;
    this.looking = true;
    void this.poll();
  }
  private async poll(): Promise<void> {
    try {
      while (this.lost === null) {
        await sleep(this.interrupts ? POLL_SLOWLY_MS : POLL_MS);
        this.completed();
        if (![...this.queues.values()].some((q) => q.busy)) break;
      }
    } catch (e) {
      this.giveUp(message(e));
    } finally {
      this.looking = false;
    }
    // (One may have come since it was last looked.)
    if (this.lost === null && [...this.queues.values()].some((q) => q.busy))
      this.look();
  }

  /** GuC says so of a context. */
  reset(id: number, why: string): void {
    const q = this.queues.get(id);
    if (q === undefined) {
      this.card.log.say(`context ${id}, which there isn't: ${why}`);
      return;
    }
    // What was done before is done.
    this.completed();
    if (this.lost !== null || q.banned !== null) return;
    dumpEngine(this.card, q.context.engine);
    q.ban(why);
  }

  retire(tables: readonly Block[]): void {
    if (tables.length === 0 || this.lost !== null) return;
    this.retired.push(...tables);
    if (this.asking) return;
    this.asking = true;
    void this.giveBack();
  }
  private async giveBack(): Promise<void> {
    try {
      while (this.retired.length > 0) {
        const all = this.retired;
        this.retired = [];
        await this.forget();
        for (const b of all) this.card.vram.give(b);
      }
    } catch {
      // It's lost: they stay taken.
    } finally {
      this.asking = false;
    }
  }
  async forget(): Promise<void> {
    this.usable();
    // A space at a time, as Linux does. What was asked before may be on its
    // way still, and is waited for: its spaces aren't among the changed now.
    const spaces = changedSpaces(this.card);
    for (const asid of spaces) {
      const told = this.guc.invalidate(asid);
      const done = (): void => void this.forgetting.delete(told);
      this.forgetting.add(told);
      told.then(done, done);
    }
    spaces.clear();
    try {
      await Promise.all(this.forgetting);
    } catch (e) {
      this.giveUp(message(e));
      throw e;
    }
    this.usable();
  }

  giveUp(why: string): void {
    if (this.lost !== null) return;
    this.lost = why;
    const { card, guc } = this;
    card.log.say(`the GPU is given up, until the next boot: ${why}`);
    const surely = (what: string, f: () => void): void => {
      try {
        f();
      } catch (e) {
        card.log.say(`${what}: ${message(e)}`);
      }
    };
    surely("GuC", () => guc.close(why));
    // Nothing runs any more, before anybody hears of it and takes memory back.
    if (!card.regs.gone)
      surely("the GT", () => {
        if (!endGt(card.regs)) card.log.say("the GT's reset wasn't done");
      });
    surely("bus mastering", () => {
      if (card.dev.pci !== null)
        pciCommand(card.dev.pci, 0, COMMAND_BUS_MASTER);
    });
    for (const q of this.queues.values()) q.fail(why);
    surely("who's told", () => guc.onLost(why));
  }
}

export function makeGpu(card: Card, guc: Guc, engines: readonly Engine[]): Gpu {
  const g = new EngineGpu(card, guc, engines);
  guc.onReset = (id, why) => g.reset(id, why);
  guc.onLost = (why) => g.giveUp(why);
  return g;
}
