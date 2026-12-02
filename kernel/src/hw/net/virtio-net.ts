// Virtio's network device (§5.1 of the virtio specification): QEMU's
// `virtio-net-pci`, the default NIC of its virt machines, and other
// hypervisors'. Through the transport (hw/virtio/), modern interface only.
//
// Queue 0 receives and queue 1 transmits; each buffer starts with the
// 12-byte virtio_net_hdr, all zeroes here, as nothing is offloaded
// (checksums, segmentation) and receive buffers aren't merged: each of
// them takes a whole frame. Features taken: the MAC address (else one is
// made up, locally administered), the link's status and its speed and
// duplex, when the device has them.
//
// The receive queue is kept full of 2 KiB buffers; what comes back is a
// frame each, handed on and the buffer put back. The transmit queue asks
// for no interrupts: its slots are reclaimed as frames are sent. It knows
// nothing of protocols: it's a Nic (net/nic.ts) to whatever stack takes it.
import { print } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { interruptsRunning } from "@/hw/irq/irq";
import { sleep } from "@/hw/wait";
import { VirtioPci, virtioPciIds } from "@/hw/virtio/pci";
import { Features } from "@/hw/virtio/virtio";
import type { Virtqueue, VirtioCause } from "@/hw/virtio/virtio";
import { addNic, removeNic } from "@/net/nic";
import type { Nic } from "@/net/nic";

const DEVICE_NET = 1;

// Features (§5.1.3).
const F_MAC = 5;
const F_STATUS = 16;
const F_SPEED_DUPLEX = 63;

// Its configuration: mac[6], status, max_virtqueue_pairs, mtu, speed, duplex.
const CONFIG_MAC = 0;
const CONFIG_STATUS = 6;
const CONFIG_SPEED = 12;
const CONFIG_DUPLEX = 16;
const STATUS_LINK_UP = 1;

const RXQ = 0;
const TXQ = 1;
/** virtio_net_hdr with num_buffers, as VERSION_1 always has it. */
const HEADER = 12;
const BUFFER = 2048;

class VirtioNet {
  private readonly t: VirtioPci;
  private rx: Virtqueue | null = null;
  private tx: Virtqueue | null = null;
  private rxBuffers: DmaBuffer | null = null;
  private txBuffers: DmaBuffer | null = null;
  /** Which buffer each descriptor (a chain's head) has. */
  private rxSlot = new Int32Array(0);
  private txSlot = new Int32Array(0);
  private txFree: number[] = [];
  private going = false;
  private stopped = false;
  nic: Nic | null = null;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    this.t = new VirtioPci(dev);
  }

  start(): void {
    const t = this.t;
    t.negotiate(new Features([F_MAC, F_STATUS, F_SPEED_DUPLEX]));
    t.interrupts("virtio-net", 2, (cause) => this.service(cause));
    const rx = (this.rx = t.queue(RXQ));
    const tx = (this.tx = t.queue(TXQ));
    tx.quiet(true);

    // Every receive buffer is the device's from the start.
    this.rxBuffers = dmaPages(rx.size * BUFFER);
    this.rxSlot = new Int32Array(rx.size);
    for (let i = 0; i < rx.size; i++) this.giveRx(i);
    this.txBuffers = dmaPages(tx.size * BUFFER);
    this.txSlot = new Int32Array(tx.size);
    for (let i = tx.size - 1; i >= 0; i--) this.txFree.push(i);

    const mac = this.mac();
    t.ready();
    rx.kick();
    if (this.stopped) return;
    this.nic = addNic(this.dev, {
      mac,
      transmit: (frame) => this.transmit(frame),
      describe: () => "Virtio network device",
    });
    this.updateLink();
  }

  /** The device's address, or a made-up one (locally administered, unicast) if it has none. */
  private mac(): Uint8Array {
    const mac = new Uint8Array(6);
    if (this.t.accepted.has(F_MAC))
      this.t.config((c) => {
        for (let i = 0; i < 6; i++) mac[i] = c.u8(CONFIG_MAC + i);
      });
    else {
      crypto.getRandomValues(mac);
      mac[0] = (mac[0] & 0xfc) | 0x02;
    }
    return mac;
  }

  private updateLink(): void {
    const t = this.t;
    const { up, speed, duplex } = t.config((c) => ({
      up:
        !t.accepted.has(F_STATUS) ||
        (c.u16(CONFIG_STATUS) & STATUS_LINK_UP) !== 0,
      speed: t.accepted.has(F_SPEED_DUPLEX) ? c.u32(CONFIG_SPEED) : 0xffffffff,
      duplex: t.accepted.has(F_SPEED_DUPLEX) ? c.u8(CONFIG_DUPLEX) : 0xff,
    }));
    const rate =
      speed === 0xffffffff || speed === 0 ? "speed unknown" : `${speed} Mb/s`;
    const dup =
      duplex === 1 ? " full duplex" : duplex === 0 ? " half duplex" : "";
    this.nic?.setLink(up, rate + dup);
  }

  /** Buffer `slot` to the receive queue (kicked by whoever gives it). */
  private giveRx(slot: number): void {
    const head = this.rx!.add([
      {
        phys: this.rxBuffers!.phys + slot * BUFFER,
        length: BUFFER,
        write: true,
      },
    ]);
    if (head === null) throw new Error("the receive queue is full");
    this.rxSlot[head] = slot;
  }

  private service(cause: VirtioCause): void {
    if (this.stopped) return;
    if (cause.config) this.updateLink();
    if (cause.queue === "all" || cause.queue === RXQ) this.receive();
  }

  /** Takes the frames the device has written, and gives the buffers back: a queue's worth, then whatever else is to be done gets its turn. */
  private receive(): void {
    if (this.stopped) return;
    const rx = this.rx!,
      bufs = this.rxBuffers!;
    for (let n = 0; ; n++) {
      if (n === rx.size) {
        if (!this.going) {
          this.going = true;
          void sleep(0).then(() => {
            this.going = false;
            this.receive();
          });
        }
        break;
      }
      const u = rx.takeUsed();
      if (u === null) break;
      const slot = this.rxSlot[u.head];
      // At least an Ethernet header after the virtio one; never more than the buffer.
      if (u.length >= HEADER + 14 && u.length <= BUFFER && this.nic !== null) {
        const off = slot * BUFFER;
        this.nic.received(bufs.u8.slice(off + HEADER, off + u.length));
      } else if (this.nic !== null) this.nic.droppedByCard(1);
      this.giveRx(slot);
    }
    rx.kick();
  }

  private transmit(frame: Uint8Array): boolean {
    if (this.stopped || frame.length > BUFFER - HEADER) return false;
    const tx = this.tx!;
    // Slots the device has sent are free again.
    for (let u = tx.takeUsed(); u !== null; u = tx.takeUsed())
      this.txFree.push(this.txSlot[u.head]);
    const slot = this.txFree.pop();
    if (slot === undefined) return false;
    const off = slot * BUFFER;
    const bufs = this.txBuffers!;
    bufs.u8.fill(0, off, off + HEADER);
    bufs.u8.set(frame, off + HEADER);
    const head = tx.add([
      { phys: bufs.phys + off, length: HEADER + frame.length, write: false },
    ]);
    if (head === null) {
      this.txFree.push(slot);
      return false;
    }
    this.txSlot[head] = slot;
    tx.kick();
    return true;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.nic !== null) removeNic(this.nic);
    this.nic = null;
    this.t.reset();
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    const nic = this.nic;
    if (nic === null) return this.stopped ? "stopped" : "starting";
    return `${nic.name}, link ${nic.link ? nic.speed : "down"}, ${this.t.describeInterrupts()}`;
  }
}

export const virtioNetDriver: Driver = {
  name: "virtio-net",
  matches: virtioPciIds(DEVICE_NET, 0x1000),
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const v = new VirtioNet(dev);
    const ready = Promise.resolve()
      .then(() => v.start())
      .catch((err: unknown) => {
        v.problem = `virtio-net: ${err instanceof Error ? err.message : String(err)}`;
        print(`virtio-net ${dev.name}: ${v.problem}`);
        v.stop();
      });
    return { status: () => v.status(), remove: () => v.stop(), ready };
  },
};
