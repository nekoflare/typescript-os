// Streams of an app in an agent of its own, which can't reach the sound
// device: what it writes goes to the desktop's agent by messages, and plays
// there in the session the desktop made for the app. The app has the same
// AudioStream (stream.ts) as everybody.
//
// What was written is acknowledged once the mixer has taken it, with where
// in it the listener is by then: from that the app knows how much is on its
// way, and by its own clock where the listener is now.
import { performance } from "@/globals";
import { AudioStream } from "./stream";
import type { AudioSession } from "./mixer";
import type { StreamSide } from "./stream";

/** What an app says of its streams, which it numbers. */
export type ToStreams =
  | {
      type: "open";
      id: number;
      rate: number;
      channels: number;
      queue: number;
      output?: string;
    }
  | { type: "data"; id: number; samples: Int16Array | Float32Array }
  | {
      type: "level";
      id: number;
      volume: number;
      muted: boolean;
      speed: number;
      paused: boolean;
    }
  /** Say so ("drained") once all that was written has been heard. */
  | { type: "drain"; id: number }
  | { type: "close"; id: number };
/** And what it's told. */
export type FromStreams =
  /** One more of its writes was taken; the listener is `position` seconds into the stream, and `buffered` are still to come. */
  | { type: "taken"; id: number; position: number; buffered: number }
  | { type: "drained"; id: number }
  /** It plays no more: there's no output, or it went. */
  | { type: "gone"; id: number; why: string };

// ---------------------------------------------------------------- the app's side

let post: ((m: ToStreams) => void) | null = null;
let lastId = 0;
const open = new Map<number, RemoteStream>();

/** An app's agent: its streams are the desktop's, which it reaches by `to`. */
export function relayStreams(to: (m: ToStreams) => void): void {
  post = to;
}
export function streamsRelayed(): boolean {
  return post !== null;
}
/** What the desktop says of them. */
export function streamNews(m: FromStreams): void {
  open.get(m.id)?.receive(m);
}

type Waiter = { resolve: () => void; reject: (e: Error) => void };

export class RemoteStream implements StreamSide {
  private readonly id = ++lastId;
  private closed: string | null = null;
  /** Writes that weren't taken yet: how many, and their seconds. */
  private untaken: number[] = [];
  private writers: Waiter[] = [];
  private drainers: Waiter[] = [];
  /** What was said last, and when. */
  private at = { position: 0, buffered: 0, time: 0 };
  private levels = { volume: 1, muted: false, speed: 1, paused: false };

  constructor(
    readonly rate: number,
    readonly channels: number,
    queue: number,
    readonly output: string = "",
  ) {
    open.set(this.id, this);
    post!({
      type: "open",
      id: this.id,
      rate,
      channels,
      queue,
      ...(output === "" ? {} : { output }),
    });
  }

  receive(m: FromStreams): void {
    if (m.type === "taken") {
      this.untaken.shift();
      const { position, buffered } = m;
      this.at = { position, buffered, time: performance.now() };
      if (this.untaken.length === 0) wake(this.writers);
    } else if (m.type === "drained") {
      this.at.position += this.at.buffered;
      this.at.buffered = 0;
      this.drainers.shift()?.resolve();
    } else this.end(m.why);
  }

  private set(l: Partial<RemoteStream["levels"]>): void {
    const { position, buffered } = this;
    this.at = { position, buffered, time: performance.now() };
    Object.assign(this.levels, l);
    if (this.closed === null)
      post!({ type: "level", id: this.id, ...this.levels });
  }
  get volume(): number {
    return this.levels.volume;
  }
  set volume(volume: number) {
    this.set({ volume });
  }
  get muted(): boolean {
    return this.levels.muted;
  }
  set muted(muted: boolean) {
    this.set({ muted });
  }
  get speed(): number {
    return this.levels.speed;
  }
  set speed(speed: number) {
    this.set({ speed });
  }
  get paused(): boolean {
    return this.levels.paused;
  }
  set paused(paused: boolean) {
    this.set({ paused });
  }

  /** How far the listener has got since the last that was said. */
  private since(): number {
    if (this.levels.paused || this.at.time === 0) return 0;
    const s = (performance.now() - this.at.time) / 1000;
    return Math.min(this.at.buffered, s);
  }
  get position(): number {
    return this.at.position + this.since();
  }
  get buffered(): number {
    let s = this.at.buffered - this.since();
    for (const u of this.untaken) s += u;
    return s;
  }

  queue(samples: Int16Array | Float32Array): void {
    if (this.closed !== null) throw new Error(this.closed);
    if (samples.length % this.channels !== 0)
      throw new RangeError(
        `${samples.length} samples aren't whole ${this.channels}-channel frames`,
      );
    this.untaken.push(samples.length / this.channels / this.rate);
    post!({ type: "data", id: this.id, samples });
  }
  room(): Promise<void> {
    if (this.closed !== null) return Promise.reject(new Error(this.closed));
    if (this.untaken.length === 0) return Promise.resolve();
    return new Promise((resolve, reject) =>
      this.writers.push({ resolve, reject }),
    );
  }
  drain(): Promise<void> {
    if (this.closed !== null) return Promise.reject(new Error(this.closed));
    return new Promise((resolve, reject) => {
      this.drainers.push({ resolve, reject });
      post!({ type: "drain", id: this.id });
    });
  }

  close(): void {
    if (this.closed !== null) return;
    post!({ type: "close", id: this.id });
    this.end("the stream is closed");
  }
  private end(why: string): void {
    if (this.closed !== null) return;
    this.closed = why;
    open.delete(this.id);
    this.untaken = [];
    for (const w of [...this.writers, ...this.drainers])
      w.reject(new Error(why));
    this.writers = [];
    this.drainers = [];
  }
}

function wake(waiters: Waiter[]): void {
  for (const w of waiters.splice(0)) w.resolve();
}

// ---------------------------------------------------------------- the desktop's side

/** Streams an app may have at once. */
const MOST = 32;
/** Writes it may have waiting: those that wait for room have one. */
const WAITING = 64;

type Playing = {
  stream: AudioStream;
  queue: (Int16Array | Float32Array | "drain")[];
  running: boolean;
};

/** The streams of one app, all in its session. */
export class AppStreams {
  private readonly streams = new Map<number, Playing>();

  constructor(
    private readonly session: AudioSession,
    private readonly tell: (m: FromStreams) => void,
  ) {}

  /** (What an app says isn't trusted: at worst its stream ends.) */
  receive(m: ToStreams): void {
    if (m.type === "open") return this.open(m);
    const p = this.streams.get(m.id);
    if (p === undefined) return;
    if (m.type === "close") return this.close(m.id, p);
    if (m.type === "level") {
      p.stream.volume = Math.min(4, Number(m.volume) || 0);
      p.stream.muted = m.muted === true;
      p.stream.speed = Number(m.speed) || 1;
      p.stream.paused = m.paused === true;
      return;
    }
    if (p.queue.length >= WAITING)
      return this.gone(m.id, p, "it doesn't wait for room");
    p.queue.push(m.type === "drain" ? "drain" : m.samples);
    void this.run(m.id, p);
  }

  private open(m: Extract<ToStreams, { type: "open" }>): void {
    if (this.streams.has(m.id)) return;
    try {
      if (this.streams.size >= MOST) throw new Error("too many streams");
      const stream = AudioStream.open({
        rate: m.rate,
        channels: m.channels,
        output: m.output,
        session: this.session,
        queue: Math.max(0, Math.min(1000, Number(m.queue) || 0)),
      });
      this.streams.set(m.id, { stream, queue: [], running: false });
    } catch (e) {
      this.tell({ type: "gone", id: m.id, why: reason(e) });
    }
  }

  /** Gives the mixer what's queued as it takes it. */
  private async run(id: number, p: Playing): Promise<void> {
    if (p.running) return;
    p.running = true;
    try {
      for (let next = p.queue.shift(); next; next = p.queue.shift()) {
        if (next === "drain") {
          await p.stream.drain();
          this.tell({ type: "drained", id });
          continue;
        }
        await p.stream.write(next);
        const { position, buffered } = p.stream;
        this.tell({ type: "taken", id, position, buffered });
      }
    } catch (e) {
      this.gone(id, p, reason(e));
    } finally {
      p.running = false;
    }
  }

  private gone(id: number, p: Playing, why: string): void {
    if (this.streams.get(id) !== p) return;
    this.close(id, p);
    this.tell({ type: "gone", id, why });
  }
  private close(id: number, p: Playing): void {
    this.streams.delete(id);
    p.queue = [];
    p.stream.close();
  }
  /** The app's gone. */
  stop(): void {
    for (const [id, p] of [...this.streams]) this.close(id, p);
  }
}

const reason = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
