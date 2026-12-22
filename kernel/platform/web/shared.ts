// What the page and every agent's worker share: the table of agents and
// their mailboxes, in SharedArrayBuffers the page makes before agent 0
// starts and gives each worker as it starts.
//
// A mailbox is a ring of messages (`from`, `kind`, the SharedArrayBuffers
// it passes, the bytes) that any agent, and the page, writes under a lock
// and only its agent reads. Its bell counts what was written: an agent
// waits on it, with Atomics.wait (agentWait) or, between turns of its event
// loop, Atomics.waitAsync (agent.ts). The page can't wait: it spins,
// briefly, for the lock.
//
// Only postMessage can give a worker a SharedArrayBuffer, and only while
// it isn't blocked: a message's buffers go through the page (a "give"),
// numbered by `sharedHandle`, and the message stays in the ring until
// they're all there, which is between the event loop's turns.

export const MAX_AGENTS = 64;
/** Bytes of each agent's ring (a power of two). */
export const RING = 1 << 21;

// Int32s of an agent's slot in the control array.
const SLOT = 8;
export const STATE = 0; // FREE, ALIVE or DEAD
export const PARENT = 1;
export const BELL = 2;
export const HEAD = 3; // bytes read, modulo 2^32
export const TAIL = 4; // bytes written, modulo 2^32
export const LOCK = 5;
export const IDLE = 6; // waiting for a message and nothing else

export const FREE = 0;
export const ALIVE = 1;
export const DEAD = 2;

// The control array's first int32s.
const NEXT_AGENT = 0;
const NEXT_HANDLE = 1;
const HEADER = 4;

/** A record's header: the data's length, from, kind, how many handles. */
const RECORD = 16;

export type Shared = {
  control: SharedArrayBuffer;
  rings: SharedArrayBuffer;
};

export function makeShared(): Shared {
  return {
    control: new SharedArrayBuffer((HEADER + MAX_AGENTS * SLOT) * 4),
    rings: new SharedArrayBuffer(MAX_AGENTS * RING),
  };
}

export type Message = { from: number; kind: number; data: Uint8Array };

export class Agents {
  readonly ctl: Int32Array;
  private readonly bytes: Uint8Array;

  /** `canWait`: Atomics.wait is allowed here (a worker, not the page). */
  constructor(
    shared: Shared,
    private readonly canWait: boolean,
  ) {
    this.ctl = new Int32Array(shared.control);
    this.bytes = new Uint8Array(shared.rings);
  }

  at(n: number, field: number): number {
    return HEADER + n * SLOT + field;
  }

  state(n: number): number {
    if (!(n >= 0 && n < MAX_AGENTS)) return FREE;
    return Atomics.load(this.ctl, this.at(n, STATE));
  }

  /** A new agent's number and slot, or -1 when there are no more. */
  allocate(parent: number): number {
    const n = Atomics.add(this.ctl, NEXT_AGENT, 1);
    if (n >= MAX_AGENTS) return -1;
    for (let f = 0; f < SLOT; f++) Atomics.store(this.ctl, this.at(n, f), 0);
    Atomics.store(this.ctl, this.at(n, PARENT), parent);
    Atomics.store(this.ctl, this.at(n, STATE), ALIVE);
    return n;
  }

  /** A number for a SharedArrayBuffer being passed, unique among all agents'. */
  handle(): number {
    return Atomics.add(this.ctl, NEXT_HANDLE, 1) + 1;
  }

  kill(n: number): void {
    Atomics.store(this.ctl, this.at(n, STATE), DEAD);
    this.ring(n);
    Atomics.notify(this.ctl, this.at(n, HEAD));
  }

  /** The bell's count, which a waiter compares. */
  bell(n: number): number {
    return Atomics.load(this.ctl, this.at(n, BELL));
  }

  private ring(n: number): void {
    Atomics.add(this.ctl, this.at(n, BELL), 1);
    Atomics.notify(this.ctl, this.at(n, BELL));
  }

  private lock(n: number): void {
    const i = this.at(n, LOCK);
    while (Atomics.compareExchange(this.ctl, i, 0, 1) !== 0)
      if (this.canWait) Atomics.wait(this.ctl, i, 1, 1);
  }

  private unlock(n: number): void {
    const i = this.at(n, LOCK);
    Atomics.store(this.ctl, i, 0);
    Atomics.notify(this.ctl, i, 1);
  }

  private copyIn(n: number, pos: number, src: Uint8Array): void {
    const base = n * RING;
    const off = pos & (RING - 1);
    const first = Math.min(src.length, RING - off);
    this.bytes.set(src.subarray(0, first), base + off);
    if (first < src.length) this.bytes.set(src.subarray(first), base);
  }

  private copyOut(n: number, pos: number, dst: Uint8Array): void {
    const base = n * RING;
    const off = pos & (RING - 1);
    const first = Math.min(dst.length, RING - off);
    dst.set(this.bytes.subarray(base + off, base + off + first));
    if (first < dst.length)
      dst.set(this.bytes.subarray(base, base + dst.length - first), first);
  }

  /**
   * Queues a copy of `data` for agent `n`, which passes the buffers
   * `handles` number: false if there's no such agent, or the message is
   * bigger than its ring.
   */
  post(
    n: number,
    from: number,
    kind: number,
    data: Uint8Array,
    handles: readonly number[] = [],
  ): boolean {
    if (this.state(n) !== ALIVE) return false;
    const head = new Uint8Array(RECORD + handles.length * 4);
    const dv = new DataView(head.buffer);
    dv.setUint32(0, data.length, true);
    dv.setInt32(4, from, true);
    dv.setInt32(8, kind, true);
    dv.setUint32(12, handles.length, true);
    handles.forEach((h, i) => dv.setInt32(RECORD + i * 4, h, true));
    const size = head.length + ((data.length + 3) & ~3);
    if (size > RING) return false;
    const headAt = this.at(n, HEAD);
    const tailAt = this.at(n, TAIL);
    for (;;) {
      this.lock(n);
      const h = Atomics.load(this.ctl, headAt);
      const t = Atomics.load(this.ctl, tailAt);
      if (RING - ((t - h) | 0) >= size) {
        this.copyIn(n, t, head);
        this.copyIn(n, t + head.length, data);
        Atomics.store(this.ctl, tailAt, (t + size) | 0);
        this.unlock(n);
        this.ring(n);
        return true;
      }
      this.unlock(n);
      // Full: wait for its agent to read.
      if (this.state(n) !== ALIVE) return false;
      if (this.canWait) Atomics.wait(this.ctl, headAt, h, 5);
    }
  }

  /** The oldest message's header and handles, or null. */
  private peek(
    n: number,
  ): { length: number; from: number; kind: number; handles: number[] } | null {
    const h = Atomics.load(this.ctl, this.at(n, HEAD));
    if (h === Atomics.load(this.ctl, this.at(n, TAIL))) return null;
    const header = new Uint8Array(RECORD);
    this.copyOut(n, h, header);
    const dv = new DataView(header.buffer);
    const count = dv.getUint32(12, true);
    const list = new Uint8Array(count * 4);
    this.copyOut(n, h + RECORD, list);
    const handles: number[] = [];
    const lv = new DataView(list.buffer);
    for (let i = 0; i < count; i++) handles.push(lv.getInt32(i * 4, true));
    return {
      length: dv.getUint32(0, true),
      from: dv.getInt32(4, true),
      kind: dv.getInt32(8, true),
      handles,
    };
  }

  /** Whether agent `n` has a message, whose buffers are all `here` (if it's asked). */
  hasMail(n: number, here?: (handle: number) => boolean): boolean {
    const m = this.peek(n);
    return m !== null && (here === undefined || m.handles.every(here));
  }

  /** Agent `n`'s oldest message (only agent `n` takes them), or null: none, or its buffers aren't all `here` yet. */
  receive(n: number, here: (handle: number) => boolean): Message | null {
    const m = this.peek(n);
    if (m === null || !m.handles.every(here)) return null;
    const headAt = this.at(n, HEAD);
    const h = Atomics.load(this.ctl, headAt);
    const start = RECORD + m.handles.length * 4;
    const data = new Uint8Array(m.length);
    this.copyOut(n, h + start, data);
    Atomics.store(this.ctl, headAt, (h + start + ((m.length + 3) & ~3)) | 0);
    Atomics.notify(this.ctl, headAt);
    return { from: m.from, kind: m.kind, data };
  }

  /** Agent `n` waits until a message arrives or `until` (ms of `now`; Infinity: none). */
  wait(
    n: number,
    until: number,
    now: () => number,
    here: (handle: number) => boolean,
  ): void {
    const bell = this.at(n, BELL);
    const rung = Atomics.load(this.ctl, bell);
    if (this.hasMail(n, here)) return;
    const ms = until - now();
    if (ms <= 0) return;
    const forever = ms === Infinity;
    if (forever) Atomics.store(this.ctl, this.at(n, IDLE), 1);
    Atomics.wait(this.ctl, bell, rung, forever ? undefined : ms);
    if (forever) Atomics.store(this.ctl, this.at(n, IDLE), 0);
  }

  /** Whether agent `n` waits with nothing to do (the browser's turn counts, as agent.ts marks it). */
  idle(n: number): boolean {
    return Atomics.load(this.ctl, this.at(n, IDLE)) === 1 && !this.hasMail(n);
  }

  setIdle(n: number, idle: boolean): void {
    Atomics.store(this.ctl, this.at(n, IDLE), idle ? 1 : 0);
  }
}

/** The framebuffer, agent 0's, which the page shows: the back buffer TypeScript draws on, and the front one fbPresent copies to. */
export type Screen = {
  /** Screen pixels: the canvas's CSS size times the device pixel ratio. */
  width: number;
  height: number;
  /** The scale it starts at, in percent. */
  scale: number;
  back: SharedArrayBuffer;
  front: SharedArrayBuffer;
  /** Int32s: PRESENTED's rectangle, the logical size. */
  control: SharedArrayBuffer;
};

// Int32s of Screen.control.
export const SCREEN_LOCK = 0;
/** What was presented and the page hasn't shown yet: x0, y0, x1, y1 (empty when x0 >= x1). */
export const PRESENTED = 1;
/** The logical size: width, height. */
export const LOGICAL = 5;
export const SCREEN_INTS = 8;

export function lockScreen(ctl: Int32Array): void {
  while (Atomics.compareExchange(ctl, SCREEN_LOCK, 0, 1) !== 0) {}
}

export function unlockScreen(ctl: Int32Array): void {
  Atomics.store(ctl, SCREEN_LOCK, 0);
}

// The sound output's ring (sound.ts): its control's int32s.
/** The frame of the ring that's played next. */
export const SOUND_FRAME = 0;
/** 1: the worklet plays it; 0: nobody hears it, and it goes by the clock. */
export const SOUND_WORKLET = 1;
export const SOUND_INTS = 2;
export const SOUND_RATE = 48000;

export type SoundStart = {
  /** Int16s, interleaved. */
  ring: SharedArrayBuffer;
  control: SharedArrayBuffer;
  rate: number;
  channels: number;
  frames: number;
  period: number;
};

/** What a worker is told when it starts. */
export type Init = {
  agent: number;
  parent: number;
  /** The module it runs. */
  entry: string;
  shared: Shared;
  /** Agent 0's: the screen. */
  screen: Screen | null;
  /** The page's query string, as boot options. */
  options: Record<string, string>;
  /** Whether the page can play sound. */
  sound: boolean;
  /** Whether workers can be modules here (page.ts): if not, the engine is an older one. */
  modules: boolean;
  /** The page's directory, which the embedded files (@jsos/) are in. */
  base: string;
  /** When the page started, on performance.timeOrigin's clock: timeNow() counts from it. */
  origin: number;
};

/** What the page tells a worker after it started: buffers messages to it pass. */
export type Give = { type: "give"; handles: [number, SharedArrayBuffer][] };

/** What a worker tells the page. */
export type ToPage =
  | { type: "print"; agent: number; text: string }
  | { type: "spawn"; agent: number; parent: number; entry: string }
  | { type: "kill"; agent: number }
  /** An embedded file it starts to download: it can say nothing until that's here. */
  | { type: "fetching"; name: string }
  /** A file it downloaded (its modules, the embedded files'). */
  | { type: "fetched"; name: string; bytes: number }
  /** A sandbox for a page's scripts (IE's), with the line to it; and its end. */
  | { type: "sandbox"; id: number; port: MessagePort }
  | { type: "sandboxEnd"; id: number }
  /** Agent 0's sound: a ring to play over and over, no more of it, how loud. */
  | { type: "soundStart"; start: SoundStart }
  | { type: "soundStop" }
  | { type: "soundVolume"; volume: number; muted: boolean }
  | {
      type: "give";
      to: number;
      handles: [number, SharedArrayBuffer][];
    }
  | { type: "cursor"; x: number; y: number; shown: boolean }
  | {
      type: "cursorImage";
      pixels: Uint32Array | null;
      w: number;
      h: number;
      hx: number;
      hy: number;
    };
