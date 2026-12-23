// Intel's PRO/1000 network cards: QEMU's e1000 (an 82540EM) and e1000e (an
// 82574L), as the PCI/PCI-X Family of Gigabit Ethernet Controllers Software
// Developer's Manual (8254x) has them. The 82574L still does what the older ones
// do, and is driven as one of them.
//
// The card and the driver share two rings of descriptors in memory, one for
// frames that come and one for those that go. Each descriptor points at a
// buffer. The card owns those from the ring's head up to its tail; it sets DONE
// in each it's finished with, and the driver gives it more by moving the tail.
import { addNetwork, barrier, defineDriver, sleep, timer } from "tsos:driver";
import type { Device, Dma, Network, Registers } from "tsos:driver";

// Registers, in BAR 0.
const CTRL = 0x0000;
const STATUS = 0x0008;
const ICR = 0x00c0; // why it interrupted; reading it clears it
const ITR = 0x00c4;
const IMS = 0x00d0; // interrupts on
const IMC = 0x00d8; // interrupts off
const RCTL = 0x0100;
const TCTL = 0x0400;
const TIPG = 0x0410;
const RX_RING = 0x2800;
const TX_RING = 0x3800;
const MISSED = 0x4010; // frames it had no room for, since it was last read
const MULTICAST = 0x5200; // 128 words
const ADDRESS_LOW = 0x5400;
const ADDRESS_HIGH = 0x5404;

// A ring's registers, from RX_RING or TX_RING.
const BASE_LOW = 0x00;
const BASE_HIGH = 0x04;
const LENGTH = 0x08;
const HEAD = 0x10;
const TAIL = 0x18;

const CTRL_AUTO_SPEED = 1 << 5;
const CTRL_LINK_UP = 1 << 6;
const CTRL_RESET = 1 << 26;

const STATUS_FULL_DUPLEX = 1 << 0;
const STATUS_LINK_UP = 1 << 1;

const IRQ_LINK = 1 << 2;
const IRQ_RX_LOW = 1 << 4;
const IRQ_RX_OVERRUN = 1 << 6;
const IRQ_RX = 1 << 7;

const RCTL_ON = 1 << 1;
const RCTL_BROADCAST = 1 << 15;
const RCTL_STRIP_FCS = 1 << 26;

const TCTL_ON = 1 << 1;
const TCTL_PAD = 1 << 3;
const TCTL_COLLISIONS = (0x0f << 4) | (0x40 << 12);
const GAPS = 10 | (8 << 10) | (6 << 20); // the manual's, for copper

const ADDRESS_VALID = 0x80000000;

// A descriptor: 16 bytes, of which these are where (the first 8 are the buffer's address).
const DESCRIPTOR = 16;
const D_LENGTH = 8;
const D_COMMAND = 11; // to send
const D_STATUS = 12;
const D_ERRORS = 13; // received

const DONE = 1 << 0;
const LAST = 1 << 1; // received: the frame ends in this buffer
const SEND = (1 << 0) | (1 << 1) | (1 << 3); // a whole frame, add the FCS, say when it's gone

const BUFFER = 2048;

/** A ring of descriptors, and their buffers. */
class Ring {
  private readonly descriptors: Dma;
  private readonly buffers: Dma;
  /** The one whose turn it is. */
  private at = 0;

  constructor(
    dev: Device,
    private readonly regs: Registers,
    private readonly base: number,
    private readonly size: number,
  ) {
    this.descriptors = dev.dma(size * DESCRIPTOR, { addressBits: 64 });
    this.buffers = dev.dma(size * BUFFER, { addressBits: 64 });
    const { address } = this.descriptors;
    for (let i = 0; i < size; i++) {
      const buffer = this.buffers.address + i * BUFFER;
      this.descriptors.words[i * 4] = buffer % 2 ** 32;
      this.descriptors.words[i * 4 + 1] = Math.floor(buffer / 2 ** 32);
    }
    regs.write32(base + BASE_LOW, address % 2 ** 32);
    regs.write32(base + BASE_HIGH, Math.floor(address / 2 ** 32));
    regs.write32(base + LENGTH, size * DESCRIPTOR);
    regs.write32(base + HEAD, 0);
    regs.write32(base + TAIL, 0);
  }

  /** A byte of the descriptor whose turn it is. */
  get(field: number): number {
    return this.descriptors.bytes[this.at * DESCRIPTOR + field];
  }
  set(field: number, v: number): void {
    this.descriptors.bytes[this.at * DESCRIPTOR + field] = v;
  }
  get length(): number {
    return this.get(D_LENGTH) | (this.get(D_LENGTH + 1) << 8);
  }
  set length(n: number) {
    this.set(D_LENGTH, n);
    this.set(D_LENGTH + 1, n >> 8);
  }
  /** Its buffer. */
  buffer(length: number): Uint8Array {
    const start = this.at * BUFFER;
    return this.buffers.bytes.subarray(start, start + length);
  }
  next(): void {
    this.at = (this.at + 1) % this.size;
  }

  /** Has the card own them all but one: a tail that's at the head is an empty ring. */
  giveAll(): void {
    this.tail(this.size - 1);
  }
  /** Has the card own the descriptors before the one whose turn it is. */
  giveUpTo(): void {
    this.tail(this.at);
  }
  /** And all but the last that the driver took from it. */
  giveBack(): void {
    this.tail((this.at + this.size - 1) % this.size);
  }
  private tail(i: number): void {
    barrier();
    this.regs.write32(this.base + TAIL, i);
  }
}

const RX = 128;
const TX = 64;

class Card {
  private readonly rx: Ring;
  private readonly tx: Ring;
  /** In the middle of a frame that's bigger than a buffer. */
  private split = false;
  private net: Network | null = null;

  constructor(
    private readonly dev: Device,
    private readonly regs: Registers,
  ) {
    this.rx = new Ring(dev, regs, RX_RING, RX);
    this.tx = new Ring(dev, regs, TX_RING, TX);
    for (let i = 0; i < TX; i++, this.tx.next()) this.tx.set(D_STATUS, DONE);
  }

  /** Frames come and go from now on. */
  start(net: Network): void {
    const { regs } = this;
    this.net = net;
    this.rx.giveAll();
    regs.write32(RCTL, RCTL_ON | RCTL_BROADCAST | RCTL_STRIP_FCS);
    regs.write32(TIPG, GAPS);
    regs.write32(TCTL, TCTL_ON | TCTL_PAD | TCTL_COLLISIONS);
    regs.write32(ITR, 195); // at most 20000 interrupts a second, in 256 ns
    regs.write32(IMS, IRQ_LINK | IRQ_RX | IRQ_RX_LOW | IRQ_RX_OVERRUN);
    this.link();
  }

  stop(): void {
    this.regs.write32(IMC, 0xffffffff);
    this.regs.write32(RCTL, 0);
    this.regs.write32(TCTL, 0);
  }

  service(): void {
    const why = this.regs.read32(ICR);
    if (this.net === null) return;
    if (why & IRQ_LINK) this.link();
    if (why & IRQ_RX_OVERRUN) this.net.dropped(this.regs.read32(MISSED));
    if (why & (IRQ_RX | IRQ_RX_LOW | IRQ_RX_OVERRUN)) this.receive();
  }

  private link(): void {
    const s = this.regs.read32(STATUS);
    this.net?.link(
      s & STATUS_LINK_UP
        ? {
            mbps: [10, 100, 1000, 1000][(s >>> 6) & 3],
            fullDuplex: (s & STATUS_FULL_DUPLEX) !== 0,
          }
        : null,
    );
  }

  /** Takes the frames that have come: a ring's worth, then others have their turn. */
  private receive(): void {
    const { rx, net } = this;
    if (this.dev.gone || net === null) return;
    let n = 0;
    for (; n < RX; n++, rx.next()) {
      barrier();
      const status = rx.get(D_STATUS);
      if (!(status & DONE)) break;
      const whole = (status & LAST) !== 0 && !this.split;
      this.split = (status & LAST) === 0;
      if (whole && rx.get(D_ERRORS) === 0) net.received(rx.buffer(rx.length));
      else net.dropped(1);
      rx.set(D_STATUS, 0);
    }
    if (n > 0) rx.giveBack();
    if (n === RX) timer(0, () => this.receive());
  }

  send(frame: Uint8Array): boolean {
    const { tx } = this;
    barrier();
    if (frame.length > BUFFER || !(tx.get(D_STATUS) & DONE)) return false;
    tx.buffer(frame.length).set(frame);
    tx.length = frame.length;
    tx.set(D_COMMAND, SEND);
    tx.set(D_STATUS, 0);
    tx.next();
    tx.giveUpTo();
    return true;
  }

  /** The table has a bit for each value of 12 bits of an address. */
  multicast(groups: readonly Uint8Array[]): void {
    const table = new Uint32Array(128);
    for (const mac of groups) {
      const hash = (mac[4] >>> 4) | (mac[5] << 4);
      table[hash >>> 5] |= 1 << (hash & 31);
    }
    table.forEach((v, i) => this.regs.write32(MULTICAST + i * 4, v));
  }
}

/** Resets the card: all is as after power-up, and it doesn't interrupt. */
async function reset(regs: Registers): Promise<void> {
  regs.write32(IMC, 0xffffffff);
  regs.write32(CTRL, regs.read32(CTRL) | CTRL_RESET);
  await sleep(1);
  for (let ms = 0; regs.read32(CTRL) & CTRL_RESET; ms++) {
    if (ms === 100) throw new Error("it doesn't come out of its reset");
    await sleep(1);
  }
  regs.write32(IMC, 0xffffffff);
  regs.read32(ICR);
  regs.write32(CTRL, regs.read32(CTRL) | CTRL_LINK_UP | CTRL_AUTO_SPEED);
}

/** Its address, which it has from its EEPROM. */
function macOf(regs: Registers): Uint8Array {
  const low = regs.read32(ADDRESS_LOW);
  const high = regs.read32(ADDRESS_HIGH);
  if (!(high & ADDRESS_VALID)) throw new Error("it has no address");
  return Uint8Array.of(low, low >> 8, low >> 16, low >> 24, high, high >> 8);
}

const MODELS = new Map([
  [0x100e, "Intel 82540EM Gigabit Ethernet"],
  [0x100f, "Intel 82545EM Gigabit Ethernet"],
  [0x10d3, "Intel 82574L Gigabit Ethernet"],
]);

defineDriver({
  name: "pro1000",
  title: "Intel PRO/1000 Ethernet",
  manufacturer: "Intel",
  class: "Net",
  matches: [...MODELS].map(([device, name]) => ({
    vendor: 0x8086,
    device,
    name,
  })),

  async start(dev) {
    const regs = dev.bar(0);
    await reset(regs);
    dev.busMaster();
    const card = new Card(dev, regs);
    // (Its MSI-X would have to be told which vector is for what.)
    const irq = dev.interrupts(() => card.service(), {
      kinds: ["msi", "intx"],
    });
    const net = addNetwork(dev, {
      description: MODELS.get(dev.device) ?? "Intel PRO/1000",
      mac: macOf(regs),
      send: (frame) => card.send(frame),
      multicast: (groups) => card.multicast(groups),
    });
    card.start(net);
    return {
      status: () => `${net.name}, ${irq.description}`,
      stop: () => card.stop(),
    };
  },
});
