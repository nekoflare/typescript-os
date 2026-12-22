// The Direct Rendering Manager's devices, as the BSDs and others have them:
// /dev/dri/cardN, a GPU there is, and /dev/dri/renderDN (128 on), the same
// for who only draws. The calls and their structures are DRM's own
// (<drm/drm.h>, the port `libdrm`'s), numbered as the BSDs number ioctl's.
//
// Its one driver is `webgpu`: the GPU a browser gives (@/gfx's HAL), on the
// web. Where there's no driver for a GPU it has no device. The driver's own
// call says what the browser tells of the GPU (<drm/webgpu_drm.h>), with
// nothing where it doesn't. It has no display (modes are the desktop's): what
// isn't there fails as DRM has it fail.
//
// What it draws, it's told in virgl's commands, as Mesa's driver for virtual
// machines writes them, by that driver's calls (<drm/virtgpu_drm.h>). Who
// carries them out is a Renderer (renderer.ts); here are the buffers: a
// resource the GPU has, and memory of the program's for it, which it maps.
// What's copied between the two is what it says. Files share a buffer by a
// descriptor of it (PRIME), which is how a window's contents get to Wayland.
import { FD, Layout, OPEN, io, ior, iow, iowr } from "./abi";
import { fileOf, newFd } from "./calls";
import {
  E2BIG,
  EACCES,
  EAGAIN,
  EBUSY,
  EINVAL,
  ENOENT,
  ENOMEM,
  ENOSPC,
  ENXIO,
  EOPNOTSUPP,
  fail,
} from "./errno";
import type { Thread } from "./process";
import type { AdapterDesc } from "@/gfx/device";
import { PAGE } from "./pool";
import type {
  Memories,
  Memory,
  Renderer,
  ResourceDesc,
  Transfer,
} from "./renderer";
import { MemoryFile, OpenFile, WaitQueue } from "./vfs";
import type { Inode } from "./vfs";

/** The first of the render nodes' minor numbers. */
export const RENDER = 128;
/** Cards at most: a card's minor number is below the render nodes'. */
export const CARDS_MAX = 64;

const NAME = "webgpu";
const VERSION = [0, 0, 1] as const;
/** (DRM says no date any more, but has the field.) */
const DATE = "0";
const DESCRIPTION = "WebGPU, the browser's";

const VERSIONS = new Layout("drm_version", {
  version_major: "int",
  version_minor: "int",
  version_patchlevel: "int",
  name_len: "size_t",
  name: "void *",
  date_len: "size_t",
  date: "void *",
  desc_len: "size_t",
  desc: "void *",
});
const UNIQUE = new Layout("drm_unique", {
  unique_len: "size_t",
  unique: "void *",
});
const CAP = new Layout("drm_get_cap", {
  capability: "unsigned long",
  value: "unsigned long",
});
/** <drm/webgpu_drm.h>'s: strings end in a zero, and are empty where the browser doesn't say; so are PCI's numbers 0. */
const INFO = new Layout("drm_webgpu_info", {
  vendor_id: "unsigned int",
  device_id: "unsigned int",
  vendor: "char[64]",
  name: "char[128]",
  architecture: "char[64]",
  driver: "char[128]",
});

const GET_VERSION = iowr("d", 0x00, VERSIONS.size);
const GET_UNIQUE = iowr("d", 0x01, UNIQUE.size);
const GET_MAGIC = ior("d", 0x02, 4);
const GEM_CLOSE = iow("d", 0x09, 8);
const GET_CAP = iowr("d", 0x0c, CAP.size);
const SET_CLIENT_CAP = iow("d", 0x0d, 16);
const AUTH_MAGIC = iow("d", 0x11, 4);
const SET_MASTER = io("d", 0x1e);
const DROP_MASTER = io("d", 0x1f);
/** Drivers' own begin here. */
const COMMANDS = 0x40;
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
const PRIME_HANDLE_TO_FD = iowr("d", 0x2d, 12);
const PRIME_FD_TO_HANDLE = iowr("d", 0x2e, 12);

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

/** Bytes of commands at once, buffers somebody has, and bytes of all there are. */
const COMMANDS_MAX = 4 << 20;
const HANDLES_MAX = 65536;
const MEMORY_MAX = 2 ** 31;
/** Where what can be mapped of a card begins: no other file has offsets like that. */
const OFFSETS = 2 ** 32;

/** What's asked of displays. */
const MODES = [0xa0, 0xcf] as const;

/** DRM_CAP_*: PRIME (both ways, where there are buffers), TIMESTAMP_MONOTONIC, SYNCOBJ and SYNCOBJ_TIMELINE are any driver's; the rest are displays'. */
const CAPS = new Map([
  [0x6, 1],
  [0x13, 0],
  [0x14, 0],
]);
/** Those there are of displays. */
const DISPLAY_CAPS = [
  0x1, 0x2, 0x3, 0x4, 0x7, 0x8, 0x9, 0x10, 0x11, 0x12, 0x15,
];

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

type Card = {
  info: Uint8Array;
  /** Who draws; null: nobody could, and it only says what it is. */
  renderer: Renderer | null;
  /** Who may change who else may use it: the first who opened it, until it lets go. */
  master: CardOpen | null;
};

export class Drm {
  private cards: Card[] = [];
  private nextMagic = 1;
  /** What was given out by GET_MAGIC, and to whom. */
  private readonly magics = new Map<number, CardOpen>();

  /** The GPUs there are to draw with, and who does; how many. A renderer that's the CPU's isn't one, nor is a GPU nothing draws with. */
  attach(
    gpus: readonly { desc: AdapterDesc; renderer: Renderer | null }[],
  ): number {
    this.cards = gpus
      .filter((g) => isCard(g.desc))
      .slice(0, CARDS_MAX)
      .map((g) => ({
        info: describe(g.desc),
        renderer: g.renderer,
        master: null,
      }));
    return this.cards.length;
  }
  /** The number of the first that draws; -1: none does. */
  get drawing(): number {
    return this.cards.findIndex((c) => c.renderer !== null);
  }

  open(node: Inode, t: Thread | null, flags: number, minor: number): OpenFile {
    const render = minor >= RENDER;
    const card = this.cards[render ? minor - RENDER : minor];
    if (card === undefined || t === null) return fail(ENXIO);
    const f = new CardOpen(this, card, render, node, flags);
    if (!render) card.master ??= f;
    return f;
  }

  magic(f: CardOpen): number {
    const n = this.nextMagic++;
    this.magics.set(n, f);
    return n;
  }
  /** Who has that number may use the card. */
  authenticate(n: number, by: CardOpen): void {
    const f = this.magics.get(n);
    if (f === undefined || f.card !== by.card) return fail(EINVAL);
    this.magics.delete(n);
  }
  forget(f: CardOpen): void {
    for (const [n, of] of this.magics) if (of === f) this.magics.delete(n);
  }
}

/** Whether that's a GPU there's a device for. */
export const isCard = (a: AdapterDesc): boolean =>
  a.DriverType === "HAL" && !a.Software;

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

let lastResource = 0;
let nextOffset = OFFSETS;
let bytes = 0;

/** A buffer object: a resource the GPU has, and a program's memory for it. */
export class BufferObject {
  readonly resource = ++lastResource;
  /** Where in the card's file it's mapped. */
  readonly offset = nextOffset;
  readonly size: number;
  readonly memory: MemoryFile;
  /** Things on their way to its memory, or to be done with it. */
  private pending = 0;
  readonly idle = new WaitQueue();
  private refs = 0;

  /** Throws a SysError if there can't be one. */
  constructor(
    t: Thread,
    readonly card: Card,
    readonly renderer: Renderer,
    readonly desc: ResourceDesc,
    size: number,
  ) {
    this.size = Math.max(PAGE, Math.ceil(size / PAGE) * PAGE);
    if (bytes + this.size > t.kernel.room(MEMORY_MAX)) fail(ENOMEM);
    if (!renderer.create(this.resource, desc)) fail(EINVAL);
    nextOffset += this.size;
    bytes += this.size;
    this.memory = new MemoryFile(t.kernel.pool, 0o600, 0, 0);
    this.memory.truncate(this.size);
    this.memory.users++;
  }
  ref(): this {
    this.refs++;
    return this;
  }
  unref(): void {
    if (--this.refs > 0) return;
    this.renderer.destroy(this.resource);
    bytes -= this.size;
    // (Its pages stay for as long as they're mapped.)
    this.memory.users--;
    this.memory.released();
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

/** A buffer as a file, which others may be given: a dma-buf. */
export class SharedBuffer extends OpenFile {
  constructor(
    readonly buffer: BufferObject,
    flags: number,
  ) {
    super(buffer.memory, flags);
    buffer.ref();
  }
  read(): number {
    return fail(EINVAL);
  }
  write(): number {
    return fail(EINVAL);
  }
  protected override closed(): void {
    this.buffer.unref();
  }
}

class CardOpen extends OpenFile {
  private magic = 0;
  /** Buffers it has, by its numbers for them, and by the resources' own. */
  private readonly handles = new Map<number, BufferObject>();
  private readonly resources = new Map<number, BufferObject>();
  private lastHandle = 0;
  /** Its contexts, at the renderer. */
  private context = 0;

  constructor(
    private readonly drm: Drm,
    readonly card: Card,
    private readonly render: boolean,
    inode: Inode,
    flags: number,
  ) {
    super(inode, flags);
  }
  // Events are displays', so none come.
  read(): number {
    return fail(EAGAIN);
  }
  write(): number {
    return fail(EINVAL);
  }
  override poll(): number {
    return 0;
  }
  protected override closed(): void {
    this.drm.forget(this);
    if (this.card.master === this) this.card.master = null;
    if (this.context !== 0) this.card.renderer?.close(this.context);
    for (const b of this.handles.values()) b.unref();
    this.handles.clear();
    this.resources.clear();
  }

  // -------------------------------------------------------------- buffers

  private handle(b: BufferObject): number {
    for (const [n, has] of this.handles) if (has === b) return n;
    if (this.handles.size >= HANDLES_MAX) fail(ENOSPC);
    this.handles.set(++this.lastHandle, b.ref());
    this.resources.set(b.resource, b);
    return this.lastHandle;
  }
  private buffer(handle: number): BufferObject {
    return this.handles.get(handle) ?? fail(ENOENT);
  }
  private renderer(): Renderer {
    return this.card.renderer ?? fail(EOPNOTSUPP);
  }
  override mapping(
    offset: number,
    length: number,
  ): { source: MemoryFile; offset: number } | null {
    for (const b of this.handles.values())
      if (offset >= b.offset && offset + length <= b.offset + b.size)
        return { source: b.memory, offset: offset - b.offset };
    return null;
  }

  /** The driver's calls that are virtio-gpu's; null: it's none of them. */
  private draw(t: Thread, request: number, d: DataView): number | null {
    const u32 = (at: number): number => d.getUint32(at, true);
    const u64 = (at: number): number => u32(at) + u32(at + 4) * 2 ** 32;
    const put = (at: number, v: number): void => d.setUint32(at, v, true);
    switch (request) {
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
        const b = new BufferObject(
          t,
          this.card,
          this.renderer(),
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
        put(40, this.handle(b));
        put(44, b.resource);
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
        const { offset } = this.buffer(u32(8));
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
        const m = within(b);
        if (request === TRANSFER_TO_HOST)
          b.renderer.upload(b.resource, m, what);
        else b.renderer.download(b.resource, m, what, b.begin());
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
        const used = new Uint32Array(
          t.readBytes(u64(16), count * 4).slice().buffer,
        );
        const buffers = [...used].map((h) => this.buffer(h));
        const commands = new Uint32Array(
          t.readBytes(u64(8), size).slice().buffer,
        );
        this.context ||= renderer.open();
        renderer.execute(this.context, commands, this.memories);
        for (const b of buffers)
          if (b.desc.bind === BIND_CUSTOM) renderer.finished(b.begin());
        return 0;
      }
    }
    return null;
  }
  private readonly memories: Memories = {
    memory: (n) => {
      const b = this.resources.get(n);
      return b === undefined ? null : within(b);
    },
    busy: (n) => this.resources.get(n)?.begin() ?? ((): void => {}),
  };

  override control(t: Thread, request: number, data: Uint8Array): number {
    const d = new DataView(data.buffer, data.byteOffset, data.length);
    switch (request) {
      case GET_VERSION: {
        const [major, minor, patch] = VERSION;
        d.setInt32(VERSIONS.offset("version_major"), major, true);
        d.setInt32(VERSIONS.offset("version_minor"), minor, true);
        d.setInt32(VERSIONS.offset("version_patchlevel"), patch, true);
        this.text(t, VERSIONS, data, "name_len", "name", NAME);
        this.text(t, VERSIONS, data, "date_len", "date", DATE);
        this.text(t, VERSIONS, data, "desc_len", "desc", DESCRIPTION);
        return 0;
      }
      case GET_CAP:
        return this.capability(d);
      case GEM_CLOSE: {
        const n = d.getUint32(0, true);
        const b = this.handles.get(n);
        if (b === undefined) return fail(EINVAL);
        this.handles.delete(n);
        this.resources.delete(b.resource);
        b.unref();
        return 0;
      }
      case PRIME_HANDLE_TO_FD: {
        const b = this.buffer(d.getUint32(0, true));
        const flags = d.getUint32(4, true);
        if (flags & ~(OPEN.O_CLOEXEC | OPEN.O_RDWR)) return fail(EINVAL);
        const f = new SharedBuffer(b, OPEN.O_RDWR);
        const fd = newFd(t, f, flags & OPEN.O_CLOEXEC ? FD.FD_CLOEXEC : 0);
        d.setInt32(8, fd, true);
        return 0;
      }
      case PRIME_FD_TO_HANDLE: {
        const f = fileOf(t, d.getInt32(8, true));
        if (!(f instanceof SharedBuffer) || f.buffer.card !== this.card)
          return fail(EINVAL);
        d.setUint32(0, this.handle(f.buffer), true);
        return 0;
      }
      case WEBGPU_INFO:
        data.set(this.card.info);
        return 0;
    }
    const drawn = this.draw(t, request, d);
    if (drawn !== null) return drawn;
    // What follows isn't for who only draws.
    if (this.render) return fail(this.known(request) ? EACCES : EINVAL);
    switch (request) {
      case GET_UNIQUE:
        // (Where it is on a bus, which the browser doesn't say.)
        this.text(t, UNIQUE, data, "unique_len", "unique", "");
        return 0;
      case GET_MAGIC:
        this.magic ||= this.drm.magic(this);
        d.setUint32(0, this.magic, true);
        return 0;
      case AUTH_MAGIC:
        if (this.card.master !== this) return fail(EACCES);
        this.drm.authenticate(d.getUint32(0, true), this);
        return 0;
      case SET_MASTER:
        if (this.card.master !== null && this.card.master !== this)
          return fail(EBUSY);
        this.card.master = this;
        return 0;
      case DROP_MASTER:
        if (this.card.master !== this) return fail(EINVAL);
        this.card.master = null;
        return 0;
      case SET_CLIENT_CAP:
        return fail(EOPNOTSUPP);
    }
    return fail(this.known(request) ? EOPNOTSUPP : EINVAL);
  }

  /** Whether DRM has that call, though this driver may not. */
  private known(request: number): boolean {
    const n = request & 0xff;
    return (
      ((request >>> 8) & 0xff) === 0x64 &&
      ([
        GET_UNIQUE,
        GET_MAGIC,
        AUTH_MAGIC,
        SET_MASTER,
        DROP_MASTER,
        SET_CLIENT_CAP,
      ].includes(request) ||
        (n >= MODES[0] && n <= MODES[1]))
    );
  }

  private capability(d: DataView): number {
    // (Numbers of 64 bits, none of which is above 32.)
    const cap =
      d.getUint32(4, true) === 0
        ? d.getUint32(CAP.offset("capability"), true)
        : -1;
    // (PRIME: buffers can be given to others, and taken of them.)
    const value =
      cap === 0x5 ? (this.card.renderer === null ? 0 : 3) : CAPS.get(cap);
    if (value === undefined)
      return fail(DISPLAY_CAPS.includes(cap) ? EOPNOTSUPP : EINVAL);
    d.setUint32(CAP.offset("value"), value, true);
    d.setUint32(CAP.offset("value") + 4, 0, true);
    return 0;
  }

  /** A string where a program has room for one: as much of it as there is room, and how long it is. */
  private text<F extends string>(
    t: Thread,
    layout: { get(b: Uint8Array, n: F): number; offset(n: F): number },
    data: Uint8Array,
    length: F,
    at: F,
    s: string,
  ): void {
    const room = layout.get(data, length);
    const to = layout.get(data, at);
    const bytes = new TextEncoder().encode(s);
    if (room > 0 && to !== 0)
      t.writeBytes(to, bytes.subarray(0, Math.min(room, bytes.length)));
    new DataView(data.buffer, data.byteOffset).setUint32(
      layout.offset(length),
      bytes.length,
      true,
    );
    new DataView(data.buffer, data.byteOffset).setUint32(
      layout.offset(length) + 4,
      0,
      true,
    );
  }
}

/** A buffer's memory for the renderer: nothing's read or written past its end. */
const within = (b: BufferObject): Memory => ({
  read: (out, pos) => b.memory.read(out, pos),
  write: (data, pos) =>
    pos >= b.size
      ? 0
      : b.memory.write(
          data.subarray(0, Math.min(data.length, b.size - pos)),
          pos,
        ),
});
