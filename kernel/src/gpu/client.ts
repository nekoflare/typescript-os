// A GPU as who draws with it has it (gpu.ts): a connection to its driver's
// agent, over which contexts and resources are made, commands sent, and
// what's in resources moved to and from memory. Nothing here waits: what's
// done is told by a function. openVirgl() is that with one context, for an
// app (virgl.ts); the POSIX kernel has one connection for all its programs.
import { agentAlive } from "jsos:intrinsics";
import type { Rect } from "@/gfx/context";
import { Capabilities } from "@/gfx/virgl/capabilities";
import { queueMicrotask } from "@/globals";
import { ask, askNow, handle, tell } from "@/hw/link";
import type { ResourceDesc, Transfer } from "@/posix/renderer";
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
import type { Done, GpuInfo, Op, Opened, Range, Size } from "./protocol";
export type { GpuInfo };
import type { GpuMemory, Virgl } from "./virgl";

/** Virgl's second set of capabilities. */
const VIRGL2 = 2;
/** Memory for commands: pieces of at least this, a few of which are kept. */
const PIECE = 256 * 1024;
const KEPT = 8;
/** How long the driver's agent may take to give some (ms): it only takes longer if it's gone. */
const MEMORY_MS = 10000;

/** The GPUs there are. */
export async function gpus(): Promise<GpuInfo[]> {
  return (await ask(0, "gpu.list")) as GpuInfo[];
}

export type ClientMemory = GpuMemory & { readonly phys: number };

const connections = new Map<string, GpuClient>();
let listening = false;
function listen(): void {
  if (listening) return;
  listening = true;
  handle("gpu.done", (from, n: number, all: [number, string | null][]) =>
    connections.get(`${from}:${n}`)?.did(all),
  );
  handle("gpu.lost", (from, n: number, why: string) =>
    connections.get(`${from}:${n}`)?.lose(why),
  );
}

export class GpuClient {
  /** Why there's nothing to draw with any more. */
  lost: string | null = null;
  onLost: (why: string) => void = () => {};
  private batch: Op[] = [];
  private lastContext: number;
  private lastResource: number;
  /** Numbers in use. */
  private readonly used = {
    contexts: new Set<number>(),
    resources: new Set<number>(),
  };
  /** Who's to be told of what, by its token: in order. */
  private readonly waiting = new Map<number, Done>();
  private lastToken = 0;
  private spare: ClientMemory[] = [];
  private barriers: { token: number; done: () => void }[] = [];

  private constructor(
    private readonly agent: number,
    private readonly opened: Opened,
  ) {
    this.lastContext = this.lastResource = opened.first;
    connections.set(`${agent}:${opened.client}`, this);
  }
  static async open(g: GpuInfo): Promise<GpuClient> {
    if (g.kind !== "virgl")
      throw new Error("it isn't drawn with by virgl's commands");
    listen();
    return new GpuClient(
      g.agent,
      (await ask(g.agent, "gpu.open", g.gpu)) as Opened,
    );
  }

  get capabilities(): Uint8Array | null {
    return this.opened.capabilities.get(VIRGL2) ?? null;
  }
  /** The numbers of the sets of capabilities it has. */
  get sets(): number[] {
    return [...this.opened.capabilities.keys()];
  }
  /** The most stretches a resource's memory may be in. */
  get ranges(): number {
    return this.opened.ranges;
  }

  // ------------------------------------------------------------- saying it

  private say(op: Op): void {
    if (this.lost !== null) return;
    if (this.batch.push(op) === 1) queueMicrotask(() => this.flush());
  }
  /** What was said is on its way: at the latest when this agent's turn is over. */
  flush(): void {
    if (this.batch.length === 0) return;
    const batch = this.batch;
    this.batch = [];
    if (!tell(this.agent, "gpu.do", this.opened.client, batch))
      this.lose("its driver is gone");
  }
  private token(done: Done): number {
    const n = ++this.lastToken;
    this.waiting.set(n, done);
    return n;
  }
  /** (gpu.done's.) */
  did(all: [number, string | null][]): void {
    for (const [token, error] of all) {
      const done = this.waiting.get(token);
      this.waiting.delete(token);
      done?.(error);
    }
    this.pass();
  }
  private pass(): void {
    if (this.barriers.length === 0) return;
    const [oldest = Infinity] = this.waiting.keys();
    while (this.barriers.length > 0 && this.barriers[0].token < oldest)
      this.barriers.shift()!.done();
  }
  /** (gpu.lost's.) Whoever waits is told. */
  lose(why: string): void {
    if (this.lost !== null) return;
    this.lost = why;
    connections.delete(`${this.agent}:${this.opened.client}`);
    const all = [...this.waiting.values()];
    this.waiting.clear();
    for (const done of all) done(why);
    this.pass();
    this.onLost(why);
  }
  close(): void {
    if (this.lost !== null) return;
    this.flush();
    tell(this.agent, "gpu.close", this.opened.client);
    this.lose("closed");
  }

  // ---------------------------------------------------------------- memory

  /** Throws a RangeError if there isn't that much. */
  memory(bytes: number): ClientMemory {
    if (this.lost !== null) throw new Error(this.lost);
    this.flush();
    let m;
    try {
      const args = [this.opened.client, bytes];
      m = askNow(this.agent, "gpu.memory", args, MEMORY_MS) as {
        bytes: SharedArrayBuffer;
        phys: number;
      };
    } catch (e) {
      if (!agentAlive(this.agent)) this.lose("its driver is gone");
      throw new RangeError((e as Error).message);
    }
    return { bytes: new Uint8Array(m.bytes), phys: m.phys };
  }
  free(m: ClientMemory): void {
    this.say([FREE, m.phys]);
  }

  // ------------------------------------------------------------ what it does

  /** The next number that isn't in use: one is used again only after all others were. */
  private number(last: number, used: Set<number>): number {
    const { first } = this.opened;
    let n = last;
    do n = first + ((n - first + 1) % OWN || 1);
    while (used.has(n));
    used.add(n);
    return n;
  }
  context(): number {
    this.lastContext = this.number(this.lastContext, this.used.contexts);
    this.say([OPEN_CONTEXT, this.lastContext]);
    return this.lastContext;
  }
  closeContext(context: number): void {
    this.used.contexts.delete(context);
    this.say([CLOSE_CONTEXT, context]);
  }
  create(desc: ResourceDesc): number {
    this.lastResource = this.number(this.lastResource, this.used.resources);
    this.say([CREATE, this.lastResource, desc]);
    return this.lastResource;
  }
  attach(context: number, resource: number): void {
    this.say([ATTACH, context, resource]);
  }
  detach(context: number, resource: number): void {
    this.say([DETACH, context, resource]);
  }
  /** Where a resource's memory is: this agent's to keep until it's destroyed. */
  back(resource: number, memory: Range[]): void {
    const all = new Float64Array(memory.length * 2);
    memory.forEach((r, i) => {
      all[i * 2] = r.phys;
      all[i * 2 + 1] = r.length;
    });
    this.say([BACK, resource, all]);
  }
  destroy(resource: number, done: Done = () => {}): void {
    this.used.resources.delete(resource);
    if (this.lost !== null) return done(this.lost);
    this.say([DESTROY, resource, this.token(done)]);
  }
  submit(context: number, commands: Uint32Array, done: Done): void {
    if (this.lost !== null) return done(this.lost);
    const bytes = commands.length * 4;
    const i = this.spare.findIndex((m) => m.bytes.length >= bytes);
    let m: ClientMemory;
    try {
      m =
        i >= 0
          ? this.spare.splice(i, 1)[0]
          : this.memory(Math.max(PIECE, bytes));
    } catch (e) {
      return done((e as Error).message);
    }
    new Uint32Array(m.bytes.buffer, 0, commands.length).set(commands);
    const token = this.token((error) => {
      if (this.spare.length < KEPT) this.spare.push(m);
      else this.free(m);
      done(error);
    });
    this.say([SUBMIT, context, m.phys, bytes, token]);
    this.flush();
  }
  /** Of a resource that has memory; `context` 0: nobody's. */
  transfer(
    context: number,
    resource: number,
    t: Transfer,
    toHost: boolean,
    done: Done,
  ): void {
    if (this.lost !== null) return done(this.lost);
    this.say([TRANSFER, context, resource, t, toHost, this.token(done)]);
    if (!toHost) this.flush();
  }
  /** The screen is a resource now, which has its size; `box` of it is another than what's shown. Only for agent 0. */
  show(resource: number, size: Size, box: Rect, done: Done): void {
    if (this.lost !== null) return done(this.lost);
    this.say([SHOW, resource, size, box, this.token(done)]);
  }
  /** It's the framebuffer again. */
  hide(): void {
    this.say([HIDE]);
  }
  /** `done` when all it was told so far is. */
  finished(done: () => void): void {
    this.flush();
    if (this.waiting.size === 0) return done();
    this.barriers.push({ token: this.lastToken, done });
  }
}

/** One context, and what was made in it. */
class ClientVirgl implements Virgl {
  readonly capabilities: Uint8Array;
  readonly copies: boolean;
  readonly show: Virgl["show"];
  private readonly context: number;
  /** What it couldn't do. */
  private broken: string | null = null;
  constructor(
    private readonly client: GpuClient,
    screen: boolean,
  ) {
    this.capabilities = client.capabilities!;
    this.copies = new Capabilities(this.capabilities).copies;
    this.context = client.context();
    this.show = screen
      ? (resource, size, box) => client.show(resource, size, box, this.heard)
      : null;
  }
  private readonly heard: Done = (error) => {
    this.broken ??= error;
  };
  memory(bytes: number): GpuMemory {
    return this.client.memory(bytes);
  }
  free(memory: GpuMemory): void {
    this.client.free(memory as ClientMemory);
  }
  create(desc: ResourceDesc, memory?: GpuMemory): number {
    const n = this.client.create(desc);
    this.client.attach(this.context, n);
    if (memory !== undefined) {
      const { phys, bytes } = memory as ClientMemory;
      this.client.back(n, [{ phys, length: bytes.length }]);
    }
    return n;
  }
  destroy(resource: number): void {
    this.client.detach(this.context, resource);
    this.client.destroy(resource, this.heard);
  }
  submit(commands: Uint32Array): void {
    this.client.submit(this.context, commands, this.heard);
  }
  upload(resource: number, t: Transfer): void {
    this.client.transfer(this.context, resource, t, true, this.heard);
  }
  download(resource: number, t: Transfer): Promise<void> {
    return new Promise((resolve, reject) =>
      this.client.transfer(this.context, resource, t, false, (error) => {
        this.heard(error);
        if (this.broken === null) resolve();
        else reject(new Error(this.broken));
      }),
    );
  }
  hide(): void {
    this.client.hide();
  }
  finished(): Promise<void> {
    return new Promise((resolve, reject) =>
      this.client.finished(() => {
        const why = this.broken ?? this.client.lost;
        if (why === null) resolve();
        else reject(new Error(why));
      }),
    );
  }
  close(): void {
    this.client.close();
  }
}

/** A context on that GPU, for this agent alone; throws if there can't be one. */
export async function openVirgl(g: GpuInfo): Promise<Virgl> {
  const client = await GpuClient.open(g);
  if (client.capabilities === null) {
    client.close();
    throw new Error("it isn't drawn with by virgl's commands");
  }
  return new ClientVirgl(client, g.screen);
}
