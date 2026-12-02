// Virtio over PCI (§4.1 of the virtio specification), the modern
// interface: vendor 1AF4h, device 1040h + the device's ID (1000h-103Fh for
// transitional ones, which have it too). Where its structures are, the
// device says with vendor-specific capabilities (09h), each naming a BAR,
// an offset and a length:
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
// Interrupts are MSI-X vectors (a vector for configuration changes and
// one for each queue, or one for all of them), or INTx. There's no MSI.
import type { Device } from "@/hw/device";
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

const NO_VECTOR = 0xffff;
const TWO_32 = 4294967296;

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

export class VirtioPci implements Transport {
  private readonly common: Phys;
  private readonly notifyRegs: Phys;
  private readonly notifyMultiplier: number;
  private readonly isr: Phys | null;
  private readonly device: Phys | null;
  readonly offered = new Features();
  accepted = new Features();
  private vectors: PciVectors | null = null;
  /** Queue q's MSI-X vector (NO_VECTOR: INTx). */
  private queueVector: (q: number) => number = () => NO_VECTOR;

  /** Takes the function (its BARs decoding) and resets it. Throws if it hasn't the modern interface. */
  constructor(private readonly dev: Device) {
    dev.pciEnable(false);
    const common = structure(dev, CFG_COMMON);
    const notify = structure(dev, CFG_NOTIFY);
    if (common === null || notify === null)
      throw new Error(
        "it has only the legacy interface (no virtio 1.0 capabilities)",
      );
    this.common = common.regs;
    this.notifyRegs = notify.regs;
    this.notifyMultiplier = dev.pci!.config.u32(notify.cap + 16) >>> 0;
    this.isr = structure(dev, CFG_ISR)?.regs ?? null;
    this.device = structure(dev, CFG_DEVICE)?.regs ?? null;
    this.reset();
  }

  private status(): number {
    return this.common.u8(DEVICE_STATUS);
  }
  private addStatus(bits: number): void {
    this.common.w8(DEVICE_STATUS, this.status() | bits);
  }

  reset(): void {
    this.common.w8(DEVICE_STATUS, 0);
    // It's reset when the status reads 0 again.
    for (let i = 0; this.status() !== 0; i++)
      if (i === 1000000) throw new Error("it didn't reset");
  }

  negotiate(wanted: Features | ((offered: Features) => Features)): void {
    this.addStatus(STATUS_ACKNOWLEDGE);
    this.addStatus(STATUS_DRIVER);
    for (let w = 0; w < 2; w++) {
      this.common.w32(DEVICE_FEATURE_SELECT, w);
      this.offered.words[w] = this.common.u32(DEVICE_FEATURE);
    }
    if (!this.offered.has(F_VERSION_1)) {
      this.addStatus(STATUS_FAILED);
      throw new Error("it doesn't offer VIRTIO_F_VERSION_1");
    }
    const take = new Features([F_VERSION_1]);
    // There's no IOMMU: what it'd translate is physical already.
    if (this.offered.has(F_ACCESS_PLATFORM)) take.set(F_ACCESS_PLATFORM);
    const want = typeof wanted === "function" ? wanted(this.offered) : wanted;
    take.words[0] |= want.words[0];
    take.words[1] |= want.words[1];
    this.accepted = take.and(this.offered);
    for (let w = 0; w < 2; w++) {
      this.common.w32(DRIVER_FEATURE_SELECT, w);
      this.common.w32(DRIVER_FEATURE, this.accepted.words[w]);
    }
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
          const isr = this.isr === null ? 3 : this.isr.u8(0);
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
    perQueue = v.lines.length >= own;
    this.queueVector = perQueue ? (q) => 1 + q : () => 0;
    this.common.w16(CONFIG_MSIX_VECTOR, 0);
    if (this.common.u16(CONFIG_MSIX_VECTOR) === NO_VECTOR)
      throw new Error("it took no MSI-X vector for configuration changes");
  }

  describeInterrupts(): string {
    return this.vectors === null
      ? "no interrupts"
      : describeVectors(this.dev, this.vectors);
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

  ready(): void {
    // Bus mastering only now: until then it has nothing to read or write.
    this.dev.pciEnable(true);
    this.addStatus(STATUS_DRIVER_OK);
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
