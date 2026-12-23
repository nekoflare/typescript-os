// GPUs that are drawn with by commands, whatever their driver: the layer
// between a driver, which runs in an agent of its own (hw/agent.ts), and
// everybody who draws, each in theirs: apps (@/gfx) and the POSIX kernel, for
// its programs (posix/gpu.ts). They speak to the driver's agent themselves,
// not through agent 0, which only says what GPUs there are:
//
//   addGpu(dev, ops);                    // a driver, once it can draw
//   const [gpu] = await gpus();          // anybody (client.ts)
//   const c = await GpuClient.open(gpu);
//
// (These are GPUs that take virgl's commands. There's another kind, which is
// drawn with by its own: native/. Agent 0 says of each which it is.)
//
// The driver knows contexts, resources and commands, and not whose they are.
// Here every client has numbers of its own for them, a range of what there
// are, so that it can give them out itself and needn't wait for an answer;
// what it says comes in batches, done in order, and it's told what's done
// by the numbers it gave (tokens).
//
// A GPU may have the screen, too. Agent 0, whose the desktop is, can have a
// resource it drew shown there instead of the framebuffer, until it says
// otherwise, or the resource, the client or the mode is gone.
//
// The memory that clients and the GPU share is this agent's: DMA memory is
// never freed, so it's kept for the next who asks. What a client that ended
// had is let go of, its memory once the device is done with it.
import { agentAlive, machineInfo } from "jsos:intrinsics";
import type { Rect } from "@/gfx/context";
import type { Device } from "@/hw/device";
import { dmaPages } from "@/hw/dma";
import { handle, tell } from "@/hw/link";
import { address } from "@/hw/pci/pci";
import type { ResourceDesc, Transfer } from "@/posix/renderer";
import { clearInterval, queueMicrotask, setInterval } from "@/globals";
import {
  ATTACH,
  BACK,
  CLOSE_CONTEXT,
  CREATE,
  DESTROY,
  DETACH,
  FREE,
  HIDE,
  OPEN_CONTEXT,
  OWN,
  SHOW,
  SUBMIT,
  TRANSFER,
} from "./protocol";
import type {
  Done,
  GpuInfo,
  GpuKind,
  Op,
  Opened,
  Range,
  Size,
} from "./protocol";

/** What a driver does for whoever draws. All of it in order; `done` when the device answered. */
export type GpuOps = {
  /** What the GPU can: virgl's sets of capabilities, by their numbers. */
  capabilities: ReadonlyMap<number, Uint8Array>;
  /** The most stretches a resource's memory may be in. */
  ranges: number;
  openContext(context: number): void;
  closeContext(context: number): void;
  /** A context's commands may name a resource from now on, or not any more. */
  attach(context: number, resource: number): void;
  detach(context: number, resource: number): void;
  create(resource: number, desc: ResourceDesc): void;
  /** Where its memory is. */
  back(resource: number, memory: Range[]): void;
  /** `done`: its memory isn't read or written any more. */
  destroy(resource: number, done: Done): void;
  /** `done` when it's drawn. */
  submit(context: number, commands: Range, done: Done): void;
  /** Between a resource and its memory; `done` when it's there. */
  transfer(
    context: number,
    resource: number,
    t: Transfer,
    toHost: boolean,
    done: Done,
  ): void;
  /** If it has the screen. One that isn't the screen's size (any more) isn't shown; one that's destroyed isn't either from then on. */
  screen: {
    show(resource: number, size: Size, box: Rect, done: Done): void;
    /** The framebuffer again. */
    hide(): void;
  } | null;
  /** Calls it when all it was told so far is answered. */
  idle(done: () => void): void;
};

const CLIENTS_MAX = 2000;
/** What one client may have of these, and all of them together: a part of the machine's memory. */
const CONTEXTS_MAX = 4096;
const RESOURCES_MAX = 262144;
const MEMORY_PART = 1 / 6;
const PAGE = 4096;
/** How often it's looked whether clients are still there (ms). */
const LOOK = 1000;

// ------------------------------------------------------- the driver's agent

type Piece = { bytes: SharedArrayBuffer; phys: number; length: number };

/** Shared memory by sizes, each a power of two or the middle between two. (native/gpu.ts has one, too.) */
export class Memory {
  private readonly pieces = new Map<number, Piece[]>();
  private total = 0;
  private readonly most = machineInfo().memory * MEMORY_PART;

  /** (Where there's no more to be had, one that's kept and bigger than it need be.) */
  take(bytes: number): Piece {
    let length = 16 * PAGE;
    while (length < bytes)
      length = length * 1.5 >= bytes ? length * 1.5 : length * 2;
    const kept = this.pieces.get(length)?.pop();
    if (kept !== undefined) return kept;
    let why = `no memory for the GPU (${bytes} bytes)`;
    if (this.total + length <= this.most)
      try {
        const b = dmaPages(length, false, true);
        this.total += length;
        const shared = b.u8.buffer as SharedArrayBuffer;
        return { bytes: shared, phys: b.phys, length };
      } catch (e) {
        why = (e as Error).message;
      }
    const [bigger = 0] = [...this.pieces]
      .filter(([size, all]) => size > length && all.length > 0)
      .map(([size]) => size)
      .sort((a, b) => a - b);
    const p = this.pieces.get(bigger)?.pop();
    if (p === undefined) throw new RangeError(why);
    return p;
  }
  give(p: Piece): void {
    const same = this.pieces.get(p.length);
    if (same === undefined) this.pieces.set(p.length, [p]);
    else same.push(p);
  }
}

class Client {
  readonly contexts = new Set<number>();
  readonly resources = new Set<number>();
  readonly memory = new Map<number, Piece>();
  /** It's said no more, but the device isn't done with what it had: its number is taken until then. */
  ended = false;
  /** Whoever is to hear when the device is done with it. */
  readonly over: (() => void)[] = [];
  constructor(
    readonly agent: number,
    readonly gpu: Gpu,
    readonly first: number,
  ) {}
  owns(n: number): boolean {
    return Number.isInteger(n) && n > this.first && n < this.first + OWN;
  }
}

type Gpu = {
  ops: GpuOps;
  /** Whose resource was last put on the screen. */
  shows: Client | null;
};
const here = new Map<number, Gpu>();
const clients = new Map<number, Client>();
let memory: Memory | null = null;
let lastGpu = 0;
let serving = false;
let lastClient = 0;
let looking = 0;

/** A driver's GPU can be drawn with, by commands. What's returned says it can't any more. */
export function addGpu(dev: Device, ops: GpuOps): (why: string) => void {
  if (!serving) serve();
  serving = true;
  const g: Gpu = { ops, shows: null };
  const { gpu, gone } = announce("virgl", dev, ops.screen !== null, (n) =>
    here.set(n, g),
  );
  return (why) => {
    here.delete(gpu);
    gone();
    for (const [n, c] of clients)
      if (c.gpu === g && !c.ended) finish(n, c, why);
  };
}

/** Agent 0 hears of a GPU of this agent's, of either kind, once `ready` was given its number; `gone`: that there isn't one any more. */
export function announce(
  kind: GpuKind,
  dev: Device,
  screen: boolean,
  ready: (gpu: number) => void,
): { gpu: number; gone: () => void } {
  const gpu = ++lastGpu;
  ready(gpu);
  const pci = dev.pci === null ? null : address(dev.pci);
  tell(0, "gpu.there", gpu, dev.path(), pci, screen, kind);
  return { gpu, gone: () => void tell(0, "gpu.gone", gpu) };
}

function serve(): void {
  handle("gpu.open", (from, gpu: number): Opened => {
    const g = here.get(gpu);
    if (g === undefined) throw new Error("the GPU is gone");
    if (clients.size >= CLIENTS_MAX) throw new Error("too many draw with it");
    do lastClient = (lastClient % CLIENTS_MAX) + 1;
    while (clients.has(lastClient));
    const c = new Client(from, g, lastClient * OWN);
    clients.set(lastClient, c);
    looking ||= setInterval(look, LOOK);
    return {
      client: lastClient,
      first: c.first,
      capabilities: new Map(g.ops.capabilities),
      ranges: g.ops.ranges,
    };
  });
  handle("gpu.close", (from, n: number) => {
    if (clients.get(n)?.agent === from) end(n);
  });
  // (Agent 0's ended.ts.)
  handle("gpu.ended", async (from, agent: number) => {
    if (from !== 0) throw new Error("that's agent 0's to say");
    const its = [...clients].filter(([, c]) => c.agent === agent);
    const over = its.map(([, c]) => new Promise<void>((r) => c.over.push(r)));
    for (const [n] of its) end(n);
    await Promise.all(over);
  });
  handle("gpu.memory", (from, n: number, bytes: number) => {
    const c = clientOf(from, n);
    const p = (memory ??= new Memory()).take(bytes);
    c.memory.set(p.phys, p);
    return { bytes: p.bytes, phys: p.phys };
  });
  handle("gpu.do", (from, n: number, batch: Op[]) => {
    const c = clients.get(n);
    // (One that didn't hear that it's lost, or it would wait for ever.)
    if (c === undefined || c.agent !== from)
      return void tell(from, "gpu.lost", n, "it was let go of");
    if (c.ended) return;
    for (const op of batch) {
      let error: string | null;
      try {
        error = carryOut(n, c, op);
      } catch (e) {
        error = (e as Error).message;
      }
      // One that said what makes no sense draws no more.
      if (error !== null) return end(n, error);
    }
  });
}

function clientOf(from: number, n: number): Client {
  const c = clients.get(n);
  if (c === undefined || c.agent !== from || c.ended)
    throw new Error("the GPU was let go of");
  return c;
}

/** Lets go of all a client had; `why` it's lost, if it's to be told. */
function end(n: number, why: string | null = null): void {
  const c = clients.get(n);
  if (c === undefined || c.ended) return;
  const { ops } = c.gpu;
  for (const context of c.contexts) ops.closeContext(context);
  for (const r of c.resources) ops.destroy(r, () => {});
  finish(n, c, why);
}
/**
 * A client is no more, once the device is done with what it had. It's told
 * no sooner, as it takes back memory of its own then (programs' pages).
 */
function finish(n: number, c: Client, why: string | null): void {
  c.ended = true;
  c.gpu.ops.idle(() => {
    for (const p of c.memory.values()) memory!.give(p);
    clients.delete(n);
    if (why !== null) tell(c.agent, "gpu.lost", n, why);
    for (const f of c.over) f();
  });
}

/** Clients whose agents ended (End Task, or a crash) don't say so. */
function look(): void {
  for (const [n, c] of clients) if (!agentAlive(c.agent)) end(n);
  if (clients.size > 0) return;
  clearInterval(looking);
  looking = 0;
}

/** What was done since the last word of it, by client. */
const finished = new Map<number, [number, string | null][]>();
function done(n: number, token: number): Done {
  return (error) => {
    const list = finished.get(n);
    if (list !== undefined) return void list.push([token, error]);
    finished.set(n, [[token, error]]);
    // (Everything one interrupt was for is one message.)
    queueMicrotask(() => {
      const all = finished.get(n)!;
      finished.delete(n);
      const c = clients.get(n);
      if (c !== undefined) tell(c.agent, "gpu.done", n, all);
    });
  };
}

/** Whether a stretch, of so many words but not none (a device may stop at that), is in memory that client was given. */
function within(c: Client, phys: number, length: number): boolean {
  if (!(length > 0) || length % 4 !== 0) return false;
  for (const p of c.memory.values())
    if (phys >= p.phys && phys + length <= p.phys + p.length) return true;
  return false;
}

/** What it said wrong, or null. */
function carryOut(n: number, c: Client, op: Op): string | null {
  const { ops } = c.gpu;
  const context = (x: number): boolean => c.contexts.has(x);
  const resource = (x: number): boolean => c.resources.has(x);
  switch (op[0]) {
    case OPEN_CONTEXT:
      if (!c.owns(op[1]) || context(op[1])) return `context ${op[1]}`;
      if (c.contexts.size >= CONTEXTS_MAX) return "too many contexts";
      c.contexts.add(op[1]);
      ops.openContext(op[1]);
      return null;
    case CLOSE_CONTEXT:
      if (!c.contexts.delete(op[1])) return `no context ${op[1]}`;
      ops.closeContext(op[1]);
      return null;
    case ATTACH:
    case DETACH:
      if (!context(op[1]) || !resource(op[2]))
        return `no context ${op[1]} or no resource ${op[2]}`;
      if (op[0] === ATTACH) ops.attach(op[1], op[2]);
      else ops.detach(op[1], op[2]);
      return null;
    case CREATE:
      if (!c.owns(op[1]) || resource(op[1])) return `resource ${op[1]}`;
      if (c.resources.size >= RESOURCES_MAX) return "too many resources";
      c.resources.add(op[1]);
      ops.create(op[1], op[2]);
      return null;
    case BACK: {
      if (!resource(op[1])) return `no resource ${op[1]}`;
      const ranges: Range[] = [];
      for (let i = 0; i < op[2].length; i += 2)
        ranges.push({ phys: op[2][i], length: op[2][i + 1] });
      ops.back(op[1], ranges);
      return null;
    }
    case DESTROY:
      if (!c.resources.delete(op[1])) return `no resource ${op[1]}`;
      ops.destroy(op[1], done(n, op[2]));
      return null;
    case SUBMIT:
      if (!context(op[1])) return `no context ${op[1]}`;
      if (!within(c, op[2], op[3])) return "commands that aren't in its memory";
      ops.submit(op[1], { phys: op[2], length: op[3] }, done(n, op[4]));
      return null;
    case TRANSFER:
      if ((op[1] !== 0 && !context(op[1])) || !resource(op[2]))
        return `no context ${op[1]} or no resource ${op[2]}`;
      ops.transfer(op[1], op[2], op[3], op[4], done(n, op[5]));
      return null;
    case FREE: {
      const p = c.memory.get(op[1]);
      if (p === undefined) return "memory that isn't its";
      c.memory.delete(op[1]);
      ops.idle(() => memory!.give(p));
      return null;
    }
    case SHOW:
    case HIDE:
      if (ops.screen === null || c.agent !== 0) return "the screen isn't its";
      if (op[0] === HIDE) {
        // (Not what another client shows by now.)
        if (c.gpu.shows === c) ops.screen.hide();
        return null;
      }
      if (!resource(op[1])) return `no resource ${op[1]}`;
      c.gpu.shows = c;
      ops.screen.show(op[1], op[2], op[3], done(n, op[4]));
      return null;
  }
}

// ----------------------------------------------------------------- agent 0

const there: GpuInfo[] = [];
/** Those, and all there were: what was drawn with one may not have ended. */
export const announced: GpuInfo[] = [];
const listeners: (() => void)[] = [];
/** Agent 0: calls `f` whenever there's another GPU. */
export function onGpu(f: () => void): void {
  listeners.push(f);
}
handle(
  "gpu.there",
  (
    agent,
    gpu: number,
    path: string,
    pci: string | null,
    screen: boolean,
    kind: GpuKind,
  ) => {
    const g = { kind, agent, gpu, path, pci, screen };
    there.push(g);
    announced.push(g);
    for (const f of listeners) f();
  },
);
handle("gpu.gone", (agent, gpu: number) => {
  const i = there.findIndex((g) => g.agent === agent && g.gpu === gpu);
  if (i >= 0) there.splice(i, 1);
});
handle("gpu.list", (): GpuInfo[] => there);
