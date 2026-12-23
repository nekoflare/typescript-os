// The Direct Rendering Manager's devices, as the BSDs and others have them:
// /dev/dri/cardN, a GPU there is, and /dev/dri/renderDN (128 on), the same
// for who only draws. The calls and their structures are DRM's own
// (<drm/drm.h>, the port `libdrm`'s), numbered as the BSDs number ioctl's.
//
// Here is what's any driver's: what a device is called and where it is, who
// may use it, buffers shared by a descriptor (PRIME), which is how a window's
// contents get to Wayland, and sync objects (drm/sync.ts). Each driver has
// its own calls besides, in drm/: `webgpu` and `virtio_gpu` (virgl.ts), and
// `xe` (xe.ts), Intel's Arc cards'. Where there's no driver for a GPU it has
// no device. None has a display (modes are the desktop's): what isn't there
// fails as DRM has it fail.
import { FD, Layout, OPEN, io, ior, iow, iowr } from "./abi";
import { fileOf, newFd } from "./calls";
import type { CardDriver, DriverOpen, PciPlace, Shareable } from "./drm/driver";
import { SyncObjects } from "./drm/sync";
import { controlBuffer, pollBuffer } from "./drm/syncfile";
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
import type { PageSource } from "./space";
import { OpenFile } from "./vfs";
import type { Inode } from "./vfs";

/** The first of the render nodes' minor numbers. */
export const RENDER = 128;
/** Cards at most: a card's minor number is below the render nodes'. */
export const CARDS_MAX = 64;

/** (DRM says no date any more, but has the field.) */
const DATE = "0";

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
/** OpenBSD's: there's no /sys to look a card up in. */
const PCIINFO = new Layout("drm_pciinfo", {
  domain: "unsigned short",
  bus: "unsigned char",
  dev: "unsigned char",
  func: "unsigned char",
  vendor_id: "unsigned short",
  device_id: "unsigned short",
  subvendor_id: "unsigned short",
  subdevice_id: "unsigned short",
  revision_id: "unsigned char",
});

const GET_VERSION = iowr("d", 0x00, VERSIONS.size);
const GET_UNIQUE = iowr("d", 0x01, UNIQUE.size);
const GET_MAGIC = ior("d", 0x02, 4);
const GEM_CLOSE = iow("d", 0x09, 8);
const GET_CAP = iowr("d", 0x0c, CAP.size);
const SET_CLIENT_CAP = iow("d", 0x0d, 16);
const AUTH_MAGIC = iow("d", 0x11, 4);
const GET_PCIINFO = ior("d", 0x15, PCIINFO.size);
const SET_MASTER = io("d", 0x1e);
const DROP_MASTER = io("d", 0x1f);
const PRIME_HANDLE_TO_FD = iowr("d", 0x2d, 12);
const PRIME_FD_TO_HANDLE = iowr("d", 0x2e, 12);

/** What's asked of displays. */
const MODES = [0xa0, 0xcf] as const;

/** DRM_CAP_*: TIMESTAMP_MONOTONIC is always there; PRIME (both ways: buffers can be given to others, and taken of them), SYNCOBJ and SYNCOBJ_TIMELINE are the driver's. */
const CAP_PRIME = 0x5;
const CAP_TIMESTAMP_MONOTONIC = 0x6;
const CAP_SYNCOBJ = 0x13;
const CAP_SYNCOBJ_TIMELINE = 0x14;
/** Those there are of displays. */
const DISPLAY_CAPS = [
  0x1, 0x2, 0x3, 0x4, 0x7, 0x8, 0x9, 0x10, 0x11, 0x12, 0x15,
];

type Card = {
  driver: CardDriver;
  /** Who may change who else may use it: the first who opened it, until it lets go. */
  master: CardOpen | null;
};

export class Drm {
  private readonly cards: Card[] = [];
  private nextMagic = 1;
  /** What was given out by GET_MAGIC, and to whom. */
  private readonly magics = new Map<number, CardOpen>();

  /** There are these GPUs, too (they come when their drivers are ready, and keep their numbers): how many there are now. */
  attach(drivers: readonly CardDriver[]): number {
    for (const driver of drivers)
      if (this.cards.length < CARDS_MAX)
        this.cards.push({ driver, master: null });
    return this.cards.length;
  }
  /** The number of the first that draws; -1: none does. */
  get drawing(): number {
    return this.cards.findIndex((c) => c.driver.draws);
  }
  /** Whether programs' OpenGL is that one's without their asking. */
  get complete(): boolean {
    return this.cards[this.drawing]?.driver.desc.complete ?? false;
  }
  driver(card: number): CardDriver {
    return this.cards[card].driver;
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

/** A buffer as a file, which others may be given: a dma-buf. */
export class SharedBuffer extends OpenFile {
  constructor(
    readonly shared: Shareable,
    flags: number,
  ) {
    super(shared.inode, flags);
    shared.ref();
  }
  read(): number {
    return fail(EINVAL);
  }
  write(): number {
    return fail(EINVAL);
  }
  /** (Its end is where its size is asked for.) */
  override get seekable(): boolean {
    return true;
  }
  override readAt(): number {
    return fail(EINVAL);
  }
  override writeAt(): number {
    return fail(EINVAL);
  }
  override mapping(
    offset: number,
    length: number,
  ): { source: PageSource; offset: number } | null {
    const { pages, inode } = this.shared;
    if (pages === null) return null;
    return offset + length <= Math.max(inode.size, 0)
      ? { source: pages, offset }
      : fail(EINVAL);
  }
  override poll(t: Thread | null): number {
    return pollBuffer(this.shared, t);
  }
  override control(t: Thread, request: number, data: Uint8Array): number {
    return controlBuffer(this.shared, t, request, data);
  }
  protected override closed(): void {
    this.shared.unref();
  }
}

class CardOpen extends OpenFile {
  private magic = 0;
  private readonly driver: DriverOpen;
  private readonly sync: SyncObjects | null;

  constructor(
    private readonly drm: Drm,
    readonly card: Card,
    private readonly render: boolean,
    inode: Inode,
    flags: number,
  ) {
    super(inode, flags);
    this.sync = card.driver.syncObjects ? new SyncObjects() : null;
    this.driver = card.driver.open(this.sync);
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
    this.driver.closed();
    this.sync?.closed();
  }
  override mapping(
    offset: number,
    length: number,
  ): { source: PageSource; offset: number } | null {
    return this.driver.mapping(offset, length);
  }

  override control(t: Thread, request: number, data: Uint8Array): number {
    const d = new DataView(data.buffer, data.byteOffset, data.length);
    const { driver } = this.card;
    switch (request) {
      case GET_VERSION: {
        const { desc } = driver;
        const [major, minor, patch] = desc.version;
        d.setInt32(VERSIONS.offset("version_major"), major, true);
        d.setInt32(VERSIONS.offset("version_minor"), minor, true);
        d.setInt32(VERSIONS.offset("version_patchlevel"), patch, true);
        this.text(t, VERSIONS, data, "name_len", "name", desc.name);
        this.text(t, VERSIONS, data, "date_len", "date", DATE);
        this.text(t, VERSIONS, data, "desc_len", "desc", desc.description);
        return 0;
      }
      case GET_CAP:
        return this.capability(d);
      case GET_PCIINFO:
        if (driver.pci === null) return fail(EINVAL);
        data.set(place(driver.pci));
        return 0;
      case GEM_CLOSE:
        return this.driver.close(d.getUint32(0, true)) ? 0 : fail(EINVAL);
      case PRIME_HANDLE_TO_FD: {
        const b = this.driver.share(t, d.getUint32(0, true));
        const flags = d.getUint32(4, true);
        if (flags & ~(OPEN.O_CLOEXEC | OPEN.O_RDWR)) return fail(EINVAL);
        const f = new SharedBuffer(b, OPEN.O_RDWR);
        const fd = newFd(t, f, flags & OPEN.O_CLOEXEC ? FD.FD_CLOEXEC : 0);
        d.setInt32(8, fd, true);
        return 0;
      }
      case PRIME_FD_TO_HANDLE: {
        const f = fileOf(t, d.getInt32(8, true));
        if (!(f instanceof SharedBuffer) || f.shared.driver !== driver)
          return fail(EINVAL);
        d.setUint32(0, this.driver.take(t, f.shared), true);
        return 0;
      }
    }
    const done =
      this.sync?.control(t, request, data) ??
      this.driver.control(t, request, data);
    if (done !== null) return done;
    // What follows isn't for who only draws.
    if (this.render) return fail(this.known(request) ? EACCES : EINVAL);
    switch (request) {
      case GET_UNIQUE:
        this.text(t, UNIQUE, data, "unique_len", "unique", driver.desc.unique);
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
    const { driver } = this.card;
    let value: number;
    if (cap === CAP_PRIME) value = driver.shares ? 3 : 0;
    else if (cap === CAP_TIMESTAMP_MONOTONIC) value = 1;
    else if (cap === CAP_SYNCOBJ || cap === CAP_SYNCOBJ_TIMELINE)
      value = driver.syncObjects ? 1 : 0;
    else return fail(DISPLAY_CAPS.includes(cap) ? EOPNOTSUPP : EINVAL);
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

const place = (p: PciPlace): Uint8Array =>
  PCIINFO.encode({
    domain: p.domain,
    bus: p.bus,
    dev: p.device,
    func: p.fn,
    vendor_id: p.vendorId,
    device_id: p.deviceId,
    subvendor_id: p.subsystemVendor,
    subdevice_id: p.subsystemId,
    revision_id: p.revision,
  });
