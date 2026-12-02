// Virtio over PCI (§4.1 of the virtio specification): vendor 1AF4h,
// device 1040h + the device's ID, or 1000h-103Fh for transitional ones
// (and legacy ones, which have the same IDs). virtioPci() gives the modern
// interface when the device has it, and the legacy one when not.
//
// The modern interface: where its structures are, the device says with
// vendor-specific capabilities (09h), each naming a BAR, an offset and a
// length:
//
// - common configuration (1): features, status, the number of queues and,
//   for the queue that queue_select picks, its size, MSI-X vector, rings
//   and notification offset;
// - notifications (2): a queue is notified by writing its index at
//   queue_notify_off * notify_off_multiplier;
// - ISR status (3): with INTx, reading it says why (bit 0 a queue, bit 1
//   the configuration) and deasserts the line;
// - device configuration (4): the kind's own layout.
//
// The legacy interface (§4.1.4.8) is registers in I/O BAR 0: features,
// queue_pfn (where the queue is, in pages), queue_num, queue_select,
// queue_notify, status and ISR, then the MSI-X vectors when MSI-X is on,
// then the device configuration. Only x86-64 reaches it: elsewhere I/O
// space is a host bridge's window, which drivers' agents don't have.
//
// Interrupts are MSI-X vectors (a vector for configuration changes and
// one for each queue, or one for all of them), or INTx. There's no MSI.
import type { Device } from "@/hw/device";
import { IoPorts } from "@/hw/device";
import { Phys } from "@/hw/io";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { pciBar } from "@/hw/pci/pci";
import {
  F_ACCESS_PLATFORM,
  F_VERSION_1,
  Features,
  STATUS_ACKNOWLEDGE,
  STATUS_DRIVER,
  STATUS_DRIVER_OK,
  STATUS_FAILED,
  STATUS_FEATURES_OK,
  Virtqueue,
} from "./virtio";
import type { ConfigSpace, Transport, VirtioCause } from "./virtio";

const CAP_VENDOR = 0x09;
const CFG_COMMON = 1;
const CFG_NOTIFY = 2;
const CFG_ISR = 3;
const CFG_DEVICE = 4;

// The common configuration's fields.
const DEVICE_FEATURE_SELECT = 0x00;
const DEVICE_FEATURE = 0x04;
const DRIVER_FEATURE_SELECT = 0x08;
const DRIVER_FEATURE = 0x0c;
const CONFIG_MSIX_VECTOR = 0x10;
const NUM_QUEUES = 0x12;
const DEVICE_STATUS = 0x14;
const CONFIG_GENERATION = 0x15;
const QUEUE_SELECT = 0x16;
const QUEUE_SIZE = 0x18;
const QUEUE_MSIX_VECTOR = 0x1a;
const QUEUE_ENABLE = 0x1c;
const QUEUE_NOTIFY_OFF = 0x1e;
const QUEUE_DESC = 0x20;
const QUEUE_DRIVER = 0x28;
const QUEUE_DEVICE = 0x30;

// The legacy interface's registers.
const L_HOST_FEATURES = 0x00;
const L_GUEST_FEATURES = 0x04;
const L_QUEUE_PFN = 0x08;
const L_QUEUE_NUM = 0x0c;
const L_QUEUE_SEL = 0x0e;
const L_QUEUE_NOTIFY = 0x10;
const L_STATUS = 0x12;
const L_ISR = 0x13;
const L_CONFIG_VECTOR = 0x14;
const L_QUEUE_VECTOR = 0x16;
/** Where the device configuration starts: after the vectors when MSI-X is on. */
const L_CONFIG = 0x14;
const L_CONFIG_MSIX = 0x18;

const NO_VECTOR = 0xffff;
const TWO_32 = 4294967296;
const PAGE = 4096;

/** Vendor 1AF4h's PCI device IDs for a kind of device (§5): the transitional one (absent for kinds without) and the modern one. */
export function virtioPciIds(
  kind: number,
  transitional?: number,
): { pci: { vendor: number; device: number } }[] {
  const ids = [{ pci: { vendor: 0x1af4, device: 0x1040 + kind } }];
  if (transitional !== undefined)
    ids.unshift({ pci: { vendor: 0x1af4, device: transitional } });
  return ids;
}

/** The transport for PCI function `dev` (reset): its modern interface, or its legacy one if that's all it has. Throws if neither can be had. */
export function virtioPci(dev: Device): Transport {
  dev.pciEnable(false);
  const common = structure(dev, CFG_COMMON);
  const notify = structure(dev, CFG_NOTIFY);
  if (common !== null && notify !== null)
    return new ModernPci(dev, common.regs, notify);
  const id = dev.pci!.deviceId;
  if (id < 0x1000 || id > 0x103f)
    throw new Error("it has no virtio capabilities");
  if (__JSOS_ARCH__ !== "x86_64")
    throw new Error(
      "it has only the legacy interface, in I/O space, which isn't reached here",
    );
  const bar = dev.bar(0);
  if (!(bar instanceof IoPorts))
    throw new Error("it has only the legacy interface, and no I/O BAR 0");
  return new LegacyPci(dev, bar);
}

/** The structure of type `type` a capability points at, mapped; null if there's none (or it's in an I/O BAR). */
function structure(
  dev: Device,
  type: number,
): { regs: Phys; cap: number } | null {
  const f = dev.pci!;
  for (const c of f.capabilities) {
    if (c.id !== CAP_VENDOR) continue;
    const cfg = f.config;
    if (cfg.u8(c.offset + 3) !== type) continue;
    const bar = pciBar(f, cfg.u8(c.offset + 4));
    if (bar === null || bar.kind !== "memory") continue;
    const offset = cfg.u32(c.offset + 8) >>> 0;
    const length = cfg.u32(c.offset + 12) >>> 0;
    if (length === 0 || offset + length > bar.size) continue;
    return {
      regs: new Phys(bar.address + offset, length, true),
      cap: c.offset,
    };
  }
  return null;
}

/** What both interfaces do alike: interrupts, and the steps of negotiating. */
abstract class PciTransport implements Transport {
  readonly offered = new Features();
  accepted = new Features();
  abstract readonly legacy: boolean;
  private vectors: PciVectors | null = null;
  /** MSI-X is on (the legacy interface's configuration moves then). */
  protected msix = false;
  /** Queue q's MSI-X vector (NO_VECTOR: INTx). */
  protected queueVector: (q: number) => number = () => NO_VECTOR;

  constructor(protected readonly dev: Device) {}

  protected abstract status(): number;
  protected abstract setStatus(v: number): void;
  /** Reads (and so clears) the ISR status; null if there's none. */
  protected abstract isr(): number | null;
  /** Sets the configuration change vector: whether the device took it. */
  protected abstract configVector(v: number): boolean;
  /** Offered features, as many words as the interface has. */
  protected abstract readFeatures(): void;
  protected abstract writeFeatures(): void;
  abstract queue(index: number, maxSize?: number): Virtqueue;
  abstract config<T>(read: (c: ConfigSpace) => T): T;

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

  interrupts(
    name: string,
    queues: number,
    handler: (cause: VirtioCause) => void,
  ): void {
    const own = 1 + queues;
    let perQueue = false;
    const v = (this.vectors = pciVectors(
      this.dev,
      name,
      (i) => {
        if (v.kind === "intx") {
          // Reading it clears it: a shared line may not be ours.
          const isr = this.isr() ?? 3;
          if (isr === 0) return;
          handler({
            config: (isr & 2) !== 0,
            queue: isr & 1 ? "all" : null,
          });
        } else if (!perQueue) handler({ config: true, queue: "all" });
        else if (i === 0) handler({ config: true, queue: null });
        else handler({ config: false, queue: i - 1 });
      },
      { max: own, kinds: ["msix", "intx"] },
    ));
    if (v.kind === "intx") return;
    this.msix = true;
    perQueue = v.lines.length >= own;
    this.queueVector = perQueue ? (q) => 1 + q : () => 0;
    if (!this.configVector(0))
      throw new Error("it took no MSI-X vector for configuration changes");
  }

  describeInterrupts(): string {
    return this.vectors === null
      ? "no interrupts"
      : describeVectors(this.dev, this.vectors);
  }

  ready(): void {
    // Bus mastering only now: until then it has nothing to read or write.
    this.dev.pciEnable(true);
    this.addStatus(STATUS_DRIVER_OK);
  }
}

/** The modern interface: structures in memory BARs. */
class ModernPci extends PciTransport {
  readonly legacy = false;
  private readonly notifyMultiplier: number;
  private readonly notifyRegs: Phys;
  private readonly isrRegs: Phys | null;
  private readonly device: Phys | null;

  constructor(
    dev: Device,
    private readonly common: Phys,
    notify: { regs: Phys; cap: number },
  ) {
    super(dev);
    this.notifyRegs = notify.regs;
    this.notifyMultiplier = dev.pci!.config.u32(notify.cap + 16) >>> 0;
    this.isrRegs = structure(dev, CFG_ISR)?.regs ?? null;
    this.device = structure(dev, CFG_DEVICE)?.regs ?? null;
    this.reset();
  }

  protected status(): number {
    return this.common.u8(DEVICE_STATUS);
  }
  protected setStatus(v: number): void {
    this.common.w8(DEVICE_STATUS, v);
  }
  protected isr(): number | null {
    return this.isrRegs === null ? null : this.isrRegs.u8(0);
  }
  protected configVector(v: number): boolean {
    this.common.w16(CONFIG_MSIX_VECTOR, v);
    return this.common.u16(CONFIG_MSIX_VECTOR) === v;
  }
  protected readFeatures(): void {
    for (let w = 0; w < 2; w++) {
      this.common.w32(DEVICE_FEATURE_SELECT, w);
      this.offered.words[w] = this.common.u32(DEVICE_FEATURE);
    }
  }
  protected writeFeatures(): void {
    for (let w = 0; w < 2; w++) {
      this.common.w32(DRIVER_FEATURE_SELECT, w);
      this.common.w32(DRIVER_FEATURE, this.accepted.words[w]);
    }
  }

  queue(index: number, maxSize = 256): Virtqueue {
    const c = this.common;
    if (index >= c.u16(NUM_QUEUES)) throw new Error(`it has no queue ${index}`);
    c.w16(QUEUE_SELECT, index);
    const max = c.u16(QUEUE_SIZE);
    if (max === 0) throw new Error(`queue ${index} isn't there`);
    let size = 1;
    while (size * 2 <= Math.min(max, maxSize)) size *= 2;
    const notifyAt = c.u16(QUEUE_NOTIFY_OFF) * this.notifyMultiplier;
    if (notifyAt + 2 > this.notifyRegs.length)
      throw new Error(`queue ${index}'s notification is outside its region`);
    const q = new Virtqueue(index, size, () =>
      this.notifyRegs.w16(notifyAt, index),
    );
    c.w16(QUEUE_SIZE, size);
    const vector = this.queueVector(index);
    c.w16(QUEUE_MSIX_VECTOR, vector);
    if (vector !== NO_VECTOR && c.u16(QUEUE_MSIX_VECTOR) !== vector)
      throw new Error(`queue ${index} took no MSI-X vector`);
    const w64 = (off: number, v: number): void => {
      c.w32(off, v % TWO_32);
      c.w32(off + 4, Math.floor(v / TWO_32));
    };
    w64(QUEUE_DESC, q.desc.phys);
    w64(QUEUE_DRIVER, q.avail.phys);
    w64(QUEUE_DEVICE, q.used.phys);
    c.w16(QUEUE_ENABLE, 1);
    return q;
  }

  config<T>(read: (c: ConfigSpace) => T): T {
    const d = this.device;
    if (d === null) throw new Error("it has no device configuration");
    const space: ConfigSpace = {
      u8: (off) => d.u8(off),
      u16: (off) => d.u16(off),
      u32: (off) => d.u32(off) >>> 0,
    };
    for (;;) {
      const before = this.common.u8(CONFIG_GENERATION);
      const v = read(space);
      if (this.common.u8(CONFIG_GENERATION) === before) return v;
    }
  }
}

/** The legacy interface: registers in I/O BAR 0. */
class LegacyPci extends PciTransport {
  readonly legacy = true;

  constructor(
    dev: Device,
    private readonly io: IoPorts,
  ) {
    super(dev);
    this.reset();
  }

  protected status(): number {
    return this.io.in8(L_STATUS);
  }
  protected setStatus(v: number): void {
    this.io.out8(L_STATUS, v);
  }
  protected isr(): number | null {
    return this.io.in8(L_ISR);
  }
  protected configVector(v: number): boolean {
    this.io.out16(L_CONFIG_VECTOR, v);
    return this.io.in16(L_CONFIG_VECTOR) === v;
  }
  protected readFeatures(): void {
    this.offered.words[0] = this.io.in32(L_HOST_FEATURES);
  }
  protected writeFeatures(): void {
    this.io.out32(L_GUEST_FEATURES, this.accepted.words[0]);
  }

  /** The device's size, whatever `maxSize` (a legacy queue's can't be changed). */
  queue(index: number): Virtqueue {
    const io = this.io;
    io.out16(L_QUEUE_SEL, index);
    const size = io.in16(L_QUEUE_NUM);
    if (size === 0) throw new Error(`it has no queue ${index}`);
    const q = new Virtqueue(
      index,
      size,
      () => io.out16(L_QUEUE_NOTIFY, index),
      true,
    );
    if (this.msix) {
      const vector = this.queueVector(index);
      io.out16(L_QUEUE_VECTOR, vector);
      if (io.in16(L_QUEUE_VECTOR) !== vector)
        throw new Error(`queue ${index} took no MSI-X vector`);
    }
    const pfn = q.desc.phys / PAGE;
    if (pfn >= TWO_32)
      throw new Error(`queue ${index} is beyond what the device reaches`);
    io.out32(L_QUEUE_PFN, pfn);
    return q;
  }

  /** No generation counter here: read until two reads agree. */
  config<T>(read: (c: ConfigSpace) => T): T {
    const io = this.io;
    const base = this.msix ? L_CONFIG_MSIX : L_CONFIG;
    const space: ConfigSpace = {
      u8: (off) => io.in8(base + off),
      u16: (off) => io.in16(base + off),
      u32: (off) => io.in32(base + off) >>> 0,
    };
    let v = read(space);
    for (let i = 0; i < 10; i++) {
      const again = read(space);
      if (JSON.stringify(again) === JSON.stringify(v)) return again;
      v = again;
    }
    return v;
  }
}
