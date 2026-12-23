// Virtio over MMIO (§4.2 of the virtio specification): a block of
// registers and an interrupt, which a device tree (`virtio,mmio`) or ACPI
// (LNRO0005) describes. QEMU's virt machines have 32 of them, most empty
// (device ID 0); what's in one is said only by its registers, so a driver
// takes a look first (virtioMmioId, from Driver.accepts).
//
// Version 2 is the modern interface: features in two words, queues given
// by the addresses of their parts, QueueReady, a configuration generation.
// Version 1 is legacy (QEMU's unless -global virtio-mmio.force-legacy=false):
// the guest's page size, and each queue as a page number (QueuePFN), its
// used ring aligned to QueueAlign; no FEATURES_OK.
//
// The interrupt is one line for everything: InterruptStatus says why (bit
// 0 a queue, bit 1 the configuration), and writing it to InterruptACK
// clears it.
import type { Device } from "@/hw/device";
import { Phys } from "@/hw/io";
import type { Line } from "@/hw/irq/irq";
import { describeIrq } from "@/hw/resource";
import { STATUS_DRIVER_OK, TransportBase, Virtqueue } from "./virtio";
import type { ConfigSpace, Notifier, Transport, VirtioCause } from "./virtio";

const MAGIC = 0x000;
const VERSION = 0x004;
const DEVICE_ID = 0x008;
const DEVICE_FEATURES = 0x010;
const DEVICE_FEATURES_SEL = 0x014;
const DRIVER_FEATURES = 0x020;
const DRIVER_FEATURES_SEL = 0x024;
const GUEST_PAGE_SIZE = 0x028; // version 1
const QUEUE_SEL = 0x030;
const QUEUE_NUM_MAX = 0x034;
const QUEUE_NUM = 0x038;
const QUEUE_ALIGN = 0x03c; // version 1
const QUEUE_PFN = 0x040; // version 1
const QUEUE_READY = 0x044;
const QUEUE_NOTIFY = 0x050;
const INTERRUPT_STATUS = 0x060;
const INTERRUPT_ACK = 0x064;
const STATUS = 0x070;
const QUEUE_DESC = 0x080;
const QUEUE_DRIVER = 0x090;
const QUEUE_DEVICE = 0x0a0;
const CONFIG_GENERATION = 0x0fc;
const CONFIG = 0x100;
/** "virt", little-endian. */
const MAGIC_VALUE = 0x74726976;

const PAGE = 4096;
const TWO_32 = 4294967296;

/** The kind of device in virtio-mmio slot `dev` (§5's IDs), or 0 if it's empty or isn't virtio. */
export function virtioMmioId(dev: Device): number {
  const regs = dev.mem(0);
  if (regs === null || regs.length < CONFIG) return 0;
  if (regs.u32(MAGIC) >>> 0 !== MAGIC_VALUE) return 0;
  const v = regs.u32(VERSION);
  if (v !== 1 && v !== 2) return 0;
  return regs.u32(DEVICE_ID) >>> 0;
}

/** Matches for virtio-mmio slots: a driver's accepts() then checks the kind. */
export const VIRTIO_MMIO_MATCHES = [
  { compatible: "virtio,mmio" },
  { acpi: "LNRO0005" },
];

/** Whether `dev` is such a slot with nothing in it, which no driver need be asked about (QEMU's virt has 32). */
export const emptyVirtioSlot = (dev: Device): boolean =>
  (dev.ids.includes("virtio,mmio") || dev.ids.includes("LNRO0005")) &&
  virtioMmioId(dev) === 0;

export class VirtioMmio extends TransportBase implements Transport {
  readonly legacy: boolean;
  private readonly regs: Phys;
  private line: Line | null = null;

  /** Takes slot `dev` and resets what's in it. Throws if there's nothing virtio there. */
  constructor(private readonly dev: Device) {
    super();
    const regs = dev.mem(0);
    if (regs === null || regs.length < CONFIG)
      throw new Error("it has no registers");
    if (regs.u32(MAGIC) >>> 0 !== MAGIC_VALUE)
      throw new Error("it isn't virtio (no magic value)");
    const v = regs.u32(VERSION);
    if (v !== 1 && v !== 2) throw new Error(`virtio-mmio version ${v}`);
    this.regs = regs;
    this.legacy = v === 1;
    this.reset();
  }

  protected status(): number {
    return this.regs.u32(STATUS) & 0xff;
  }
  protected setStatus(v: number): void {
    this.regs.w32(STATUS, v);
  }
  protected readFeatures(): void {
    for (let w = 0; w < 2; w++) {
      this.regs.w32(DEVICE_FEATURES_SEL, w);
      this.offered.words[w] = this.regs.u32(DEVICE_FEATURES);
    }
  }
  protected writeFeatures(): void {
    for (let w = 0; w < 2; w++) {
      this.regs.w32(DRIVER_FEATURES_SEL, w);
      this.regs.w32(DRIVER_FEATURES, this.accepted.words[w]);
    }
    if (this.legacy) this.regs.w32(GUEST_PAGE_SIZE, PAGE);
  }

  interrupts(
    name: string,
    _queues: number,
    handler: (cause: VirtioCause) => void,
  ): void {
    this.line = this.dev.irq(0, name, () => {
      const why = this.regs.u32(INTERRUPT_STATUS) & 3;
      if (why === 0) return;
      this.regs.w32(INTERRUPT_ACK, why);
      handler({ config: (why & 2) !== 0, queue: why & 1 ? "all" : null });
    });
  }

  describeInterrupts(): string {
    const spec = this.dev.irqSpec(0);
    return this.line === null || spec === null
      ? "no interrupts"
      : describeIrq(spec);
  }

  queue(index: number, maxSize = 256): Virtqueue {
    const r = this.regs;
    r.w32(QUEUE_SEL, index);
    const busy = this.legacy ? r.u32(QUEUE_PFN) : r.u32(QUEUE_READY);
    if (busy !== 0) throw new Error(`queue ${index} is in use already`);
    const max = r.u32(QUEUE_NUM_MAX);
    if (max === 0) throw new Error(`it has no queue ${index}`);
    let size = 1;
    while (size * 2 <= Math.min(max, maxSize)) size *= 2;
    const q = new Virtqueue(
      index,
      size,
      () => r.w32(QUEUE_NOTIFY, index),
      this.legacy,
    );
    r.w32(QUEUE_NUM, size);
    if (this.legacy) {
      r.w32(QUEUE_ALIGN, PAGE);
      const pfn = q.desc.phys / PAGE;
      if (pfn >= TWO_32)
        throw new Error(`queue ${index} is beyond what the device reaches`);
      r.w32(QUEUE_PFN, pfn);
      return q;
    }
    const w64 = (off: number, v: number): void => {
      r.w32(off, v % TWO_32);
      r.w32(off + 4, Math.floor(v / TWO_32));
    };
    w64(QUEUE_DESC, q.desc.phys);
    w64(QUEUE_DRIVER, q.avail.phys);
    w64(QUEUE_DEVICE, q.used.phys);
    r.w32(QUEUE_READY, 1);
    return q;
  }

  ready(): void {
    this.addStatus(STATUS_DRIVER_OK);
  }

  notifyTarget(index: number): Notifier {
    return { address: this.regs.base + QUEUE_NOTIFY, how: 1, value: index };
  }

  config<T>(read: (c: ConfigSpace) => T): T {
    const r = this.regs;
    const space: ConfigSpace = {
      u8: (off) => r.u8(CONFIG + off),
      u16: (off) => r.u16(CONFIG + off),
      u32: (off) => r.u32(CONFIG + off) >>> 0,
      w32: (off, v) => r.w32(CONFIG + off, v),
    };
    if (this.legacy) {
      // No generation counter: read until two reads agree.
      let v = read(space);
      for (let i = 0; i < 10; i++) {
        const again = read(space);
        if (JSON.stringify(again) === JSON.stringify(v)) return again;
        v = again;
      }
      return v;
    }
    for (;;) {
      const before = r.u32(CONFIG_GENERATION);
      const v = read(space);
      if (r.u32(CONFIG_GENERATION) === before) return v;
    }
  }
}
