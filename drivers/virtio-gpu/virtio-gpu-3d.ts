// What virtio's GPU draws (§5.7's VIRTIO_GPU_F_VIRGL), for virtio-gpu.ts: the
// commands that make contexts, resources of every kind (textures, buffers),
// and have the host's virglrenderer carry out what a context is told, in
// virgl's own commands, which nobody here looks into; and those that move
// what's in a resource from and to its memory. Who asks for all that is
// @/gpu/gpu's business.
//
// The device answers a command when it's done with it, but what a
// submission has the GPU draw may not be drawn then: so those have a fence.
// Transfers need none: the host copies before it answers.
//
// What a client drew can be the screen (show): its resource is put on the
// scanout, in the order of commands, so after what draws it; the host shows
// it once that's drawn, and does nothing else meanwhile. (Its first row is
// the screen's top one, as it's drawn. VIRGL_RESOURCE_Y_0_TOP, which the
// host's 2D resources have, would turn it upside down.) The way back
// (leave, and Screen's back) doesn't wait for what's still to be drawn: what
// was to be shown and isn't on its way to the device yet, isn't then.
import { print } from "jsos:intrinsics";
import { addGpu } from "@/gpu/gpu";
import type { GpuOps } from "@/gpu/gpu";
import type { Done, Range, Size } from "@/gpu/protocol";
import type { Rect } from "@/gfx/context";
import type { Device } from "@/hw/device";
import { dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import type { ResourceDesc, Transfer } from "@/posix/renderer";

export const F_VIRGL = 0;

const RESOURCE_CREATE_2D = 0x0101;
const RESOURCE_UNREF = 0x0102;
const SET_SCANOUT = 0x0103;
const RESOURCE_FLUSH = 0x0104;
const RESOURCE_ATTACH_BACKING = 0x0106;
const GET_CAPSET_INFO = 0x0108;
const GET_CAPSET = 0x0109;
const CTX_CREATE = 0x0200;
const CTX_DESTROY = 0x0201;
const CTX_ATTACH_RESOURCE = 0x0202;
const CTX_DETACH_RESOURCE = 0x0203;
const RESOURCE_CREATE_3D = 0x0204;
const TRANSFER_TO_HOST_3D = 0x0205;
const TRANSFER_FROM_HOST_3D = 0x0206;
const SUBMIT_3D = 0x0207;

export const ERRORS: Record<number, string> = {
  0x1200: "unspecified error",
  0x1201: "out of memory",
  0x1202: "invalid scanout",
  0x1203: "invalid resource",
  0x1204: "invalid context",
  0x1205: "invalid parameter",
};

/** virtio_gpu_ctrl_hdr: type, flags, fence_id (8), ctx_id, ring_idx and padding. */
export const HDR = 24;

/** A command's request, written into its slot: what each command fills in after the header. */
export type Request = {
  type: number;
  bytes: number;
  fill?: (v: DataView) => void;
};
/** One, and who's told of its response, which is there only during the call; with null for it, the device won't answer. */
export type Command = Request & {
  context?: number;
  fence?: boolean;
  /** What the device reads after the request. */
  more?: Range[];
  respBytes?: number;
  /** Asked when there's room for it: whether it's of no more use, and not to be sent. */
  skip?: () => boolean;
  done(resp: DataView | null, error: string | null): void;
};

/** A rectangle (x, y, width, height) at `off`. */
export function rect(
  v: DataView,
  off: number,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  v.setUint32(off, x, true);
  v.setUint32(off + 4, y, true);
  v.setUint32(off + 8, w, true);
  v.setUint32(off + 12, h, true);
}

export function setU64(v: DataView, off: number, n: number): void {
  v.setUint32(off, n % 4294967296, true);
  v.setUint32(off + 4, Math.floor(n / 4294967296), true);
}

export function create2d(
  id: number,
  format: number,
  w: number,
  h: number,
): Request {
  return {
    type: RESOURCE_CREATE_2D,
    bytes: HDR + 16,
    fill: (v) => {
      v.setUint32(HDR, id, true);
      v.setUint32(HDR + 4, format, true);
      v.setUint32(HDR + 8, w, true);
      v.setUint32(HDR + 12, h, true);
    },
  };
}

/** SET_SCANOUT: scanout 0 is a resource, all of it. */
export function scanout(id: number, { width, height }: Size): Request {
  return {
    type: SET_SCANOUT,
    bytes: HDR + 24,
    fill: (v) => {
      rect(v, HDR, 0, 0, width, height);
      v.setUint32(HDR + 16, 0, true);
      v.setUint32(HDR + 20, id, true);
    },
  };
}

/** RESOURCE_FLUSH: a rectangle of a resource is shown, if it's on a scanout. */
export function flush(
  id: number,
  x: number,
  y: number,
  w: number,
  h: number,
): Request {
  return {
    type: RESOURCE_FLUSH,
    bytes: HDR + 24,
    fill: (v) => {
      rect(v, HDR, x, y, w, h);
      v.setUint32(HDR + 16, id, true);
    },
  };
}

/** RESOURCE_ATTACH_BACKING: one entry, as the memory is contiguous. */
export function attach(id: number, phys: number, bytes: number): Request {
  return {
    type: RESOURCE_ATTACH_BACKING,
    bytes: HDR + 8 + ENTRY,
    fill: (v) => {
      v.setUint32(HDR, id, true);
      v.setUint32(HDR + 4, 1, true); // nr_entries
      entry(v, HDR + 8, { phys, length: bytes });
    },
  };
}
/** virtio_gpu_mem_entry: address (8), length, padding. */
const ENTRY = 16;
function entry(v: DataView, off: number, r: Range): void {
  setU64(v, off, r.phys);
  v.setUint32(off + 8, r.length, true);
}

/** Entries that fit in a command's slot, before its response; and QEMU's most for one resource. */
const INLINE = (2048 - HDR - 8) / ENTRY;
const ENTRIES = 16384;
/** Entries a list of them elsewhere has room for. */
const LIST = 1024;
/** virgl's sets of capabilities (VIRTIO_GPU_CAPSET_VIRGL, _VIRGL2): others are other kinds of contexts'. */
const SETS = [1, 2];
/** How big one may be to be answered in a slot. */
const SET_MAX = 2048 - HDR;

/** The device's screen, as virtio-gpu.ts has it. */
export type Screen = {
  /** Its mode's; null while that changes. */
  size(): Size | null;
  /** The framebuffer is on the scanout again, before whatever isn't on its way to the device yet. */
  back(): void;
};

export class Virgl3d {
  private gone: ((why: string) => void) | null = null;
  private stopped = false;
  private readonly sets = new Map<number, Uint8Array>();
  /** Lists of entries the device is done with. */
  private readonly lists: DmaBuffer[] = [];
  /** Commands that weren't answered, by number, and who waits for all before some. */
  private readonly unanswered = new Set<number>();
  private last = 0;
  private waiting: { after: number; done: () => void }[] = [];
  private contexts = 0;
  private complaints = 0;
  /** The client's resource that's shown, or is about to be; and how many times that was over. */
  private shown: number | null = null;
  private left = 0;

  constructor(
    private readonly dev: Device,
    private readonly post: (c: Command) => void,
    /** The most stretches a command may have besides its request and response: more would never fit in the queue. */
    most: number,
    /** Null: what a client drew can't be shown. */
    private readonly screen: Screen | null,
  ) {
    this.ops.ranges = Math.max(INLINE, Math.min(ENTRIES, most * LIST));
    if (screen !== null)
      this.ops.screen = {
        show: (...what) => this.show(screen, ...what),
        hide: () => {
          if (this.leave()) screen.back();
        },
      };
  }

  /** Asks for the capabilities, of which it has `count` sets; there's a GPU then. */
  async start(count: number): Promise<void> {
    for (let i = 0; i < Math.min(count, 32); i++) {
      const [id, version, size] = await this.words(
        {
          type: GET_CAPSET_INFO,
          bytes: HDR + 8,
          fill: (v) => v.setUint32(HDR, i, true),
        },
        3,
      );
      if (!SETS.includes(id) || size === 0 || size > SET_MAX) continue;
      const words = await this.words(
        {
          type: GET_CAPSET,
          bytes: HDR + 8,
          fill: (v) => {
            v.setUint32(HDR, id, true);
            v.setUint32(HDR + 4, version, true);
          },
        },
        Math.ceil(size / 4),
      );
      this.sets.set(id, new Uint8Array(words.buffer, 0, size));
    }
    if (this.sets.size === 0) throw new Error("it has none of virgl's");
    if (this.stopped) throw new Error("stopped");
    this.gone = addGpu(this.dev, this.ops);
  }
  stop(why: string): void {
    this.stopped = true;
    this.gone?.(why);
    this.gone = null;
  }
  describe(): string {
    return `virgl${this.contexts > 0 ? ` (${this.contexts} drawing)` : ""}`;
  }

  /** No client's resource is shown any more, or about to be: whether one was. Who calls it puts something else on the scanout. */
  leave(): boolean {
    if (this.shown === null) return false;
    this.shown = null;
    this.left++;
    return true;
  }
  private show(
    screen: Screen,
    resource: number,
    size: Size,
    box: Rect,
    done: Done,
  ): void {
    const now = screen.size();
    const [x, y] = [Math.max(0, box.x0), Math.max(0, box.y0)];
    const w = Math.min(size.width, box.x1) - x;
    const h = Math.min(size.height, box.y1) - y;
    // (Its size is another's: the mode changed, and whoever drew it hears of that.)
    if (now?.width !== size.width || now.height !== size.height || !(w > 0))
      return done(null);
    if (!(h > 0)) return done(null);
    const { left } = this;
    const skip = (): boolean => this.left !== left;
    if (this.shown !== resource)
      this.tell({ ...scanout(resource, size), skip });
    this.shown = resource;
    this.tell({ ...flush(resource, x, y, w, h), skip }, done);
  }

  /** So many words of a command's response. */
  private words(req: Request, count: number): Promise<Uint32Array> {
    return new Promise((resolve, reject) =>
      this.post({
        ...req,
        respBytes: HDR + count * 4,
        done(resp, error) {
          if (resp === null || error !== null)
            return reject(new Error(error ?? "stopped"));
          const at = resp.byteOffset + HDR;
          resolve(new Uint32Array(resp.buffer.slice(at, at + count * 4)));
        },
      }),
    );
  }

  /** Has one carried out; what couldn't be is said. */
  private tell(c: Omit<Command, "done">, done?: Done): void {
    const n = ++this.last;
    this.unanswered.add(n);
    this.post({
      ...c,
      done: (_resp, error) => {
        this.unanswered.delete(n);
        if (error !== null && this.gone !== null && this.complaints++ < 20)
          print(`virtio-gpu ${this.dev.name}: ${error}`);
        done?.(error);
        this.pass();
      },
    });
  }
  private pass(): void {
    if (this.waiting.length === 0) return;
    const [oldest = Infinity] = this.unanswered;
    while (this.waiting.length > 0 && this.waiting[0].after < oldest)
      this.waiting.shift()!.done();
  }

  private about(
    type: number,
    context: number,
    resource: number | null,
    done?: Done,
  ): void {
    this.tell(
      {
        type,
        context,
        bytes: HDR + 8,
        fill: (v) => v.setUint32(HDR, resource ?? 0, true),
      },
      done,
    );
  }

  private readonly ops: GpuOps = {
    capabilities: this.sets,
    ranges: INLINE,
    openContext: (context) => {
      this.contexts++;
      // (nlen, context_init: 0 is virgl's, and the name, for the host's logs.)
      this.tell({
        type: CTX_CREATE,
        context,
        bytes: HDR + 8 + 64,
        fill: (v) => {
          const name = `TypeScriptOS ${context}`;
          v.setUint32(HDR, name.length, true);
          for (let i = 0; i < name.length; i++)
            v.setUint8(HDR + 8 + i, name.charCodeAt(i));
        },
      });
    },
    closeContext: (context) => {
      this.contexts--;
      this.tell({ type: CTX_DESTROY, context, bytes: HDR });
    },
    attach: (context, r) => this.about(CTX_ATTACH_RESOURCE, context, r),
    detach: (context, r) => this.about(CTX_DETACH_RESOURCE, context, r),
    destroy: (r, done) => {
      if (this.shown === r && this.leave()) this.screen?.back();
      this.about(RESOURCE_UNREF, 0, r, done);
    },
    screen: null,
    create: (resource, d: ResourceDesc) =>
      this.tell({
        type: RESOURCE_CREATE_3D,
        bytes: HDR + 48,
        fill: (v) =>
          [
            resource,
            d.target,
            d.format,
            d.bind,
            d.width,
            d.height,
            d.depth,
            d.layers,
            d.lastLevel,
            d.samples,
          ].forEach((x, i) => v.setUint32(HDR + i * 4, x, true)),
      }),
    back: (resource, memory) => this.back(resource, memory),
    submit: (context, commands, done) =>
      this.tell(
        {
          type: SUBMIT_3D,
          context,
          bytes: HDR + 8,
          fence: true,
          fill: (v) => v.setUint32(HDR, commands.length, true),
          more: [commands],
        },
        done,
      ),
    transfer: (context, resource, t: Transfer, toHost, done) =>
      this.tell(
        {
          type: toHost ? TRANSFER_TO_HOST_3D : TRANSFER_FROM_HOST_3D,
          context,
          bytes: HDR + 48,
          fill: (v) => {
            const { x, y, z, w, h, d } = t.box;
            [x, y, z, w, h, d].forEach((n, i) =>
              v.setUint32(HDR + i * 4, n, true),
            );
            setU64(v, HDR + 24, t.offset);
            v.setUint32(HDR + 32, resource, true);
            v.setUint32(HDR + 36, t.level, true);
            v.setUint32(HDR + 40, t.stride, true);
            v.setUint32(HDR + 44, t.layerStride, true);
          },
        },
        done,
      ),
    idle: (done) => {
      this.waiting.push({ after: this.last, done });
      this.pass();
    },
  };

  /** A resource's memory: in the request, or where there's much of it, in lists that are used again. */
  private back(resource: number, memory: Range[]): void {
    if (memory.length > this.ops.ranges)
      return print(
        `virtio-gpu ${this.dev.name}: a resource's memory is in ${memory.length} pieces`,
      );
    const inline = memory.length <= INLINE;
    const lists: DmaBuffer[] = [];
    const more: Range[] = [];
    for (let i = 0; !inline && i < memory.length; i += LIST) {
      let b = this.lists.pop();
      try {
        b ??= dmaPages(LIST * ENTRY);
      } catch (e) {
        // (It has no memory then, for the device: what's copied there doesn't arrive.)
        this.lists.push(...lists);
        return print(
          `virtio-gpu ${this.dev.name}: a resource's memory: ${(e as Error).message}`,
        );
      }
      const v = new DataView(b.u8.buffer, b.u8.byteOffset, b.size);
      const part = memory.slice(i, i + LIST);
      part.forEach((r, k) => entry(v, k * ENTRY, r));
      lists.push(b);
      more.push({ phys: b.phys, length: part.length * ENTRY });
    }
    this.tell(
      {
        type: RESOURCE_ATTACH_BACKING,
        bytes: HDR + 8 + (inline ? memory.length * ENTRY : 0),
        fill: (v) => {
          v.setUint32(HDR, resource, true);
          v.setUint32(HDR + 4, memory.length, true);
          if (inline)
            memory.forEach((r, i) => entry(v, HDR + 8 + i * ENTRY, r));
        },
        more,
      },
      () => this.lists.push(...lists),
    );
  }
}
