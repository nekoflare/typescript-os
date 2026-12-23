// DRM's drivers `webgpu` and `virtio_gpu`: GPUs that are drawn with by
// virgl's commands, as Mesa's driver for virtual machines writes them, by that
// driver's calls (<drm/virtgpu_drm.h>).
//
// `webgpu` is the web's: the GPU a browser gives (@/gfx's HAL). Its own call
// says what the browser tells of the GPU (<drm/webgpu_drm.h>), with nothing
// where it doesn't. `virtio_gpu` is virtio's GPUs', natively: the driver
// other systems have by that name, as it was before it had fences that are
// files (0.0.1).
//
// Who carries the commands out is a Renderer (../renderer.ts); here are the
// buffers: a resource the GPU has, and memory of the program's for it, which
// it maps. What's copied between the two is what it says.
import type { AdapterDesc } from "@/gfx/device";
import type { Range } from "@/gpu/protocol";
import { Layout, ior, iowr } from "../abi";
import {
  E2BIG,
  EBUSY,
  EINVAL,
  ENOENT,
  ENOMEM,
  ENOSPC,
  EOPNOTSUPP,
  fail,
} from "../errno";
import { PAGE } from "../pool";
import type { Thread } from "../process";
import { WEBGPU } from "../renderer";
import type {
  Backing,
  DriverDesc,
  Memories,
  Memory,
  Renderer,
  ResourceDesc,
  Transfer,
} from "../renderer";
import { MemoryFile, WaitQueue } from "../vfs";
import { COMMANDS, IMPLICIT, nextOffset } from "./driver";
import type {
  CardDriver,
  DriverOpen,
  Picture,
  Rows,
  Shareable,
  Shown,
} from "./driver";

/** <drm/webgpu_drm.h>'s: strings end in a zero, and are empty where the browser doesn't say; so are PCI's numbers 0. */
const INFO = new Layout("drm_webgpu_info", {
  vendor_id: "unsigned int",
  device_id: "unsigned int",
  vendor: "char[64]",
  name: "char[128]",
  architecture: "char[64]",
  driver: "char[128]",
});

const WEBGPU_INFO = ior("d", COMMANDS, INFO.size);
// Those of <drm/virtgpu_drm.h>, whose numbers don't meet ours.
const MAP = iowr("d", COMMANDS + 1, 16);
const EXECBUFFER = iowr("d", COMMANDS + 2, 64);
const GETPARAM = iowr("d", COMMANDS + 3, 16);
const RESOURCE_CREATE = iowr("d", COMMANDS + 4, 56);
const RESOURCE_INFO = iowr("d", COMMANDS + 5, 16);
const TRANSFER_FROM_HOST = iowr("d", COMMANDS + 6, 44);
const TRANSFER_TO_HOST = iowr("d", COMMANDS + 7, 44);
const WAIT = iowr("d", COMMANDS + 8, 8);
const GET_CAPS = iowr("d", COMMANDS + 9, 24);

/** GETPARAM's: 3D, sets of capabilities by number, and which: virgl's second. The rest (blobs, contexts' kinds) aren't there. */
const PARAMS = new Map([
  [1, 1],
  [2, 1],
  [3, 0],
  [4, 0],
  [5, 0],
  [6, 0],
  [7, 1 << 2],
  [8, 0],
]);
/** The first set of capabilities is the second's beginning. */
const CAPS_1 = 308;
/** VIRGL_BIND_CUSTOM: a buffer that's only waited for, which is done when the GPU is. */
const BIND_CUSTOM = 1 << 17;
const WAIT_NOWAIT = 1;

/** The formats (virgl's) of those a window can show. */
const BGRA = [1, 2, 100, 101];

/** Bytes of commands at once, buffers somebody has, and bytes of all there are. */
const COMMANDS_MAX = 4 << 20;
const HANDLES_MAX = 65536;
const MEMORY_MAX = 2 ** 31;
/** Buffers and contexts there can be in all: fewer than a GPU's driver lets this kernel have (@/gpu/gpu), which would have none any more if it asked for more. */
const BUFFERS_MAX = 131072;
const CONTEXTS_MAX = 1024;
/** What a GPU that does things later may still have to do, of one file's and of all: submissions and copies, and bytes of both. Then whoever has more for it waits. */
const UNDONE_MAX = 64;
const UNDONE_ALL = 128;
const UNDONE_BYTES = 32 << 20;
/** And buffers it hasn't let go of yet: then whoever makes one waits. */
const LEAVING_MAX = 1024;

/** PCI's numbers of the makers WebGPU names. */
const MAKERS: Record<string, number> = {
  AMD: 0x1002,
  Apple: 0x106b,
  ARM: 0x13b5,
  Imagination: 0x1010,
  Intel: 0x8086,
  NVIDIA: 0x10de,
  Qualcomm: 0x5143,
};

/** Whether that's a GPU there's a device for. (One that's drawn with by its own commands has another: xe.ts.) */
export const isCard = (a: AdapterDesc): boolean =>
  a.DriverType === "HAL" && !a.Software && !a.Id.startsWith("xe:");

/** A GPU, and who draws with it. */
export class VirglCard implements CardDriver {
  readonly desc: DriverDesc;
  readonly syncObjects = false;
  readonly pci = null;
  readonly modifier = IMPLICIT;
  readonly info: Uint8Array;
  contexts = 0;
  /** What its GPU was told and hasn't done; whoever waits for it to be less. */
  readonly undone = { count: 0, bytes: 0, leaving: 0, less: new WaitQueue() };

  constructor(
    a: AdapterDesc,
    /** Null: nobody could, and it only says what it is. */
    readonly renderer: Renderer | null,
  ) {
    this.desc = renderer?.driver ?? WEBGPU;
    this.info = describe(a);
  }
  get draws(): boolean {
    return this.renderer !== null;
  }
  get shares(): boolean {
    return this.renderer !== null;
  }
  open(): DriverOpen {
    return new VirglOpen(this);
  }
}

function describe(a: AdapterDesc): Uint8Array {
  // (Cut to fit, with the zero that ends it.)
  const text = (s: string | null, room: number): Uint8Array =>
    new TextEncoder().encode(s ?? "").subarray(0, room - 1);
  const id = /^[0-9a-f]{1,4}$/i.test(a.DeviceId ?? "")
    ? parseInt(a.DeviceId!, 16)
    : 0;
  return INFO.encode({
    vendor_id: MAKERS[a.Vendor ?? ""] ?? 0,
    device_id: id,
    vendor: text(a.Vendor, 64),
    name: text(a.Description, 128),
    architecture: text(a.Architecture, 64),
    driver: text(a.Driver, 128),
  });
}

let bytes = 0;
let buffers = 0;

/** A buffer object: a resource the GPU has, and a program's memory for it. */
class BufferObject implements Shareable {
  readonly resource: number;
  /** Where in the card's file it's mapped. */
  readonly offset: number;
  readonly size: number;
  readonly memory: MemoryFile;
  /** Things on their way to its memory, or to be done with it. */
  private pending = 0;
  readonly idle = new WaitQueue();
  private refs = 0;
  /** Nobody has it any more. */
  private ended = false;

  /** Throws a SysError if there can't be one. */
  constructor(
    t: Thread,
    readonly card: VirglCard,
    readonly renderer: Renderer,
    readonly desc: ResourceDesc,
    size: number,
  ) {
    this.size = Math.max(PAGE, Math.ceil(size / PAGE) * PAGE);
    if (bytes + this.size > t.kernel.room(MEMORY_MAX)) fail(ENOMEM);
    if (buffers >= t.kernel.room(BUFFERS_MAX)) fail(ENOMEM);
    this.memory = new MemoryFile(t.kernel.pool, 0o600, 0, 0);
    this.memory.truncate(this.size);
    this.memory.users++;
    const n = renderer.create(desc, this.backing);
    if (n === null) {
      this.memory.users--;
      this.memory.released();
      fail(EINVAL);
    }
    this.resource = n;
    this.offset = nextOffset(this.size);
    bytes += this.size;
    buffers++;
  }

  /** Frames of its memory that the GPU has. */
  private frames: number[] = [];
  /** Its memory for the renderer: nothing's read or written past its end. */
  readonly backing: Backing = {
    read: (out, pos) => this.memory.read(out, pos),
    write: (data, pos) =>
      pos >= this.size
        ? 0
        : this.memory.write(
            data.subarray(0, Math.min(data.length, this.size - pos)),
            pos,
          ),
    ranges: () => {
      const { pool } = this.memory;
      const out: Range[] = [];
      // (Not some of them, which it'd keep, where there isn't room for all.)
      let missing = 0;
      for (let i = this.frames.length; i * PAGE < this.size; i++)
        if (this.memory.frameAt(i) === 0) missing++;
      if (missing > pool.room) return null;
      for (let i = this.frames.length; i * PAGE < this.size; i++) {
        const frame = this.memory.pageFrame(i);
        if (frame <= 0) return null;
        this.frames.push(frame);
      }
      for (const f of this.frames) {
        const phys = (pool.first + f) * PAGE;
        const last = out[out.length - 1];
        if (last !== undefined && last.phys + last.length === phys)
          last.length += PAGE;
        else out.push({ phys, length: PAGE });
      }
      return out;
    },
    release: () => {
      for (const f of this.frames.splice(0)) this.memory.pool.unref(f);
      if (!this.ended) return;
      this.card.undone.leaving--;
      this.card.undone.less.wake();
    },
  };
  ref(): this {
    this.refs++;
    return this;
  }
  unref(): void {
    // (A window's buffer may be shown, and so waited for, once more after that.)
    if (--this.refs > 0 || this.ended) return;
    this.ended = true;
    if (this.renderer.direct) this.card.undone.leaving++;
    this.renderer.destroy(this.resource);
    bytes -= this.size;
    buffers--;
    // (Its pages stay for as long as they're mapped, or the GPU has them.)
    this.memory.users--;
    this.memory.released();
  }
  get driver(): VirglCard {
    return this.card;
  }
  get inode(): MemoryFile {
    return this.memory;
  }
  readonly pages = null;
  readonly work = null;
  show(p: Picture): Shown | null {
    const { desc } = this;
    if (
      !BGRA.includes(desc.format) ||
      p.width > desc.width ||
      p.height > desc.height ||
      desc.samples > 1
    )
      return null;
    return new ShownResource(this, p.width, p.height);
  }
  get busy(): boolean {
    return this.pending > 0;
  }
  /** Something's begun that it's waited for; what's returned says it's done. */
  begin(): () => void {
    this.pending++;
    this.ref();
    return () => {
      if (--this.pending === 0) this.idle.wake();
      this.unref();
    };
  }
}

/** What's in a buffer, as a window shows it: a picture that's as wide as its resource says, from its beginning. */
class ShownResource implements Shown {
  constructor(
    private readonly buffer: BufferObject,
    private readonly width: number,
    private readonly height: number,
  ) {
    buffer.ref();
  }
  fetch(done: (rows: Rows | null) => void): void {
    const { buffer, width, height } = this;
    // (It's there until then, whatever its client does.)
    const end = buffer.begin();
    if (buffer.renderer.direct) {
      // To its own memory, which is read where it is.
      this.download(buffer.backing, () => {
        // (Only then may it go.)
        done({ memory: buffer.memory, offset: 0, stride: width * 4 });
        end();
      });
      return;
    }
    const pixels = new Uint32Array(width * height);
    const bytes = new Uint8Array(pixels.buffer);
    const to: Memory = {
      read: () => 0,
      write: (data, pos) => {
        bytes.set(data, pos);
        return data.length;
      },
    };
    this.download(to, () => {
      end();
      done({ pixels });
    });
  }
  private download(to: Memory, done: () => void): void {
    const { renderer, resource } = this.buffer;
    renderer.download(
      resource,
      to,
      {
        level: 0,
        box: { x: 0, y: 0, z: 0, w: this.width, h: this.height, d: 1 },
        offset: 0,
        stride: this.width * 4,
        layerStride: 0,
      },
      done,
    );
  }
  end(): void {
    this.buffer.unref();
  }
}

class VirglOpen implements DriverOpen {
  /** Buffers it has, by its numbers for them, and by the resources' own. */
  private readonly handles = new Map<number, BufferObject>();
  private readonly resources = new Map<number, BufferObject>();
  private lastHandle = 0;
  /** Its contexts, at the renderer. */
  private context = 0;
  /** What it had the GPU told that isn't done. */
  private undone = 0;

  constructor(private readonly card: VirglCard) {}
  closed(): void {
    if (this.context !== 0) {
      this.card.renderer?.close(this.context);
      this.card.contexts--;
    }
    for (const b of this.handles.values()) b.unref();
    this.handles.clear();
    this.resources.clear();
  }

  private handle(t: Thread, b: BufferObject): number {
    if (this.resources.has(b.resource))
      for (const [n, has] of this.handles) if (has === b) return n;
    if (this.handles.size >= HANDLES_MAX) fail(ENOSPC);
    const context = this.drawn(t, b.renderer);
    this.handles.set(++this.lastHandle, b.ref());
    this.resources.set(b.resource, b);
    b.renderer.attach(context, b.resource);
    return this.lastHandle;
  }
  private buffer(handle: number): BufferObject {
    return this.handles.get(handle) ?? fail(ENOENT);
  }
  /** Its context, made when there's something for it. */
  private drawn(t: Thread, r: Renderer): number {
    if (this.context !== 0) return this.context;
    if (this.card.contexts >= t.kernel.room(CONTEXTS_MAX)) fail(ENOMEM);
    this.card.contexts++;
    return (this.context = r.open());
  }
  /** Waits until the GPU has less to do, if that's much: programs would have it told more and more otherwise, which it's kept for. */
  private pace(t: Thread, r: Renderer): void {
    if (!r.direct) return;
    const { count, bytes, less } = this.card.undone;
    if (
      this.undone >= UNDONE_MAX ||
      count >= UNDONE_ALL ||
      bytes >= UNDONE_BYTES
    )
      t.block([less]);
  }
  /** It's told something of so many bytes; what's returned says it's done. */
  private told(size: number): () => void {
    const { undone } = this.card;
    this.undone++;
    undone.count++;
    undone.bytes += size;
    return () => {
      this.undone--;
      undone.count--;
      undone.bytes -= size;
      undone.less.wake();
    };
  }
  private renderer(): Renderer {
    return this.card.renderer ?? fail(EOPNOTSUPP);
  }
  mapping(
    offset: number,
    length: number,
  ): { source: MemoryFile; offset: number } | null {
    for (const b of this.handles.values())
      if (offset >= b.offset && offset + length <= b.offset + b.size)
        return { source: b.memory, offset: offset - b.offset };
    return null;
  }
  share(_t: Thread, handle: number): Shareable {
    return this.buffer(handle);
  }
  take(t: Thread, s: Shareable): number {
    return s instanceof BufferObject ? this.handle(t, s) : fail(EINVAL);
  }
  close(handle: number): boolean {
    const b = this.handles.get(handle);
    if (b === undefined) return false;
    this.handles.delete(handle);
    this.resources.delete(b.resource);
    b.renderer.detach(this.context, b.resource);
    b.unref();
    return true;
  }

  control(t: Thread, request: number, data: Uint8Array): number | null {
    const d = new DataView(data.buffer, data.byteOffset, data.length);
    const u32 = (at: number): number => d.getUint32(at, true);
    const u64 = (at: number): number => u32(at) + u32(at + 4) * 2 ** 32;
    const put = (at: number, v: number): void => d.setUint32(at, v, true);
    switch (request) {
      case WEBGPU_INFO:
        if (this.card.desc.name !== WEBGPU.name) return fail(EINVAL);
        data.set(this.card.info);
        return 0;
      case GETPARAM: {
        this.renderer();
        const value = u32(4) === 0 ? PARAMS.get(u32(0)) : undefined;
        if (value === undefined) return fail(EINVAL);
        t.writeBytes(u64(8), new Uint8Array(new Uint32Array([value]).buffer));
        return 0;
      }
      case GET_CAPS: {
        const all = this.renderer().capabilities;
        const set = u32(0);
        if (set !== 1 && set !== 2) return fail(EINVAL);
        t.writeBytes(
          u64(8),
          all.subarray(0, Math.min(u32(16), set === 1 ? CAPS_1 : all.length)),
        );
        return 0;
      }
      case RESOURCE_CREATE: {
        // (A resource for a buffer there is already isn't one there can be.)
        if (u32(40) !== 0) return fail(EINVAL);
        if (this.handles.size >= HANDLES_MAX) return fail(ENOSPC);
        if (u32(48) > MEMORY_MAX) return fail(ENOMEM);
        const { undone } = this.card;
        if (undone.leaving >= LEAVING_MAX) return t.block([undone.less]);
        const renderer = this.renderer();
        this.drawn(t, renderer);
        const b = new BufferObject(
          t,
          this.card,
          renderer,
          {
            target: u32(0),
            format: u32(4),
            bind: u32(8),
            width: u32(12),
            height: u32(16),
            depth: u32(20),
            layers: u32(24),
            lastLevel: u32(28),
            samples: u32(32),
          },
          u32(48),
        );
        put(40, this.handle(t, b));
        put(44, b.resource);
        // (A fence of Mesa's, which is over when the GPU got to where it was made.)
        if (b.renderer.direct && b.desc.bind === BIND_CUSTOM)
          b.renderer.finished(b.begin());
        return 0;
      }
      case RESOURCE_INFO: {
        const b = this.buffer(u32(0));
        put(4, b.resource);
        put(8, b.size);
        put(12, 0);
        return 0;
      }
      case MAP: {
        const { offset, renderer, resource } = this.buffer(u32(8));
        if (!renderer.back(resource)) return fail(ENOMEM);
        put(0, offset % 2 ** 32);
        put(4, Math.floor(offset / 2 ** 32));
        return 0;
      }
      case TRANSFER_TO_HOST:
      case TRANSFER_FROM_HOST: {
        const b = this.buffer(u32(0));
        const what: Transfer = {
          box: {
            x: u32(4),
            y: u32(8),
            z: u32(12),
            w: u32(16),
            h: u32(20),
            d: u32(24),
          },
          level: u32(28),
          offset: u32(32),
          stride: u32(36),
          layerStride: u32(40),
        };
        this.pace(t, b.renderer);
        if (!b.renderer.back(b.resource)) return fail(ENOMEM);
        const begin = (): (() => void) => {
          const ends = [b.begin(), this.told(b.size)];
          return () => {
            for (const end of ends) end();
          };
        };
        if (request === TRANSFER_TO_HOST) {
          b.renderer.upload(b.resource, b.backing, what);
          if (b.renderer.direct) b.renderer.finished(begin());
        } else b.renderer.download(b.resource, b.backing, what, begin());
        return 0;
      }
      case WAIT: {
        const b = this.buffer(u32(0));
        if (!b.busy) return 0;
        return u32(4) & WAIT_NOWAIT ? fail(EBUSY) : t.block([b.idle]);
      }
      case EXECBUFFER: {
        const renderer = this.renderer();
        const size = u32(4);
        const count = u32(24);
        // (Fences that are files, and rings, aren't there.)
        if (u32(0) !== 0 || size % 4 !== 0) return fail(EINVAL);
        if (size > COMMANDS_MAX || count > HANDLES_MAX) return fail(E2BIG);
        this.pace(t, renderer);
        const used = new Uint32Array(
          t.readBytes(u64(16), count * 4).slice().buffer,
        );
        const buffers = [...used].map((h) => this.buffer(h));
        const commands = new Uint32Array(
          t.readBytes(u64(8), size).slice().buffer,
        );
        const context = this.drawn(t, renderer);
        // (None: only what it says of the buffers counts. A GPU can't be given nothing.)
        if (size > 0) renderer.execute(context, commands, this.memories);
        const ends = buffers
          .filter((b) => renderer.direct || b.desc.bind === BIND_CUSTOM)
          .map((b) => b.begin());
        if (renderer.direct) ends.push(this.told(size));
        if (ends.length > 0)
          renderer.finished(() => {
            for (const end of ends) end();
          });
        return 0;
      }
    }
    return null;
  }
  private readonly memories: Memories = {
    memory: (n) => this.resources.get(n)?.backing ?? null,
    busy: (n) => this.resources.get(n)?.begin() ?? ((): void => {}),
  };
}
