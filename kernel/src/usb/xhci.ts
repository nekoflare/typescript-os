// The xHCI USB host controller (PCI class 0c/03/30), after the xHCI 1.2
// specification. Its registers are in BAR 0: capability registers (what it
// has), then operational ones (run, reset, the command ring, the device
// context array, ports), runtime ones (interrupters, each with an event
// ring) and doorbells. It talks to software through rings of 16-byte TRBs
// in memory: software produces commands on the command ring and rings
// doorbell 0; the controller produces events (a command's completion, a
// port's change) on the event ring and interrupts.
//
// Bring-up: take it from the BIOS (USB Legacy Support), stop and reset it,
// give it the device context base address array (slot 0: the scratchpad
// buffers it asked for), a command ring, an event ring with its segment
// table on interrupter 0, and an interrupt (MSI-X, MSI or INTx, msi.ts);
// run it; a No-Op command is the self-test. It all happens in async code
// (waiting on registers with hw/wait.ts's sleep, on commands through
// their completion events), so the boot waits on `ready`.
//
// Not yet (the USB core will need them): device slots, contexts and
// transfer rings; ports' changes are only acknowledged.
import { print } from "jsos:intrinsics";
import { registerDriver } from "../hw/device";
import type { Device, Driver, DriverInstance } from "../hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "../hw/dma";
import type { DmaBuffer } from "../hw/dma";
import { Phys, hex } from "../hw/io";
import { interruptsRunning } from "../hw/irq";
import { describeVectors, pciVectors } from "../hw/msi";
import type { PciVectors } from "../hw/msi";
import { sleep } from "../hw/wait";

// ---------------------------------------------------------------- registers

// Capability registers, from BAR 0.
const CAPLENGTH = 0x00; // HCIVERSION in its upper half
const HCSPARAMS1 = 0x04;
const HCSPARAMS2 = 0x08;
const HCCPARAMS1 = 0x10;
const DBOFF = 0x14;
const RTSOFF = 0x18;

// Operational registers, from CAPLENGTH.
const USBCMD = 0x00;
const USBSTS = 0x04;
const PAGESIZE = 0x08;
const CRCR = 0x18;
const DCBAAP = 0x30;
const CONFIG = 0x38;
const PORTSC = 0x400; // + 0x10 per port, from port 1

const CMD_RUN = 1 << 0;
const CMD_RESET = 1 << 1;
const CMD_INTE = 1 << 2;
const CMD_HSEE = 1 << 3;

const STS_HALTED = 1 << 0;
const STS_HSE = 1 << 2; // host system error
const STS_EINT = 1 << 3;
const STS_PCD = 1 << 4; // port change detect
const STS_CNR = 1 << 11; // controller not ready
const STS_HCE = 1 << 12; // host controller error

// Interrupter 0, from RTSOFF.
const IMAN = 0x20;
const IMOD = 0x24;
const ERSTSZ = 0x28;
const ERSTBA = 0x30;
const ERDP = 0x38;
const IMAN_IP = 1 << 0;
const IMAN_IE = 1 << 1;
const ERDP_EHB = 1 << 3;

// PORTSC: what's read-only or kept as written (written back as read, so
// a write changes nothing else), and the change bits, written 1 to clear.
// PED is written 1 to disable the port, so it's in neither.
const PORT_CCS = 1 << 0;
const PORT_PED = 1 << 1;
const PORT_PP = 1 << 9;
const PORT_KEEP = 0x0e00ffe9; // CCS, OCA, PLS, PP, speed, PIC, WCE/WDE/WOE (and CAS, DR below)
const PORT_RO_HIGH = (1 << 24) | (1 << 30); // CAS, DR
const PORT_CHANGES = 0x00fe0000; // CSC, PEC, WRC, OCC, PRC, PLC, CEC

// Extended capabilities.
const XCAP_LEGACY = 1;
const XCAP_PROTOCOL = 2;
const LEGACY_BIOS_OWNED = 1 << 16;
const LEGACY_OS_OWNED = 1 << 24;

// TRBs: four words, the last with the cycle bit, the type and flags.
export const TRB_NORMAL = 1;
export const TRB_SETUP = 2;
export const TRB_DATA = 3;
export const TRB_STATUS = 4;
export const TRB_LINK = 6;
export const TRB_ENABLE_SLOT = 9;
export const TRB_NOOP_COMMAND = 23;
export const TRB_TRANSFER_EVENT = 32;
export const TRB_COMMAND_COMPLETION = 33;
export const TRB_PORT_STATUS_CHANGE = 34;
export const TRB_HOST_CONTROLLER = 37;
const TRB_CYCLE = 1 << 0;
const TRB_TOGGLE_CYCLE = 1 << 1;
export const TRB_IOC = 1 << 5;

const COMPLETION: Record<number, string> = {
  1: "success",
  2: "data buffer error",
  3: "babble detected",
  4: "USB transaction error",
  5: "TRB error",
  6: "stall",
  7: "resource error",
  8: "bandwidth error",
  9: "no slots available",
  11: "slot not enabled",
  12: "endpoint not enabled",
  13: "short packet",
  14: "ring underrun",
  15: "ring overrun",
  17: "parameter error",
  19: "context state error",
  21: "event ring full",
  24: "command ring stopped",
  25: "command aborted",
  26: "stopped",
  27: "stopped, length invalid",
};
export const COMPLETION_SUCCESS = 1;

/** A completion code's name. */
export function completionName(code: number): string {
  return COMPLETION[code] ?? `completion code ${code}`;
}

const SPEEDS: Record<number, string> = { 1: "full speed", 2: "low speed", 3: "high speed", 4: "SuperSpeed", 5: "SuperSpeedPlus" };

/** An event TRB, as read off the event ring. */
export type XhciEvent = { type: number; p0: number; p1: number; status: number; control: number };

const TWO_32 = 4294967296;
const RING_TRBS = 256; // a page: rings never cross one

/** How long to wait for the controller's reset and state changes (ms). */
const TIMEOUT = 1000;

// ---------------------------------------------------------------- rings

/**
 * A ring software produces TRBs on (commands, transfers): one segment, its
 * last TRB a link back to the start that toggles the cycle bit. A TRB
 * becomes the controller's when its cycle bit matches the ring's.
 */
export class ProducerRing {
  readonly mem: DmaBuffer;
  private enqueue = 0;
  private cycle = 1;

  constructor(below4G: boolean) {
    this.mem = dmaChunk(RING_TRBS * 16, 64, below4G);
    const link = (RING_TRBS - 1) * 16;
    this.mem.w64(link, this.mem.phys);
    this.mem.w32(link + 12, (TRB_LINK << 10) | TRB_TOGGLE_CYCLE); // cycle 0: not the controller's yet
  }

  get phys(): number {
    return this.mem.phys;
  }

  /** Puts a TRB on the ring (the cycle bit is the ring's); its physical address. */
  push(p0: number, p1: number, status: number, control: number): number {
    const off = this.enqueue * 16;
    this.mem.w32(off, p0);
    this.mem.w32(off + 4, p1);
    this.mem.w32(off + 8, status);
    dmaBarrier(); // the rest before the cycle bit hands it over
    this.mem.w32(off + 12, (control & ~TRB_CYCLE) | this.cycle);
    if (++this.enqueue === RING_TRBS - 1) {
      // The link TRB: hand it over too, and go round with the other cycle.
      const link = this.enqueue * 16;
      dmaBarrier();
      this.mem.w32(link + 12, (this.mem.r32(link + 12) & ~TRB_CYCLE) | this.cycle);
      this.enqueue = 0;
      this.cycle ^= 1;
    }
    return this.mem.phys + off;
  }
}

// ---------------------------------------------------------------- the controller

type Protocol = { major: number; minor: number; first: number; count: number };

export class Xhci {
  readonly cap: Phys;
  readonly op: Phys;
  readonly rt: Phys;
  readonly db: Phys;
  readonly version: number;
  readonly maxSlots: number;
  readonly maxPorts: number;
  /** Device contexts are 64 bytes a part instead of 32 (HCCPARAMS1.CSZ). */
  readonly bigContexts: boolean;
  /** It takes 64-bit addresses (HCCPARAMS1.AC64): else DMA memory must be below 4 GiB. */
  readonly ac64: boolean;
  readonly protocols: Protocol[] = [];
  private irq: PciVectors | null = null;
  private dcbaa: DmaBuffer | null = null;
  private commands: ProducerRing | null = null;
  private events: DmaBuffer | null = null;
  private dequeue = 0;
  private eventCycle = 1;
  /** Commands waiting for their completion event, by their TRB's address. */
  private readonly pending = new Map<number, (e: XhciEvent) => void>();
  private state = "starting";
  /** How many events it has had (the Devices app). */
  eventCount = 0;

  constructor(readonly dev: Device) {
    this.cap = dev.memBar(0);
    // CAPLENGTH and HCIVERSION are read together: some controllers (QEMU's) only answer dword reads.
    const first = this.cap.u32(CAPLENGTH);
    const capLength = first & 0xff;
    this.op = new Phys(this.cap.base + capLength, this.cap.length - capLength, true);
    this.rt = new Phys(this.cap.base + (this.cap.u32(RTSOFF) & ~0x1f), 0x40, true);
    this.db = new Phys(this.cap.base + (this.cap.u32(DBOFF) & ~3), 4 * 256, true);
    this.version = first >>> 16;
    const p1 = this.cap.u32(HCSPARAMS1);
    this.maxSlots = p1 & 0xff;
    this.maxPorts = p1 >>> 24;
    const c1 = this.cap.u32(HCCPARAMS1);
    this.ac64 = (c1 & 1) !== 0;
    this.bigContexts = (c1 & 4) !== 0;
  }

  /** The extended capabilities: [id, offset from BAR 0]. */
  private extendedCapabilities(): [number, number][] {
    const out: [number, number][] = [];
    let off = (this.cap.u32(HCCPARAMS1) >>> 16) * 4;
    for (let guard = 0; off !== 0 && off < this.cap.length && guard < 64; guard++) {
      const v = this.cap.u32(off);
      out.push([v & 0xff, off]);
      const next = (v >>> 8) & 0xff;
      off = next === 0 ? 0 : off + next * 4;
    }
    return out;
  }

  /** Waits until (register & mask) === value, polling every millisecond; throws after TIMEOUT. */
  private async until(regs: Phys, reg: number, mask: number, value: number, what: string): Promise<void> {
    for (let waited = 0; ; waited++) {
      if ((regs.u32(reg) & mask) === value) return;
      if (waited >= TIMEOUT) throw new Error(`timed out waiting for ${what}`);
      await sleep(1);
    }
  }

  /** Takes it from the firmware, which may be using it to emulate PS/2 (USB Legacy Support). */
  private async fromBios(): Promise<void> {
    for (const [id, off] of this.extendedCapabilities()) {
      if (id === XCAP_LEGACY) {
        const v = this.cap.u32(off);
        if ((v & LEGACY_BIOS_OWNED) !== 0) {
          this.cap.w32(off, v | LEGACY_OS_OWNED);
          try {
            await this.until(this.cap, off, LEGACY_BIOS_OWNED, 0, "the BIOS to let go");
          } catch {
            print(`xhci ${this.dev.name}: the BIOS kept it; taking it anyway`);
            this.cap.w32(off, (this.cap.u32(off) & ~LEGACY_BIOS_OWNED) | LEGACY_OS_OWNED);
          }
        }
        // No more SMIs: the enables off, the status bits (write 1 to clear) cleared.
        this.cap.w32(off + 4, (this.cap.u32(off + 4) & 0x000e1fee) | 0xe0000000);
      } else if (id === XCAP_PROTOCOL) {
        const v = this.cap.u32(off);
        const ports = this.cap.u32(off + 8);
        this.protocols.push({ major: v >>> 24, minor: (v >>> 16) & 0xff, first: ports & 0xff, count: (ports >>> 8) & 0xff });
      }
    }
  }

  private w64(regs: Phys, reg: number, v: number): void {
    regs.w32(reg, v % TWO_32);
    regs.w32(reg + 4, Math.floor(v / TWO_32));
  }

  async start(): Promise<void> {
    this.dev.pciEnable(true);
    await this.fromBios();
    await this.until(this.op, USBSTS, STS_CNR, 0, "the controller to be ready");
    // Stop, then reset.
    this.op.w32(USBCMD, this.op.u32(USBCMD) & ~CMD_RUN);
    await this.until(this.op, USBSTS, STS_HALTED, STS_HALTED, "the controller to halt");
    this.op.w32(USBCMD, CMD_RESET);
    await this.until(this.op, USBCMD, CMD_RESET, 0, "the reset");
    await this.until(this.op, USBSTS, STS_CNR, 0, "the controller to be ready after the reset");

    const below4G = !this.ac64;
    const pageSize = (this.op.u32(PAGESIZE) & 0xffff) * 4096;
    if (pageSize !== 4096) throw new Error(`its page size is ${pageSize}, not 4 KiB`);
    this.op.w32(CONFIG, (this.op.u32(CONFIG) & ~0xff) | this.maxSlots);

    // The device context base address array; slot 0 points to the scratchpad buffers' array.
    const dcbaa = dmaChunk((this.maxSlots + 1) * 8, 64, below4G);
    const p2 = this.cap.u32(HCSPARAMS2);
    const scratchpads = (((p2 >>> 21) & 0x1f) << 5) | (p2 >>> 27);
    if (scratchpads > 0) {
      const array = dmaChunk(scratchpads * 8, 64, below4G);
      for (let i = 0; i < scratchpads; i++) array.w64(i * 8, dmaPages(pageSize, below4G).phys);
      dcbaa.w64(0, array.phys);
    }
    this.dcbaa = dcbaa;
    this.w64(this.op, DCBAAP, dcbaa.phys);

    // The command ring, starting with cycle 1.
    this.commands = new ProducerRing(below4G);
    this.w64(this.op, CRCR, this.commands.phys | 1);

    // The event ring: one segment, in a segment table of one entry.
    const events = dmaChunk(RING_TRBS * 16, 64, below4G);
    const erst = dmaChunk(16, 64, below4G);
    erst.w64(0, events.phys);
    erst.w32(8, RING_TRBS);
    this.events = events;
    this.rt.w32(ERSTSZ, (this.rt.u32(ERSTSZ) & ~0xffff) | 1);
    this.w64(this.rt, ERDP, events.phys);
    this.w64(this.rt, ERSTBA, erst.phys);

    // Interrupter 0: at most one interrupt every 40 us (in 250 ns units).
    this.irq = pciVectors(this.dev, "xhci", () => this.service(), { max: 1 });
    this.rt.w32(IMOD, 160);
    this.rt.w32(IMAN, IMAN_IE | IMAN_IP);
    this.op.w32(USBSTS, STS_EINT | STS_PCD | STS_HSE);
    this.op.w32(USBCMD, CMD_RUN | CMD_INTE | CMD_HSEE);
    await this.until(this.op, USBSTS, STS_HALTED, 0, "the controller to run");

    // Self-test: a No-Op command, completed through the event ring and the interrupt.
    const nop = await this.command(0, 0, 0, TRB_NOOP_COMMAND << 10);
    const code = nop.status >>> 24;
    if (code !== COMPLETION_SUCCESS) throw new Error(`No-Op command: ${completionName(code)}`);
    this.state = "running";
  }

  /** Puts a command on the command ring and rings doorbell 0; its completion event. */
  command(p0: number, p1: number, status: number, control: number): Promise<XhciEvent> {
    const ring = this.commands;
    if (ring === null) return Promise.reject(new Error("the controller isn't running"));
    return new Promise((resolve) => {
      const at = ring.push(p0, p1, status, control);
      this.pending.set(at, resolve);
      dmaBarrier();
      this.db.w32(0, 0);
    });
  }

  /** The interrupt: acknowledges it and handles every event on the ring. */
  service(): void {
    const events = this.events;
    if (events === null) return;
    const sts = this.op.u32(USBSTS);
    if ((sts & (STS_HSE | STS_HCE)) !== 0) {
      this.state = (sts & STS_HCE) !== 0 ? "host controller error" : "host system error";
      print(`xhci ${this.dev.name}: ${this.state} (USBSTS ${hex(sts)})`);
    }
    this.op.w32(USBSTS, sts & (STS_EINT | STS_PCD | STS_HSE));
    this.rt.w32(IMAN, IMAN_IE | IMAN_IP);
    let handled = 0;
    for (;;) {
      dmaBarrier(); // read it afresh: the controller writes it
      const off = this.dequeue * 16;
      const control = events.r32(off + 12);
      if ((control & TRB_CYCLE) !== this.eventCycle) break;
      this.event({ type: (control >>> 10) & 0x3f, p0: events.r32(off), p1: events.r32(off + 4), status: events.r32(off + 8), control });
      handled++;
      if (++this.dequeue === RING_TRBS) {
        this.dequeue = 0;
        this.eventCycle ^= 1;
      }
    }
    this.eventCount += handled;
    // Tell it how far we got (and clear Event Handler Busy).
    this.w64(this.rt, ERDP, (events.phys + this.dequeue * 16) | ERDP_EHB);
  }

  private event(e: XhciEvent): void {
    if (e.type === TRB_COMMAND_COMPLETION) {
      const at = e.p1 * TWO_32 + e.p0;
      const resolve = this.pending.get(at);
      if (resolve === undefined) print(`xhci ${this.dev.name}: completion for a command it wasn't given (${hex(at)})`);
      else {
        this.pending.delete(at);
        resolve(e);
      }
    } else if (e.type === TRB_PORT_STATUS_CHANGE) {
      this.acknowledgePort(e.p0 >>> 24);
    } else if (e.type === TRB_HOST_CONTROLLER) {
      print(`xhci ${this.dev.name}: host controller event: ${completionName(e.status >>> 24)}`);
    }
  }

  /** PORTSC of port `n` (from 1). */
  portStatus(n: number): number {
    return this.op.u32(PORTSC + (n - 1) * 16);
  }

  /** Clears port `n`'s change bits. */
  private acknowledgePort(n: number): void {
    if (n < 1 || n > this.maxPorts) return;
    const v = this.portStatus(n);
    this.op.w32(PORTSC + (n - 1) * 16, (v & (PORT_KEEP | PORT_RO_HIGH)) | (v & PORT_CHANGES));
  }

  /** "USB 3.0" for port `n`, by the Supported Protocol capabilities. */
  portProtocol(n: number): string {
    const p = this.protocols.find((x) => n >= x.first && n < x.first + x.count);
    return p === undefined ? "USB" : `USB ${p.major}.${p.minor >> 4}`;
  }

  /** What's plugged in: "port 5 (USB 3.0): SuperSpeed". */
  connectedPorts(): string[] {
    const out: string[] = [];
    for (let n = 1; n <= this.maxPorts; n++) {
      const v = this.portStatus(n);
      if ((v & PORT_CCS) === 0) continue;
      const speed = SPEEDS[(v >>> 10) & 0xf] ?? `speed ${(v >>> 10) & 0xf}`;
      out.push(`port ${n} (${this.portProtocol(n)}): ${speed}${(v & PORT_PED) !== 0 ? ", enabled" : ""}${(v & PORT_PP) === 0 ? ", unpowered" : ""}`);
    }
    return out;
  }

  /** "xHCI 1.0, 64 slots, 8 ports (USB 2.0: 1-4, USB 3.0: 5-8), MSI-X". */
  describe(): string {
    const v = `${this.version >> 8}.${(this.version >> 4) & 0xf}`;
    const protos = this.protocols.map((p) => `USB ${p.major}.${p.minor >> 4}: ${p.count === 1 ? p.first : `${p.first}-${p.first + p.count - 1}`}`).join(", ");
    const irq = this.irq === null ? "no interrupt" : describeVectors(this.dev, this.irq);
    return `xHCI ${v}, ${this.maxSlots} slots, ${this.maxPorts} ports${protos ? ` (${protos})` : ""}, ${this.bigContexts ? "64" : "32"}-byte contexts, ${irq}`;
  }

  status(): string {
    return this.state === "starting" ? this.state : `${this.state}: ${this.describe()}`;
  }

  /** Stops it (its interrupt is freed after, by device.ts). */
  stop(): void {
    this.op.w32(USBCMD, this.op.u32(USBCMD) & ~(CMD_RUN | CMD_INTE));
    this.state = "stopped";
  }
}

const xhciDriver: Driver = {
  name: "xhci",
  matches: [{ pci: { classCode: 0x0c, subclass: 0x03, progIf: 0x30 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const x = new Xhci(dev);
    const ready = x.start().then(
      () => {
        print(`xhci ${dev.name}: ${x.describe()}; No-Op command completed`);
        for (const p of x.connectedPorts()) print(`xhci ${dev.name}: ${p}`);
      },
      (e: unknown) => {
        dev.problem = `xhci: ${e instanceof Error ? e.message : String(e)}`;
        print(`xhci ${dev.name}: ${dev.problem}`);
        x.stop();
      },
    );
    return { status: () => x.status(), remove: () => x.stop(), ready };
  },
};

export function registerXhci(): void {
  registerDriver(xhciDriver);
}
