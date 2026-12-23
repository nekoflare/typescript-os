// A network card's driver: Intel's 82574L, which QEMU has as e1000e. Two rings
// of descriptors, one of frames to send and one of frames that came, each with
// a buffer of 2 KiB for every descriptor.
import { addNetwork, barrier, defineDriver, sleep } from "tsos:driver";
import type { Device, Dma, Network, Registers } from "tsos:driver";

// Registers, in BAR 0 (Intel's datasheet, chapter 10).
const CTRL = 0x0000;
const CTRL_ASDE = 1 << 5; // the speed the link has agreed on
const CTRL_SLU = 1 << 6; // link up
const CTRL_RST = 1 << 26;
const STATUS = 0x0008;
const STATUS_FD = 1 << 0;
const STATUS_LU = 1 << 1;
const ICR = 0x00c0; // why there's an interrupt: reading it clears it
const IMS = 0x00d0;
const IMC = 0x00d8;
const INT_LSC = 1 << 2; // the link changed
const INT_RXDMT0 = 1 << 4; // few free descriptors
const INT_RXO = 1 << 6; // none
const INT_RXT0 = 1 << 7; // frames came
const RCTL = 0x0100;
const RCTL_EN = 1 << 1;
const RCTL_MPE = 1 << 4; // every multicast frame
const RCTL_BAM = 1 << 15; // broadcasts
const RCTL_SECRC = 1 << 26; // without the FCS
const TCTL = 0x0400;
const TCTL_EN = 1 << 1;
const TCTL_PSP = 1 << 3; // short frames are padded
const TCTL_CT = 0xf << 4;
const TCTL_COLD = 0x40 << 12;
const TIPG = 0x0410;
const RDBAL = 0x2800;
const TDBAL = 0x3800;
// (From a ring's own RDBAL or TDBAL.)
const RING_HIGH = 0x04;
const RING_LENGTH = 0x08;
const RING_HEAD = 0x10;
const RING_TAIL = 0x18;
const RAL0 = 0x5400;
const RAH0 = 0x5404;

// Descriptors: 16 bytes, of which the first 8 are the buffer's address.
const LENGTH = 8;
const COMMAND = 11;
const COMMAND_EOP = 1 << 0; // a whole frame
const COMMAND_IFCS = 1 << 1; // the card adds the FCS
const COMMAND_RS = 1 << 3; // it says when it's done
const DONE = 12; // the status: bit 0, the card is done with it
const ERRORS = 13;

const COUNT = 64;
const SIZE = 2048;

/** A ring of descriptors and their buffers. */
class Ring {
  readonly descriptors: Dma;
  readonly buffers: Dma;
  /** The next one that's ours to look at. */
  next = 0;

  constructor(
    dev: Device,
    private readonly regs: Registers,
    private readonly at: number,
  ) {
    this.descriptors = dev.dma(COUNT * 16, { align: 128, addressBits: 64 });
    this.buffers = dev.dma(COUNT * SIZE, { addressBits: 64 });
    const { words } = this.descriptors;
    for (let i = 0; i < COUNT; i++) {
      const address = this.buffers.address + i * SIZE;
      words[i * 4] = address % 2 ** 32;
      words[i * 4 + 1] = Math.floor(address / 2 ** 32);
    }
  }
  /** Tells the card where it is. */
  begin(tail: number): void {
    const { regs, at } = this;
    const { address } = this.descriptors;
    regs.write32(at, address % 2 ** 32);
    regs.write32(at + RING_HIGH, Math.floor(address / 2 ** 32));
    regs.write32(at + RING_LENGTH, COUNT * 16);
    regs.write32(at + RING_HEAD, 0);
    this.tail(tail);
  }
  /** What's before it is the card's. */
  tail(i: number): void {
    barrier();
    this.regs.write32(this.at + RING_TAIL, i);
  }
  buffer(i: number, length = SIZE): Uint8Array {
    return this.buffers.bytes.subarray(i * SIZE, i * SIZE + length);
  }
}

class Card {
  private readonly rx: Ring;
  private readonly tx: Ring;
  private received = 0;
  private sent = 0;

  constructor(
    dev: Device,
    private readonly regs: Registers,
  ) {
    this.rx = new Ring(dev, regs, RDBAL);
    this.tx = new Ring(dev, regs, TDBAL);
    // (All of them are free: as if they had been sent.)
    for (let i = 0; i < COUNT; i++)
      this.tx.descriptors.bytes[i * 16 + DONE] = 1;
  }

  begin(): void {
    const { regs } = this;
    this.rx.begin(COUNT - 1);
    this.tx.begin(0);
    regs.write32(TIPG, 10 | (8 << 10) | (6 << 20));
    regs.write32(RCTL, RCTL_EN | RCTL_MPE | RCTL_BAM | RCTL_SECRC);
    regs.write32(TCTL, TCTL_EN | TCTL_PSP | TCTL_CT | TCTL_COLD);
  }
  end(): void {
    this.regs.write32(IMC, 0xffffffff);
    this.regs.write32(RCTL, 0);
    this.regs.write32(TCTL, 0);
  }

  send(frame: Uint8Array): boolean {
    const i = this.tx.next;
    const { bytes } = this.tx.descriptors;
    const d = i * 16;
    barrier();
    if (!(bytes[d + DONE] & 1) || frame.length > SIZE) return false;
    this.tx.buffer(i).set(frame);
    bytes[d + LENGTH] = frame.length & 0xff;
    bytes[d + LENGTH + 1] = frame.length >> 8;
    bytes[d + COMMAND] = COMMAND_EOP | COMMAND_IFCS | COMMAND_RS;
    bytes[d + DONE] = 0;
    this.tx.next = (i + 1) % COUNT;
    this.tx.tail(this.tx.next);
    this.sent++;
    return true;
  }

  /** Hands on what came. */
  receive(network: Network): void {
    const { bytes } = this.rx.descriptors;
    for (;;) {
      const i = this.rx.next;
      const d = i * 16;
      barrier();
      if (!(bytes[d + DONE] & 1)) return;
      const length = bytes[d + LENGTH] | (bytes[d + LENGTH + 1] << 8);
      if (bytes[d + ERRORS] === 0) {
        network.received(this.rx.buffer(i, length));
        this.received++;
      }
      bytes[d + DONE] = 0;
      this.rx.next = (i + 1) % COUNT;
      this.rx.tail(i); // it may have that one again
    }
  }

  link(network: Network): void {
    const status = this.regs.read32(STATUS);
    const mbps = [10, 100, 1000, 1000][(status >> 6) & 3];
    const fullDuplex = (status & STATUS_FD) !== 0;
    network.link(status & STATUS_LU ? { mbps, fullDuplex } : null);
  }

  get counts(): string {
    return `${this.received} frames in, ${this.sent} out`;
  }
}

defineDriver({
  name: "mydriver",
  title: "Intel 82574L Gigabit Ethernet",
  manufacturer: "Intel",
  class: "Net",
  matches: [{ vendor: 0x8086, device: 0x10d3 }],

  async start(dev) {
    const regs = dev.bar(0);
    dev.busMaster();
    regs.write32(IMC, 0xffffffff);
    regs.write32(CTRL, regs.read32(CTRL) | CTRL_RST);
    await sleep(2);
    regs.write32(IMC, 0xffffffff);
    regs.read32(ICR);
    const low = regs.read32(RAL0);
    const high = regs.read32(RAH0);
    const mac = Uint8Array.of(
      ...[low, low >> 8, low >> 16, low >> 24, high, high >> 8],
    );

    const card = new Card(dev, regs);
    const network = addNetwork(dev, {
      description: "Intel 82574L Gigabit Ethernet",
      mac,
      send: (frame) => card.send(frame),
    });
    const irq = dev.interrupts(
      () => {
        const why = regs.read32(ICR);
        if (why & INT_LSC) card.link(network);
        card.receive(network);
      },
      // (Its MSI-X wants a table of its own set up in the card.)
      { kinds: ["msi", "intx"] },
    );
    regs.write32(CTRL, regs.read32(CTRL) | CTRL_SLU | CTRL_ASDE);
    card.begin();
    regs.write32(IMS, INT_LSC | INT_RXDMT0 | INT_RXO | INT_RXT0);
    card.link(network);

    return {
      status: () => `${network.name}, ${card.counts}, ${irq.description}`,
      stop: () => card.end(),
    };
  },
});
