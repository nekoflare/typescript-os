// Virtio devices, after the Virtual I/O Device (VIRTIO) Version 1.2
// specification: what's common to every kind of device and every
// transport. A device has features (64 bits, offered and accepted), a
// status the driver steps through, configuration space of its kind's
// layout, and virtqueues, through which buffers go to it and come back.
//
// A transport (pci.ts: virtio over PCI's vendor capabilities) says how to
// reach those; a device's driver (drivers/virtio-net/) brings it up the way
// §3.1.1 has it:
//
//   const t = new VirtioPci(dev);               // reset
//   t.negotiate(wanted);                        // ACKNOWLEDGE, DRIVER, features, FEATURES_OK
//   t.interrupts("virtio-net", 2, (what) => ...); // MSI-X vectors, or INTx
//   const rx = t.queue(0), tx = t.queue(1);     // allocated and enabled
//   t.ready();                                  // DRIVER_OK
//
// Devices with the modern interface (VIRTIO_F_VERSION_1) are driven
// through it; those with only the legacy one (virtio 0.9.5: VirtualBox's,
// QEMU's with disable-modern) through that. Legacy differs in what a driver
// sees: 32 bits of features and no FEATURES_OK, rings in one block whose
// used ring is page aligned, of the size the device says, a net header
// 2 bytes shorter without mergeable buffers, and the header in a
// descriptor of its own unless ANY_LAYOUT was taken (drivers/virtio-net/).
//
// Virtqueues are split ones (§2.7): a descriptor table, an available ring
// the driver writes heads of descriptor chains to, a used ring the device
// returns them in, with how much it wrote. Everything in them is
// little-endian, as the CPUs here are.
import { dmaBarrier, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";

// Device status (§2.1).
export const STATUS_ACKNOWLEDGE = 1;
export const STATUS_DRIVER = 2;
export const STATUS_DRIVER_OK = 4;
export const STATUS_FEATURES_OK = 8;
export const STATUS_NEEDS_RESET = 64;
export const STATUS_FAILED = 128;

// Features every kind of device may have (§6).
export const F_ANY_LAYOUT = 27;
export const F_RING_EVENT_IDX = 29;
export const F_VERSION_1 = 32;
export const F_ACCESS_PLATFORM = 33;

/** A set of feature bits (0-63), as two 32-bit words: no BigInt. */
export class Features {
  readonly words = new Uint32Array(2);
  constructor(bits: number[] = []) {
    for (const b of bits) this.set(b);
  }
  has(bit: number): boolean {
    return (this.words[bit >>> 5] & (1 << (bit & 31))) !== 0;
  }
  set(bit: number): void {
    this.words[bit >>> 5] |= 1 << (bit & 31);
  }
  /** Those of both. */
  and(other: Features): Features {
    const f = new Features();
    f.words[0] = this.words[0] & other.words[0];
    f.words[1] = this.words[1] & other.words[1];
    return f;
  }
}

/** What a driver is told an interrupt was for: a queue's, the configuration's, or (one vector for all, INTx without ISR bits) maybe any. */
export type VirtioCause = { config: boolean; queue: number | "all" | null };

/** How a device is reached: its transport (pci.ts). */
export interface Transport {
  /** Offered features; accepted (after negotiate). */
  readonly offered: Features;
  readonly accepted: Features;
  /** Whether it's the legacy interface that's driven (no VERSION_1). */
  readonly legacy: boolean;
  /**
   * Accepts what's both offered and in `wanted` (or what `wanted` makes of
   * what's offered), plus VERSION_1 (required, but for the legacy
   * interface) and ACCESS_PLATFORM if offered; FEATURES_OK. Throws if the
   * device refuses.
   */
  negotiate(wanted: Features | ((offered: Features) => Features)): void;
  /** Routes the device's interrupts for `queues` queues to `handler` (from the event loop): before queue(). */
  interrupts(
    name: string,
    queues: number,
    handler: (cause: VirtioCause) => void,
  ): void;
  /** "MSI-X (3 vectors)", "INTx (...)". */
  describeInterrupts(): string;
  /** Queue `index`, of at most `maxSize` entries (fewer if the device has fewer; a legacy device's own size, whatever it is), allocated and enabled. */
  queue(index: number, maxSize?: number): Virtqueue;
  /** How queue `index` is notified, for C to (fbPanicKick): a 16- or 32-bit write of `value` to memory at physical `address`, or a 16-bit one to I/O port `address`. */
  notifyTarget(index: number): Notifier;
  /** DRIVER_OK: the device is live. */
  ready(): void;
  /** Resets it: it stops using every queue. */
  reset(): void;
  /** Configuration space, read consistently: `read` runs again if the device changed it meanwhile. */
  config<T>(read: (c: ConfigSpace) => T): T;
}

/**
 * What every transport does alike: status, reset, and negotiating features,
 * over what each reaches its registers with.
 */
export abstract class TransportBase {
  readonly offered = new Features();
  accepted = new Features();
  abstract readonly legacy: boolean;

  protected abstract status(): number;
  protected abstract setStatus(v: number): void;
  /** Offered features into `offered`, as many words as the interface has. */
  protected abstract readFeatures(): void;
  /** `accepted`, to the device. */
  protected abstract writeFeatures(): void;

  protected addStatus(bits: number): void {
    this.setStatus(this.status() | bits);
  }

  reset(): void {
    this.setStatus(0);
    // It's reset when the status reads 0 again.
    for (let i = 0; this.status() !== 0; i++)
      if (i === 1000000) throw new Error("it didn't reset");
  }

  negotiate(wanted: Features | ((offered: Features) => Features)): void {
    this.addStatus(STATUS_ACKNOWLEDGE);
    this.addStatus(STATUS_DRIVER);
    this.readFeatures();
    if (!this.legacy && !this.offered.has(F_VERSION_1)) {
      this.addStatus(STATUS_FAILED);
      throw new Error("it doesn't offer VIRTIO_F_VERSION_1");
    }
    const take = new Features(this.legacy ? [] : [F_VERSION_1]);
    // There's no IOMMU: what it'd translate is physical already.
    if (this.offered.has(F_ACCESS_PLATFORM)) take.set(F_ACCESS_PLATFORM);
    const want = typeof wanted === "function" ? wanted(this.offered) : wanted;
    take.words[0] |= want.words[0];
    take.words[1] |= want.words[1];
    this.accepted = take.and(this.offered);
    this.writeFeatures();
    // The legacy interface has no FEATURES_OK.
    if (this.legacy) return;
    this.addStatus(STATUS_FEATURES_OK);
    if ((this.status() & STATUS_FEATURES_OK) === 0) {
      this.addStatus(STATUS_FAILED);
      throw new Error("it didn't accept the features");
    }
  }
}

/** Where a queue's notification is written: `how` 0 a 16-bit memory write, 1 a 32-bit one, 2 a 16-bit I/O port write (fbPanicKick's). */
export type Notifier = { address: number; how: 0 | 1 | 2; value: number };

/** A device's configuration space: offsets into its kind's layout. */
export interface ConfigSpace {
  u8(off: number): number;
  u16(off: number): number;
  u32(off: number): number;
  /** Writes a field the device's kind lets drivers write (virtio-gpu's events_clear). */
  w32(off: number, v: number): void;
}

// Descriptor flags (§2.7.5).
export const DESC_NEXT = 1;
export const DESC_WRITE = 2;
// The available ring's flags: no interrupts for this queue, please.
const AVAIL_NO_INTERRUPT = 1;
// The used ring's: no notifications needed.
const USED_NO_NOTIFY = 1;

/** A buffer of a chain: where, how long, and whether the device writes it (else reads). */
export type Chunk = { phys: number; length: number; write: boolean };

/**
 * A split virtqueue (§2.7): `size` descriptors (a power of two), the rings,
 * and a free list of descriptors. `legacy`: laid out as the legacy
 * interface has it (§2.7.2's legacy layout), the used ring on a page of
 * its own, so the device finds all of it from where it starts. add() puts a chain in the available ring,
 * kick() tells the device (unless it said it needn't), and used() takes
 * back what it's done with.
 */
export class Virtqueue {
  readonly desc: DmaBuffer;
  readonly avail: DmaBuffer;
  readonly used: DmaBuffer;
  private freeHead = 0;
  private freeCount: number;
  /** The available ring's index with all that add() put in (wraps at 2^16), and the used ring's as taken. */
  private availIdx = 0;
  private usedIdx = 0;
  /** The available ring's flags and index, as the device has them. */
  private flags = 0;
  private published = 0;

  constructor(
    readonly index: number,
    readonly size: number,
    private readonly notify: () => void,
    legacy = false,
  ) {
    if (size === 0 || (size & (size - 1)) !== 0)
      throw new Error(`queue ${index}'s size ${size} isn't a power of two`);
    // Descriptors (16 bytes, 16-aligned), the available ring (flags, idx,
    // ring, used_event: 2-aligned) and the used ring (flags, idx, ring of
    // 8-byte elements, avail_event: 4-aligned, or page aligned for legacy),
    // one after another.
    const descBytes = 16 * size;
    const availBytes = 6 + 2 * size;
    const align = legacy ? 4096 : 4;
    const usedOff = (descBytes + availBytes + align - 1) & ~(align - 1);
    const usedBytes = 6 + 8 * size;
    const all = dmaPages(usedOff + usedBytes);
    this.desc = all.slice(0, descBytes);
    this.avail = all.slice(descBytes, (availBytes + 3) & ~3);
    this.used = all.slice(usedOff, (usedBytes + 3) & ~3);
    for (let i = 0; i < size; i++) this.w16(this.desc, i * 16 + 14, i + 1);
    this.freeCount = size;
  }

  private r16(b: DmaBuffer, off: number): number {
    return b.u8[off] | (b.u8[off + 1] << 8);
  }
  private w16(b: DmaBuffer, off: number, v: number): void {
    b.u8[off] = v & 0xff;
    b.u8[off + 1] = (v >>> 8) & 0xff;
  }

  /** The available ring's flags and index, in one store: the device may read them at any time, and half a new index is a wrong one. */
  private publish(): void {
    this.avail.w32(0, this.flags | (this.published << 16));
  }

  /** Descriptors not in a chain the device has. */
  get free(): number {
    return this.freeCount;
  }

  /** Asks the device not to interrupt when it uses this queue's buffers (a transmit queue reclaimed as it's written), or to again. */
  quiet(on: boolean): void {
    this.flags = on ? AVAIL_NO_INTERRUPT : 0;
    this.publish();
  }

  /**
   * Writes `chunks` into descriptors kept aside for good: a chain that's
   * never in the available ring here (C publishes it: fbPanicKick). Its
   * head; throws if there aren't the descriptors.
   */
  keepAside(chunks: Chunk[]): number {
    const n = chunks.length;
    if (n === 0 || n > this.freeCount)
      throw new Error(`queue ${this.index} has no ${n} descriptors to keep`);
    const head = this.freeHead;
    let d = head;
    for (let i = 0; i < n; i++) {
      const c = chunks[i];
      const off = d * 16;
      const next = this.r16(this.desc, off + 14);
      this.desc.w64(off, c.phys);
      this.desc.w32(off + 8, c.length);
      this.w16(
        this.desc,
        off + 12,
        (c.write ? DESC_WRITE : 0) | (i < n - 1 ? DESC_NEXT : 0),
      );
      if (i < n - 1) d = next;
      else this.freeHead = next;
    }
    this.freeCount -= n;
    return head;
  }

  /** Puts `chunks` (readable ones first) in a chain for the device: its head, by which used() returns it; null if there aren't the descriptors. */
  add(chunks: Chunk[]): number | null {
    const n = chunks.length;
    if (n === 0 || n > this.freeCount) return null;
    const head = this.freeHead;
    let d = head;
    for (let i = 0; i < n; i++) {
      const c = chunks[i];
      const off = d * 16;
      this.desc.w64(off, c.phys);
      this.desc.w32(off + 8, c.length);
      const flags = (c.write ? DESC_WRITE : 0) | (i < n - 1 ? DESC_NEXT : 0);
      this.w16(this.desc, off + 12, flags);
      if (i < n - 1) d = this.r16(this.desc, off + 14);
    }
    this.freeHead = this.r16(this.desc, d * 16 + 14);
    this.freeCount -= n;
    this.w16(this.avail, 4 + 2 * (this.availIdx % this.size), head);
    this.availIdx = (this.availIdx + 1) & 0xffff;
    return head;
  }

  /** Publishes what add() put in, and notifies the device if it wants to be. */
  kick(): void {
    if (this.published === this.availIdx) return;
    // The ring's entries before its index, the index before the flags are read.
    dmaBarrier();
    this.published = this.availIdx;
    this.publish();
    dmaBarrier();
    if ((this.r16(this.used, 0) & USED_NO_NOTIFY) === 0) this.notify();
  }

  /** The next chain the device is done with (its descriptors free again): its head and how many bytes it wrote; null if none. */
  takeUsed(): { head: number; length: number } | null {
    dmaBarrier();
    if (this.r16(this.used, 2) === this.usedIdx) return null;
    // The index before the entry, and what's in its buffers.
    dmaBarrier();
    const e = 4 + 8 * (this.usedIdx % this.size);
    const head = this.used.r32(e);
    const length = this.used.r32(e + 4);
    this.usedIdx = (this.usedIdx + 1) & 0xffff;
    if (head >= this.size)
      throw new Error(
        `virtqueue ${this.index}: the device used descriptor ${head}`,
      );
    // Back on the free list, the whole chain.
    let d = head,
      n = 1;
    while (this.r16(this.desc, d * 16 + 12) & DESC_NEXT) {
      d = this.r16(this.desc, d * 16 + 14);
      if (++n > this.size)
        throw new Error(`virtqueue ${this.index}: a chain loops`);
    }
    this.w16(this.desc, d * 16 + 12, 0);
    this.w16(this.desc, d * 16 + 14, this.freeHead);
    this.freeHead = head;
    this.freeCount += n;
    return { head, length };
  }
}
