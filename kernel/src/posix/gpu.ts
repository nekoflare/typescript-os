// What programs' OpenGL is drawn by natively: a GPU whose driver takes
// virgl's commands (@/gpu), so what Mesa writes goes to it as it is, and is
// carried out where the GPU is (for a virtio GPU, on the host). It gets at
// programs' buffers where they are, by their pages: those have memory only
// once a program maps them or copies to or from them, as most are only the
// GPU's.
import { queueMicrotask } from "@/globals";
import type { GpuClient } from "@/gpu/client";
import type {
  Backing,
  DriverDesc,
  Memories,
  Memory,
  Renderer,
  ResourceDesc,
  Transfer,
} from "./renderer";

const BUFFER = 0;
/** VIRGL_BIND_CUSTOM and _STAGING: buffers that are only memory, which the host has to know from the start. */
const MEMORY = (1 << 17) | (1 << 19);

type Resource = { desc: ResourceDesc; memory: Backing; backed: boolean };

export class GpuRenderer implements Renderer {
  readonly driver: DriverDesc;
  readonly capabilities: Uint8Array;
  readonly direct = true;
  private readonly resources = new Map<number, Resource>();
  private readonly said = new Set<string>();

  constructor(
    private readonly client: GpuClient,
    /** Where it is on PCI, or null. */
    pci: string | null,
    private readonly log: (line: string) => void,
    /** Something a program waits for is there: that's between the agent's turns. */
    private readonly arrived: () => void,
  ) {
    this.capabilities = client.capabilities!;
    this.driver = {
      name: "virtio_gpu",
      version: [0, 0, 1],
      description: "virtio GPU",
      unique: pci === null ? "" : `pci:${pci}`,
      complete: true,
    };
    client.onLost = (why) => this.say(`the GPU is gone: ${why}`);
  }

  /** (Once: what a program does wrong it does again and again.) */
  private say(what: string): void {
    if (this.said.size >= 64 || this.said.has(what)) return;
    this.said.add(what);
    this.log(what);
  }
  private readonly heard = (error: string | null): void => {
    if (error !== null) this.say(error);
  };

  create(desc: ResourceDesc, memory: Backing): number | null {
    if (this.client.lost !== null) return null;
    const ranges =
      desc.target === BUFFER && (desc.bind & MEMORY) !== 0
        ? memory.ranges()
        : undefined;
    if (ranges === null || (ranges?.length ?? 0) > this.client.ranges) {
      memory.release();
      return null;
    }
    const n = this.client.create(desc);
    this.resources.set(n, { desc, memory, backed: ranges !== undefined });
    if (ranges !== undefined) this.client.back(n, ranges);
    return n;
  }
  destroy(resource: number): void {
    const r = this.resources.get(resource);
    if (r === undefined) return;
    this.resources.delete(resource);
    // (The device may still be at something it was told before. Whoever made too many waits for that.)
    this.client.destroy(resource, () => {
      r.memory.release();
      this.arrived();
    });
  }
  back(resource: number): boolean {
    const r = this.resources.get(resource);
    if (r === undefined) return false;
    if (r.backed) return true;
    const ranges = r.memory.ranges();
    if (ranges === null || ranges.length > this.client.ranges) {
      r.memory.release();
      return false;
    }
    r.backed = true;
    this.client.back(resource, ranges);
    return true;
  }

  open(): number {
    return this.client.context();
  }
  close(context: number): void {
    this.client.closeContext(context);
  }
  attach(context: number, resource: number): void {
    this.client.attach(context, resource);
  }
  detach(context: number, resource: number): void {
    this.client.detach(context, resource);
  }

  // (What commands name that isn't their context's the host refuses.)
  execute(context: number, commands: Uint32Array, _m: Memories): void {
    this.client.submit(context, commands, this.heard);
  }

  upload(resource: number, _from: Memory, t: Transfer): void {
    this.client.transfer(0, resource, t, true, this.heard);
  }
  /** (Always to a resource's own memory: nobody has another place for it.) */
  download(resource: number, _to: Memory, t: Transfer, done: () => void): void {
    if (!this.back(resource)) return this.later(done);
    this.client.transfer(0, resource, t, false, (error) => {
      this.heard(error);
      done();
      this.arrived();
    });
  }
  finished(done: () => void): void {
    this.client.finished(() => {
      done();
      this.arrived();
    });
  }
  private later(done: () => void): void {
    queueMicrotask(() => {
      done();
      this.arrived();
    });
  }
}
