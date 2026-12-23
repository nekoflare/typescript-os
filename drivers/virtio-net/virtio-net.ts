// Virtio's network device (§5.1 of the virtio specification): QEMU's
// `virtio-net-pci`, the default NIC of its virt machines, and other
// hypervisors' (VirtualBox's, which is legacy), and `virtio-net-device` in
// a virtio-mmio slot. Through the transport (hw/virtio/): PCI or MMIO, the
// modern interface or the legacy one.
//
// Queue 0 receives and queue 1 transmits; a frame either way starts with
// the virtio_net_hdr (12 bytes; 10 for the legacy interface without
// mergeable buffers). With CSUM, a frame going out whose checksum the
// stack left to the card says where it is (NEEDS_CSUM, csum_start,
// csum_offset); with GUEST_CSUM, one coming in is either checked already
// (DATA_VALID) or has only a partial checksum (NEEDS_CSUM: from another
// guest, or the host, which never put it on a wire), finished here; both
// go to the stack verified.
//
// With HOST_TSO4 and HOST_TSO6, the stack's TCP segments of up to 64 KiB
// go out whole, gso_type TCPV4 or TCPV6 with the MSS (gso_size) and the
// headers' length (hdr_len), and the device cuts them up. With GUEST_TSO4 and 6 (only with
// mergeable buffers, and GUEST_CSUM, as it needs), what comes in may be
// segments the host put together, up to 64 KiB, over as many buffers. The legacy interface without ANY_LAYOUT wants
// the header in a descriptor of its own. Features taken: the MAC address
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
//
// With a control queue (queue 2), commands go to the device one at a time,
// each a class, a command, its data and an ack the device writes:
// - the MAC address, when one was made up (MAC_ADDR_SET, or the receive
//   filter's table), so the device's filter knows it;
// - receive filtering: promiscuous mode off, and in the filter's table the
//   multicast addresses the stack says it takes, besides its address and
//   broadcasts;
// - announcements: after a virtual machine migrated, the device asks (a
//   status bit) for a gratuitous ARP, which the Nic passes on to the
//   stack, and is told when it's been sent.
// Nothing takes a command back from the device, however long it is about it:
// those after it wait, but the card's start only for so long.
import { print } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { interruptsRunning } from "@/hw/irq/irq";
import { sleep, timer } from "@/hw/wait";
import {
  VIRTIO_MMIO_MATCHES,
  VirtioMmio,
  virtioMmioId,
} from "@/hw/virtio/mmio";
import { virtioPci, virtioPciIds } from "@/hw/virtio/pci";
import { F_ANY_LAYOUT, Features } from "@/hw/virtio/virtio";
import type {
  Chunk,
  Transport,
  Virtqueue,
  VirtioCause,
} from "@/hw/virtio/virtio";
import { TSO_MAX_FRAME, addNic, finishChecksum, removeNic } from "@/net/nic";
import type { Nic, Offload } from "@/net/nic";

const DEVICE_NET = 1;

// Features (§5.1.3).
const F_CSUM = 0;
const F_GUEST_CSUM = 1;
const F_GUEST_TSO4 = 7;
const F_GUEST_TSO6 = 8;
const F_HOST_TSO4 = 11;
const F_HOST_TSO6 = 12;
const F_MTU = 3;
const F_MAC = 5;
const F_MRG_RXBUF = 15;
const F_STATUS = 16;
const F_CTRL_VQ = 17;
const F_CTRL_RX = 18;
const F_GUEST_ANNOUNCE = 21;
const F_CTRL_MAC_ADDR = 23;
const F_SPEED_DUPLEX = 63;

// Its configuration: mac[6], status, max_virtqueue_pairs, mtu, speed, duplex.
const CONFIG_MAC = 0;
const CONFIG_STATUS = 6;
const CONFIG_MTU = 10;
const CONFIG_SPEED = 12;
const CONFIG_DUPLEX = 16;
const STATUS_LINK_UP = 1;
const STATUS_ANNOUNCE = 2;

// Control commands (§5.1.6.5): class, command.
const CTRL_RX = 0;
const CTRL_RX_PROMISC = 0;
const CTRL_RX_ALLMULTI = 1;
const CTRL_MAC = 1;
const CTRL_MAC_TABLE_SET = 0;
const CTRL_MAC_ADDR_SET = 1;
const CTRL_ANNOUNCE = 3;
const CTRL_ANNOUNCE_ACK = 0;
const CTRL_OK = 0;
/** How long the card's start waits for the receive filter to be set. */
const CTRL_TIMEOUT = 1000;

const RXQ = 0;
const TXQ = 1;
const CTRLQ = 2;
/** virtio_net_hdr with num_buffers, as VERSION_1 always has it; without, the legacy interface's without mergeable buffers. */
const HEADER = 12;
const HEADER_LEGACY = 10;
const HDR_NUM_BUFFERS = 10;
// The header's fields: flags, gso_type, hdr_len, gso_size, csum_start, csum_offset.
const HDR_FLAGS = 0;
const HDR_CSUM_START = 6;
const HDR_CSUM_OFFSET = 8;
const HDR_GSO_TYPE = 1;
const HDR_HDR_LEN = 2;
const HDR_GSO_SIZE = 4;
const GSO_TCPV4 = 1;
const GSO_TCPV6 = 4;
const NEEDS_CSUM = 1;
const DATA_VALID = 2;
const BUFFER = 2048;
/** An Ethernet header and a VLAN tag, on top of the MTU. */
const ETHERNET = 14;
const VLAN = 4;

/** The most a filter's table may be here (bytes). */
const CTRL_TABLE_MAX = 2046;
/** One of the two tables MAC_TABLE_SET takes (unicast addresses, then multicast ones): the addresses after how many there are (32 bits). */
function macTable(list: Uint8Array[]): Uint8Array {
  return Uint8Array.of(
    list.length & 0xff,
    list.length >>> 8,
    0,
    0,
    ...list.flatMap((mac) => [...mac]),
  );
}

/** A frame coming in pieces (mergeable buffers): what's come so far, and how many buffers are still to. */
type Assembly = {
  parts: Uint8Array[];
  bytes: number;
  left: number;
  bad: boolean;
  /** The first header's flags, csum_start and csum_offset. */
  flags: number;
  csumStart: number;
  csumOffset: number;
};

class VirtioNet {
  private readonly t: Transport;
  /** The header's size, and whether it goes in a descriptor of its own. */
  private hdr = HEADER;
  private apart = false;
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
  /** The biggest frame that may come in: the MTU's, or (GUEST_TSO4) 64 KiB's. */
  private rxMax = 1500 + ETHERNET + VLAN;
  private assembly: Assembly | null = null;
  private ctrl: Virtqueue | null = null;
  private ctrlBuffer: DmaBuffer | null = null;
  /** Told of the command in flight: that the device has used it, or (false) never will; commands wait their turn on `ctrlChain`. */
  private ctrlDone: ((used: boolean) => void) | null = null;
  private ctrlChain: Promise<unknown> = Promise.resolve();
  private announcing = false;
  /** What the device filters on: promiscuous mode off (or why not). */
  private filtering = "";
  /** Settles once filter() is through. */
  private filtered: Promise<void> = Promise.resolve();
  /** The multicast addresses the device is still to be told, and whether multicast() is at it. */
  private groups: Uint8Array[] | null = null;
  private telling = false;
  /** Its address, where the filter's table has to have it. */
  private unicast: Uint8Array[] = [];
  private going = false;
  private stopped = false;
  nic: Nic | null = null;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    this.t = dev.pci !== null ? virtioPci(dev) : new VirtioMmio(dev);
  }

  async start(): Promise<void> {
    const t = this.t;
    // The MTU only with mergeable buffers: a frame bigger than a buffer needs several.
    t.negotiate(
      (offered) =>
        new Features([
          F_MAC,
          F_STATUS,
          F_SPEED_DUPLEX,
          F_MRG_RXBUF,
          F_ANY_LAYOUT,
          ...(offered.has(F_MRG_RXBUF) ? [F_MTU] : []),
          F_CSUM,
          F_GUEST_CSUM,
          // TSO needs the checksums done; coming in, the buffers merged.
          ...(offered.has(F_CSUM) ? [F_HOST_TSO4, F_HOST_TSO6] : []),
          ...(offered.has(F_GUEST_CSUM) && offered.has(F_MRG_RXBUF)
            ? [F_GUEST_TSO4, F_GUEST_TSO6]
            : []),
          F_CTRL_VQ,
          // These need the control queue.
          ...(offered.has(F_CTRL_VQ)
            ? [F_CTRL_RX, F_CTRL_MAC_ADDR, F_GUEST_ANNOUNCE]
            : []),
        ]),
    );
    this.merge = t.accepted.has(F_MRG_RXBUF);
    if (t.legacy) {
      if (!this.merge) this.hdr = HEADER_LEGACY;
      this.apart = !t.accepted.has(F_ANY_LAYOUT);
    }
    if (t.accepted.has(F_MTU))
      this.mtu = Math.max(
        68,
        t.config((c) => c.u16(CONFIG_MTU)),
      );
    this.rxMax =
      t.accepted.has(F_GUEST_TSO4) || t.accepted.has(F_GUEST_TSO6)
        ? TSO_MAX_FRAME + VLAN
        : this.mtu + ETHERNET + VLAN;
    const control = t.accepted.has(F_CTRL_VQ);
    t.interrupts("virtio-net", control ? 3 : 2, (cause) => this.service(cause));
    const rx = (this.rx = t.queue(RXQ));
    const tx = (this.tx = t.queue(TXQ));
    tx.quiet(true);
    if (control) {
      this.ctrl = t.queue(CTRLQ, 64);
      this.ctrlBuffer = dmaPages(4096);
    }

    // Every receive buffer is the device's from the start.
    this.rxBuffers = dmaPages(rx.size * BUFFER);
    this.rxSlot = new Int32Array(rx.size);
    // (Two descriptors each when the header is apart.)
    const buffers = this.apart && !this.merge ? rx.size / 2 : rx.size;
    for (let i = 0; i < buffers; i++) this.giveRx(i);
    this.txBuffers = dmaPages(tx.size * BUFFER);
    this.txChunks = new Array<number[]>(tx.size);
    for (let i = tx.size - 1; i >= 0; i--) this.txFree.push(i);

    const mac = this.mac();
    t.ready();
    rx.kick();
    this.filtered = this.filter(mac);
    const late = timer(CTRL_TIMEOUT);
    await Promise.race([this.filtered, late.done]);
    late.cancel();
    if (this.stopped) return;
    const nic = addNic(this.dev, {
      mac,
      mtu: this.mtu,
      offloads: {
        checksum: t.accepted.has(F_CSUM),
        tso: t.accepted.has(F_HOST_TSO4),
        tso6: t.accepted.has(F_HOST_TSO6),
      },
      multicast: (groups) => void this.multicast(groups),
      transmit: (frame, offload) => this.transmit(frame, offload),
      describe: () => "Virtio network device",
    });
    // (Agent 0 may have had the device removed while it added the card.)
    if (this.stopped) return removeNic(nic);
    this.nic = nic;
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

  /**
   * Tells the device a made-up MAC address, and has it filter on it:
   * promiscuous mode and all multicasts off (multicast() says which it
   * takes). Promiscuous mode stays on when the device doesn't know the
   * address.
   */
  private async filter(mac: Uint8Array): Promise<void> {
    const t = this.t;
    if (!t.accepted.has(F_CTRL_RX)) {
      this.filtering = "no receive filter";
      return;
    }
    this.filtering = "promiscuous (the device hasn't answered yet)";
    let known = t.accepted.has(F_MAC);
    if (!known && t.accepted.has(F_CTRL_MAC_ADDR))
      known = await this.command(CTRL_MAC, CTRL_MAC_ADDR_SET, mac);
    if (!known) {
      this.unicast = [mac];
      known = await this.command(
        CTRL_MAC,
        CTRL_MAC_TABLE_SET,
        macTable(this.unicast),
        macTable([]),
      );
    }
    if (!known) {
      this.filtering = "promiscuous (the device has no address)";
      return;
    }
    const ok =
      (await this.command(CTRL_RX, CTRL_RX_PROMISC, Uint8Array.of(0))) &&
      (await this.command(CTRL_RX, CTRL_RX_ALLMULTI, Uint8Array.of(0)));
    this.filtering = ok ? "" : "promiscuous (refused)";
  }

  /** Has it take frames to these multicast addresses; to all, if it won't be told which. Of those said while it's busy, only the last count. */
  private async multicast(groups: Uint8Array[]): Promise<void> {
    if (!this.t.accepted.has(F_CTRL_RX)) return;
    this.groups = groups;
    if (this.telling) return;
    this.telling = true;
    await this.filtered;
    while (this.groups !== null && !this.stopped) {
      const tables = [macTable(this.unicast), macTable(this.groups)];
      this.groups = null;
      if (
        tables[0].length + tables[1].length > CTRL_TABLE_MAX ||
        !(await this.command(CTRL_MAC, CTRL_MAC_TABLE_SET, ...tables))
      )
        await this.command(CTRL_RX, CTRL_RX_ALLMULTI, Uint8Array.of(1));
    }
    this.telling = false;
  }

  /**
   * Sends a command, with its data's parts, on the control queue, after
   * those before it, however long they take: whether the device said OK.
   * False if there's no control queue, or the driver has stopped.
   */
  private command(
    cls: number,
    cmd: number,
    ...data: Uint8Array[]
  ): Promise<boolean> {
    const run = async (): Promise<boolean> => {
      const q = this.ctrl,
        b = this.ctrlBuffer;
      if (q === null || b === null || this.stopped) return false;
      // The command and its data; the ack 2 KiB on. A legacy device without
      // ANY_LAYOUT wants a descriptor for the command, and one for each part.
      b.u8[0] = cls;
      b.u8[1] = cmd;
      b.u8[2048] = 0xff;
      const chunks: Chunk[] = [{ phys: b.phys, length: 2, write: false }];
      let at = 2;
      for (const part of data) {
        b.u8.set(part, at);
        if (this.apart)
          chunks.push({
            phys: b.phys + at,
            length: part.length,
            write: false,
          });
        else chunks[0].length += part.length;
        at += part.length;
      }
      chunks.push({ phys: b.phys + 2048, length: 1, write: true });
      const done = new Promise<boolean>((resolve) => {
        this.ctrlDone = resolve;
      });
      q.add(chunks);
      q.kick();
      // Some devices answer at once, before any interrupt.
      this.controlUsed();
      return (await done) && b.u8[2048] === CTRL_OK;
    };
    const p = this.ctrlChain.then(run);
    this.ctrlChain = p;
    return p;
  }

  /** The control queue's command done, if it is. */
  private controlUsed(): void {
    const q = this.ctrl;
    if (q === null || q.takeUsed() === null) return;
    const done = this.ctrlDone;
    this.ctrlDone = null;
    done?.(true);
  }

  private updateLink(): void {
    const t = this.t;
    const { up, speed, duplex, announce } = t.config((c) => ({
      up:
        !t.accepted.has(F_STATUS) ||
        (c.u16(CONFIG_STATUS) & STATUS_LINK_UP) !== 0,
      announce:
        t.accepted.has(F_GUEST_ANNOUNCE) &&
        (c.u16(CONFIG_STATUS) & STATUS_ANNOUNCE) !== 0,
      speed: t.accepted.has(F_SPEED_DUPLEX) ? c.u32(CONFIG_SPEED) : 0xffffffff,
      duplex: t.accepted.has(F_SPEED_DUPLEX) ? c.u8(CONFIG_DUPLEX) : 0xff,
    }));
    const rate =
      speed === 0xffffffff || speed === 0 ? "speed unknown" : `${speed} Mb/s`;
    const dup =
      duplex === 1 ? " full duplex" : duplex === 0 ? " half duplex" : "";
    this.nic?.setLink(up, rate + dup);
    // Announced, then the device told so (which clears the bit).
    if (announce && !this.announcing && this.nic !== null) {
      this.announcing = true;
      this.nic.announce();
      void this.command(CTRL_ANNOUNCE, CTRL_ANNOUNCE_ACK).then(
        () => (this.announcing = false),
      );
    }
  }

  /** Buffer `slot` to the receive queue (kicked by whoever gives it). */
  private giveRx(slot: number): void {
    const phys = this.rxBuffers!.phys + slot * BUFFER;
    // Apart, the header and the rest of the buffer, one after the other.
    const head = this.rx!.add(
      this.apart && !this.merge
        ? [
            { phys, length: this.hdr, write: true },
            { phys: phys + this.hdr, length: BUFFER - this.hdr, write: true },
          ]
        : [{ phys, length: BUFFER, write: true }],
    );
    if (head === null) throw new Error("the receive queue is full");
    this.rxSlot[head] = slot;
  }

  private service(cause: VirtioCause): void {
    if (this.stopped) return;
    if (cause.config) this.updateLink();
    if (cause.queue === "all" || cause.queue === RXQ) this.receive();
    if (cause.queue === "all" || cause.queue === CTRLQ) this.controlUsed();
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
        bad = length < this.hdr;
      if (this.merge && !bad) {
        count =
          u8[off + HDR_NUM_BUFFERS] | (u8[off + HDR_NUM_BUFFERS + 1] << 8);
        if (count === 0 || count > this.rx!.size) ((count = 1), (bad = true));
      }
      const u16 = (at: number): number =>
        u8[off + at] | (u8[off + at + 1] << 8);
      a = {
        parts: [],
        bytes: 0,
        left: count,
        bad,
        flags: bad ? 0 : u8[off + HDR_FLAGS],
        csumStart: bad ? 0 : u16(HDR_CSUM_START),
        csumOffset: bad ? 0 : u16(HDR_CSUM_OFFSET),
      };
      if (!bad) {
        off += this.hdr;
        length -= this.hdr;
      }
    }
    if (!a.bad) {
      a.bytes += length;
      // Never more than the biggest frame there may be.
      if (a.bytes > this.rxMax) a.bad = true;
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
    if (a.bad || a.bytes < ETHERNET) return nic.droppedByCard(1);
    const frame = concat(a.parts, a.bytes);
    let verified = false;
    if (this.t.accepted.has(F_GUEST_CSUM)) {
      if (a.flags & NEEDS_CSUM)
        verified = finishChecksum(frame, {
          csumStart: a.csumStart,
          csumOffset: a.csumOffset,
        });
      else verified = (a.flags & DATA_VALID) !== 0;
    }
    nic.received(frame, verified);
  }

  private transmit(frame: Uint8Array, offload?: Offload): boolean {
    const max =
      offload?.tso !== undefined ? TSO_MAX_FRAME : this.mtu + ETHERNET + VLAN;
    if (this.stopped || frame.length > max) return false;
    const tx = this.tx!;
    // Chunks the device has sent are free again.
    for (let u = tx.takeUsed(); u !== null; u = tx.takeUsed()) {
      for (const c of this.txChunks[u.head]) this.txFree.push(c);
      this.txChunks[u.head] = [];
    }
    const hdr = this.hdr;
    // The header, then the frame, across the chunks; the header alone in the first when it's apart.
    const n = this.apart
      ? 1 + Math.ceil(frame.length / BUFFER)
      : Math.ceil((hdr + frame.length) / BUFFER);
    if (n > this.txFree.length || n > tx.free) return false;
    const bufs = this.txBuffers!;
    const taken: number[] = [];
    const chunks = [];
    for (let k = 0, at = 0; k < n; k++) {
      const c = this.txFree.pop()!;
      taken.push(c);
      const off = c * BUFFER;
      let fill = 0;
      if (k === 0) {
        bufs.u8.fill(0, off, off + hdr);
        if (offload !== undefined) {
          bufs.u8[off + HDR_FLAGS] = NEEDS_CSUM;
          const tso = offload.tso;
          if (tso !== undefined) {
            bufs.u8[off + HDR_GSO_TYPE] = tso.ip6 ? GSO_TCPV6 : GSO_TCPV4;
            bufs.u8[off + HDR_HDR_LEN] = tso.headerLength & 0xff;
            bufs.u8[off + HDR_HDR_LEN + 1] = tso.headerLength >>> 8;
            bufs.u8[off + HDR_GSO_SIZE] = tso.mss & 0xff;
            bufs.u8[off + HDR_GSO_SIZE + 1] = tso.mss >>> 8;
          }
          bufs.u8[off + HDR_CSUM_START] = offload.csumStart & 0xff;
          bufs.u8[off + HDR_CSUM_START + 1] = offload.csumStart >>> 8;
          bufs.u8[off + HDR_CSUM_OFFSET] = offload.csumOffset & 0xff;
          bufs.u8[off + HDR_CSUM_OFFSET + 1] = offload.csumOffset >>> 8;
        }
        fill = hdr;
      }
      const room = k === 0 && this.apart ? 0 : BUFFER - fill;
      const from = frame.subarray(at, at + room);
      bufs.u8.set(from, off + fill);
      at += from.length;
      chunks.push({
        phys: bufs.phys + off,
        length: fill + from.length,
        write: false,
      });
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
    // The command in flight comes to nothing.
    this.ctrlDone?.(false);
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    const nic = this.nic;
    if (nic === null) return this.stopped ? "stopped" : "starting";
    const f =
      (this.t.legacy ? ", legacy interface" : "") +
      (this.t.accepted.has(F_CSUM) ? ", checksum offload" : "") +
      (this.t.accepted.has(F_HOST_TSO4) || this.t.accepted.has(F_HOST_TSO6)
        ? ", TSO"
        : "") +
      (this.t.accepted.has(F_GUEST_TSO4) ? ", receive coalescing" : "") +
      (this.filtering === "" ? "" : `, ${this.filtering}`);
    return `${nic.name}, link ${nic.link ? nic.speed : "down"}${f}, ${this.t.describeInterrupts()}`;
  }
}

export const virtioNetDriver: Driver = {
  name: "virtio-net",
  matches: [...virtioPciIds(DEVICE_NET, 0x1000), ...VIRTIO_MMIO_MATCHES],
  about: {
    title: "Virtio Ethernet",
    manufacturer: "Red Hat",
    class: "Net",
  },
  // A virtio-mmio slot is one of ours if a network device is in it.
  accepts: (dev) => dev.pci !== null || virtioMmioId(dev) === DEVICE_NET,
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const v = new VirtioNet(dev);
    const ready = v.start().catch((err: unknown) => {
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
