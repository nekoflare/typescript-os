// What a driver of a DRM device is to ../drm.ts, which has what's any
// driver's: version, names, magics, handles' files (PRIME), sync objects
// (sync.ts). Each driver's calls are in a file of its own: virgl.ts (the
// drivers `webgpu` and `virtio_gpu`) and xe.ts. It's chosen by the device
// before a call's number is looked at, as each one's own begin at 0x40.
import type { PagedInode, Inode } from "../vfs";
import type { DriverDesc } from "../renderer";
import type { PageSource } from "../space";
import type { Thread } from "../process";
import { EINVAL, fail } from "../errno";
import type { Fence } from "./fence";
import type { SyncObjects } from "./sync";

/** Drivers' own calls begin here. */
export const COMMANDS = 0x40;
/** A buffer lies as whoever made it had it, which whoever reads it knows (DRM_FORMAT_MOD_INVALID); its rows lie one after the other (_LINEAR). */
export const IMPLICIT = [0x00ffffff, 0xffffffff] as const;
export const LINEAR = [0, 0] as const;

/** Where what can be mapped of a card begins: no other file has offsets like that. */
let mapped = 2 ** 32;
/** An offset of a card's file for a buffer of that size, which no other of any card has. */
export function nextOffset(size: number): number {
  const at = mapped;
  mapped += size;
  return at;
}

export interface CardDriver {
  readonly desc: DriverDesc;
  /** Whether sync objects and their timelines are there: DRM_CAP_SYNCOBJ and _TIMELINE. */
  readonly syncObjects: boolean;
  /** Whether there are buffers, which can be given to others: DRM_CAP_PRIME. */
  readonly shares: boolean;
  /** Whether it can be drawn with (a GPU with a device may only say what it is). */
  readonly draws: boolean;
  /** Where it is on PCI, for the port libdrm's drmGetDevice2 (Mesa's Intel drivers go by it); null: on no bus it tells. */
  readonly pci: PciPlace | null;
  /** How the buffers lie that windows' contents are shown from (<drm_fourcc.h>'s modifier: its upper half, and the lower). */
  readonly modifier: readonly [number, number];
  /** `sync`: that file's sync objects, if there are any. */
  open(sync: SyncObjects | null): DriverOpen;
}
export type PciPlace = {
  domain: number;
  bus: number;
  device: number;
  fn: number;
  vendorId: number;
  deviceId: number;
  subsystemVendor: number;
  subsystemId: number;
  revision: number;
};

/** One open file of such a device. */
export interface DriverOpen {
  /**
   * One of the driver's calls; null: it has none of that number.
   *
   * A call that waits (Thread.block throws) is made again from its
   * beginning when the thread wakes. So what it began must be found again,
   * not begun once more: it's kept by the thread until the call is over
   * (made memory, a bind or a job on its way), and given back if the thread
   * ends or a signal comes first.
   */
  control(t: Thread, request: number, data: Uint8Array): number | null;
  /** What's at that offset of the file, for mmap: a buffer lives as long as its mappings, not only as its handle. */
  mapping(
    offset: number,
    length: number,
  ): { source: PageSource; offset: number } | null;
  /** A handle's buffer as something others may have, and the other way round. */
  share(t: Thread, handle: number): Shareable;
  take(t: Thread, s: Shareable): number;
  /** GEM_CLOSE: whether there was one. */
  close(handle: number): boolean;
  closed(): void;
}

/** A buffer that's shared by a descriptor (a dma-buf). */
export interface Shareable {
  readonly driver: CardDriver;
  /** What the descriptor's file is: it has the buffer's size. */
  readonly inode: Inode;
  /** What mmap has of the descriptor, where that isn't the inode's own pages. */
  readonly pages: PageSource | null;
  /**
   * What will be done with it, as its users said (DMA_BUF_IOCTL_IMPORT_
   * SYNC_FILE): a job of xe's doesn't name the buffers it uses, so this is
   * all that's known. Null where there are no sync files.
   */
  readonly work: { written: Fence; read: Fence } | null;
  /** To show it as a window's contents; null if it isn't one that can be. */
  show(p: Picture): Shown | null;
  ref(): void;
  unref(): void;
}
/** How a picture of 4 bytes a pixel (blue first) lies in a buffer, as its program says it. */
export type Picture = {
  width: number;
  height: number;
  offset: number;
  stride: number;
  modifier: readonly [number, number];
};
/** Rows of pixels that the CPU can read, from the top: in memory, or there already. */
export type Rows =
  | { memory: PagedInode; offset: number; stride: number }
  | { pixels: Uint32Array };
export interface Shown {
  /** Brings what's in it by now to where it can be read, once what's being drawn is; it's there until `done` is over at least, whatever its program does. Null: it can't be had. */
  fetch(done: (rows: Rows | null) => void): void;
  /** It isn't shown any more. */
  end(): void;
}

// ------------------------------------------------------------ calls' data

/** What a call is given and gives back: numbers at offsets. */
export class Args {
  private readonly d: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.d = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  }
  u16(at: number): number {
    return this.d.getUint16(at, true);
  }
  u32(at: number): number {
    return this.d.getUint32(at, true);
  }
  i32(at: number): number {
    return this.d.getInt32(at, true);
  }
  /** One of 64 bits: exact, or EINVAL (none that makes sense is above 2^53). */
  u64(at: number): number {
    const hi = this.u32(at + 4);
    return hi < 0x200000 ? hi * 2 ** 32 + this.u32(at) : fail(EINVAL);
  }
  /** A signed one: exact below 2^53, near enough above. */
  i64(at: number): number {
    return this.i32(at + 4) * 2 ** 32 + this.u32(at);
  }
  /** A GPU's address, of 48 bits, whose upper 16 are its last one's copies or 0. */
  address(at: number): number {
    const hi = this.u32(at + 4);
    const upper = hi >>> 16;
    if (upper !== 0 && (upper !== 0xffff || (hi & 0x8000) === 0)) fail(EINVAL);
    return (hi & 0xffff) * 2 ** 32 + this.u32(at);
  }
  /** What must be zero in every version so far. */
  zero(at: number, length: number): void {
    for (let i = at; i < at + length; i++)
      if (this.bytes[i] !== 0) fail(EINVAL);
  }
  put16(at: number, v: number): void {
    this.d.setUint16(at, v, true);
  }
  put32(at: number, v: number): void {
    this.d.setUint32(at, v, true);
  }
  put64(at: number, v: number): void {
    this.put32(at, v % 2 ** 32);
    this.put32(at + 4, Math.floor(v / 2 ** 32));
  }
}
/**
 * Does a call with its structure as long as it is here: a program's may be an
 * older one (Mesa's drm_syncobj_handle has no `point`) or a newer, and what
 * it doesn't have is 0. So calls are known by their number alone.
 */
export function sized(
  data: Uint8Array,
  size: number,
  f: (a: Args) => number,
): number {
  if (data.length === size) return f(new Args(data));
  const all = new Uint8Array(size);
  all.set(data.subarray(0, size));
  const r = f(new Args(all));
  data.set(all.subarray(0, data.length));
  return r;
}

/** Things by a program's numbers for them: from 1 on, the lowest that's free. */
export class Numbered<T> {
  private readonly all: (T | undefined)[] = [undefined];
  private low = 1;
  size = 0;
  add(x: T): number {
    while (this.all[this.low] !== undefined) this.low++;
    this.all[this.low] = x;
    this.size++;
    return this.low;
  }
  get(n: number): T | undefined {
    return this.all[n];
  }
  delete(n: number): T | undefined {
    const x = this.all[n];
    if (x === undefined) return undefined;
    this.all[n] = undefined;
    this.low = Math.min(this.low, n);
    this.size--;
    return x;
  }
  *values(): Generator<T> {
    for (const x of this.all) if (x !== undefined) yield x;
  }
  clear(): void {
    this.all.length = 1;
    this.low = 1;
    this.size = 0;
  }
}
