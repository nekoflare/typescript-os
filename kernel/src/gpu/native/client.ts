// Such a GPU as who draws with it has it (protocol.ts). Nothing waits, but
// make(), which has an answer to wait for; `done` says why if it couldn't be.
import { queueMicrotask } from "@/globals";
import { ask, handle, tell } from "@/hw/link";
import type { GpuInfo } from "../protocol";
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
  Done,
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

export interface NativeClient {
  readonly facts: NativeFacts;
  /** Why it's of no use any more; everything not done yet fails with that. */
  readonly lost: string | null;
  /** Whether the GPU reaches nothing of the client's any more, as its driver said: pages that were adopted are the client's alone then. A driver whose agent just ended says nothing. */
  readonly off: boolean;
  /** Not after close(). */
  onLost: (why: string) => void;

  /** An address space: its number. With `scratch`, what isn't bound reads as 0. */
  space(scratch: boolean): number;
  /** With its queues' work done or not: they're stopped first. */
  endSpace(n: number): void;

  /** Memory, all zeroes, and where its pages are (a client maps them itself, but for "shared"). Rejects with a RangeError if there isn't that much. */
  make(size: number, where: Where): Promise<{ buffer: number } & NativeMade>;
  /** The client's own pages, as a buffer: the machine's memory only. */
  adopt(ranges: readonly Range[]): number;
  /** It's unbound everywhere, and `done` once the GPU can't reach it any more: only then may its pages be another's. If that never comes to be known, `done` is told so (an error), and they never may. */
  free(buffer: number, done: Done): void;

  /** `priority` 0 is the highest, 3 the lowest. */
  queue(space: number, kind: Kind, o: QueueOptions): number;
  endQueue(n: number): void;
  /** One was stopped for good (it hung, or its batch led nowhere): what it had to do failed. */
  onBanned: (queue: number, why: string) => void;

  /** All of them, or none (`done` says why), after `waits`, in the order they're given for a space. */
  bind(
    space: number,
    b: readonly Bind[],
    waits: readonly Token[],
    done: Done,
  ): Token;
  /** A batch, after `waits` and all that queue had before; null: only that. */
  run(
    queue: number,
    batch: number | null,
    waits: readonly Token[],
    done: Done,
  ): Token;
  /** By the driver's own copy engine. */
  copy(
    from: number,
    to: number,
    r: CopyRows,
    waits: readonly Token[],
    done: Done,
  ): Token;
  /**
   * Only agent 0's, where the driver has the screen (GpuInfo.screen): what's
   * in a buffer of video memory is what the screen shows, after `waits`, from
   * a vblank on, until something else is shown or it's freed. `done` then:
   * what was shown before isn't looked at any more. A picture that hasn't the
   * screen's size (any more) is passed over.
   */
  show(buffer: number, p: Picture, waits: readonly Token[], done: Done): Token;
  /** It's the framebuffer again, if this client's picture is there. */
  hide(): void;
  /** What was said is on its way: at the latest when this agent's turn is over. */
  flush(): void;
  /** Bytes of video memory in use, all clients' together. */
  used(): Promise<number>;
  /** All it had is given back. What isn't done fails once that's so, and adopted pages may only be another's then: `done` of their free() says it. */
  close(): void;
}

const connections = new Map<string, Connection>();
let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  const to = (from: number, n: number): Connection | undefined =>
    connections.get(`${from}:${n}`);
  handle("native.done", (from, n: number, all: [Token, string | null][]) =>
    to(from, n)?.did(all),
  );
  handle("native.banned", (from, n: number, queue: number, why: string) =>
    to(from, n)?.onBanned(queue, why),
  );
  handle("native.lost", (from, n: number, why: string, off: boolean) =>
    to(from, n)?.lose(why, off),
  );
}

class Connection implements NativeClient {
  lost: string | null = null;
  off = false;
  onLost: (why: string) => void = () => {};
  onBanned: (queue: number, why: string) => void = () => {};
  private batch: NativeOp[] = [];
  private last = 0;
  private lastToken = 0;
  private readonly waiting = new Map<Token, Done>();

  constructor(
    private readonly agent: number,
    private readonly client: number,
    readonly facts: NativeFacts,
  ) {
    connections.set(`${agent}:${client}`, this);
  }

  private say(op: NativeOp): void {
    if (this.lost !== null) return;
    if (this.batch.push(op) === 1) queueMicrotask(() => this.flush());
  }
  flush(): void {
    if (this.batch.length === 0) return;
    const batch = this.batch;
    this.batch = [];
    if (!tell(this.agent, "native.do", this.client, batch))
      this.lose("its driver is gone", false);
  }
  /** One that's told what became of it: later, if it's lost already. */
  private token(done: Done): Token {
    const n = ++this.lastToken;
    if (this.lost === null) this.waiting.set(n, done);
    else {
      const why = this.lost;
      queueMicrotask(() => done(why));
    }
    return n;
  }

  did(all: readonly [Token, string | null][]): void {
    for (const [n, error] of all) {
      const done = this.waiting.get(n);
      this.waiting.delete(n);
      done?.(error);
    }
  }
  lose(why: string, off: boolean): void {
    const closed = this.lost !== null;
    this.off = off;
    this.lost ??= why;
    connections.delete(`${this.agent}:${this.client}`);
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const done of all) done(this.lost);
    if (!closed) this.onLost(why);
  }
  close(): void {
    if (this.lost !== null) return;
    this.flush();
    this.lost = "closed";
    // Whoever waits is told once the GPU is done with all it had.
    if (!tell(this.agent, "native.close", this.client))
      this.lose("closed", false);
  }

  space(scratch: boolean): number {
    this.say([MAKE_SPACE, ++this.last, scratch]);
    return this.last;
  }
  endSpace(n: number): void {
    this.say([END_SPACE, n]);
  }
  async make(
    size: number,
    where: Where,
  ): Promise<{ buffer: number } & NativeMade> {
    if (this.lost !== null) throw new Error(this.lost);
    // (What it freed before is said first: there may be no room without.)
    this.flush();
    const buffer = ++this.last;
    const made = (await ask(
      this.agent,
      "native.make",
      this.client,
      buffer,
      size,
      where,
    )) as NativeMade | { full: string };
    if ("full" in made) throw new RangeError(made.full);
    return { buffer, ...made };
  }
  adopt(ranges: readonly Range[]): number {
    const all = new Float64Array(ranges.length * 2);
    ranges.forEach((r, i) => {
      all[i * 2] = r.phys;
      all[i * 2 + 1] = r.length;
    });
    this.say([ADOPT, ++this.last, all]);
    return this.last;
  }
  free(buffer: number, done: Done): void {
    this.say([FREE, buffer, this.token(done)]);
  }

  queue(space: number, kind: Kind, o: QueueOptions): number {
    this.say([MAKE_QUEUE, ++this.last, space, kind, o]);
    return this.last;
  }
  endQueue(n: number): void {
    this.say([END_QUEUE, n]);
  }

  bind(
    space: number,
    b: readonly Bind[],
    waits: readonly Token[],
    done: Done,
  ): Token {
    const n = this.token(done);
    this.say([BIND, space, b, waits, n]);
    return n;
  }
  run(
    queue: number,
    batch: number | null,
    waits: readonly Token[],
    done: Done,
  ): Token {
    const n = this.token(done);
    this.say([RUN, queue, batch, waits, n]);
    return n;
  }
  copy(
    from: number,
    to: number,
    r: CopyRows,
    waits: readonly Token[],
    done: Done,
  ): Token {
    const n = this.token(done);
    this.say([COPY_ROWS, from, to, r, waits, n]);
    return n;
  }
  show(buffer: number, p: Picture, waits: readonly Token[], done: Done): Token {
    const n = this.token(done);
    this.say([SHOW, buffer, p, waits, n]);
    return n;
  }
  hide(): void {
    this.say([HIDE]);
  }
  async used(): Promise<number> {
    if (this.lost !== null) throw new Error(this.lost);
    return (await ask(this.agent, "native.used", this.client)) as number;
  }
}

/** Throws if it isn't drawn with that way, or its driver is gone. */
export async function openNative(g: GpuInfo): Promise<NativeClient> {
  if (g.kind !== "xe") throw new Error("it isn't drawn with by its commands");
  listen();
  const o = (await ask(g.agent, "native.open", g.gpu)) as NativeOpened;
  return new Connection(g.agent, o.client, o.facts);
}
