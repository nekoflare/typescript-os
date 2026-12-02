// Virtio's network device (§5.1 of the virtio specification): QEMU's
// `virtio-net-pci`, the default NIC of its virt machines, and other
// hypervisors'. Through the transport (hw/virtio/), modern interface only.
//
// Queue 0 receives and queue 1 transmits; a frame either way starts with
// the 12-byte virtio_net_hdr, all zeroes going out, as nothing is
// offloaded (checksums, segmentation). Features taken: the MAC address
// (else one is made up, locally administered), the link's status and its
// speed and duplex, mergeable receive buffers and, with them, the MTU the
// device says (jumbo frames), when the device has them.
//
// The receive queue is kept full of 2 KiB buffers. With mergeable buffers
// a frame may take several, one after another, the first's header saying
// how many (num_buffers); without, each is a whole frame. What comes back
// is put together, handed on, and the buffers given back. Frames to send
// are copied into 2 KiB chunks of their own, as many as it takes, a
// descriptor each; the transmit queue asks for no interrupts: chunks are
// reclaimed as frames are sent. It knows nothing of protocols: it's a Nic
// (net/nic.ts) to whatever stack takes it.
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
const F_MTU = 3;
const F_MAC = 5;
const F_MRG_RXBUF = 15;
const F_STATUS = 16;
const F_SPEED_DUPLEX = 63;

// Its configuration: mac[6], status, max_virtqueue_pairs, mtu, speed, duplex.
const CONFIG_MAC = 0;
const CONFIG_STATUS = 6;
const CONFIG_MTU = 10;
const CONFIG_SPEED = 12;
const CONFIG_DUPLEX = 16;
const STATUS_LINK_UP = 1;

const RXQ = 0;
const TXQ = 1;
/** virtio_net_hdr with num_buffers, as VERSION_1 always has it. */
const HEADER = 12;
const HDR_NUM_BUFFERS = 10;
const BUFFER = 2048;
/** An Ethernet header and a VLAN tag, on top of the MTU. */
const ETHERNET = 14;
const VLAN = 4;

/** A frame coming in pieces (mergeable buffers): what's come so far, and how many buffers are still to. */
type Assembly = {
  parts: Uint8Array[];
  bytes: number;
  left: number;
  bad: boolean;
};

class VirtioNet {
  private readonly t: VirtioPci;
  private rx: Virtqueue | null = null;
  private tx: Virtqueue | null = null;
  private rxBuffers: DmaBuffer | null = null;
  private txBuffers: DmaBuffer | null = null;
  /** Which buffer each receive descriptor has; which chunks each transmit chain (by its head). */
  private rxSlot = new Int32Array(0);
  private txChunks: number[][] = [];
  private txFree: number[] = [];
  private mtu = 1500;
  private merge = false;
  private assembly: Assembly | null = null;
  private going = false;
  private stopped = false;
  nic: Nic | null = null;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    this.t = new VirtioPci(dev);
  }

  start(): void {
    const t = this.t;
    // The MTU only with mergeable buffers: a frame bigger than a buffer needs several.
    t.negotiate(
      (offered) =>
        new Features([
          F_MAC,
          F_STATUS,
          F_SPEED_DUPLEX,
          F_MRG_RXBUF,
          ...(offered.has(F_MRG_RXBUF) ? [F_MTU] : []),
        ]),
    );
    this.merge = t.accepted.has(F_MRG_RXBUF);
    if (t.accepted.has(F_MTU))
      this.mtu = Math.max(
        68,
        t.config((c) => c.u16(CONFIG_MTU)),
      );
    t.interrupts("virtio-net", 2, (cause) => this.service(cause));
    const rx = (this.rx = t.queue(RXQ));
    const tx = (this.tx = t.queue(TXQ));
    tx.quiet(true);

    // Every receive buffer is the device's from the start.
    this.rxBuffers = dmaPages(rx.size * BUFFER);
    this.rxSlot = new Int32Array(rx.size);
    for (let i = 0; i < rx.size; i++) this.giveRx(i);
    this.txBuffers = dmaPages(tx.size * BUFFER);
    this.txChunks = new Array<number[]>(tx.size);
    for (let i = tx.size - 1; i >= 0; i--) this.txFree.push(i);

    const mac = this.mac();
    t.ready();
    rx.kick();
    if (this.stopped) return;
    this.nic = addNic(this.dev, {
      mac,
      mtu: this.mtu,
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
    const rx = this.rx!;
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
      this.piece(slot * BUFFER, Math.min(u.length, BUFFER));
      this.giveRx(slot);
    }
    rx.kick();
  }

  /** A buffer the device wrote `length` bytes of, at `off`: a frame's first (with the header), or the next of one coming in pieces. */
  private piece(off: number, length: number): void {
    const u8 = this.rxBuffers!.u8;
    let a = this.assembly;
    if (a === null) {
      // How many buffers the frame takes: never more than the queue has.
      let count = 1,
        bad = length < HEADER;
      if (this.merge && !bad) {
        count =
          u8[off + HDR_NUM_BUFFERS] | (u8[off + HDR_NUM_BUFFERS + 1] << 8);
        if (count === 0 || count > this.rx!.size) ((count = 1), (bad = true));
      }
      a = { parts: [], bytes: 0, left: count, bad };
      if (!bad) {
        off += HEADER;
        length -= HEADER;
      }
    }
    if (!a.bad) {
      a.bytes += length;
      // Never more than the biggest frame there may be.
      if (a.bytes > this.mtu + ETHERNET + VLAN) a.bad = true;
      else a.parts.push(u8.slice(off, off + length));
    }
    // (Each piece is a copy: its buffer goes back now.)
    if (--a.left > 0) {
      this.assembly = a;
      return;
    }
    this.assembly = null;
    const nic = this.nic;
    if (nic === null) return;
    if (a.bad || a.bytes < ETHERNET) nic.droppedByCard(1);
    else nic.received(concat(a.parts, a.bytes));
  }

  private transmit(frame: Uint8Array): boolean {
    if (this.stopped || frame.length > this.mtu + ETHERNET + VLAN) return false;
    const tx = this.tx!;
    // Chunks the device has sent are free again.
    for (let u = tx.takeUsed(); u !== null; u = tx.takeUsed()) {
      for (const c of this.txChunks[u.head]) this.txFree.push(c);
      this.txChunks[u.head] = [];
    }
    const total = HEADER + frame.length;
    const n = Math.ceil(total / BUFFER);
    if (n > this.txFree.length || n > tx.free) return false;
    const bufs = this.txBuffers!;
    const taken: number[] = [];
    const chunks = [];
    // The header, then the frame, across the chunks.
    for (let k = 0, at = 0; k < n; k++) {
      const c = this.txFree.pop()!;
      taken.push(c);
      const off = c * BUFFER;
      const length = Math.min(BUFFER, total - k * BUFFER);
      let fill = 0;
      if (k === 0) {
        bufs.u8.fill(0, off, off + HEADER);
        fill = HEADER;
      }
      const from = frame.subarray(at, at + length - fill);
      bufs.u8.set(from, off + fill);
      at += from.length;
      chunks.push({ phys: bufs.phys + off, length, write: false });
    }
    const head = tx.add(chunks)!;
    this.txChunks[head] = taken;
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

/** `parts`, `bytes` of them in all, as one array. */
function concat(parts: Uint8Array[], bytes: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const out = new Uint8Array(bytes);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
