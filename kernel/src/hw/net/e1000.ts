// Intel's PRO/1000 Ethernet controllers ("e1000"), after the PCI/PCI-X
// Family of Gigabit Ethernet Controllers Software Developer's Manual
// (8254x) and the 82574 GbE Controller Datasheet: the 82540EM (QEMU's
// `e1000`, VirtualBox's default), the 82545EM and the 82574L (QEMU's
// `e1000e`, which q35 machines get). The 82574 is driven the way the 8254x
// are, with legacy descriptors, which it still has.
//
// The registers are in BAR 0. The card moves frames through two rings of
// 16-byte descriptors in memory, each with a head the card advances and a
// tail software does:
//
// - Receive: every descriptor points at a 2 KiB buffer. The card fills
//   them from the head on, sets each one's DD (descriptor done) bit and
//   interrupts (RXT0); software takes the frames, clears DD and gives the
//   descriptors back by moving the tail past them.
// - Transmit: software writes a descriptor (buffer, length, EOP and "add
//   the FCS") at the tail and moves the tail; the card sends it and sets
//   DD (Report Status), which says the slot is free again.
//
// Bring-up: reset (CTRL.RST), take the MAC from receive address 0 (the
// firmware or EEPROM loaded it; read from the EEPROM if not), set link up,
// clear the multicast table (the stack says what goes in it, a hash of each
// address), the rings, then receive (broadcasts taken, CRC
// stripped) and transmit on, and interrupts for link changes and received
// frames: MSI, or INTx. It knows nothing of protocols: it's a Nic
// (net/nic.ts) to whatever stack takes it.
import { print } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep } from "@/hw/wait";
import { addNic, removeNic } from "@/net/nic";
import type { Nic } from "@/net/nic";

// Registers.
const CTRL = 0x0000;
const STATUS = 0x0008;
const EERD = 0x0014;
const ICR = 0x00c0;
const ITR = 0x00c4;
const IMS = 0x00d0;
const IMC = 0x00d8;
const RCTL = 0x0100;
const TCTL = 0x0400;
const TIPG = 0x0410;
const RDBAL = 0x2800;
const RDBAH = 0x2804;
const RDLEN = 0x2808;
const RDH = 0x2810;
const RDT = 0x2818;
const RDTR = 0x2820;
const TDBAL = 0x3800;
const TDBAH = 0x3804;
const TDLEN = 0x3808;
const TDH = 0x3810;
const TDT = 0x3818;
const MPC = 0x4010; // missed packets (no descriptors), clear on read
const MTA = 0x5200; // multicast table, 128 words
const RAL0 = 0x5400;
const RAH0 = 0x5404;

const CTRL_ASDE = 1 << 5; // auto speed detection
const CTRL_SLU = 1 << 6; // set link up
const CTRL_RST = 1 << 26;
const CTRL_PHY_RST = 1 << 31;
const CTRL_LRST = 1 << 3;
const CTRL_ILOS = 1 << 7;
const CTRL_VME = 1 << 30;

const STATUS_FD = 1 << 0;
const STATUS_LU = 1 << 1;

const ICR_LSC = 1 << 2; // link status change
const ICR_RXDMT0 = 1 << 4; // receive descriptors running low
const ICR_RXO = 1 << 6; // receiver overrun
const ICR_RXT0 = 1 << 7; // receive timer: frames are in

const RCTL_EN = 1 << 1;
const RCTL_BAM = 1 << 15; // broadcasts
const RCTL_SECRC = 1 << 26; // strip the CRC
// BSIZE 00 (with BSEX 0): 2048-byte buffers; RDMTS 00: RXDMT0 at half the ring.

const TCTL_EN = 1 << 1;
const TCTL_PSP = 1 << 3; // pad short packets
const TCTL_CT = 0x0f << 4; // collision threshold
const TCTL_COLD = 0x40 << 12; // collision distance, full duplex
const TCTL_RTLC = 1 << 24;
// 8254x copper: IPGT 10, IPGR1 8, IPGR2 6 (the manual's values).
const TIPG_COPPER = 10 | (8 << 10) | (6 << 20);

const RAH_AV = 1 << 31;
// Interrupt throttling, in 256 ns: at most 20000 a second, as Linux's e1000 starts.
const ITR_20K = Math.round(1e9 / (20000 * 256));

// Descriptor bits.
const DESC_DD = 1 << 0;
const RX_EOP = 1 << 1;
const TX_EOP = 1 << 0;
const TX_IFCS = 1 << 1;
const TX_RS = 1 << 3;

const RX_DESCS = 128;
const TX_DESCS = 64;
const BUFFER = 2048;
const TWO_32 = 4294967296;

type Model = {
  name: string;
  /** EERD's: where the address goes and the done bit (8254x: 8, bit 4; 82574: 2, bit 1). */ eerdShift: number;
  eerdDone: number;
};

const MODELS: Record<number, Model> = {
  0x100e: {
    name: "Intel 82540EM Gigabit Ethernet",
    eerdShift: 8,
    eerdDone: 1 << 4,
  },
  0x100f: {
    name: "Intel 82545EM Gigabit Ethernet",
    eerdShift: 8,
    eerdDone: 1 << 4,
  },
  0x10d3: {
    name: "Intel 82574L Gigabit Ethernet",
    eerdShift: 2,
    eerdDone: 1 << 1,
  },
};

class E1000 {
  private readonly regs: Phys;
  private readonly model: Model;
  private rx: DmaBuffer | null = null;
  private rxBuffers: DmaBuffer | null = null;
  private tx: DmaBuffer | null = null;
  private txBuffers: DmaBuffer | null = null;
  private rxNext = 0;
  /** In the middle of a frame that came in pieces; and going on with what's received later. */
  private split = false;
  private going = false;
  private txTail = 0;
  private vectors: PciVectors | null = null;
  private stopped = false;
  nic: Nic | null = null;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    dev.pciEnable(false); // its BARs decode (bus mastering waits for the reset)
    this.regs = dev.memBar(0);
    this.model = MODELS[dev.pci!.deviceId];
  }

  private r(off: number): number {
    return this.regs.u32(off) >>> 0;
  }
  private w(off: number, v: number): void {
    this.regs.w32(off, v >>> 0);
  }

  async start(): Promise<void> {
    this.dev.pciEnable(true);
    this.w(IMC, 0xffffffff);
    this.w(CTRL, this.r(CTRL) | CTRL_RST);
    await sleep(1);
    for (let i = 0; this.r(CTRL) & CTRL_RST; i++) {
      if (i === 100) throw new Error("it didn't come out of reset");
      await sleep(1);
    }
    this.w(IMC, 0xffffffff);
    this.r(ICR);

    const mac = this.mac();
    this.w(
      CTRL,
      (this.r(CTRL) | CTRL_SLU | CTRL_ASDE) &
        ~(CTRL_LRST | CTRL_PHY_RST | CTRL_ILOS | CTRL_VME),
    );
    for (let i = 0; i < 128; i++) this.w(MTA + i * 4, 0);

    // Receive: every descriptor gets its buffer; all but one are the card's.
    const rx = (this.rx = dmaPages(RX_DESCS * 16));
    const rxBufs = (this.rxBuffers = dmaPages(RX_DESCS * BUFFER));
    for (let i = 0; i < RX_DESCS; i++) rx.w64(i * 16, rxBufs.phys + i * BUFFER);
    this.w(RDBAL, rx.phys % TWO_32);
    this.w(RDBAH, Math.floor(rx.phys / TWO_32));
    this.w(RDLEN, RX_DESCS * 16);
    this.w(RDH, 0);
    this.w(RDT, RX_DESCS - 1);
    this.w(RDTR, 0);
    this.rxNext = 0;
    dmaBarrier();
    this.w(RCTL, RCTL_EN | RCTL_BAM | RCTL_SECRC);

    // Transmit: every slot starts done (free).
    const tx = (this.tx = dmaPages(TX_DESCS * 16));
    const txBufs = (this.txBuffers = dmaPages(TX_DESCS * BUFFER));
    for (let i = 0; i < TX_DESCS; i++) {
      tx.w64(i * 16, txBufs.phys + i * BUFFER);
      tx.u8[i * 16 + 12] = DESC_DD;
    }
    this.w(TDBAL, tx.phys % TWO_32);
    this.w(TDBAH, Math.floor(tx.phys / TWO_32));
    this.w(TDLEN, TX_DESCS * 16);
    this.w(TDH, 0);
    this.w(TDT, 0);
    this.txTail = 0;
    this.w(TIPG, TIPG_COPPER);
    dmaBarrier();
    this.w(TCTL, TCTL_EN | TCTL_PSP | TCTL_CT | TCTL_COLD | TCTL_RTLC);

    // MSI-X on the 82574 needs its IVAR routing: MSI or INTx is enough here.
    this.vectors = pciVectors(this.dev, "e1000", () => this.service(), {
      kinds: ["msi", "intx"],
    });
    if (this.stopped) return;
    this.nic = addNic(this.dev, {
      mac,
      transmit: (frame) => this.transmit(frame),
      multicast: (groups) => this.multicast(groups),
      describe: () => this.model.name,
    });
    this.w(ITR, ITR_20K);
    this.w(IMS, ICR_LSC | ICR_RXT0 | ICR_RXDMT0 | ICR_RXO);
    this.updateLink();
  }

  /** Receive address 0, or the EEPROM's words 0-2 when it isn't valid. */
  private mac(): Uint8Array {
    const lo = this.r(RAL0),
      hi = this.r(RAH0);
    const mac = new Uint8Array(6);
    if (hi & RAH_AV && (lo | (hi & 0xffff)) !== 0) {
      for (let i = 0; i < 4; i++) mac[i] = (lo >>> (8 * i)) & 0xff;
      mac[4] = hi & 0xff;
      mac[5] = (hi >>> 8) & 0xff;
      return mac;
    }
    for (let word = 0; word < 3; word++) {
      const v = this.eeprom(word);
      mac[word * 2] = v & 0xff;
      mac[word * 2 + 1] = v >>> 8;
    }
    // The card filters on receive address 0: give it the address.
    this.w(RAL0, mac[0] | (mac[1] << 8) | (mac[2] << 16) | (mac[3] << 24));
    this.w(RAH0, mac[4] | (mac[5] << 8) | RAH_AV);
    return mac;
  }

  private eeprom(word: number): number {
    const m = this.model;
    this.w(EERD, 1 | (word << m.eerdShift));
    for (let i = 0; i < 100000; i++) {
      const v = this.r(EERD);
      if (v & m.eerdDone) return v >>> 16;
    }
    throw new Error(`EEPROM word ${word} never read`);
  }

  private updateLink(): void {
    const s = this.r(STATUS);
    const speed = [10, 100, 1000, 1000][(s >>> 6) & 3];
    this.nic?.setLink(
      (s & STATUS_LU) !== 0,
      `${speed} Mb/s ${s & STATUS_FD ? "full" : "half"} duplex`,
    );
  }

  /** The interrupt: reading ICR says why (and clears it, deasserting INTx). */
  private service(): void {
    const cause = this.r(ICR);
    if (this.stopped || cause === 0) return;
    if (cause & ICR_LSC) this.updateLink();
    if (cause & (ICR_RXT0 | ICR_RXDMT0 | ICR_RXO)) this.receive();
    if (cause & ICR_RXO) this.nic?.droppedByCard(this.r(MPC));
  }

  /** Takes the frames the card has finished, and gives the descriptors back: a ring's worth, then whatever else is to be done gets its turn. */
  private receive(): void {
    if (this.stopped) return;
    const rx = this.rx!,
      bufs = this.rxBuffers!;
    let last = -1;
    for (let n = 0; ; n++) {
      if (n === RX_DESCS) {
        if (!this.going) {
          this.going = true;
          void sleep(0).then(() => {
            this.going = false;
            this.receive();
          });
        }
        break;
      }
      dmaBarrier();
      const d = this.rxNext * 16;
      const status = rx.u8[d + 12];
      if ((status & DESC_DD) === 0) break;
      const length = rx.u8[d + 8] | (rx.u8[d + 9] << 8);
      const errors = rx.u8[d + 13];
      // Frames bigger than a buffer (no long packets here) come split: dropped, all of the pieces.
      const whole = (status & RX_EOP) !== 0 && !this.split;
      this.split = (status & RX_EOP) === 0;
      if (whole && errors === 0 && length <= BUFFER && this.nic !== null) {
        const off = this.rxNext * BUFFER;
        this.nic.received(bufs.u8.slice(off, off + length));
      } else if (this.nic !== null) this.nic.droppedByCard(1);
      rx.u8[d + 12] = 0;
      last = this.rxNext;
      this.rxNext = (this.rxNext + 1) % RX_DESCS;
    }
    if (last >= 0) {
      dmaBarrier();
      this.w(RDT, last);
    }
  }

  private transmit(frame: Uint8Array): boolean {
    if (this.stopped || frame.length > BUFFER) return false;
    const tx = this.tx!;
    const i = this.txTail;
    const d = i * 16;
    dmaBarrier();
    // The slot is free once the card has sent what was in it.
    if ((tx.u8[d + 12] & DESC_DD) === 0) return false;
    this.txBuffers!.u8.set(frame, i * BUFFER);
    tx.u8[d + 8] = frame.length & 0xff;
    tx.u8[d + 9] = frame.length >>> 8;
    tx.u8[d + 10] = 0;
    tx.u8[d + 11] = TX_EOP | TX_IFCS | TX_RS;
    tx.u8[d + 12] = 0;
    this.txTail = (i + 1) % TX_DESCS;
    dmaBarrier();
    this.w(TDT, this.txTail);
    return true;
  }

  /** The table has a bit for each value of an address's bits 36 to 47 (RCTL.MO 0). */
  private multicast(groups: Uint8Array[]): void {
    if (this.stopped) return;
    const table = new Uint32Array(128);
    for (const mac of groups) {
      const hash = (mac[4] >>> 4) | (mac[5] << 4);
      table[hash >>> 5] |= 1 << (hash & 31);
    }
    table.forEach((v, i) => this.w(MTA + i * 4, v));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.nic !== null) removeNic(this.nic);
    this.nic = null;
    this.w(IMC, 0xffffffff);
    this.w(RCTL, 0);
    this.w(TCTL, 0);
  }

  status(): string {
    if (this.problem !== null) return this.problem;
    const nic = this.nic;
    if (nic === null) return this.stopped ? "stopped" : "starting";
    const irq =
      this.vectors !== null
        ? `, ${describeVectors(this.dev, this.vectors)}`
        : "";
    return `${nic.name}, link ${nic.link ? nic.speed : "down"}${irq}`;
  }
}

export const e1000Driver: Driver = {
  name: "e1000",
  matches: Object.entries(MODELS).map(([id, model]) => ({
    pci: { vendor: 0x8086, device: Number(id) },
    name: model.name,
  })),
  about: {
    title: "Intel PRO/1000 Ethernet",
    manufacturer: "Intel",
    class: "Net",
  },
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const e = new E1000(dev);
    const ready = e.start().catch((err: unknown) => {
      e.problem = `e1000: ${err instanceof Error ? err.message : String(err)}`;
      print(`e1000 ${dev.name}: ${e.problem}`);
      e.stop();
    });
    return { status: () => e.status(), remove: () => e.stop(), ready };
  },
};
