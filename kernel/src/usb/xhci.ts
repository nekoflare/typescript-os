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
// To the USB core (core.ts) it's a HostController (hcd.ts): root ports,
// and a device slot per device (XhciDevice, an HcDevice) with an input and
// an output device context and a transfer ring per endpoint. Addressing is
// the controller's (Address Device sends SET_ADDRESS itself). Data goes
// through DMA buffers of its own: the core only sees bytes.
import { print } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "../hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "../hw/dma";
import type { DmaBuffer } from "../hw/dma";
import { Phys, hex } from "../hw/io";
import { interruptsRunning } from "../hw/irq";
import { describeVectors, pciVectors } from "../hw/msi";
import type { PciVectors } from "../hw/msi";
import { sleep, timer } from "../hw/wait";
import { usbAddHost, usbRemoveHost } from "./core";
import { UsbError, XFER_CONTROL, XFER_INTERRUPT, XFER_ISOCHRONOUS } from "./hcd";
import type { EndpointInfo, HcDevice, HostController, HubInfo, PortState, Setup, UsbRoute, UsbSpeed, UsbStatus } from "./hcd";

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
const PORT_PR = 1 << 4;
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
export const TRB_DISABLE_SLOT = 10;
export const TRB_ADDRESS_DEVICE = 11;
export const TRB_CONFIGURE_ENDPOINT = 12;
export const TRB_EVALUATE_CONTEXT = 13;
export const TRB_RESET_ENDPOINT = 14;
export const TRB_STOP_ENDPOINT = 15;
export const TRB_SET_TR_DEQUEUE = 16;
export const TRB_NOOP_COMMAND = 23;
export const TRB_TRANSFER_EVENT = 32;
export const TRB_COMMAND_COMPLETION = 33;
export const TRB_PORT_STATUS_CHANGE = 34;
export const TRB_HOST_CONTROLLER = 37;
const TRB_CYCLE = 1 << 0;
const TRB_TOGGLE_CYCLE = 1 << 1;
const TRB_ISP = 1 << 2; // interrupt (an event) on a short packet
export const TRB_IOC = 1 << 5;
const TRB_IDT = 1 << 6; // immediate data: the setup packet is in the TRB
const TRB_DIR_IN = 1 << 16;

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
  28: "stopped, short packet",
};
export const COMPLETION_SUCCESS = 1;
const COMPLETION_SHORT_PACKET = 13;

function usbStatus(code: number): UsbStatus {
  return code === 6 ? "stall" : code >= 26 && code <= 28 ? "timeout" : code === 3 ? "babble" : code === 4 ? "transaction" : code === 2 ? "data buffer" : "error";
}

/** A completion code's name. */
export function completionName(code: number): string {
  return COMPLETION[code] ?? `completion code ${code}`;
}

// PORTSC's and the slot context's speed IDs (the default Protocol Speed IDs).
const SPEEDS: Record<number, UsbSpeed> = { 1: "full", 2: "low", 3: "high", 4: "super", 5: "super+" };
const SPEED_IDS: Record<UsbSpeed, number> = { full: 1, low: 2, high: 3, super: 4, "super+": 5 };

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

  /** Where the controller should take up from, with the cycle bit: for contexts and Set TR Dequeue Pointer. */
  dequeuePointer(): number {
    return this.mem.phys + this.enqueue * 16 + this.cycle;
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

type Protocol = { major: number; minor: number; first: number; count: number; slotType: number };

/** A transfer in flight: its TRBs, and what it waits for. */
type Transfer = {
  slot: number;
  trbs: number[];
  /** The TRB whose event ends it. */
  last: number;
  /** Bytes not transferred, from a short packet's event. */
  residual: number;
  resolve: (residual: number) => void;
  reject: (e: Error) => void;
};

export class Xhci implements HostController {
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
  dcbaa: DmaBuffer | null = null;
  contextSize = 32;
  private commands: ProducerRing | null = null;
  private events: DmaBuffer | null = null;
  private dequeue = 0;
  private eventCycle = 1;
  /** Commands waiting for their completion event, by their TRB's address. */
  private readonly pending = new Map<number, (e: XhciEvent) => void>();
  /** Transfers in flight, by each of their TRBs' addresses. */
  readonly transfers = new Map<number, Transfer>();
  private state = "starting";
  readonly name: string;
  onPortChange: ((port: number) => void) | null = null;
  /** How many events it has had (the Devices app). */
  eventCount = 0;

  constructor(readonly dev: Device) {
    this.name = `xhci ${dev.name}`;
    dev.pciEnable(false); // its BARs decode (bus mastering waits for the reset)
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
        this.protocols.push({ major: v >>> 24, minor: (v >>> 16) & 0xff, first: ports & 0xff, count: (ports >>> 8) & 0xff, slotType: this.cap.u32(off + 12) & 0x1f });
      }
    }
  }

  w64(regs: Phys, reg: number, v: number): void {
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
    this.contextSize = this.bigContexts ? 64 : 32;
    this.w64(this.op, DCBAAP, dcbaa.phys);

    // The command ring, starting with cycle 1.
    this.commands = new ProducerRing(below4G);
    this.w64(this.op, CRCR, this.commands.phys + 1); // (not `|`: addresses have more than 32 bits)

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

  /** A command that must succeed: its completion event, or a throw. */
  async run(what: string, p0: number, p1: number, control: number): Promise<XhciEvent> {
    const e = await this.command(p0, p1, 0, control);
    const code = e.status >>> 24;
    if (code !== COMPLETION_SUCCESS) throw new Error(`${what}: ${completionName(code)}`);
    return e;
  }

  /** Rings a device slot's doorbell for endpoint `dci`. */
  ring(slot: number, dci: number): void {
    dmaBarrier();
    this.db.w32(slot * 4, dci);
  }

  /** Puts a transfer's TRBs on the books (before its doorbell); settles with what's left untransferred. */
  track(slot: number, trbs: number[]): Promise<number> {
    return new Promise((resolve, reject) => {
      const t: Transfer = { slot, trbs, last: trbs[trbs.length - 1], residual: 0, resolve, reject };
      for (const a of trbs) this.transfers.set(a, t);
    });
  }

  private finish(t: Transfer): void {
    for (const a of t.trbs) this.transfers.delete(a);
  }

  /** Fails a transfer, by its last TRB, if it's still in flight. */
  fail(trb: number, e: Error): void {
    const t = this.transfers.get(trb);
    if (t === undefined) return;
    this.finish(t);
    t.reject(e);
  }

  /** Fails every transfer of `slot` (it's being disabled). */
  failTransfers(slot: number, e: Error): void {
    const seen = new Set<Transfer>();
    for (const t of this.transfers.values()) if (t.slot === slot) seen.add(t);
    for (const t of seen) {
      this.finish(t);
      t.reject(e);
    }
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
    this.w64(this.rt, ERDP, events.phys + this.dequeue * 16 + ERDP_EHB);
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
    } else if (e.type === TRB_TRANSFER_EVENT) {
      const at = e.p1 * TWO_32 + e.p0;
      const t = this.transfers.get(at);
      if (t === undefined) return; // a transfer already failed (its slot disabled)
      const code = e.status >>> 24;
      if (code === COMPLETION_SUCCESS || code === COMPLETION_SHORT_PACKET) {
        t.residual += e.status & 0xffffff;
        if (at === t.last) {
          this.finish(t);
          t.resolve(t.residual);
        }
      } else {
        this.finish(t);
        t.reject(new UsbError(usbStatus(code), completionName(code)));
      }
    } else if (e.type === TRB_PORT_STATUS_CHANGE) {
      const port = e.p0 >>> 24;
      this.acknowledgePort(port);
      if (this.onPortChange !== null && port >= 1 && port <= this.maxPorts) this.onPortChange(port);
    } else if (e.type === TRB_HOST_CONTROLLER) {
      print(`xhci ${this.dev.name}: host controller event: ${completionName(e.status >>> 24)}`);
    }
  }

  /** PORTSC of port `n` (from 1). */
  portStatus(n: number): number {
    return this.op.u32(PORTSC + (n - 1) * 16);
  }

  /** Clears port `n`'s change bits. */
  acknowledgePort(n: number): void {
    if (n < 1 || n > this.maxPorts) return;
    const v = this.portStatus(n);
    this.op.w32(PORTSC + (n - 1) * 16, (v & (PORT_KEEP | PORT_RO_HIGH)) | (v & PORT_CHANGES));
  }

  /** "USB 3.0" for port `n`, by the Supported Protocol capabilities. */
  portProtocol(n: number): string {
    const p = this.protocolOf(n);
    return p === null ? "USB" : `USB ${p.major}.${p.minor >> 4}`;
  }

  get ports(): number {
    return this.maxPorts;
  }

  portState(port: number): PortState {
    const v = this.portStatus(port);
    const connected = (v & PORT_CCS) !== 0;
    return { connected, enabled: (v & PORT_PED) !== 0, speed: connected ? (SPEEDS[(v >>> 10) & 0xf] ?? null) : null };
  }

  private protocolOf(port: number): Protocol | null {
    return this.protocols.find((x) => port >= x.first && port < x.first + x.count) ?? null;
  }

  async resetPort(port: number): Promise<UsbSpeed | null> {
    const reg = PORTSC + (port - 1) * 16;
    const v = this.portStatus(port);
    if ((v & PORT_CCS) === 0) return null;
    const p = this.protocolOf(port);
    // USB 3 ports enable themselves once the link trains; USB 2 ports need a reset.
    if (p === null || p.major < 3) this.op.w32(reg, (v & (PORT_KEEP | PORT_RO_HIGH)) | PORT_PR);
    for (let waited = 0; waited < 500; waited++) {
      const now = this.portStatus(port);
      if ((now & PORT_CCS) === 0) return null;
      if ((now & PORT_PR) === 0 && (now & PORT_PED) !== 0) return SPEEDS[(now >>> 10) & 0xf] ?? null;
      await sleep(1);
    }
    return null;
  }

  async newDevice(route: UsbRoute, speed: UsbSpeed, maxPacket0: number): Promise<HcDevice> {
    const p = this.protocolOf(route.rootPort);
    const e = await this.run("Enable Slot", 0, 0, (TRB_ENABLE_SLOT << 10) | ((p === null ? 0 : p.slotType) << 16));
    const slot = e.control >>> 24;
    return new XhciDevice(this, slot, route, speed, maxPacket0);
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

// ---------------------------------------------------------------- devices

// Endpoint context types.
const EP_CONTROL = 4;
/** Isochronous, bulk, interrupt: OUT is the type, IN adds 4. */
const EP_TYPES = [EP_CONTROL, 1, 2, 3];
const CONTROL_BUFFER = 4096;
/** What one TRB can say, and its buffer mustn't cross. */
const TRB_MAX = 65536;
// Endpoint states, as the output context says them.
const EP_RUNNING = 1;
const EP_HALTED = 2;

/** Memory for transfers of so many bytes, which doesn't cross a 64 KiB boundary. */
function transferBuffer(bytes: number, below4G: boolean): DmaBuffer {
  if (bytes <= 4096) return dmaChunk(Math.max(bytes, 64), 64, below4G);
  const twice = dmaPages(2 * bytes, below4G);
  const over = twice.phys % TRB_MAX;
  return twice.slice(over + bytes > TRB_MAX ? TRB_MAX - over : 0, bytes);
}

/** The device context index of endpoint address `ep`: 1 for the default pipe, then 2n (OUT) and 2n + 1 (IN). */
function dci(ep: number): number {
  const n = ep & 0xf;
  return n === 0 ? 1 : n * 2 + ((ep & 0x80) !== 0 ? 1 : 0);
}

/** The endpoint context's Interval: 2^Interval x 125 us. */
function interval(e: EndpointInfo, speed: UsbSpeed): number {
  if (e.type !== XFER_INTERRUPT && e.type !== XFER_ISOCHRONOUS) return 0;
  const b = Math.max(1, e.interval);
  if (speed === "high" || speed === "super" || speed === "super+") return Math.min(15, b - 1);
  if (e.type === XFER_ISOCHRONOUS) return Math.min(15, b + 2); // full speed: 2^(b-1) frames
  // Full and low speed interrupt: bInterval frames, rounded down to a power of two.
  return Math.max(3, Math.min(10, 31 - Math.clz32(b * 8)));
}

/** A device slot: what the core's HcDevice is on xHCI. */
class XhciDevice implements HcDevice {
  /** Input context: the input control context, then slot and endpoint contexts to apply. */
  private readonly input: DmaBuffer;
  /** Output (device) context: what the controller says the slot and endpoints are. */
  private readonly output: DmaBuffer;
  /** Transfer rings, by device context index. */
  private readonly rings: (ProducerRing | null)[] = [];
  /** DMA buffers for transfers, by device context index (index 1: control). */
  private readonly buffers: (DmaBuffer | null)[] = [];
  /** One transfer at a time per endpoint, by device context index. */
  private readonly busy: Promise<unknown>[] = [];
  /** The endpoints Configure Endpoint gave it (device context indexes), and what they're like. */
  private configured: number[] = [];
  private readonly infos: (EndpointInfo | null)[] = [];
  /** The slot context's Context Entries: the last endpoint context in use. */
  private entries = 1;
  /** If it's a hub: what the slot context says of it. */
  private hubInfo: HubInfo | null = null;
  private released = false;

  constructor(
    private readonly hc: Xhci,
    readonly slot: number,
    private readonly route: UsbRoute,
    private readonly speed: UsbSpeed,
    private maxPacket0: number,
  ) {
    const size = hc.contextSize;
    const below4G = !hc.ac64;
    this.output = dmaChunk(32 * size, 64, below4G);
    this.input = dmaChunk(33 * size, 64, below4G);
    for (let i = 0; i < 32; i++) {
      this.rings.push(null);
      this.buffers.push(null);
      this.infos.push(null);
      this.busy.push(Promise.resolve());
    }
    this.rings[1] = new ProducerRing(below4G);
    this.buffers[1] = dmaChunk(CONTROL_BUFFER, 64, below4G);
    (hc.dcbaa as DmaBuffer).w64(slot * 8, this.output.phys);
  }

  /** Byte offset of input context `i` (0: input control, 1: slot, 1 + dci: endpoints). */
  private at(i: number): number {
    return i * this.hc.contextSize;
  }

  /**
   * A fresh input context: drop and add flags, and the whole slot context:
   * how it's reached (route string, root port, the transaction translator
   * for a low or full speed device behind a high speed hub), its speed,
   * whether it's a hub, and `entries` context entries.
   */
  private begin(drop: number, add: number, entries: number): void {
    const inp = this.input;
    inp.clear();
    inp.w32(0, drop);
    inp.w32(4, add);
    const s = this.at(1);
    let routeString = 0;
    this.route.hubPorts.forEach((p, i) => (routeString |= Math.min(p, 15) << (4 * i)));
    const hub = this.hubInfo;
    const tt = this.route.tt;
    const mtt = (hub !== null && hub.multiTT) || (tt !== null && tt.multi);
    inp.w32(s, (routeString | (SPEED_IDS[this.speed] << 20) | (mtt ? 1 << 25 : 0) | (hub !== null ? 1 << 26 : 0) | (entries << 27)) >>> 0);
    inp.w32(s + 4, ((this.route.rootPort << 16) | ((hub === null ? 0 : hub.ports) << 24)) >>> 0);
    const ttSlot = tt === null ? 0 : (tt.hub as XhciDevice).slot;
    inp.w32(s + 8, ttSlot | ((tt === null ? 0 : tt.port) << 8) | ((hub === null ? 0 : hub.thinkTime) << 16));
  }

  /** Endpoint context `index` in the input context. */
  private endpoint(index: number, type: number, maxPacket: number, opts: { interval?: number; burst?: number; avgTrb: number; esit?: number }): void {
    const inp = this.input;
    const o = this.at(1 + index);
    const ring = this.rings[index] as ProducerRing;
    const cerr = type === 1 || type === 5 ? 0 : 3; // isochronous: no retries
    const esit = opts.esit ?? 0;
    inp.w32(o, ((opts.interval ?? 0) << 16) | (Math.floor(esit / 65536) << 24));
    inp.w32(o + 4, (cerr << 1) | (type << 3) | ((opts.burst ?? 0) << 8) | (maxPacket << 16));
    inp.w64(o + 8, ring.dequeuePointer());
    inp.w32(o + 16, opts.avgTrb | ((esit & 0xffff) << 16));
  }

  async setAddress(): Promise<number> {
    this.begin(0, 0b11, 1);
    this.endpoint(1, EP_CONTROL, this.maxPacket0, { avgTrb: 8 });
    const inp = this.input.phys;
    await this.hc.run("Address Device", inp % TWO_32, Math.floor(inp / TWO_32), (TRB_ADDRESS_DEVICE << 10) | (this.slot << 24));
    dmaBarrier();
    return this.output.r32(12) & 0xff; // the slot context's USB Device Address
  }

  async setMaxPacket0(bytes: number): Promise<void> {
    this.maxPacket0 = bytes;
    this.begin(0, 0b10, this.entries);
    this.endpoint(1, EP_CONTROL, bytes, { avgTrb: 8 });
    const inp = this.input.phys;
    await this.hc.run("Evaluate Context", inp % TWO_32, Math.floor(inp / TWO_32), (TRB_EVALUATE_CONTEXT << 10) | (this.slot << 24));
  }

  /** Runs `f` once the endpoint's previous transfer is done. */
  private serial<T>(index: number, f: () => Promise<T>): Promise<T> {
    const next = this.busy[index].then(f, f);
    this.busy[index] = next.catch(() => undefined);
    return next;
  }

  private gone(): UsbError {
    return new UsbError("gone", `slot ${this.slot} is disabled`);
  }

  control(setup: Setup, data?: Uint8Array): Promise<Uint8Array> {
    return this.serial(1, async () => {
      if (this.released) throw this.gone();
      const ring = this.rings[1] as ProducerRing;
      const buf = this.buffers[1] as DmaBuffer;
      const len = setup.length;
      if (len > buf.size) throw new UsbError("error", `control transfers are limited to ${buf.size} bytes (${len} asked)`);
      const dirIn = (setup.requestType & 0x80) !== 0;
      if (!dirIn && len > 0) {
        if (data === undefined || data.length < len) throw new UsbError("error", "an OUT control transfer without its data");
        buf.u8.set(data.subarray(0, len));
      }
      const trbs: number[] = [];
      const trt = len === 0 ? 0 : dirIn ? 3 : 2;
      trbs.push(ring.push(setup.requestType | (setup.request << 8) | ((setup.value & 0xffff) << 16), (setup.index & 0xffff) | (len << 16), 8, (TRB_SETUP << 10) | TRB_IDT | (trt << 16)));
      if (len > 0) trbs.push(ring.push(buf.phys % TWO_32, Math.floor(buf.phys / TWO_32), len, (TRB_DATA << 10) | TRB_ISP | (dirIn ? TRB_DIR_IN : 0)));
      // The status stage goes the other way from the data (IN when there's none).
      trbs.push(ring.push(0, 0, 0, (TRB_STATUS << 10) | TRB_IOC | (len === 0 || !dirIn ? TRB_DIR_IN : 0)));
      const done = this.hc.track(this.slot, trbs);
      this.hc.ring(this.slot, 1);
      let residual: number;
      try {
        residual = await done;
      } catch (e) {
        // A stall on the default pipe is cleared by the next setup packet, but the controller halted the ring.
        if (e instanceof UsbError && e.status !== "gone") await this.recover(1);
        throw e;
      }
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, len - residual) : new Uint8Array(0);
    });
  }

  /** The slot context's hub fields are taken by Configure Endpoint (xHCI 6.2.2.2), with only the slot context added. */
  async setHub(info: HubInfo): Promise<void> {
    if (this.released) throw this.gone();
    this.hubInfo = info;
    this.begin(0, 1, this.entries);
    const inp = this.input.phys;
    await this.hc.run("Configure Endpoint (hub)", inp % TWO_32, Math.floor(inp / TWO_32), (TRB_CONFIGURE_ENDPOINT << 10) | (this.slot << 24));
  }

  async configure(endpoints: EndpointInfo[]): Promise<void> {
    if (this.released) throw this.gone();
    let add = 1; // the slot context
    let drop = 0;
    for (const i of this.configured) drop |= 1 << i;
    let entries = 1;
    const indexes: number[] = [];
    for (const e of endpoints) {
      if (e.type === XFER_CONTROL) continue; // only the default pipe is a control endpoint here
      const i = dci(e.address);
      indexes.push(i);
      add |= 1 << i;
      entries = Math.max(entries, i);
      if (this.rings[i] === null) this.rings[i] = new ProducerRing(!this.hc.ac64);
    }
    drop &= ~add;
    this.begin(drop >>> 0, add >>> 0, entries);
    for (const e of endpoints) if (e.type !== XFER_CONTROL) this.describe(e);
    const inp = this.input.phys;
    await this.hc.run("Configure Endpoint", inp % TWO_32, Math.floor(inp / TWO_32), (TRB_CONFIGURE_ENDPOINT << 10) | (this.slot << 24));
    this.configured = indexes;
    this.entries = entries;
  }

  /** A configuration's endpoint, in the input context. */
  private describe(e: EndpointInfo): void {
    const i = dci(e.address);
    this.infos[i] = e;
    const type = EP_TYPES[e.type] + ((e.address & 0x80) !== 0 ? 4 : 0);
    const periodic = e.type === XFER_INTERRUPT || e.type === XFER_ISOCHRONOUS;
    // High speed: extra transactions per microframe; SuperSpeed: the burst.
    const burst = this.speed === "high" && periodic ? e.extraTransactions : e.maxBurst;
    this.endpoint(i, type, e.maxPacket, {
      interval: interval(e, this.speed),
      burst,
      avgTrb: periodic ? Math.min(e.maxPacket * (burst + 1), 1024) : 3072,
      esit: periodic ? e.maxPacket * (burst + 1) : 0,
    });
  }

  transfer(endpoint: number, data: number | Uint8Array, ms?: number): Promise<Uint8Array> {
    const i = dci(endpoint);
    return this.serial(i, async () => {
      if (this.released) throw this.gone();
      const ring = this.rings[i];
      if (ring === null || this.configured.indexOf(i) < 0) throw new UsbError("error", `endpoint ${hex(endpoint)} isn't configured`);
      const dirIn = (endpoint & 0x80) !== 0;
      const len = typeof data === "number" ? data : data.length;
      if (dirIn !== (typeof data === "number")) throw new UsbError("error", `endpoint ${hex(endpoint)}: IN reads a length, OUT writes bytes`);
      if (len > TRB_MAX) throw new UsbError("error", `transfers are limited to ${TRB_MAX} bytes (${len} asked)`);
      let buf = this.buffers[i];
      if (buf === null || buf.size < len) buf = this.buffers[i] = transferBuffer(len, !this.hc.ac64);
      if (typeof data !== "number") buf.u8.set(data);
      const trb = ring.push(buf.phys % TWO_32, Math.floor(buf.phys / TWO_32), len, (TRB_NORMAL << 10) | TRB_ISP | TRB_IOC);
      const done = this.hc.track(this.slot, [trb]);
      this.hc.ring(this.slot, i);
      const residual = await (ms === undefined ? done : this.timed(i, trb, done, ms));
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, len - residual) : new Uint8Array(0);
    });
  }

  /** Settles as a transfer does, which is called off after `ms` milliseconds. */
  private async timed(index: number, trb: number, done: Promise<number>, ms: number): Promise<number> {
    const late = timer(ms);
    const off: Promise<void>[] = [];
    void late.done.then(() => off.push(this.callOff(index, trb).catch(() => {})));
    try {
      return await done;
    } finally {
      late.cancel();
      await Promise.all(off);
    }
  }
  /** A transfer that takes too long: the endpoint is stopped, and it taken off its ring. */
  private async callOff(index: number, trb: number): Promise<void> {
    if (this.released) return;
    const ep = (this.slot << 24) | (index << 16);
    try {
      if (this.state(index) === EP_RUNNING) await this.hc.run("Stop Endpoint", 0, 0, (TRB_STOP_ENDPOINT << 10) | ep);
      await this.skip(index);
    } finally {
      this.hc.fail(trb, new UsbError("timeout", "the transfer timed out"));
    }
  }
  /** An endpoint's state, as the controller last said. */
  private state(index: number): number {
    dmaBarrier();
    return this.output.r32(index * this.hc.contextSize) & 7;
  }
  /** A stopped endpoint's ring is taken up where the next transfer goes. */
  private async skip(index: number): Promise<void> {
    const p = (this.rings[index] as ProducerRing).dequeuePointer();
    await this.hc.run("Set TR Dequeue Pointer", p % TWO_32, Math.floor(p / TWO_32), (TRB_SET_TR_DEQUEUE << 10) | (this.slot << 24) | (index << 16));
  }
  /**
   * A cleared endpoint: one that's halted runs again (Reset Endpoint, then
   * its ring taken up after what failed); another is configured anew.
   */
  private async recover(index: number): Promise<void> {
    if (this.rings[index] === null || this.released) return;
    const ep = (this.slot << 24) | (index << 16);
    const state = this.state(index);
    const info = this.infos[index];
    if (state === EP_HALTED || info === null) {
      await this.hc.run("Reset Endpoint", 0, 0, (TRB_RESET_ENDPOINT << 10) | ep);
      return this.skip(index);
    }
    if (state === EP_RUNNING) await this.hc.run("Stop Endpoint", 0, 0, (TRB_STOP_ENDPOINT << 10) | ep);
    this.begin(1 << index, ((1 << index) | 1) >>> 0, this.entries);
    this.describe(info);
    const inp = this.input.phys;
    await this.hc.run("Configure Endpoint", inp % TWO_32, Math.floor(inp / TWO_32), (TRB_CONFIGURE_ENDPOINT << 10) | (this.slot << 24));
  }

  resetEndpoint(endpoint: number): Promise<void> {
    const i = dci(endpoint);
    return this.serial(i, () => this.recover(i));
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.hc.failTransfers(this.slot, this.gone());
    try {
      await this.hc.run("Disable Slot", 0, 0, (TRB_DISABLE_SLOT << 10) | (this.slot << 24));
    } finally {
      (this.hc.dcbaa as DmaBuffer).w64(this.slot * 8, 0);
    }
  }
}

export const xhciDriver: Driver = {
  name: "xhci",
  matches: [{ pci: { classCode: 0x0c, subclass: 0x03, progIf: 0x30 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const x = new Xhci(dev);
    const ready = x.start().then(
      async () => {
        print(`xhci ${dev.name}: ${x.describe()}; No-Op command completed`);
        await usbAddHost(x, dev);
      },
      (e: unknown) => {
        dev.problem = `xhci: ${e instanceof Error ? e.message : String(e)}`;
        print(`xhci ${dev.name}: ${dev.problem}`);
        x.stop();
      },
    );
    return {
      status: () => x.status(),
      remove: () => {
        void usbRemoveHost(x);
        x.stop();
      },
      ready,
    };
  },
};

