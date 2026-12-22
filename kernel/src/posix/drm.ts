// The Direct Rendering Manager's devices, as the BSDs and others have them:
// /dev/dri/cardN, a GPU there is, and /dev/dri/renderDN (128 on), the same
// for who only draws. The calls and their structures are DRM's own
// (<drm/drm.h>, the port `libdrm`'s), numbered as the BSDs number ioctl's.
//
// Its one driver is `webgpu`: the GPU a browser gives (@/gfx's HAL), on the
// web. Where there's no driver for a GPU it has no device. The driver's own
// call says what the browser tells of the GPU (<drm/webgpu_drm.h>), with
// nothing where it doesn't. It has no display (modes are the desktop's), and
// no buffers or commands yet: what isn't there fails as DRM has it fail.
import { Layout, io, ior, iow, iowr } from "./abi";
import {
  EACCES,
  EAGAIN,
  EBUSY,
  EINVAL,
  ENXIO,
  EOPNOTSUPP,
  fail,
} from "./errno";
import type { Thread } from "./process";
import type { AdapterDesc } from "@/gfx/device";
import { OpenFile } from "./vfs";
import type { Inode } from "./vfs";

/** The first of the render nodes' minor numbers. */
export const RENDER = 128;
/** Cards at most: a card's minor number is below the render nodes'. */
export const CARDS_MAX = 64;

const NAME = "webgpu";
const VERSION = [1, 0, 0] as const;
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
/** What's asked of displays. */
const MODES = [0xa0, 0xcf] as const;

/** DRM_CAP_*: PRIME, TIMESTAMP_MONOTONIC, SYNCOBJ and SYNCOBJ_TIMELINE are any driver's; the rest are displays'. */
const CAPS = new Map([
  [0x5, 0],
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
  /** Who may change who else may use it: the first who opened it, until it lets go. */
  master: CardOpen | null;
};

export class Drm {
  private cards: Card[] = [];
  private nextMagic = 1;
  /** What was given out by GET_MAGIC, and to whom. */
  private readonly magics = new Map<number, CardOpen>();

  /** The GPUs there are to draw with; how many. A renderer that's the CPU's isn't one, nor is a GPU nothing draws with. */
  attach(adapters: readonly AdapterDesc[]): number {
    this.cards = adapters
      .filter((a) => a.DriverType === "HAL" && !a.Software)
      .slice(0, CARDS_MAX)
      .map((a) => ({ info: describe(a), master: null }));
    return this.cards.length;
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

class CardOpen extends OpenFile {
  private magic = 0;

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
  }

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
      case GEM_CLOSE:
        // (There are no buffers, so it's none's.)
        return fail(EINVAL);
      case WEBGPU_INFO:
        data.set(this.card.info);
        return 0;
    }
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
    const value = CAPS.get(cap);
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
