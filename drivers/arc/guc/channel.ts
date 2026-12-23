// Messages to GuC and from it: by four registers while there's nothing else
// (xe/xe_guc.c:1497), then by two rings in video memory (xe/xe_guc_ct.c).
// One of ours never wraps round the ring's end; its do. What it says is read
// soon (poll), or it stops.
//
// The block of the rings, in bytes:
//
//   0        the ring to it: head (its), tail (ours), status
//   0x800    the ring from it: head (ours), tail (its), status
//   0x1000   4 KiB of messages to it
//   0x2000   128 KiB of messages from it
//
// Heads and tails are in words, and are the next one that's read or
// written. A message is a word with its length and a number, a word that
// says of what kind it is and what's asked for, and what goes with that.
import { timeNow } from "jsos:intrinsics";
import { dmaBarrier } from "@/hw/dma";
import { sleep } from "@/hw/wait";
import { hex8 } from "../log";
import {
  GUC_HOST_INTERRUPT,
  GUC_STATUS,
  SOFT_SCRATCH_15,
  VF_SW_FLAG,
} from "../regs";
import { ArcError } from "../types";
import type { Card } from "../types";
import { memoryOf, post, share, zero } from "./memory";
import type { Shared } from "./memory";

// ------------------------------------------------------------- messages

/** Kinds (30:28 of a message's own first word); 31: it's GuC's. */
const REQUEST = 0;
const EVENT = 1;
/** One that's answered only if it's refused. */
const FAST_REQUEST = 2;
const BUSY = 3;
const RETRY = 5;
const FAILURE = 6;
const SUCCESS = 7;
const fromGuc = (w: number): boolean => w >>> 31 === 1;
const kindOf = (w: number): number => (w >>> 28) & 7;

/** Why GuC refuses something (xe/abi/guc_errors_abi.h:9). */
const REFUSALS: Readonly<Record<number, string>> = {
  0x04: "the protocol",
  0x0a: "not in this state",
  0x0b: "that version",
  0x20: "not supported",
  0x30: "it doesn't know that",
  0x31: "called off",
  0x40: "not allowed",
  0x41: "it can't finish it",
  0x50: "a key's value",
  0x60: "a parameter",
  0x61: "the context's number",
  0x62: "the context's registration",
  0x64: "the engine",
  0x70: "the buffer's bounds",
  0x71: "the buffer",
  0x80: "a GGTT address",
  0x90: "something's still going on",
  0x100: "the context isn't registered",
  0x101: "the context is registered already",
  0x102: "a size",
  0x103: "a malformed key",
  0x104: "the context",
  0x105: "an unknown key",
  0x106: "too much data",
  0x201: "it has no such table",
  0x301: "the ring is full",
  0x303: "the ring",
  0x306: "the ring's state",
  0x30c: "the hardware took too long",
  0xf000: "it failed",
};
const refusal = (w: number): string => {
  const e = w & 0xffff;
  const hint = (w >>> 16) & 0xfff;
  return `${REFUSALS[e] ?? "?"} (0x${e.toString(16)}${hint ? `, 0x${hint.toString(16)}` : ""})`;
};
const hex = (w: readonly number[]): string =>
  w.map((v) => (v >>> 0).toString(16)).join(" ");

// ---------------------------------------------------------- by registers

const ORIGIN = 0x80000000;

/** Asks by the registers, 50 ms (2 s while it says it's busy, and again if it says so): the answer's words, the first without the bits that say it's one (27:0). */
export async function askByRegisters(
  card: Card,
  words: readonly number[],
): Promise<number[]> {
  const { regs, log } = card;
  const what = hex(words);
  if (words.length < 1 || words.length > VF_SW_FLAG.length)
    throw new RangeError(`${words.length} words by registers`);
  let pause = 1;
  const until = timeNow() + 10000;
  for (;;) {
    log.say(`> ${what} (by registers)`);
    regs.quietly(() => {
      words.forEach((v, i) => regs.write(VF_SW_FLAG[i], v));
      regs.read(VF_SW_FLAG[VF_SW_FLAG.length - 1]);
      regs.post();
      regs.write(GUC_HOST_INTERRUPT, 0);
    });
    let a = await regs.wait(VF_SW_FLAG[0], ORIGIN, ORIGIN, 50);
    if (kindOf(a) === BUSY) {
      // Every other kind of answer has bit 30, "busy" hasn't.
      const mask = 0x40000000;
      a = await regs.wait(VF_SW_FLAG[0], mask, mask, 2000);
    }
    if (a >>> 0 === 0xffffffff)
      throw new ArcError(`GuC, asked ${what}: all ones`, regs.gone);
    if (!fromGuc(a))
      throw new ArcError(`GuC, asked ${what}: its answer went (${hex8(a)})`);
    switch (kindOf(a)) {
      case SUCCESS: {
        const rest = regs.quietly(() =>
          VF_SW_FLAG.slice(1).map((r) => regs.read(r)),
        );
        log.say(`< ${hex([a, ...rest])}`);
        return [a & 0x0fffffff, ...rest];
      }
      case RETRY:
        if (timeNow() > until)
          throw new ArcError(`GuC, asked ${what}: "later" for 10 s`);
        log.say(`GuC says to ask ${what} again (${hex8(a)})`);
        await sleep(pause);
        pause = Math.min(pause * 2, 256);
        continue;
      case FAILURE:
        throw new ArcError(`GuC refuses ${what}: ${refusal(a)}`);
      default:
        throw new ArcError(
          `GuC, asked ${what}: ${hex8(a)}, which is no answer`,
        );
    }
  }
}

// ------------------------------------------------------------ the rings

/** Actions of GuC's that are news (xe/abi/guc_actions_abi.h). */
export const NEWS = {
  0x1002: "a context was let run, or stopped",
  0x1008: "a context was reset",
  0x1009: "an engine's reset failed",
  0x4600: "a context is forgotten",
  0x6000: "a context's address led nowhere",
  0x6002: "a page fault",
  0x7001: "the TLB forgot",
  0x8002: "an engine's state was kept",
  0x8003: "the log is half full",
  0x8004: "it crashed",
  0x8005: "it had an exception",
} as const;
export type News = keyof typeof NEWS;
/** News that answers something said with tell(): how many words of the ring from it each takes (xe/xe_guc_fwif.h:16), which is the `room` to say. */
export const ROOM = { ran: 4, forgotten: 3, tlb: 3 } as const;
const ANSWERS: ReadonlySet<number> = new Set([0x1002, 0x4600, 0x7001]);

export interface Channel {
  /** What's answered: 28 bits, and the words after them. */
  ask(words: readonly number[], ms?: number): Promise<number[]>;
  /** Resolves when it's in the ring. What's told and asked gets there in the order it's called. `room`: ROOM's, of all the news that answers it. */
  tell(words: readonly number[], room?: number): Promise<void>;
  poll(): void;
  /** Whom each kind of news is for: the words after the first. One that nobody has is logged. */
  readonly news: Map<number, (words: readonly number[]) => void>;
  /** The ring's state isn't what it can be: nothing's said or heard any more. */
  readonly broken: string | null;
  onBroken: (why: string) => void;
  /** Nothing's said or heard any more, and whoever waits hears why; onBroken isn't called. Doesn't wait. */
  close(why: string): void;
}

const TO = { head: 0, tail: 1, status: 2, ring: 0x1000 / 4, words: 1024 };
const FROM = {
  head: 0x800 / 4,
  tail: 0x800 / 4 + 1,
  status: 0x800 / 4 + 2,
  ring: 0x2000 / 4,
  words: 32768,
};
const BLOCK_BYTES = 0x22000;
/** Half of the ring from it is kept for news nobody asked for (xe/xe_guc_ct.c:272). */
const ROOM_WORDS = FROM.words - 1 - FROM.words / 2;
/** An answer to ask() can be as long as a message can. */
const LONGEST = 256;
/** Bit 15 of a message's number: one that's only answered if it's refused. */
const UNTRACKED = 0x8000;
/** GuC reads what it's told within that (xe/xe_guc_ct.c:1150). */
const STUCK_MS = 1000;
const RETRIES = 50;
/** How often it's looked whether it said something: while something's expected, and otherwise. */
const SOON_MS = 1;
const LATER_MS = 100;
/** Messages read in one go, at most: then others have their turn. */
const READ_MOST = 256;
/** Status, bit 3: GuC stopped using it, which isn't damage by itself. */
const STATUS_STOPPED = 8;
/** So many messages are logged, then only the last ones are remembered. */
const LOGGED = 200;
const REMEMBERED = 24;

type Outgoing = {
  readonly words: readonly number[];
  readonly room: number;
  /** Null: nobody waits for an answer. */
  readonly answer: Answer | null;
  readonly sent: () => void;
  readonly fail: (e: ArcError) => void;
};
type Answer = {
  readonly ms: number;
  until: number;
  /** The answer, or null: it's to be asked again. */
  readonly done: (words: number[] | null) => void;
  readonly fail: (e: ArcError) => void;
  readonly what: string;
};

class Rings implements Channel {
  readonly news = new Map<number, (words: readonly number[]) => void>();
  broken: string | null = null;
  onBroken: (why: string) => void = () => {};

  private readonly w: Uint32Array;
  private readonly said: string[];
  private tail = 0;
  private head = 0;
  /** Words of the ring from it that answers may still take. */
  private room = ROOM_WORDS;
  private number = 0;
  /** What isn't in the ring yet, as there's no room. */
  private queue: Outgoing[] = [];
  /** Since when the first of them waits. */
  private stuck = 0;
  private readonly waiting = new Map<number, Answer>();
  /** Numbers of what was given up on, whose answers may still come. */
  private readonly late = new Set<number>();
  /** The last untracked ones' actions, for when one's refused. */
  private readonly untracked: { n: number; action: number }[] = [];
  private reading = false;
  private watching = false;
  private count = 0;

  constructor(
    private readonly card: Card,
    rings: Shared,
  ) {
    this.w = rings.words;
    this.said = memoryOf(card)!.said;
    this.said.length = 0;
    void this.watchSlowly();
  }

  async ask(words: readonly number[], ms = 1000): Promise<number[]> {
    for (let tries = 1; ; tries++) {
      const a = await new Promise<number[] | null>((done, fail) => {
        const answer = { ms, until: Infinity, done, fail, what: hex(words) };
        this.put({ words, room: LONGEST, answer, sent: () => {}, fail });
      });
      if (a !== null) return a;
      if (tries > RETRIES)
        throw new ArcError(`GuC says "later" to ${hex(words)}, and again`);
      await sleep(5 * tries);
    }
  }

  tell(words: readonly number[], room = 0): Promise<void> {
    return new Promise((sent, fail) =>
      this.put({ words, room, answer: null, sent, fail }),
    );
  }

  private put(o: Outgoing): void {
    if (this.broken !== null) {
      o.fail(new ArcError(this.broken));
      return;
    }
    if (o.words.length < 1 || o.words.length >= LONGEST || o.room > ROOM_WORDS)
      throw new RangeError(`a message of ${o.words.length} words`);
    if (!this.queue.length) this.stuck = timeNow();
    this.queue.push(o);
    this.pump();
    void this.watch();
  }

  /** Sends what there's room for. */
  private pump(): void {
    while (this.broken === null && this.queue.length) {
      try {
        if (!this.send(this.queue[0])) return;
      } catch (e) {
        // The card's gone, or its registers can't be had any more.
        this.fail(e instanceof Error ? e.message : String(e));
        return;
      }
      const o = this.queue.shift()!;
      this.stuck = timeNow();
      o.sent();
    }
  }

  /** A word of the rings' states, from video memory; which reads as all ones, too, when the card's gone: a register tells that (registers.ts throws then). */
  private state(at: number): number {
    const v = this.w[at];
    if (v === 0xffffffff)
      this.card.regs.quietly(() => this.card.regs.read(GUC_STATUS));
    return v;
  }

  /** The words free in the ring to it, or 0 if its head makes no sense. */
  private space(): number {
    const head = this.state(TO.head);
    if (head >= TO.words) {
      this.fail(`the head of the ring to GuC is ${hex8(head)}`);
      return 0;
    }
    return (head - this.tail - 1 + TO.words) % TO.words;
  }

  /** Whether it's in the ring. */
  private send(o: Outgoing): boolean {
    const { w } = this;
    const { regs } = this.card;
    const n = o.words.length;
    if (o.room > this.room || n + 1 > this.space()) return false;
    if (this.tail + n + 1 > TO.words) {
      // It would wrap: zeroes to the end, which GuC skips.
      for (let i = this.tail; i < TO.words; i++) w[TO.ring + i] = 0;
      post(this.card);
      this.tail = 0;
      w[TO.tail] = 0;
      if (n + 1 > this.space()) return false;
    }
    const number = this.nextNumber(o.answer === null);
    const kind = o.answer !== null ? REQUEST : FAST_REQUEST;
    const at = TO.ring + this.tail;
    w[at] = number * 65536 + n;
    w[at + 1] = kind * 0x10000000 + (o.words[0] & 0x0fffffff);
    for (let i = 1; i < n; i++) w[at + 1 + i] = o.words[i];
    // What's in the ring is there before the tail says so, and that before
    // GuC is told to look.
    post(this.card);
    this.tail = (this.tail + n + 1) % TO.words;
    w[TO.tail] = this.tail;
    this.room -= o.room;
    if (o.answer !== null) {
      o.answer.until = timeNow() + o.answer.ms;
      this.waiting.set(number, o.answer);
    } else {
      this.untracked.push({ n: number, action: o.words[0] });
      if (this.untracked.length > 64) this.untracked.shift();
    }
    regs.quietly(() => {
      regs.post();
      regs.write(GUC_HOST_INTERRUPT, 0);
    });
    this.note(`> ${hex(o.words)}`);
    return true;
  }

  /** 15 bits, but none whose answer is still to come. */
  private nextNumber(untracked: boolean): number {
    for (;;) {
      const n = this.number;
      this.number = (n + 1) % UNTRACKED;
      if (untracked) return UNTRACKED + n;
      if (!this.waiting.has(n) && !this.late.has(n)) return n;
    }
  }

  poll(): void {
    if (this.broken !== null || this.reading) return;
    if (this.card.regs.gone) {
      this.fail("the card is gone");
      return;
    }
    this.reading = true;
    try {
      for (let i = 0; i < READ_MOST && this.readOne(); i++);
    } catch (e) {
      this.fail(e instanceof Error ? e.message : String(e));
    } finally {
      this.reading = false;
    }
    this.pump();
  }

  /** Whether there was one. */
  private readOne(): boolean {
    if (this.broken !== null) return false;
    const { w } = this;
    const status = this.state(FROM.status);
    if ((status & ~STATUS_STOPPED) !== 0) {
      this.fail(`the ring from GuC has the status ${hex8(status)}`);
      return false;
    }
    const tail = this.state(FROM.tail);
    if (tail >= FROM.words) {
      this.fail(`the tail of the ring from GuC is ${hex8(tail)}`);
      return false;
    }
    const there = (tail - this.head + FROM.words) % FROM.words;
    if (there === 0) return false;
    // What the tail says is there is read after it.
    dmaBarrier();
    const first = w[FROM.ring + this.head];
    const n = first & 0xff;
    if (n + 1 > there || n === 0) {
      this.fail(
        `GuC says ${n} words come (${hex8(first)}), and there are ${there - 1}`,
      );
      return false;
    }
    const message: number[] = [];
    for (let i = 1; i <= n; i++)
      message.push(w[FROM.ring + ((this.head + i) % FROM.words)]);
    this.head = (this.head + n + 1) % FROM.words;
    w[FROM.head] = this.head;
    // (Otherwise it may stay in the CPU, and GuC thinks there's less room.)
    post(this.card);
    this.note(`< ${hex(message)}`);
    this.heard(first >>> 16, message);
    return true;
  }

  private heard(number: number, message: readonly number[]): void {
    const word = message[0];
    const kind = kindOf(word);
    if (!fromGuc(word)) this.fail(`GuC's message ${hex(message)} isn't its`);
    else if (kind === EVENT) {
      const action = word & 0xffff;
      if (ANSWERS.has(action)) this.release(message.length + 1);
      const whose = this.news.get(action);
      if (whose === undefined) {
        const what = NEWS[action as News] ?? "nothing that's known";
        this.card.log.say(`GuC says ${hex(message)}: ${what}`);
        return;
      }
      try {
        whose(message.slice(1));
      } catch (e) {
        this.card.log.say(
          `what to do about ${hex(message)}: ${e instanceof Error ? e.message : e}`,
        );
      }
    } else if (
      kind === SUCCESS ||
      kind === FAILURE ||
      kind === RETRY ||
      kind === BUSY
    )
      this.answered(number, kind, message);
    else this.fail(`GuC's message ${hex(message)} is of no kind there is`);
  }

  private answered(
    number: number,
    kind: number,
    message: readonly number[],
  ): void {
    const word = message[0];
    if ((number & UNTRACKED) !== 0) {
      // Nobody could be told that it wasn't done, and what's after it
      // counts on it: Linux resets the GT here.
      const u = this.untracked.find((x) => x.n === number);
      this.fail(
        `GuC refuses ${u ? u.action.toString(16) : `message ${number}`}: ${kind === FAILURE ? refusal(word) : hex(message)}`,
      );
      return;
    }
    const a = this.waiting.get(number);
    if (a === undefined) {
      this.card.log.say(`GuC answers ${number} late: ${hex(message)}`);
      if (kind !== BUSY && this.late.delete(number)) this.release(LONGEST);
      return;
    }
    if (kind === BUSY) {
      a.until = timeNow() + a.ms;
      return;
    }
    this.waiting.delete(number);
    this.release(LONGEST);
    if (kind === SUCCESS) a.done([word & 0x0fffffff, ...message.slice(1)]);
    else if (kind === RETRY) a.done(null);
    else a.fail(new ArcError(`GuC refuses ${a.what}: ${refusal(word)}`));
  }

  private release(words: number): void {
    this.room += words;
    if (this.room > ROOM_WORDS) {
      this.card.log.say("GuC answered more than it was asked");
      this.room = ROOM_WORDS;
    }
  }

  /** While something's expected of GuC: looks often, and whether it takes too long. */
  private async watch(): Promise<void> {
    if (this.watching) return;
    this.watching = true;
    while (
      this.broken === null &&
      (this.queue.length || this.waiting.size || this.room < ROOM_WORDS)
    ) {
      await sleep(SOON_MS);
      this.poll();
      const now = timeNow();
      for (const [n, a] of this.waiting) {
        if (now < a.until) continue;
        this.waiting.delete(n);
        this.late.add(n);
        a.fail(new ArcError(`GuC doesn't answer ${a.what} in ${a.ms} ms`));
      }
      if (this.queue.length && now - this.stuck > STUCK_MS)
        this.fail(
          this.queue[0].room > this.room
            ? "GuC doesn't answer: there's no room for more"
            : "GuC doesn't read what it's told",
        );
      // What only waits for a late answer isn't worth looking so often.
      if (!this.queue.length && !this.waiting.size && this.late.size)
        await sleep(LATER_MS);
    }
    this.watching = false;
  }

  /** What nobody asked for comes without an interrupt, too (xe/xe_guc_ct.c:587, "safe mode"). */
  private async watchSlowly(): Promise<void> {
    while (this.broken === null) {
      await sleep(LATER_MS);
      this.poll();
    }
  }

  private note(line: string): void {
    this.said.push(line);
    if (this.said.length > REMEMBERED) this.said.shift();
    if (this.count < LOGGED) this.card.log.say(line);
    else if (this.count === LOGGED)
      this.card.log.say("(what's said to GuC and by it isn't logged any more)");
    this.count++;
  }

  private fail(why: string): void {
    if (this.broken !== null) return;
    this.close(why);
    this.onBroken(why);
  }

  close(why: string): void {
    if (this.broken !== null) return;
    this.broken = why;
    const e = new ArcError(why, this.card.regs.gone);
    const [queue, waiting] = [this.queue, [...this.waiting.values()]];
    this.queue = [];
    this.waiting.clear();
    // An asked one that isn't in the ring yet is only in the queue.
    for (const o of queue) o.fail(e);
    for (const a of waiting) a.fail(e);
  }
}

/** SELF_CFG's keys (xe/abi/guc_klvs_abi.h:117): where each ring's state is, where the ring, and its bytes. */
const KEYS = {
  to: { state: 0x0903, ring: 0x0902, bytes: 0x0904 },
  from: { state: 0x0906, ring: 0x0905, bytes: 0x0907 },
} as const;
const SELF_CFG = 0x0508;
const CONTROL_CTB = 0x4509;
/** SOFT_SCRATCH_15, while there's no channel: it crashed, or had an exception. */
const EARLY_CRASH = 1 << 1;
const EARLY_EXCEPTION = 1 << 30;

/** After each load: both rings empty, their addresses said by registers, and on. */
export async function openChannel(card: Card): Promise<Channel> {
  const { regs } = card;
  const m = memoryOf(card)!;
  if (m.rings === null) m.rings = share(card, BLOCK_BYTES, "GuC's rings");
  else zero(card, m.rings);
  post(card);
  await card.ggtt.settled();
  const at = m.rings.mapped.at;
  const configure = async (
    key: number,
    words: number,
    v: number,
  ): Promise<void> => {
    const [taken] = await askByRegisters(card, [
      SELF_CFG,
      key * 65536 + words,
      v,
      0,
    ]);
    if (taken !== 1)
      throw new ArcError(`GuC doesn't take ${key.toString(16)}: ${taken}`);
  };
  await configure(KEYS.to.state, 2, at);
  await configure(KEYS.to.ring, 2, at + TO.ring * 4);
  await configure(KEYS.to.bytes, 1, TO.words * 4);
  await configure(KEYS.from.state, 2, at + FROM.head * 4);
  await configure(KEYS.from.ring, 2, at + FROM.ring * 4);
  await configure(KEYS.from.bytes, 1, FROM.words * 4);
  const [refused] = await askByRegisters(card, [CONTROL_CTB, 1]);
  if (refused !== 0)
    throw new ArcError(`GuC doesn't turn its rings on: ${refused}`);

  const early = regs.read(SOFT_SCRATCH_15);
  regs.write(SOFT_SCRATCH_15, 0);
  if ((early & (EARLY_CRASH | EARLY_EXCEPTION)) !== 0)
    throw new ArcError(`GuC crashed as it started (${hex8(early)})`);
  return new Rings(card, m.rings);
}
