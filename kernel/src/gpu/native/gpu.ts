// The driver's end of protocol.ts: clients, their numbers and limits, jobs
// that wait for others, and cleaning up after a client whose agent ended
// (as ../gpu.ts does for virgl's). What it takes of the hardware is the
// driver's (NativeOps), which knows no clients.
//
// What a client says comes in batches, and is begun in the order it's said.
// It's done in that order only within a queue, and binds within a space; the
// rest is what jobs wait for (tokens).
import { agentAlive } from "jsos:intrinsics";
import { clearInterval, queueMicrotask, setInterval } from "@/globals";
import type { Device } from "@/hw/device";
import { handle, tell } from "@/hw/link";
import { announce, Memory } from "../gpu";
import {
  ADOPT,
  BIND,
  COPY_ROWS,
  END_QUEUE,
  END_SPACE,
  FREE,
  HIDE,
  MAKE_QUEUE,
  MAKE_SPACE,
  RUN,
  SHOW,
} from "./protocol";
import type {
  Bind,
  CopyRows,
  Kind,
  NativeFacts,
  NativeMade,
  NativeOp,
  NativeOpened,
  Picture,
  QueueOptions,
  Range,
  Token,
  Where,
} from "./protocol";

/** What the driver does. The numbers are of what it made; a promise rejects with why. */
export interface NativeOps {
  readonly facts: NativeFacts;
  space(scratch: boolean): Promise<number>;
  endSpace(space: number): Promise<void>;
  /** Of video memory. Cleared; a RangeError if there isn't that much. */
  make(size: number): Promise<{ buffer: number; ranges: Range[] }>;
  adopt(ranges: readonly Range[]): number;
  /** Resolves only once the GPU can't reach it. */
  free(buffer: number): Promise<void>;
  queue(
    space: number,
    kind: Kind,
    o: QueueOptions,
    banned: (why: string) => void,
  ): Promise<number>;
  endQueue(queue: number): Promise<void>;
  /** All or none. The tables are written and the TLB has answered, when it resolves. */
  bind(space: number, b: readonly Bind[]): Promise<void>;
  run(queue: number, batch: number | null): Promise<void>;
  copy(from: number, to: number, r: CopyRows): Promise<void>;
  used(): number;
  /** If it has the screen. */
  screen: {
    /** Resolves once a buffer's picture is what's shown, or was passed over, as it isn't the screen's size. One that's freed isn't shown any more. */
    show(buffer: number, p: Picture): Promise<void>;
    /** The framebuffer again. */
    hide(): void;
  } | null;
}

const CLIENTS_MAX = 1000;
/** What one client may have of these. (The POSIX kernel, for all programs, is one.) */
const SPACES_MAX = 4096;
const QUEUES_MAX = 4096;
const BUFFERS_MAX = 262144;
const TOKENS_MAX = 65536;
const PAGE = 4096;
/** The machine's memory comes in pieces of this at the most: more of it in one stretch is hard to find. */
const PIECE = 4 * 1024 * 1024;
/** How often it's looked whether clients are still there (ms). */
const LOOK = 1000;

type Piece = ReturnType<Memory["take"]>;

/** Something of a client's: its number at the driver once it's made, and what's under way with it. */
class Thing {
  ended = false;
  /** Jobs and binds that take it, which aren't done. */
  readonly busy = new Set<Promise<unknown>>();
  /** What's begun with it one after another: never rejects. */
  chain: Promise<void> = Promise.resolve();
  constructor(readonly made: Promise<number>) {
    // (Whoever takes it hears of it.)
    made.catch(() => {});
  }
  during(p: Promise<unknown>): void {
    this.busy.add(p);
    const over = (): void => void this.busy.delete(p);
    p.then(over, over);
  }
  /** Its number, unless it's ended meanwhile. */
  async number(): Promise<number> {
    const n = await this.made;
    if (this.ended) throw new Error("it was ended");
    return n;
  }
}
class Space extends Thing {
  readonly queues = new Set<Thing>();
}
class Queue extends Thing {
  constructor(
    made: Promise<number>,
    readonly space: Space,
  ) {
    super(made);
  }
}
class Buffer extends Thing {
  constructor(
    made: Promise<number>,
    /** The machine's memory it was given, if it's that. */
    readonly memory: readonly Piece[],
  ) {
    super(made);
  }
}

type Gpu = {
  ops: NativeOps;
  gone: string | null;
  /** Whose picture was last put on the screen. */
  shows: Client | null;
};

const here = new Map<number, Gpu>();
const clients = new Map<number, Client>();
let memory: Memory | null = null;
let serving = false;
let lastClient = 0;
let looking = 0;

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
/** What a client can't say: it's let go of. */
class Nonsense extends Error {}

class Client {
  private readonly spaces = new Map<number, Space>();
  private readonly queues = new Map<number, Queue>();
  private readonly buffers = new Map<number, Buffer>();
  private lastToken = 0;
  /** What isn't done, and who waits for it. */
  private readonly pending = new Map<Token, (() => void)[]>();
  /** Pictures are shown in the order they're said. */
  private showing: Promise<unknown> = Promise.resolve();
  /** How often it let go of the screen: pictures from before that aren't shown any more. */
  private hidden = 0;
  /** What was done since the last word of it. */
  private finished: [Token, string | null][] = [];
  ended = false;
  private settle!: (why: string | null) => void;
  /** Resolves when it has ended: with null if the GPU reaches nothing of its any more, or why nobody knows. */
  readonly over = new Promise<string | null>((r) => (this.settle = r));

  constructor(
    readonly n: number,
    readonly agent: number,
    readonly gpu: Gpu,
  ) {}

  // -------------------------------------------------------------- tokens

  private token(n: Token): Token {
    if (!Number.isInteger(n) || n <= this.lastToken)
      throw new Nonsense(`token ${n} after ${this.lastToken}`);
    if (this.pending.size >= TOKENS_MAX) throw new Nonsense("too many jobs");
    this.lastToken = n;
    this.pending.set(n, []);
    return n;
  }
  private done(n: Token, error: string | null): void {
    const waiting = this.pending.get(n);
    if (waiting === undefined) return;
    this.pending.delete(n);
    for (const go of waiting) go();
    if (this.ended) return;
    // (Everything one interrupt was for is one message.)
    if (this.finished.push([n, error]) > 1) return;
    queueMicrotask(() => {
      const all = this.finished;
      this.finished = [];
      if (!this.ended) tell(this.agent, "native.done", this.n, all);
    });
  }
  /** Once those are done, or failed: whoever waits for a job doesn't fail with it. */
  private after(waits: readonly Token[]): Promise<unknown> | null {
    const all: Promise<void>[] = [];
    for (const t of waits) {
      if (!Number.isInteger(t) || t < 1 || t > this.lastToken)
        throw new Nonsense(`waits for ${t}, which is nothing yet`);
      const waiting = this.pending.get(t);
      if (waiting !== undefined)
        all.push(new Promise((go) => waiting.push(go)));
    }
    return all.length === 0 ? null : Promise.all(all);
  }
  /** `f`, for that token: it's done when it is. */
  private track(n: Token, p: Promise<unknown>): void {
    p.then(
      () => this.done(n, null),
      (e: unknown) => this.done(n, message(e)),
    );
  }

  // ------------------------------------------------------------- its things

  private fresh(all: ReadonlyMap<number, unknown>, n: number, most: number) {
    if (!Number.isInteger(n) || n < 1 || all.has(n))
      throw new Nonsense(`number ${n} can't be a new one's`);
    if (all.size >= most) throw new Nonsense("too many of a kind");
  }
  private of<T>(all: ReadonlyMap<number, T>, n: number, what: string): T {
    const t = all.get(n);
    if (t === undefined) throw new Nonsense(`no ${what} ${n}`);
    return t;
  }

  async make(
    n: number,
    size: number,
    where: Where,
  ): Promise<NativeMade | { full: string }> {
    this.fresh(this.buffers, n, BUFFERS_MAX);
    if (!Number.isSafeInteger(size) || size < 1)
      throw new RangeError(`a buffer of ${size} bytes`);
    const pages = Math.ceil(size / PAGE) * PAGE;
    const { ops } = this.gpu;
    if (where === "vram") {
      const made = ops.make(pages);
      const b = new Buffer(
        made.then((m) => m.buffer),
        [],
      );
      this.buffers.set(n, b);
      try {
        return { ranges: (await made).ranges };
      } catch (e) {
        this.buffers.delete(n);
        if (e instanceof RangeError) return { full: e.message };
        throw e;
      }
    }
    memory ??= new Memory();
    const pieces: Piece[] = [];
    const ranges: Range[] = [];
    try {
      const most = where === "shared" ? pages : PIECE;
      for (let left = pages; left > 0;) {
        const p = memory.take(Math.min(left, most));
        pieces.push(p);
        new Uint8Array(p.bytes).fill(0);
        const length = Math.min(left, p.length);
        ranges.push({ phys: p.phys, length });
        left -= length;
      }
      const made = Promise.resolve(ops.adopt(ranges));
      this.buffers.set(n, new Buffer(made, pieces));
      return where === "shared"
        ? { ranges, bytes: pieces[0].bytes }
        : { ranges };
    } catch (e) {
      for (const p of pieces) memory.give(p);
      if (e instanceof RangeError) return { full: e.message };
      throw e;
    }
  }

  // ------------------------------------------------------------ what it says

  /** Throws Nonsense for what it can't say. */
  carryOut(op: NativeOp): void {
    const { ops } = this.gpu;
    switch (op[0]) {
      case MAKE_SPACE:
        this.fresh(this.spaces, op[1], SPACES_MAX);
        this.spaces.set(op[1], new Space(ops.space(op[2])));
        return;
      case END_SPACE: {
        const s = this.of(this.spaces, op[1], "space");
        this.spaces.delete(op[1]);
        for (const [n, q] of this.queues)
          if (q.space === s) this.queues.delete(n);
        this.later(this.endSpace(s));
        return;
      }
      case ADOPT: {
        this.fresh(this.buffers, op[1], BUFFERS_MAX);
        const ranges: Range[] = [];
        for (let i = 0; i < op[2].length; i += 2)
          ranges.push({ phys: op[2][i], length: op[2][i + 1] });
        const made = Promise.resolve(ops.adopt(ranges));
        this.buffers.set(op[1], new Buffer(made, []));
        return;
      }
      case FREE: {
        const b = this.of(this.buffers, op[1], "buffer");
        const t = this.token(op[2]);
        this.buffers.delete(op[1]);
        const p = this.free(b);
        this.later(p);
        this.track(t, p);
        return;
      }
      case MAKE_QUEUE: {
        const [, n, space, kind] = op;
        // (What shows the screen comes before what's in its windows.)
        const least = this.agent === 0 ? 0 : 2;
        const o = { ...op[4], priority: Math.max(least, op[4].priority) };
        this.fresh(this.queues, n, QUEUES_MAX);
        const s = this.of(this.spaces, space, "space");
        const made = s.number().then((id) =>
          ops.queue(id, kind, o, (why) => {
            if (!this.ended && this.queues.get(n) === q)
              tell(this.agent, "native.banned", this.n, n, why);
          }),
        );
        const q = new Queue(made, s);
        this.queues.set(n, q);
        s.queues.add(q);
        return;
      }
      case END_QUEUE: {
        const q = this.of(this.queues, op[1], "queue");
        this.queues.delete(op[1]);
        this.later(this.endQueue(q));
        return;
      }
      case BIND: {
        const [, space, binds, waits, token] = op;
        const s = this.of(this.spaces, space, "space");
        const buffers = binds.map((b) =>
          typeof b.what === "string"
            ? null
            : this.of(this.buffers, b.what.buffer, "buffer"),
        );
        const ready = this.after(waits);
        const t = this.token(token);
        const p = s.chain
          .then(() => ready)
          .then(async () => {
            const id = await s.number();
            const all: Bind[] = [];
            for (const [i, b] of binds.entries()) {
              const what =
                typeof b.what === "string"
                  ? b.what
                  : { buffer: await buffers[i]!.made, offset: b.what.offset };
              all.push({ ...b, what });
            }
            await ops.bind(id, all);
          });
        s.chain = p.catch(() => {});
        for (const b of buffers) b?.during(p);
        this.track(t, p);
        return;
      }
      case RUN: {
        const [, queue, batch, waits, token] = op;
        const q = this.of(this.queues, queue, "queue");
        const ready = this.after(waits);
        const t = this.token(token);
        // The next one follows it into the ring, and doesn't wait until it's done.
        q.chain = q.chain
          .then(() => ready)
          .then(async () => {
            const id = await q.number();
            this.track(t, ops.run(id, batch));
          })
          .catch((e: unknown) => this.done(t, message(e)));
        return;
      }
      case COPY_ROWS: {
        const [, from, to, rows, waits, token] = op;
        const a = this.of(this.buffers, from, "buffer");
        const b = this.of(this.buffers, to, "buffer");
        const ready = this.after(waits);
        const t = this.token(token);
        const p = Promise.resolve(ready).then(async () =>
          ops.copy(await a.made, await b.made, rows),
        );
        a.during(p);
        b.during(p);
        this.track(t, p);
        return;
      }
      case SHOW:
      case HIDE: {
        const { screen } = ops;
        if (screen === null || this.agent !== 0)
          throw new Nonsense("the screen isn't its");
        if (op[0] === HIDE) {
          this.hidden++;
          // (Not what another client shows by now.)
          if (this.gpu.shows === this) screen.hide();
          return;
        }
        const [, buffer, picture, waits, token] = op;
        const b = this.of(this.buffers, buffer, "buffer");
        const ready = this.after(waits);
        const t = this.token(token);
        const { hidden } = this;
        const p = this.showing
          .then(() => ready)
          .then(async () => {
            const id = await b.made;
            if (this.ended || b.ended || this.hidden !== hidden) return;
            this.gpu.shows = this;
            await screen.show(id, picture);
          });
        this.showing = p.catch(() => {});
        b.during(p);
        this.track(t, p);
        return;
      }
      default:
        throw new Nonsense(`says ${String((op as unknown[])[0])}`);
    }
  }

  // ---------------------------------------------------------- and their end

  /** Something nobody hears of if it fails (the GPU is lost then, and that's told). */
  private later(p: Promise<unknown>): void {
    this.ending.add(p);
    const over = (): void => void this.ending.delete(p);
    p.then(over, over);
  }
  private readonly ending = new Set<Promise<unknown>>();

  private async endQueue(q: Thing): Promise<void> {
    if (q.ended) return;
    q.ended = true;
    let id: number;
    try {
      id = await q.made;
    } catch {
      return; // There never was one.
    }
    await this.gpu.ops.endQueue(id);
  }
  private async endSpace(s: Space): Promise<void> {
    if (s.ended) return;
    s.ended = true;
    await Promise.all([...s.queues].map((q) => this.endQueue(q)));
    await s.chain;
    let id: number;
    try {
      id = await s.made;
    } catch {
      return;
    }
    await this.gpu.ops.endSpace(id);
  }
  private async free(b: Buffer): Promise<void> {
    if (b.ended) return;
    b.ended = true;
    await Promise.allSettled([...b.busy]);
    let id: number;
    try {
      id = await b.made;
    } catch {
      return;
    }
    try {
      await this.gpu.ops.free(id);
    } catch (e) {
      // (If the GPU is lost it reaches nothing of the machine's any more.)
      if (this.gpu.gone === null) throw e;
    }
    for (const p of b.memory) memory!.give(p);
  }

  /** It's no more: all it had goes, and then it's told, as it takes back memory of its own then (programs' pages). */
  async end(why: string): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    let unknown: string | null = null;
    if (this.gpu.shows === this && this.gpu.gone === null)
      this.gpu.ops.screen?.hide();
    try {
      await Promise.all([...this.spaces.values()].map((s) => this.endSpace(s)));
      await Promise.all([...this.buffers.values()].map((b) => this.free(b)));
      await Promise.all(this.ending);
    } catch (e) {
      unknown = message(e);
    }
    // (If the GPU was lost, gone() told it.)
    if (clients.get(this.n) !== this) return;
    // Something of it didn't end: it stays, with its memory, until the GPU's gone.
    if (unknown === null) clients.delete(this.n);
    tell(this.agent, "native.lost", this.n, unknown ?? why, unknown === null);
    this.settle(unknown);
  }
  /** The GPU is lost, and reaches nothing of the machine's memory any more. */
  gone(why: string): void {
    this.ended = true;
    clients.delete(this.n);
    for (const b of this.buffers.values())
      for (const p of b.ended ? [] : b.memory) memory!.give(p);
    tell(this.agent, "native.lost", this.n, why, true);
    this.settle(null);
  }
}

/**
 * There's such a GPU from now on. What's returned says that there isn't any
 * more, and why: its clients hear it, and take their memory for their own
 * again. So the GPU has to be off the bus by then.
 */
export function addNativeGpu(
  dev: Device,
  ops: NativeOps,
): (why: string) => void {
  if (!serving) serve();
  serving = true;
  const g: Gpu = { ops, gone: null, shows: null };
  const { gpu, gone } = announce("xe", dev, ops.screen !== null, (n) =>
    here.set(n, g),
  );
  return (why) => {
    if (g.gone !== null) return;
    g.gone = why;
    here.delete(gpu);
    gone();
    for (const c of [...clients.values()]) if (c.gpu === g) c.gone(why);
  };
}

function serve(): void {
  handle("native.open", (from, gpu: number): NativeOpened => {
    const g = here.get(gpu);
    if (g === undefined) throw new Error("the GPU is gone");
    if (clients.size >= CLIENTS_MAX) throw new Error("too many draw with it");
    const c = new Client(++lastClient, from, g);
    clients.set(c.n, c);
    looking ||= setInterval(look, LOOK);
    return { client: c.n, facts: g.ops.facts };
  });
  const of = (from: number, n: number): Client => {
    const c = clients.get(n);
    if (c === undefined || c.agent !== from || c.ended)
      throw new Error("the GPU was let go of");
    return c;
  };
  handle("native.close", (from, n: number) => {
    const c = clients.get(n);
    if (c?.agent === from) void c.end("closed");
  });
  // (Agent 0's ../ended.ts.)
  handle("native.ended", async (from, agent: number) => {
    if (from !== 0) throw new Error("that's agent 0's to say");
    const its = [...clients.values()].filter((c) => c.agent === agent);
    for (const c of its) void c.end("its agent ended");
    for (const c of its) {
      const why = await c.over;
      if (why !== null) throw new Error(why);
    }
  });
  handle(
    "native.make",
    (from, n: number, buffer: number, size: number, where: Where) =>
      of(from, n).make(buffer, size, where),
  );
  handle("native.used", (from, n: number) => of(from, n).gpu.ops.used());
  handle("native.do", (from, n: number, batch: NativeOp[]) => {
    const c = clients.get(n);
    // (One that didn't hear that it's lost, or it would wait for ever.)
    if (c === undefined || c.agent !== from)
      return void tell(from, "native.lost", n, "it was let go of", true);
    if (c.ended) return;
    for (const op of batch)
      try {
        c.carryOut(op);
      } catch (e) {
        // One that said what makes no sense draws no more.
        return void c.end(message(e));
      }
  });
}

/** Clients whose agents ended (End Task, or a crash) don't say so. */
function look(): void {
  for (const c of clients.values())
    if (!agentAlive(c.agent)) void c.end("its agent ended");
  if (clients.size > 0) return;
  clearInterval(looking);
  looking = 0;
}
