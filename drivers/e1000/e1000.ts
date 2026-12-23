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
// Bring-up: stop what the firmware left running, reset (CTRL.RST), wait
// for the card to have loaded its EEPROM again, and take the MAC from receive
// address 0 (the EEPROM's; read from it if that isn't valid). Then an
// interrupt and the Nic, and last run(): the filters (the stack says which
// multicast addresses, a hash of each), the rings, receive (broadcasts
// taken, CRC stripped), transmit, and interrupts for link changes and
// received frames. A card that stops sending, or loses its link with frames
// queued, is reset and set up again (restart). It knows nothing of
// protocols: it's a Nic (net/nic.ts) to whatever stack takes it.
import { print } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { CAP_PCIE, findCapability } from "@/hw/pci/pci";
import { sleep } from "@/hw/wait";
import { addNic, removeNic } from "@/net/nic";
import type { Nic } from "@/net/nic";

// Registers.
const CTRL = 0x0000;
const STATUS = 0x0008;
const EECD = 0x0010;
const EERD = 0x0014;
const CTRL_EXT = 0x0018;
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
const TXDCTL = 0x3828;
const TARC0 = 0x3840;
const MPC = 0x4010; // missed packets (no descriptors), clear on read
const MTA = 0x5200; // multicast table, 128 words
const RAL0 = 0x5400;
const RAH0 = 0x5404;
const MANC = 0x5820; // management (8254x)
const GCR = 0x5b00; // PCIe control (82574)
const GCR2 = 0x5b64;

const CTRL_MASTER_DISABLE = 1 << 2; // PCIe: no new requests
const CTRL_ASDE = 1 << 5; // the MAC finds out the speed itself, not from its PHY
const CTRL_SLU = 1 << 6; // set link up
const CTRL_FRCSPD = 1 << 11; // speed and duplex forced
const CTRL_FRCDPX = 1 << 12;
const CTRL_RST = 1 << 26;
const CTRL_BIT29 = 1 << 29; // reserved: the 82574's has to be 0
const CTRL_PHY_RST = 1 << 31;
const CTRL_LRST = 1 << 3;
const CTRL_ILOS = 1 << 7;
const CTRL_VME = 1 << 30;

const STATUS_FD = 1 << 0;
const STATUS_LU = 1 << 1;
const STATUS_PCIX = 1 << 13; // (8254x) on a PCI-X bus
const STATUS_MASTER = 1 << 19; // PCIe: requests may be outstanding

const EECD_AUTO_RD = 1 << 9; // the EEPROM has been loaded
const EECD_FLASH = 3 << 15; // both: it's flash
const CTRL_EXT_EE_RST = 1 << 13; // load it again
const MANC_ARP_EN = 1 << 13; // the card answers ARP requests itself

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
/** How long (ms) the oldest frame may take to go out before the card is taken to be stuck. */
const TX_TIMEOUT = 2000;

type Model = {
  name: string;
  /** EERD's: where the address goes and the done bit (8254x: 8, bit 4; 82574: 2, bit 1). */ eerdShift: number;
  eerdDone: number;
  /** The 82574 is a PCIe device; the 8254x are PCI and PCI-X ones. */
  pcie: boolean;
};

const MODELS: Record<number, Model> = {
  0x100e: {
    name: "Intel 82540EM Gigabit Ethernet",
    eerdShift: 8,
    eerdDone: 1 << 4,
    pcie: false,
  },
  0x100f: {
    name: "Intel 82545EM Gigabit Ethernet",
    eerdShift: 8,
    eerdDone: 1 << 4,
    pcie: false,
  },
  0x10d3: {
    name: "Intel 82574L Gigabit Ethernet",
    eerdShift: 2,
    eerdDone: 1 << 1,
    pcie: true,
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
  /** Frames given to the card since run(), and how many of them it has sent (as far as unsent() has looked): the next slot is queued's. */
  private queued = 0;
  private sent = 0;
  /** watch(): it's looking, and none has been sent since it last did. */
  private watching = false;
  private stuck = false;
  private mac: Uint8Array = new Uint8Array(6);
  private groups: Uint8Array[] = [];
  private vectors: PciVectors | null = null;
  /** The card is set up and going: not before run(), nor during a restart, nor once it failed or was let go. */
  private running = false;
  private stopped = false;
  nic: Nic | null = null;
  problem: string | null = null;

  constructor(private readonly dev: Device) {
    dev.pciEnable(false); // its BARs decode (bus mastering, if the firmware didn't leave it on, waits for the reset)
    this.regs = dev.memBar(0);
    this.model = MODELS[dev.pci!.deviceId];
  }

  private r(off: number): number {
    return this.regs.u32(off) >>> 0;
  }
  private w(off: number, v: number): void {
    this.regs.w32(off, v >>> 0);
  }

  /** Sets the card up. The device may be taken away at each wait, agent 0's answers included. */
  async start(): Promise<void> {
    const m = this.model;
    await this.reset();
    if (this.stopped) return;
    this.dev.pciEnable(true);
    // The 82574 hangs on a link that goes to sleep (ASPM's L0s and L1):
    // turned off at this end, without which there's no L1.
    const pcie = m.pcie ? findCapability(this.dev.pci!, CAP_PCIE) : null;
    if (pcie !== null) {
      const cfg = this.dev.pci!.config;
      const linkControl = pcie.offset + 0x10;
      cfg.w16(linkControl, cfg.u16(linkControl) & ~3);
    }
    this.mac = this.readMac();
    // Some 8254x on a PCI bus (not PCI-X) hang sending from above 4 GiB.
    const low = !m.pcie && (this.r(STATUS) & STATUS_PCIX) === 0;
    this.rx = dmaPages(RX_DESCS * 16, low);
    this.rxBuffers = dmaPages(RX_DESCS * BUFFER, low);
    this.tx = dmaPages(TX_DESCS * 16, low);
    this.txBuffers = dmaPages(TX_DESCS * BUFFER, low);

    // The 8254x's MSI may corrupt the card's other writes (an erratum), so
    // only where INTx can't be had (another agent's device has the line).
    // MSI-X on the 82574 needs its IVAR routing: MSI or INTx is enough here.
    this.vectors = pciVectors(this.dev, "e1000", () => this.service(), {
      kinds: m.pcie ? ["msi", "intx"] : ["intx", "msi"],
    });
    if (this.stopped) {
      for (const l of this.dev.lines.splice(0)) l.free();
      return;
    }
    const nic = addNic(this.dev, {
      mac: this.mac,
      transmit: (frame) => this.transmit(frame),
      multicast: (groups) => {
        this.groups = groups;
        if (this.running) this.filter();
      },
      describe: () => m.name,
    });
    if (this.stopped) return removeNic(nic);
    this.nic = nic;
    this.run();
  }

  /** Resets the card, whatever it was doing, and waits until it can be set up: nothing's on then. Returns early if it's let go meanwhile. */
  private async reset(): Promise<void> {
    const { pcie } = this.model;
    // What it's doing on the bus ends first.
    this.w(IMC, 0xffffffff);
    this.w(RCTL, 0);
    this.w(TCTL, TCTL_PSP);
    if (pcie) this.w(CTRL, this.r(CTRL) | CTRL_MASTER_DISABLE);
    this.r(STATUS);
    await sleep(10);
    for (let i = 0; pcie && i < 100 && !this.stopped; i++) {
      if ((this.r(STATUS) & STATUS_MASTER) === 0) break;
      await sleep(1);
    }
    if (this.stopped) return;

    // The 8254x may not finish the memory write that resets them: by their
    // I/O ports (an address, then the data), where there are such.
    const ports = __JSOS_ARCH__ === "x86_64" && !pcie ? this.dev.io(0) : null;
    const ctrl = this.r(CTRL) | CTRL_RST;
    const flash = pcie && (this.r(EECD) & EECD_FLASH) === EECD_FLASH;
    if (ports !== null) {
      ports.out32(0, CTRL);
      ports.out32(4, ctrl);
    } else this.w(CTRL, ctrl);
    await sleep(1);
    if (this.stopped) return;
    if (flash) this.w(CTRL_EXT, this.r(CTRL_EXT) | CTRL_EXT_EE_RST);
    // It loads its EEPROM (its address, CTRL's defaults), which only the
    // 82574 says the end of; that sets its PHY up after it.
    await sleep(5);
    for (let i = 0; !this.stopped; i++) {
      const busy =
        (this.r(CTRL) & CTRL_RST) !== 0 ||
        (pcie && (this.r(EECD) & EECD_AUTO_RD) === 0);
      if (!busy) break;
      if (i === 100) throw new Error("it didn't come out of reset");
      await sleep(1);
    }
    if (pcie) await sleep(25);
    if (this.stopped) return;
    this.w(IMC, 0xffffffff);
    this.r(ICR);

    if (pcie) {
      // What its errata ask for (as Linux's e1000e has them): without
      // GCR's and GCR2's, PCIe completions go wrong and it stops sending.
      this.w(GCR, this.r(GCR) | (1 << 22) | (1 << 27));
      this.w(GCR2, this.r(GCR2) | 1);
      this.w(TXDCTL, this.r(TXDCTL) | (1 << 22));
      this.w(TARC0, (this.r(TARC0) & ~(0xf << 27)) | (1 << 26));
      this.w(CTRL_EXT, (this.r(CTRL_EXT) & ~(1 << 23)) | (1 << 22));
    } else this.w(MANC, this.r(MANC) & ~MANC_ARP_EN);
    // The link up, at the speed and duplex the PHY says.
    this.w(
      CTRL,
      (this.r(CTRL) | CTRL_SLU) &
        ~(CTRL_ASDE | CTRL_FRCSPD | CTRL_FRCDPX) &
        ~(CTRL_LRST | CTRL_PHY_RST | CTRL_ILOS | CTRL_VME) &
        ~(CTRL_MASTER_DISABLE | CTRL_BIT29),
    );
  }

  /** Sets a card that was reset going: its filters, both rings from their start, and its interrupts. */
  private run(): void {
    const { mac } = this;
    this.w(RAL0, mac[0] | (mac[1] << 8) | (mac[2] << 16) | (mac[3] << 24));
    this.w(RAH0, mac[4] | (mac[5] << 8) | RAH_AV);
    this.filter();

    // Receive: every descriptor gets its buffer; all but one are the card's.
    const rx = this.rx!,
      rxBufs = this.rxBuffers!;
    for (let i = 0; i < RX_DESCS; i++) {
      rx.w64(i * 16, rxBufs.phys + i * BUFFER);
      rx.w64(i * 16 + 8, 0);
    }
    this.w(RDBAL, rx.phys % TWO_32);
    this.w(RDBAH, Math.floor(rx.phys / TWO_32));
    this.w(RDLEN, RX_DESCS * 16);
    this.w(RDH, 0);
    this.w(RDT, RX_DESCS - 1);
    this.w(RDTR, 0);
    this.rxNext = 0;
    this.split = false;
    dmaBarrier();
    this.w(RCTL, RCTL_EN | RCTL_BAM | RCTL_SECRC);

    // Transmit: every slot is free.
    const tx = this.tx!,
      txBufs = this.txBuffers!;
    for (let i = 0; i < TX_DESCS; i++) {
      tx.w64(i * 16, txBufs.phys + i * BUFFER);
      tx.w64(i * 16 + 8, 0);
    }
    this.w(TDBAL, tx.phys % TWO_32);
    this.w(TDBAH, Math.floor(tx.phys / TWO_32));
    this.w(TDLEN, TX_DESCS * 16);
    this.w(TDH, 0);
    this.w(TDT, 0);
    this.queued = this.sent = 0;
    this.stuck = false;
    this.w(TIPG, TIPG_COPPER);
    dmaBarrier();
    this.w(TCTL, TCTL_EN | TCTL_PSP | TCTL_CT | TCTL_COLD | TCTL_RTLC);

    this.running = true;
    this.w(ITR, ITR_20K);
    this.w(IMS, ICR_LSC | ICR_RXT0 | ICR_RXDMT0 | ICR_RXO);
    this.updateLink();
  }

  /** Resets the card and sets it going again: what was queued is lost. */
  private async restart(): Promise<void> {
    this.running = false;
    try {
      await this.reset();
      if (!this.stopped) this.run();
    } catch (e) {
      this.fail(e);
    }
  }

  /** The card is of no more use: says why, and that the link is down. */
  fail(why: unknown): void {
    if (this.stopped) return;
    this.running = false;
    this.problem = `e1000: ${why instanceof Error ? why.message : String(why)}`;
    print(`e1000 ${this.dev.name}: ${this.problem}`);
    this.nic?.setLink(false);
  }

  /** Receive address 0, or the EEPROM's words 0-2 when it isn't valid. */
  private readMac(): Uint8Array {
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
    const up = (s & STATUS_LU) !== 0;
    this.nic?.setLink(
      up,
      `${speed} Mb/s ${s & STATUS_FD ? "full" : "half"} duplex`,
    );
    // The card stops sending without a link: what it still has isn't for
    // whatever network it's connected to next.
    if (!up && this.unsent() > 0) void this.restart();
  }

  /** The interrupt: reading ICR says why (and clears it, deasserting INTx). */
  private service(): void {
    const cause = this.r(ICR);
    if (!this.running || cause === 0) return;
    // (What reads give when no device answers.)
    if (cause === 0xffffffff) return this.fail("the card is gone");
    if (cause & ICR_LSC) this.updateLink();
    if (cause & (ICR_RXT0 | ICR_RXDMT0 | ICR_RXO)) this.receive();
    if (cause & ICR_RXO) this.nic?.droppedByCard(this.r(MPC));
  }

  /** Takes the frames the card has finished, and gives the descriptors back: a ring's worth, then whatever else is to be done gets its turn. */
  private receive(): void {
    if (!this.running) return;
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
      dmaBarrier(); // the rest was written before DD: it's read after it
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

  /** How many frames the card still has to send. */
  private unsent(): number {
    dmaBarrier();
    while (
      this.sent < this.queued &&
      this.tx!.u8[(this.sent % TX_DESCS) * 16 + 12] & DESC_DD
    ) {
      this.sent++;
      this.stuck = false;
    }
    return this.queued - this.sent;
  }

  private transmit(frame: Uint8Array): boolean {
    if (!this.running || frame.length > BUFFER) return false;
    // A slot stays free: with all of them taken the tail would be the head
    // again, which to the card is an empty ring.
    if (this.unsent() >= TX_DESCS - 1) return false;
    const tx = this.tx!;
    const i = this.queued % TX_DESCS;
    const d = i * 16;
    this.txBuffers!.u8.set(frame, i * BUFFER);
    tx.u8[d + 8] = frame.length & 0xff;
    tx.u8[d + 9] = frame.length >>> 8;
    tx.u8[d + 10] = 0;
    tx.u8[d + 11] = TX_EOP | TX_IFCS | TX_RS;
    tx.u8[d + 12] = 0;
    this.queued++;
    dmaBarrier();
    this.w(TDT, this.queued % TX_DESCS);
    if (!this.watching) void this.watch();
    return true;
  }

  /** While there are frames to send, looks now and then whether they go out: a card that's stuck is reset. */
  private async watch(): Promise<void> {
    this.watching = true;
    while (this.running && this.unsent() > 0) {
      this.stuck = true;
      await sleep(TX_TIMEOUT);
      if (!this.running || this.unsent() === 0 || !this.stuck) continue;
      print(`e1000 ${this.dev.name}: it stopped sending: resetting it`);
      await this.restart();
    }
    this.watching = false;
  }

  /** The multicast table has a bit for each value of an address's bits 36 to 47 (RCTL.MO 0). */
  private filter(): void {
    const table = new Uint32Array(128);
    for (const mac of this.groups) {
      const hash = (mac[4] >>> 4) | (mac[5] << 4);
      table[hash >>> 5] |= 1 << (hash & 31);
    }
    table.forEach((v, i) => this.w(MTA + i * 4, v));
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.running = false;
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
    if (!this.running) return `${nic.name}, being reset`;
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
      e.fail(err);
      e.stop();
    });
    return { status: () => e.status(), remove: () => e.stop(), ready };
  },
};
