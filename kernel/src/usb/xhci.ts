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
// buffers it asked for), a command ring, an event ring of four segments
// with its segment table on interrupter 0, and an interrupt (MSI-X, MSI or
// INTx, msi.ts); run it; a No-Op command is the self-test. It all happens
// in async code (waiting on registers with hw/wait.ts's sleep, on commands
// through their completion events), so the boot waits on `ready`. A host
// controller or host system error later resets it and starts it again (its
// devices are enumerated anew), up to three times.
//
// To the USB core (core.ts) it's a HostController (hcd.ts): root ports,
// and a device slot per device (XhciDevice, an HcDevice) with an input and
// an output device context and a transfer ring per endpoint (per stream,
// on one with streams). Addressing is the controller's (Address Device
// sends SET_ADDRESS itself). Data goes through DMA buffers of its own: the
// core only sees bytes. What a slot had is kept, once it's disabled, for
// the next device's.
import { print, timeNow } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { Phys, hex } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep, timer } from "@/hw/wait";
import { usbAddHost, usbDropHost } from "./core";
import {
  CONTROL_MS,
  MAX_TRANSFER,
  UsbError,
  XFER_BULK,
  XFER_CONTROL,
  XFER_INTERRUPT,
  XFER_ISOCHRONOUS,
} from "./hcd";
import type {
  EndpointInfo,
  HcDevice,
  HostController,
  HubInfo,
  PortState,
  Setup,
  TransferOptions,
  UsbRoute,
  UsbSpeed,
  UsbStatus,
} from "./hcd";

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
const CRCR_CA = 1 << 2; // command abort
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
const PORT_OCA = 1 << 3;
const PORT_PR = 1 << 4;
const PORT_PP = 1 << 9;
const PORT_LWS = 1 << 16; // link state write strobe
const PORT_CSC = 1 << 17;
const PORT_OCC = 1 << 20;
const PORT_PLC = 1 << 22;
const PORT_WPR = 1 << 31; // warm port reset (USB 3)
const PORT_KEEP = 0x0e00ffe9; // CCS, OCA, PLS, PP, speed, PIC, WCE/WDE/WOE (and CAS, DR below)
const PORT_RO_HIGH = (1 << 24) | (1 << 30); // CAS, DR
const PORT_CHANGES = 0x00fe0000; // CSC, PEC, WRC, OCC, PRC, PLC, CEC
const PLS_SHIFT = 5;
const PLS_MASK = 0xf << PLS_SHIFT;
// Port link states.
const PLS_U0 = 0;
const PLS_U3 = 3;
const PLS_DISABLED = 4;
const PLS_INACTIVE = 6;
const PLS_COMPLIANCE = 10;
const PLS_RESUME = 15;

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
export const TRB_RESET_DEVICE = 17;
export const TRB_NOOP_COMMAND = 23;
export const TRB_TRANSFER_EVENT = 32;
export const TRB_COMMAND_COMPLETION = 33;
export const TRB_PORT_STATUS_CHANGE = 34;
export const TRB_HOST_CONTROLLER = 37;
const TRB_CYCLE = 1 << 0;
const TRB_TOGGLE_CYCLE = 1 << 1;
const TRB_ISP = 1 << 2; // interrupt (an event) on a short packet
const TRB_CHAIN = 1 << 4;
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
const COMPLETION_EVENT_RING_FULL = 21;
const COMPLETION_RING_STOPPED = 24;

function usbStatus(code: number): UsbStatus {
  return code === 6
    ? "stall"
    : code >= 26 && code <= 28
      ? "timeout"
      : code === 3
        ? "babble"
        : code === 4
          ? "transaction"
          : code === 2
            ? "data buffer"
            : "error";
}

/** A completion code's name. */
export function completionName(code: number): string {
  return COMPLETION[code] ?? `completion code ${code}`;
}

// PORTSC's and the slot context's speed IDs (the default Protocol Speed IDs).
const SPEEDS: Record<number, UsbSpeed> = {
  1: "full",
  2: "low",
  3: "high",
  4: "super",
  5: "super+",
};
const SPEED_IDS: Record<UsbSpeed, number> = {
  full: 1,
  low: 2,
  high: 3,
  super: 4,
  "super+": 5,
};

/** An event TRB, as read off the event ring. */
export type XhciEvent = {
  type: number;
  p0: number;
  p1: number;
  status: number;
  control: number;
};

const TWO_32 = 4294967296;
const SEGMENT_TRBS = 256; // a page: segments never cross one
/** The event ring's segments. */
const EVENT_SEGMENTS = 4;

/** How long to wait for the controller's reset and state changes (ms). */
const TIMEOUT = 1000;
/** How long a command may take before it's aborted (ms), as Linux's. */
const COMMAND_MS = 5000;
/** How many times a controller that failed is started again. */
const RESTARTS = 3;

// ---------------------------------------------------------------- rings

/**
 * A ring software produces TRBs on (commands, transfers): segments of a
 * page, each ending in a link to the next, the last one's back to the
 * first, toggling the cycle bit. A TRB becomes the controller's when its
 * cycle bit matches the ring's. It counts what it handed over and wasn't
 * given back (retire): it never overruns what the controller hasn't read.
 */
export class ProducerRing {
  readonly segments: DmaBuffer[] = [];
  private seg = 0;
  private enqueue = 0;
  private cycle = 1;
  /** TRBs handed over and not retired. */
  private used = 0;
  /** How many TRBs it holds (the links aside). */
  readonly capacity: number;

  constructor(below4G: boolean, segments = 1) {
    for (let i = 0; i < segments; i++)
      this.segments.push(dmaChunk(SEGMENT_TRBS * 16, 64, below4G));
    this.capacity = segments * (SEGMENT_TRBS - 1) - 1;
    this.reset();
  }

  /** Empty again, from its start with cycle 1 (for a ring the controller doesn't have: a new endpoint's). */
  reset(): void {
    const n = this.segments.length;
    for (let i = 0; i < n; i++) {
      const m = this.segments[i];
      m.clear();
      const link = (SEGMENT_TRBS - 1) * 16;
      m.w64(link, this.segments[(i + 1) % n].phys);
      m.w32(link + 12, (TRB_LINK << 10) | (i === n - 1 ? TRB_TOGGLE_CYCLE : 0)); // cycle 0: not the controller's yet
    }
    this.seg = 0;
    this.enqueue = 0;
    this.cycle = 1;
    this.used = 0;
  }

  get phys(): number {
    return this.segments[0].phys;
  }

  /** Where the controller should take up from, with the cycle bit: for contexts and Set TR Dequeue Pointer. */
  dequeuePointer(): number {
    return this.segments[this.seg].phys + this.enqueue * 16 + this.cycle;
  }

  /** How many more TRBs it takes now. */
  room(): number {
    return this.capacity - this.used;
  }

  /** The controller is done with `n` of its TRBs (all of them: everything). */
  retire(n = Infinity): void {
    this.used = Math.max(0, this.used - n);
  }

  /** Puts a TRB on the ring (the cycle bit is the ring's); its physical address. Throws if it's full. */
  push(p0: number, p1: number, status: number, control: number): number {
    if (this.used >= this.capacity)
      throw new UsbError("error", "the ring is full");
    this.used++;
    const m = this.segments[this.seg];
    const off = this.enqueue * 16;
    m.w32(off, p0);
    m.w32(off + 4, p1);
    m.w32(off + 8, status);
    dmaBarrier(); // the rest before the cycle bit hands it over
    m.w32(off + 12, (control & ~TRB_CYCLE) | this.cycle);
    if (++this.enqueue === SEGMENT_TRBS - 1) {
      // The link TRB: hand it over too, and go on in the next segment (round with the other cycle after the last).
      const link = this.enqueue * 16;
      dmaBarrier();
      m.w32(link + 12, (m.r32(link + 12) & ~TRB_CYCLE) | this.cycle);
      this.enqueue = 0;
      if (++this.seg === this.segments.length) {
        this.seg = 0;
        this.cycle ^= 1;
      }
    }
    return m.phys + off;
  }
}

// ---------------------------------------------------------------- the controller

type Protocol = {
  major: number;
  minor: number;
  first: number;
  count: number;
  slotType: number;
};

/** A transfer in flight: its TRBs, and what it waits for. */
type Transfer = {
  slot: number;
  trbs: number[];
  /** Each TRB's length. */
  lengths: number[];
  /** A control transfer: a short data stage goes on to the status stage, whose event ends it. */
  control: boolean;
  ring: ProducerRing;
  /** Bytes not transferred, from a short packet's event. */
  residual: number;
  resolve: (residual: number) => void;
  reject: (e: Error) => void;
};

type Command = { resolve: (e: XhciEvent) => void; reject: (e: Error) => void };

/** What a disabled slot had, for the next one. */
type SlotMemory = {
  input: DmaBuffer;
  output: DmaBuffer;
  ring: ProducerRing;
  control: DmaBuffer;
};

/** Spins for up to `ms` milliseconds until `done()` (where nothing may wait: removal). */
function spin(ms: number, done: () => boolean): boolean {
  const until = timeNow() + ms;
  while (!done()) if (timeNow() >= until) return false;
  return true;
}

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
  /** The largest primary stream array it takes (entries; 0: no streams). */
  readonly maxStreamArray: number;
  readonly protocols: Protocol[] = [];
  /** Its page size, the smallest it has. */
  pageSize = 4096;
  private irq: PciVectors | null = null;
  dcbaa: DmaBuffer | null = null;
  private scratchpads: DmaBuffer | null = null;
  contextSize = 32;
  private commands: ProducerRing | null = null;
  /** Commands that wait for room on the command ring. */
  private roomWaiters: (() => void)[] = [];
  private events: DmaBuffer[] = [];
  private erst: DmaBuffer | null = null;
  private dequeueSeg = 0;
  private dequeue = 0;
  private eventCycle = 1;
  /** Commands waiting for their completion event, by their TRB's address. */
  private readonly pending = new Map<number, Command>();
  /** Transfers in flight, by each of their TRBs' addresses. */
  readonly transfers = new Map<number, Transfer>();
  /** The slots there are, by number. */
  readonly slots = new Map<number, XhciDevice>();
  /** What disabled slots had, and transfer buffers that were let go of, by size. */
  readonly freeSlots: SlotMemory[] = [];
  readonly freeRings: ProducerRing[] = [];
  readonly freeBuffers = new Map<number, DmaBuffer[]>();
  /** How many times each port's connection changed (an event's CSC), and how many of them the core was told. */
  private readonly connectChanges: number[] = [];
  private readonly connectSeen: number[] = [];
  private state = "starting";
  private restarts = 0;
  private restarting = false;
  /** Being started (bringUp): what fails, fails the start. */
  private starting = false;
  /** Removed: nothing is done any more. */
  private dead = false;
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
    this.op = new Phys(
      this.cap.base + capLength,
      this.cap.length - capLength,
      true,
    );
    this.rt = new Phys(
      this.cap.base + (this.cap.u32(RTSOFF) & ~0x1f),
      0x40,
      true,
    );
    this.db = new Phys(
      this.cap.base + (this.cap.u32(DBOFF) & ~3),
      4 * 256,
      true,
    );
    this.version = first >>> 16;
    const p1 = this.cap.u32(HCSPARAMS1);
    this.maxSlots = p1 & 0xff;
    this.maxPorts = p1 >>> 24;
    const c1 = this.cap.u32(HCCPARAMS1);
    this.ac64 = (c1 & 1) !== 0;
    this.bigContexts = (c1 & 4) !== 0;
    const psa = (c1 >>> 12) & 0xf;
    this.maxStreamArray = psa === 0 ? 0 : 2 ** (psa + 1);
    for (let p = 0; p <= this.maxPorts; p++) {
      this.connectChanges.push(0);
      this.connectSeen.push(0);
    }
  }

  get below4G(): boolean {
    return !this.ac64;
  }

  /** The extended capabilities: [id, offset from BAR 0]. */
  private extendedCapabilities(): [number, number][] {
    const out: [number, number][] = [];
    let off = (this.cap.u32(HCCPARAMS1) >>> 16) * 4;
    for (
      let guard = 0;
      off !== 0 && off < this.cap.length && guard < 64;
      guard++
    ) {
      const v = this.cap.u32(off);
      out.push([v & 0xff, off]);
      const next = (v >>> 8) & 0xff;
      off = next === 0 ? 0 : off + next * 4;
    }
    return out;
  }

  /** Waits until (register & mask) === value, polling every millisecond; throws after TIMEOUT. */
  private async until(
    regs: Phys,
    reg: number,
    mask: number,
    value: number,
    what: string,
  ): Promise<void> {
    for (let waited = 0; ; waited++) {
      if ((regs.u32(reg) & mask) === value) return;
      if (waited >= TIMEOUT) throw new Error(`timed out waiting for ${what}`);
      await sleep(1);
    }
  }

  /** Takes it from the firmware, which may be using it to emulate PS/2 (USB Legacy Support). */
  private async fromBios(): Promise<void> {
    this.protocols.length = 0;
    for (const [id, off] of this.extendedCapabilities()) {
      if (id === XCAP_LEGACY) {
        const v = this.cap.u32(off);
        if ((v & LEGACY_BIOS_OWNED) !== 0) {
          this.cap.w32(off, v | LEGACY_OS_OWNED);
          try {
            await this.until(
              this.cap,
              off,
              LEGACY_BIOS_OWNED,
              0,
              "the BIOS to let go",
            );
          } catch {
            print(`xhci ${this.dev.name}: the BIOS kept it; taking it anyway`);
            this.cap.w32(
              off,
              (this.cap.u32(off) & ~LEGACY_BIOS_OWNED) | LEGACY_OS_OWNED,
            );
          }
        }
        // No more SMIs: the enables off, the status bits (write 1 to clear) cleared.
        this.cap.w32(
          off + 4,
          (this.cap.u32(off + 4) & 0x000e1fee) | 0xe0000000,
        );
      } else if (id === XCAP_PROTOCOL) {
        const v = this.cap.u32(off);
        const ports = this.cap.u32(off + 8);
        this.protocols.push({
          major: v >>> 24,
          minor: (v >>> 16) & 0xff,
          first: ports & 0xff,
          count: (ports >>> 8) & 0xff,
          slotType: this.cap.u32(off + 12) & 0x1f,
        });
      }
    }
  }

  w64(regs: Phys, reg: number, v: number): void {
    regs.w32(reg, v % TWO_32);
    regs.w32(reg + 4, Math.floor(v / TWO_32));
  }

  /** Memory of `bytes`, aligned to its page size (which may be more than the CPU's). */
  private controllerPage(): DmaBuffer {
    const ps = this.pageSize;
    if (ps === 4096) return dmaPages(ps, this.below4G);
    const twice = dmaPages(2 * ps, this.below4G);
    return twice.slice((ps - (twice.phys % ps)) % ps, ps);
  }

  async start(): Promise<void> {
    this.dev.pciEnable(true);
    await this.fromBios();
    await this.until(this.op, USBSTS, STS_CNR, 0, "the controller to be ready");
    // Stop, then reset.
    this.op.w32(USBCMD, this.op.u32(USBCMD) & ~CMD_RUN);
    await this.until(
      this.op,
      USBSTS,
      STS_HALTED,
      STS_HALTED,
      "the controller to halt",
    );
    this.op.w32(USBCMD, CMD_RESET);
    await this.until(this.op, USBCMD, CMD_RESET, 0, "the reset");
    await this.until(
      this.op,
      USBSTS,
      STS_CNR,
      0,
      "the controller to be ready after the reset",
    );

    const below4G = this.below4G;
    // PAGESIZE has bit n for 2^(n + 12) bytes: the smallest it takes.
    const sizes = this.op.u32(PAGESIZE) & 0xffff;
    if (sizes === 0) throw new Error("it says it takes no page size");
    this.pageSize = 4096 * (sizes & -sizes);
    this.op.w32(CONFIG, (this.op.u32(CONFIG) & ~0xff) | this.maxSlots);

    // The device context base address array; slot 0 points to the scratchpad buffers' array.
    // (Made once: a restart uses them again.)
    if (this.dcbaa === null) {
      this.dcbaa = dmaChunk((this.maxSlots + 1) * 8, 64, below4G);
      const p2 = this.cap.u32(HCSPARAMS2);
      const scratchpads = (((p2 >>> 21) & 0x1f) << 5) | (p2 >>> 27);
      if (scratchpads > 0) {
        const array = dmaChunk(scratchpads * 8, 64, below4G);
        for (let i = 0; i < scratchpads; i++)
          array.w64(i * 8, this.controllerPage().phys);
        this.scratchpads = array;
      }
      this.commands = new ProducerRing(below4G);
      // As many event ring segments as it takes (HCSPARAMS2's ERST Max: 2^n entries; QEMU's takes one).
      const segments = Math.min(EVENT_SEGMENTS, 2 ** ((p2 >>> 4) & 0xf));
      for (let i = 0; i < segments; i++)
        this.events.push(dmaChunk(SEGMENT_TRBS * 16, 64, below4G));
      this.erst = dmaChunk(16 * segments, 64, below4G);
    }
    const dcbaa = this.dcbaa;
    dcbaa.clear();
    if (this.scratchpads !== null) dcbaa.w64(0, this.scratchpads.phys);
    this.contextSize = this.bigContexts ? 64 : 32;
    this.w64(this.op, DCBAAP, dcbaa.phys);

    // The command ring, starting with cycle 1.
    const commands = this.commands as ProducerRing;
    commands.reset();
    this.w64(this.op, CRCR, commands.phys + 1); // (not `|`: addresses have more than 32 bits)

    // The event ring: its segments, in the segment table.
    const erst = this.erst as DmaBuffer;
    for (let i = 0; i < this.events.length; i++) {
      this.events[i].clear();
      erst.w64(i * 16, this.events[i].phys);
      erst.w32(i * 16 + 8, SEGMENT_TRBS);
    }
    this.dequeueSeg = 0;
    this.dequeue = 0;
    this.eventCycle = 1;
    this.rt.w32(ERSTSZ, (this.rt.u32(ERSTSZ) & ~0xffff) | this.events.length);
    this.w64(this.rt, ERDP, this.events[0].phys);
    this.w64(this.rt, ERSTBA, erst.phys);

    // Interrupter 0: at most one interrupt every 40 us (in 250 ns units).
    if (this.irq === null)
      this.irq = pciVectors(this.dev, "xhci", () => this.service(), { max: 1 });
    this.rt.w32(IMOD, 160);
    this.rt.w32(IMAN, IMAN_IE | IMAN_IP);
    this.op.w32(USBSTS, STS_EINT | STS_PCD | STS_HSE);
    this.op.w32(USBCMD, CMD_RUN | CMD_INTE | CMD_HSEE);
    await this.until(this.op, USBSTS, STS_HALTED, 0, "the controller to run");

    // Self-test: a No-Op command, completed through the event ring and the interrupt.
    const nop = await this.command(0, 0, 0, TRB_NOOP_COMMAND << 10);
    const code = nop.status >>> 24;
    if (code !== COMPLETION_SUCCESS)
      throw new Error(`No-Op command: ${completionName(code)}`);
    this.state = "running";
  }

  /** Puts a command on the command ring (once there's room) and rings doorbell 0; its completion event. */
  async command(
    p0: number,
    p1: number,
    status: number,
    control: number,
  ): Promise<XhciEvent> {
    const ring = this.commands;
    if (ring === null || this.dead)
      throw new Error("the controller isn't running");
    while (ring.room() === 0)
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    if (this.dead) throw new Error("the controller isn't running");
    return new Promise((resolve, reject) => {
      const at = ring.push(p0, p1, status, control);
      const late = timer(COMMAND_MS);
      this.pending.set(at, {
        resolve: (e) => {
          late.cancel();
          resolve(e);
        },
        reject: (e) => {
          late.cancel();
          reject(e);
        },
      });
      void late.done.then(() => this.commandLate(at));
      dmaBarrier();
      this.db.w32(0, 0);
    });
  }

  /** A command that isn't done after COMMAND_MS: it's aborted (it completes as such); a controller that can't even do that is started again. */
  private async commandLate(at: number): Promise<void> {
    if (!this.pending.has(at) || this.dead) return;
    print(
      `xhci ${this.dev.name}: a command took over ${COMMAND_MS / 1000} s: aborting it`,
    );
    this.op.w32(CRCR, CRCR_CA);
    await sleep(1000);
    const c = this.pending.get(at);
    if (c === undefined) return;
    // (While it's being started, the start fails, and is tried again.)
    if (this.starting) {
      this.pending.delete(at);
      c.reject(new Error("a command never finished"));
    } else void this.restart("a command never finished");
  }

  /** A command that must succeed: its completion event, or a throw. */
  async run(
    what: string,
    p0: number,
    p1: number,
    control: number,
  ): Promise<XhciEvent> {
    const e = await this.command(p0, p1, 0, control);
    const code = e.status >>> 24;
    if (code !== COMPLETION_SUCCESS)
      throw new Error(`${what}: ${completionName(code)}`);
    return e;
  }

  /** Rings a device slot's doorbell for endpoint `dci` (and a stream). */
  ring(slot: number, dci: number, stream = 0): void {
    dmaBarrier();
    this.db.w32(slot * 4, dci | (stream << 16));
  }

  /** Puts a transfer's TRBs on the books (before its doorbell); settles with what's left untransferred. */
  track(
    slot: number,
    ring: ProducerRing,
    trbs: number[],
    lengths: number[],
    control: boolean,
  ): Promise<number> {
    return new Promise((resolve, reject) => {
      const t: Transfer = {
        slot,
        trbs,
        lengths,
        control,
        ring,
        residual: 0,
        resolve,
        reject,
      };
      for (const a of trbs) this.transfers.set(a, t);
    });
  }

  private finish(t: Transfer): void {
    for (const a of t.trbs) this.transfers.delete(a);
    t.ring.retire(t.trbs.length);
  }

  /** Fails a transfer, by one of its TRBs, if it's still in flight. */
  fail(trb: number, e: Error): void {
    const t = this.transfers.get(trb);
    if (t === undefined) return;
    this.finish(t);
    t.reject(e);
  }

  /** Fails every transfer of `slot` (it's being disabled), or of every slot (-1). */
  failTransfers(slot: number, e: Error): void {
    const seen = new Set<Transfer>();
    for (const t of this.transfers.values())
      if (slot < 0 || t.slot === slot) seen.add(t);
    for (const t of seen) {
      this.finish(t);
      t.reject(e);
    }
  }

  /** The interrupt: acknowledges it and handles every event on the ring. */
  service(): void {
    if (this.events.length === 0 || this.dead) return;
    const sts = this.op.u32(USBSTS);
    if ((sts & (STS_HSE | STS_HCE)) !== 0) {
      const why =
        (sts & STS_HCE) !== 0 ? "host controller error" : "host system error";
      print(`xhci ${this.dev.name}: ${why} (USBSTS ${hex(sts)})`);
      this.op.w32(USBSTS, sts & STS_HSE);
      void this.restart(why);
      return;
    }
    this.op.w32(USBSTS, sts & (STS_EINT | STS_PCD | STS_HSE));
    this.rt.w32(IMAN, IMAN_IE | IMAN_IP);
    let handled = 0;
    for (;;) {
      dmaBarrier(); // read it afresh: the controller writes it
      const seg = this.events[this.dequeueSeg];
      const off = this.dequeue * 16;
      const control = seg.r32(off + 12);
      if ((control & TRB_CYCLE) !== this.eventCycle) break;
      this.event({
        type: (control >>> 10) & 0x3f,
        p0: seg.r32(off),
        p1: seg.r32(off + 4),
        status: seg.r32(off + 8),
        control,
      });
      handled++;
      if (++this.dequeue === SEGMENT_TRBS) {
        this.dequeue = 0;
        if (++this.dequeueSeg === this.events.length) {
          this.dequeueSeg = 0;
          this.eventCycle ^= 1;
        }
      }
    }
    this.eventCount += handled;
    // Tell it how far we got (and clear Event Handler Busy); the segment's index goes in the low bits.
    this.w64(
      this.rt,
      ERDP,
      this.events[this.dequeueSeg].phys +
        this.dequeue * 16 +
        ERDP_EHB +
        (this.dequeueSeg & 7),
    );
  }

  private event(e: XhciEvent): void {
    if (e.type === TRB_COMMAND_COMPLETION) {
      const at = e.p1 * TWO_32 + e.p0;
      const c = this.pending.get(at);
      // (After an abort, the ring says where it stopped: no command's.)
      if (c === undefined && e.status >>> 24 === COMPLETION_RING_STOPPED)
        return;
      if (c === undefined)
        print(
          `xhci ${this.dev.name}: completion for a command it wasn't given (${hex(at)})`,
        );
      else {
        this.pending.delete(at);
        (this.commands as ProducerRing).retire(1);
        this.roomWaiters.shift()?.();
        c.resolve(e);
      }
    } else if (e.type === TRB_TRANSFER_EVENT) {
      const at = e.p1 * TWO_32 + e.p0;
      const t = this.transfers.get(at);
      if (t === undefined) return; // one already done (a short packet ended it) or failed (its slot disabled)
      const code = e.status >>> 24;
      const k = t.trbs.indexOf(at);
      const last = k === t.trbs.length - 1;
      if (code === COMPLETION_SUCCESS || code === COMPLETION_SHORT_PACKET) {
        t.residual += e.status & 0xffffff;
        if (last) {
          this.finish(t);
          t.resolve(t.residual);
        } else if (code === COMPLETION_SHORT_PACKET && !t.control) {
          // A short packet ends the TD: what its later TRBs had room for didn't come either.
          for (let j = k + 1; j < t.lengths.length; j++)
            t.residual += t.lengths[j];
          this.finish(t);
          t.resolve(t.residual);
        }
      } else {
        this.finish(t);
        t.reject(new UsbError(usbStatus(code), completionName(code)));
      }
    } else if (e.type === TRB_PORT_STATUS_CHANGE) {
      const port = e.p0 >>> 24;
      if (port < 1 || port > this.maxPorts) return;
      this.portEvent(port);
      if (this.onPortChange !== null) this.onPortChange(port);
    } else if (e.type === TRB_HOST_CONTROLLER) {
      const code = e.status >>> 24;
      print(
        `xhci ${this.dev.name}: host controller event: ${completionName(code)}`,
      );
      if (code === COMPLETION_EVENT_RING_FULL)
        void this.restart("its event ring was full");
    }
  }

  /** PORTSC of port `n` (from 1). */
  portStatus(n: number): number {
    return this.op.u32(PORTSC + (n - 1) * 16);
  }

  /** Writes port `n`'s PORTSC: what's kept as it is, and `set`. */
  private portWrite(
    n: number,
    set: number,
    keep = PORT_KEEP | PORT_RO_HIGH,
  ): void {
    this.op.w32(
      PORTSC + (n - 1) * 16,
      ((this.portStatus(n) & keep) | set) >>> 0,
    );
  }

  /** A port's change bits: cleared, and what they mean seen to (a remote wakeup finished, power back after an over-current). */
  private portEvent(n: number): void {
    const v = this.portStatus(n);
    if (v & PORT_CSC) this.connectChanges[n]++;
    this.portWrite(n, v & PORT_CHANGES);
    if (v & PORT_OCC) {
      print(
        `xhci ${this.dev.name}: port ${n}: ${v & PORT_OCA ? "over-current" : "over-current gone"}`,
      );
      // The port lost its power: it gets it back once that's over.
      if ((v & PORT_OCA) === 0 && (v & PORT_PP) === 0) void this.repower(n);
    }
    // A USB 2 device woke itself up: the port signals resume, which software ends after 20 ms.
    if (
      v & PORT_PLC &&
      (v & PLS_MASK) >>> PLS_SHIFT === PLS_RESUME &&
      !this.usb3(n)
    )
      void this.finishResume(n);
  }

  private async repower(n: number): Promise<void> {
    await sleep(100);
    if ((this.portStatus(n) & PORT_OCA) === 0) this.portWrite(n, PORT_PP);
  }

  private async finishResume(n: number): Promise<void> {
    await sleep(20);
    this.portWrite(n, PORT_LWS | (PLS_U0 << PLS_SHIFT), PORT_KEEP & ~PLS_MASK);
  }

  /** "USB 3.0" for port `n`, by the Supported Protocol capabilities. */
  portProtocol(n: number): string {
    const p = this.protocolOf(n);
    return p === null ? "USB" : `USB ${p.major}.${p.minor >> 4}`;
  }

  get ports(): number {
    return this.maxPorts;
  }

  private usb3(port: number): boolean {
    const p = this.protocolOf(port);
    return p !== null && p.major >= 3;
  }

  portState(port: number): PortState {
    const v = this.portStatus(port);
    const connected = (v & PORT_CCS) !== 0;
    const pls = (v & PLS_MASK) >>> PLS_SHIFT;
    // A change the interrupt saw (it clears CSC) or one that's there now.
    if (v & PORT_CSC) {
      this.connectChanges[port]++;
      this.portWrite(port, PORT_CSC);
    }
    const changed = this.connectChanges[port] !== this.connectSeen[port];
    this.connectSeen[port] = this.connectChanges[port];
    return {
      connected,
      enabled: (v & PORT_PED) !== 0,
      speed: connected ? (SPEEDS[(v >>> 10) & 0xf] ?? null) : null,
      suspended: (v & PORT_PED) !== 0 && (pls === PLS_U3 || pls === PLS_RESUME),
      overCurrent: (v & PORT_OCA) !== 0,
      changed,
    };
  }

  private protocolOf(port: number): Protocol | null {
    return (
      this.protocols.find((x) => port >= x.first && port < x.first + x.count) ??
      null
    );
  }

  /** Waits up to `ms` for port `port`'s reset to end with it enabled: its speed, or null. */
  private async resetDone(
    port: number,
    ms: number,
  ): Promise<UsbSpeed | null | undefined> {
    for (let waited = 0; waited < ms; waited++) {
      const now = this.portStatus(port);
      if ((now & PORT_CCS) === 0) return null;
      if ((now & (PORT_PR | PORT_WPR)) === 0 && (now & PORT_PED) !== 0)
        return SPEEDS[(now >>> 10) & 0xf] ?? null;
      await sleep(1);
    }
    return undefined;
  }

  async resetPort(port: number): Promise<UsbSpeed | null> {
    const v = this.portStatus(port);
    if ((v & PORT_CCS) === 0) return null;
    if (!this.usb3(port)) {
      this.portWrite(port, PORT_PR);
      return (await this.resetDone(port, 500)) ?? null;
    }
    // USB 3 ports enable themselves once the link trains; one that's enabled
    // gets a hot reset (PR) to start the device over; a link that's stuck
    // (SS.Inactive, compliance mode) or never trains, a warm reset (WPR).
    const pls = (v & PLS_MASK) >>> PLS_SHIFT;
    const stuck = pls === PLS_INACTIVE || pls === PLS_COMPLIANCE;
    if (!stuck) {
      if (v & PORT_PED) this.portWrite(port, PORT_PR);
      const speed = await this.resetDone(port, 500);
      if (speed !== undefined) return speed;
    }
    print(
      `xhci ${this.dev.name}: port ${port}: ${stuck ? `link ${pls === PLS_INACTIVE ? "inactive" : "in compliance mode"}` : "link didn't train"}: a warm reset`,
    );
    this.portWrite(port, PORT_WPR);
    return (await this.resetDone(port, 500)) ?? null;
  }

  async disablePort(port: number): Promise<void> {
    if (this.usb3(port))
      this.portWrite(
        port,
        PORT_LWS | (PLS_DISABLED << PLS_SHIFT),
        PORT_KEEP & ~PLS_MASK,
      );
    else
      this.op.w32(
        PORTSC + (port - 1) * 16,
        ((this.portStatus(port) & (PORT_KEEP | PORT_RO_HIGH)) | PORT_PED) >>> 0,
      );
  }

  private async linkState(
    port: number,
    pls: number,
    ms: number,
  ): Promise<boolean> {
    for (let waited = 0; waited < ms; waited++) {
      if ((this.portStatus(port) & PLS_MASK) >>> PLS_SHIFT === pls) return true;
      await sleep(1);
    }
    return false;
  }

  async suspendPort(port: number): Promise<void> {
    if ((this.portStatus(port) & PORT_PED) === 0)
      throw new UsbError("gone", `port ${port} isn't enabled`);
    this.portWrite(
      port,
      PORT_LWS | (PLS_U3 << PLS_SHIFT),
      PORT_KEEP & ~PLS_MASK,
    );
    if (!(await this.linkState(port, PLS_U3, 50)))
      throw new UsbError("error", `port ${port} didn't suspend`);
  }

  async resumePort(port: number): Promise<void> {
    const pls = (this.portStatus(port) & PLS_MASK) >>> PLS_SHIFT;
    if (pls === PLS_U0) return;
    if (!this.usb3(port) && pls !== PLS_RESUME) {
      // USB 2: resume signalling for 20 ms (TDRSMDN), then U0.
      this.portWrite(
        port,
        PORT_LWS | (PLS_RESUME << PLS_SHIFT),
        PORT_KEEP & ~PLS_MASK,
      );
      await sleep(20);
    }
    this.portWrite(
      port,
      PORT_LWS | (PLS_U0 << PLS_SHIFT),
      PORT_KEEP & ~PLS_MASK,
    );
    if (!(await this.linkState(port, PLS_U0, 100)))
      throw new UsbError("error", `port ${port} didn't resume`);
    await sleep(10); // TRSMRCY
  }

  portPower(port: number): number {
    return this.usb3(port) ? 900 : 500;
  }

  async newDevice(
    route: UsbRoute,
    speed: UsbSpeed,
    maxPacket0: number,
  ): Promise<HcDevice> {
    const p = this.protocolOf(route.rootPort);
    const e = await this.run(
      "Enable Slot",
      0,
      0,
      (TRB_ENABLE_SLOT << 10) | ((p === null ? 0 : p.slotType) << 16),
    );
    const slot = e.control >>> 24;
    const d = new XhciDevice(this, slot, route, speed, maxPacket0);
    this.slots.set(slot, d);
    return d;
  }

  /** A transfer ring, one let go of if there is one. */
  takeRing(): ProducerRing {
    const r = this.freeRings.pop();
    if (r === undefined) return new ProducerRing(this.below4G);
    r.reset();
    return r;
  }

  /** A buffer for bulk and interrupt transfers of up to `bytes` (a power of two from 4 KiB). */
  takeBuffer(bytes: number): DmaBuffer {
    let size = 4096;
    while (size < bytes) size *= 2;
    const b = this.freeBuffers.get(size)?.pop();
    return b ?? dmaPages(size, this.below4G);
  }
  giveBuffer(b: DmaBuffer): void {
    let list = this.freeBuffers.get(b.size);
    if (list === undefined) this.freeBuffers.set(b.size, (list = []));
    list.push(b);
  }

  /** "xHCI 1.0, 64 slots, 8 ports (USB 2.0: 1-4, USB 3.0: 5-8), MSI-X". */
  describe(): string {
    const v = `${this.version >> 8}.${(this.version >> 4) & 0xf}`;
    const protos = this.protocols
      .filter((p) => p.count > 0)
      .map(
        (p) =>
          `USB ${p.major}.${p.minor >> 4}: ${p.count === 1 ? p.first : `${p.first}-${p.first + p.count - 1}`}`,
      )
      .join(", ");
    const irq =
      this.irq === null ? "no interrupt" : describeVectors(this.dev, this.irq);
    const page =
      this.pageSize === 4096 ? "" : `, ${this.pageSize / 1024} KiB pages`;
    return `xHCI ${v}, ${this.maxSlots} slots, ${this.maxPorts} ports${protos ? ` (${protos})` : ""}, ${this.bigContexts ? "64" : "32"}-byte contexts${page}, ${irq}`;
  }

  status(): string {
    return this.state === "starting"
      ? this.state
      : `${this.state}: ${this.describe()}`;
  }

  /**
   * Everything it had is forgotten: the core's devices taken away, their
   * transfers and the commands failed, their slots' memory kept for others.
   */
  private forget(why: string): void {
    usbDropHost(this);
    this.failTransfers(-1, new UsbError("gone", why));
    for (const c of this.pending.values()) c.reject(new Error(why));
    this.pending.clear();
    for (const w of this.roomWaiters.splice(0)) w();
    for (const d of this.slots.values()) d.forgotten();
    this.slots.clear();
  }

  /** Halts it, then resets it: it does nothing more until it's started (spinning: there's nothing to wait with). */
  private haltAndReset(): void {
    this.op.w32(USBCMD, this.op.u32(USBCMD) & ~(CMD_RUN | CMD_INTE | CMD_HSEE));
    if (!spin(20, () => (this.op.u32(USBSTS) & STS_HALTED) !== 0))
      print(`xhci ${this.dev.name}: it didn't halt`);
    this.op.w32(USBCMD, CMD_RESET);
    if (!spin(TIMEOUT, () => (this.op.u32(USBCMD) & CMD_RESET) === 0))
      print(`xhci ${this.dev.name}: its reset didn't end`);
  }

  /**
   * Starts it, and has the core enumerate what's on it: a start that fails
   * resets it and tries again, RESTARTS times in all (with the restarts
   * after errors later). Throws when it gives up.
   */
  async bringUp(): Promise<void> {
    for (;;) {
      this.starting = true;
      try {
        await this.start();
        this.starting = false;
        print(
          `xhci ${this.dev.name}: ${this.describe()}; No-Op command completed`,
        );
        await usbAddHost(this, this.dev);
        return;
      } catch (e) {
        this.starting = false;
        if (this.dead) throw e;
        const why = e instanceof Error ? e.message : String(e);
        this.forget(why);
        this.haltAndReset();
        if (++this.restarts > RESTARTS)
          throw new Error(`${why} (${RESTARTS} times)`);
        print(`xhci ${this.dev.name}: ${why}: starting it again`);
      }
    }
  }

  /** It went wrong while it ran: it's reset and started again, and what's on it enumerated again. */
  private async restart(why: string): Promise<void> {
    if (this.restarting || this.starting || this.dead) return;
    this.restarting = true;
    try {
      this.state = why;
      this.forget(`the controller is restarting (${why})`);
      this.haltAndReset();
      if (++this.restarts > RESTARTS) {
        this.stop();
        this.state = `stopped: ${why}, ${RESTARTS} times`;
        print(`xhci ${this.dev.name}: ${this.state}`);
        return;
      }
      print(`xhci ${this.dev.name}: ${why}: starting it again`);
      await this.bringUp();
    } catch (e) {
      this.stop();
      this.state = `failed: ${e instanceof Error ? e.message : String(e)}`;
      print(`xhci ${this.dev.name}: ${this.state}`);
    } finally {
      this.restarting = false;
    }
  }

  /** Its driver lets go: its devices go, it's halted and reset (its interrupt is freed after, by device.ts). */
  stop(): void {
    if (this.dead) return;
    this.forget("the controller was removed");
    this.dead = true;
    this.onPortChange = null;
    this.haltAndReset();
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
/** A stream context's type: a primary transfer ring. */
const SCT_PRIMARY = 1;

/** Memory for control transfers of so many bytes, which doesn't cross a 64 KiB boundary (a data stage is one TRB). */
function controlBuffer(bytes: number, below4G: boolean): DmaBuffer {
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
  if (speed === "high" || speed === "super" || speed === "super+")
    return Math.min(15, b - 1);
  if (e.type === XFER_ISOCHRONOUS) return Math.min(15, b + 2); // full speed: 2^(b-1) frames
  // Full and low speed interrupt: bInterval frames, rounded down to a power of two.
  return Math.max(3, Math.min(10, 31 - Math.clz32(b * 8)));
}

function sameEndpoint(a: EndpointInfo, b: EndpointInfo): boolean {
  return (
    a.address === b.address &&
    a.type === b.type &&
    a.maxPacket === b.maxPacket &&
    a.extraTransactions === b.extraTransactions &&
    a.interval === b.interval &&
    a.maxBurst === b.maxBurst
  );
}

/** An endpoint's streams: the primary stream array, and a ring each (index 0 unused). */
type Streams = { array: DmaBuffer; rings: (ProducerRing | null)[] };

/** What's in flight on an endpoint (or a stream of it), and whether it's being called off. */
type InFlight = { trb: number; stopping: Promise<void> | null };

/** A device slot: what the core's HcDevice is on xHCI. */
class XhciDevice implements HcDevice {
  /** Input context: the input control context, then slot and endpoint contexts to apply. */
  private readonly input: DmaBuffer;
  /** Output (device) context: what the controller says the slot and endpoints are. */
  private readonly output: DmaBuffer;
  /** Transfer rings, by device context index. */
  private readonly rings: (ProducerRing | null)[] = [];
  /** Endpoints' streams, by device context index. */
  private readonly streams: (Streams | null)[] = [];
  /** DMA buffers for transfers, by device context index (index 1: control). */
  private readonly buffers: (DmaBuffer | null)[] = [];
  /** One transfer at a time per endpoint (per stream), by device context index (+ stream x 32). */
  private readonly busy = new Map<number, Promise<unknown>>();
  private readonly inFlight = new Map<number, InFlight>();
  /** The endpoints Configure Endpoint gave it, by device context index. */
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
    const below4G = hc.below4G;
    for (let i = 0; i < 32; i++) {
      this.rings.push(null);
      this.streams.push(null);
      this.buffers.push(null);
      this.infos.push(null);
    }
    const old = hc.freeSlots.pop();
    if (old !== undefined && old.output.size >= 32 * size) {
      old.input.clear();
      old.output.clear();
      old.ring.reset();
      this.input = old.input;
      this.output = old.output;
      this.rings[1] = old.ring;
      this.buffers[1] = old.control;
    } else {
      this.output = dmaChunk(32 * size, 64, below4G);
      this.input = dmaChunk(33 * size, 64, below4G);
      this.rings[1] = new ProducerRing(below4G);
      this.buffers[1] = dmaChunk(CONTROL_BUFFER, 64, below4G);
    }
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
    inp.w32(0, drop >>> 0);
    inp.w32(4, add >>> 0);
    const s = this.at(1);
    let routeString = 0;
    this.route.hubPorts.forEach(
      (p, i) => (routeString |= Math.min(p, 15) << (4 * i)),
    );
    const hub = this.hubInfo;
    const tt = this.route.tt;
    const mtt = (hub !== null && hub.multiTT) || (tt !== null && tt.multi);
    inp.w32(
      s,
      (routeString |
        (SPEED_IDS[this.speed] << 20) |
        (mtt ? 1 << 25 : 0) |
        (hub !== null ? 1 << 26 : 0) |
        (entries << 27)) >>>
        0,
    );
    inp.w32(
      s + 4,
      ((this.route.rootPort << 16) | ((hub === null ? 0 : hub.ports) << 24)) >>>
        0,
    );
    const ttSlot = tt === null ? 0 : (tt.hub as XhciDevice).slot;
    inp.w32(
      s + 8,
      ttSlot |
        ((tt === null ? 0 : tt.port) << 8) |
        ((hub === null ? 0 : hub.thinkTime) << 16),
    );
  }

  /** Endpoint context `index` in the input context. */
  private endpoint(
    index: number,
    type: number,
    maxPacket: number,
    opts: { interval?: number; burst?: number; avgTrb: number; esit?: number },
  ): void {
    const inp = this.input;
    const o = this.at(1 + index);
    const cerr = type === 1 || type === 5 ? 0 : 3; // isochronous: no retries
    const esit = opts.esit ?? 0;
    const st = this.streams[index];
    // With streams: MaxPStreams (the array has 2^(n+1) entries) and a linear array, which the dequeue pointer is.
    const maxP = st === null ? 0 : Math.log2(st.array.size / 16) - 1;
    inp.w32(
      o,
      ((opts.interval ?? 0) << 16) |
        (maxP << 10) |
        (st !== null ? 1 << 15 : 0) |
        (Math.floor(esit / 65536) << 24),
    );
    inp.w32(
      o + 4,
      (cerr << 1) | (type << 3) | ((opts.burst ?? 0) << 8) | (maxPacket << 16),
    );
    inp.w64(
      o + 8,
      st !== null
        ? st.array.phys
        : (this.rings[index] as ProducerRing).dequeuePointer(),
    );
    inp.w32(o + 16, opts.avgTrb | ((esit & 0xffff) << 16));
  }

  private async contextCommand(what: string, type: number): Promise<void> {
    const inp = this.input.phys;
    await this.hc.run(
      what,
      inp % TWO_32,
      Math.floor(inp / TWO_32),
      (type << 10) | (this.slot << 24),
    );
  }

  async setAddress(): Promise<number> {
    if (this.released) throw this.gone();
    this.begin(0, 0b11, 1);
    this.endpoint(1, EP_CONTROL, this.maxPacket0, { avgTrb: 8 });
    await this.contextCommand("Address Device", TRB_ADDRESS_DEVICE);
    dmaBarrier();
    return this.output.r32(12) & 0xff; // the slot context's USB Device Address
  }

  async resetDevice(): Promise<void> {
    if (this.released) throw this.gone();
    const later = this.dropAll(
      new UsbError("cancelled", "the device was reset"),
    );
    await this.hc.run(
      "Reset Device",
      0,
      0,
      (TRB_RESET_DEVICE << 10) | (this.slot << 24),
    );
    for (const f of later) f();
    // The default pipe goes on from where its ring is.
    (this.rings[1] as ProducerRing).reset();
    this.entries = 1;
  }

  async setMaxPacket0(bytes: number): Promise<void> {
    this.maxPacket0 = bytes;
    this.begin(0, 0b10, this.entries);
    this.endpoint(1, EP_CONTROL, bytes, { avgTrb: 8 });
    await this.contextCommand("Evaluate Context", TRB_EVALUATE_CONTEXT);
  }

  /** Runs `f` once the endpoint's (stream's) previous transfer is done. */
  private serial<T>(key: number, f: () => Promise<T>): Promise<T> {
    const prev = this.busy.get(key) ?? Promise.resolve();
    const next = prev.then(f, f);
    this.busy.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }

  private gone(): UsbError {
    return new UsbError("gone", `slot ${this.slot} is disabled`);
  }

  control(
    setup: Setup,
    data?: Uint8Array,
    ms = CONTROL_MS,
  ): Promise<Uint8Array> {
    return this.serial(1, async () => {
      if (this.released) throw this.gone();
      const ring = this.rings[1] as ProducerRing;
      const len = setup.length;
      if (len > 65535)
        throw new UsbError("error", `a control transfer of ${len} bytes`);
      let buf = this.buffers[1] as DmaBuffer;
      if (buf.size < len)
        buf = this.buffers[1] = controlBuffer(len, this.hc.below4G);
      const dirIn = (setup.requestType & 0x80) !== 0;
      if (!dirIn && len > 0) {
        if (data === undefined || data.length < len)
          throw new UsbError(
            "error",
            "an OUT control transfer without its data",
          );
        buf.u8.set(data.subarray(0, len));
      }
      const trbs: number[] = [];
      const lengths: number[] = [];
      const trt = len === 0 ? 0 : dirIn ? 3 : 2;
      trbs.push(
        ring.push(
          setup.requestType |
            (setup.request << 8) |
            ((setup.value & 0xffff) << 16),
          (setup.index & 0xffff) | (len << 16),
          8,
          (TRB_SETUP << 10) | TRB_IDT | (trt << 16),
        ),
      );
      lengths.push(0);
      if (len > 0) {
        trbs.push(
          ring.push(
            buf.phys % TWO_32,
            Math.floor(buf.phys / TWO_32),
            len,
            (TRB_DATA << 10) | TRB_ISP | (dirIn ? TRB_DIR_IN : 0),
          ),
        );
        lengths.push(len);
      }
      // The status stage goes the other way from the data (IN when there's none).
      trbs.push(
        ring.push(
          0,
          0,
          0,
          (TRB_STATUS << 10) | TRB_IOC | (len === 0 || !dirIn ? TRB_DIR_IN : 0),
        ),
      );
      lengths.push(0);
      const done = this.hc.track(this.slot, ring, trbs, lengths, true);
      this.hc.ring(this.slot, 1);
      let residual: number;
      try {
        residual = await this.guarded(1, 0, trbs[trbs.length - 1], done, ms);
      } catch (e) {
        // A stall on the default pipe is cleared by the next setup packet, but the controller halted the ring.
        if (
          e instanceof UsbError &&
          e.status !== "gone" &&
          e.status !== "timeout" &&
          e.status !== "cancelled"
        )
          await this.recover(1);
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
    await this.contextCommand(
      "Configure Endpoint (hub)",
      TRB_CONFIGURE_ENDPOINT,
    );
  }

  async configure(endpoints: EndpointInfo[]): Promise<void> {
    if (this.released) throw this.gone();
    const want = new Map<number, EndpointInfo>();
    for (const e of endpoints)
      if (e.type !== XFER_CONTROL) want.set(dci(e.address), e); // only the default pipe is a control endpoint here
    let add = 1; // the slot context
    let drop = 0;
    for (let i = 2; i < 32; i++) {
      const had = this.infos[i];
      const w = want.get(i);
      if (had !== null && (w === undefined || !sameEndpoint(had, w)))
        drop |= 1 << i;
      if (w !== undefined && (had === null || !sameEndpoint(had, w)))
        add |= 1 << i;
    }
    if (drop === 0 && add === 1) return;
    let entries = 1;
    for (let i = 2; i < 32; i++) if (want.has(i)) entries = i;
    // What's dropped stops: its transfers fail; its ring and streams are let go of once the controller has.
    const later: (() => void)[] = [];
    for (let i = 2; i < 32; i++) {
      if ((drop & (1 << i)) === 0) continue;
      later.push(
        this.dropEndpoint(
          i,
          new UsbError("cancelled", "its endpoint was dropped"),
        ),
      );
    }
    for (let i = 2; i < 32; i++)
      if ((add & (1 << i)) !== 0 && this.rings[i] === null)
        this.rings[i] = this.hc.takeRing();
    this.begin(drop, add, entries);
    for (const [i, e] of want) if ((add & (1 << i)) !== 0) this.describe(e);
    try {
      await this.contextCommand("Configure Endpoint", TRB_CONFIGURE_ENDPOINT);
    } catch (e) {
      // (It took none of it: what was added isn't there.)
      for (let i = 2; i < 32; i++)
        if ((add & (1 << i)) !== 0 && this.infos[i] === null)
          this.dropEndpoint(i, this.gone())();
      throw e;
    }
    for (const f of later) f();
    for (const [i, e] of want) this.infos[i] = e;
    this.entries = entries;
  }

  /** Endpoint `i` goes (it's dropped, or the device reset): what's in flight fails; how to let go of its memory, once the controller has. */
  private dropEndpoint(i: number, why: UsbError): () => void {
    for (const [key, f] of this.inFlight)
      if (key % 32 === i) this.hc.fail(f.trb, why);
    const r = this.rings[i];
    const st = this.streams[i];
    const b = this.buffers[i];
    this.rings[i] = null;
    this.streams[i] = null;
    this.buffers[i] = null;
    this.infos[i] = null;
    return () => {
      if (r !== null) this.hc.freeRings.push(r);
      if (st !== null)
        for (const sr of st.rings) if (sr !== null) this.hc.freeRings.push(sr);
      if (b !== null) this.hc.giveBuffer(b);
    };
  }

  /** Every endpoint but the default pipe goes; what's in flight on that fails too. */
  private dropAll(why: UsbError): (() => void)[] {
    const later: (() => void)[] = [];
    for (let i = 2; i < 32; i++)
      if (this.infos[i] !== null || this.rings[i] !== null)
        later.push(this.dropEndpoint(i, why));
    for (const [key, f] of this.inFlight)
      if (key % 32 === 1) this.hc.fail(f.trb, why);
    return later;
  }

  /** A configuration's endpoint, in the input context. */
  private describe(e: EndpointInfo): void {
    const i = dci(e.address);
    const type = EP_TYPES[e.type] + ((e.address & 0x80) !== 0 ? 4 : 0);
    const periodic = e.type === XFER_INTERRUPT || e.type === XFER_ISOCHRONOUS;
    // High speed: extra transactions per microframe; SuperSpeed: the burst.
    const burst =
      this.speed === "high" && periodic ? e.extraTransactions : e.maxBurst;
    this.endpoint(i, type, e.maxPacket, {
      interval: interval(e, this.speed),
      burst,
      avgTrb: periodic ? Math.min(e.maxPacket * (burst + 1), 1024) : 3072,
      esit: periodic ? e.maxPacket * (burst + 1) : 0,
    });
  }

  async setStreams(endpoints: number[], count: number): Promise<number> {
    if (this.released) throw this.gone();
    const max = this.hc.maxStreamArray;
    let streams = count;
    const indexes: number[] = [];
    for (const ep of endpoints) {
      const i = dci(ep);
      const info = this.infos[i];
      if (info === null || info.type !== XFER_BULK)
        throw new UsbError(
          "error",
          `endpoint ${hex(ep)} isn't a configured bulk endpoint`,
        );
      indexes.push(i);
      streams = Math.min(
        streams,
        info.maxStreams === 0 ? 0 : 2 ** info.maxStreams,
      );
    }
    // A linear primary stream array of 2^n entries, stream 0 reserved.
    if (count > 0 && max >= 4) streams = Math.min(streams, max - 1);
    else streams = 0;
    let add = 1;
    const old: ProducerRing[] = [];
    for (const i of indexes) {
      add |= 1 << i;
      const had = this.streams[i];
      if (had !== null) for (const r of had.rings) if (r !== null) old.push(r);
      this.streams[i] = null;
      if (streams === 0) continue;
      let entries = 4;
      while (entries < streams + 1) entries *= 2;
      const array = dmaChunk(entries * 16, 64, this.hc.below4G);
      const rings: (ProducerRing | null)[] = [null];
      for (let s = 1; s < entries; s++) {
        const r = s <= streams ? this.hc.takeRing() : null;
        rings.push(r);
        if (r !== null)
          array.w64(s * 16, r.dequeuePointer() + (SCT_PRIMARY << 1));
      }
      this.streams[i] = { array, rings };
    }
    this.begin(add & ~1, add, this.entries);
    for (const i of indexes) this.describe(this.infos[i] as EndpointInfo);
    await this.contextCommand(
      "Configure Endpoint (streams)",
      TRB_CONFIGURE_ENDPOINT,
    );
    this.hc.freeRings.push(...old);
    return streams;
  }

  /** The ring a transfer on endpoint `i` (stream `stream`) goes on. */
  private ringOf(i: number, stream: number, endpoint: number): ProducerRing {
    const st = this.streams[i];
    if (st !== null) {
      const r = st.rings[stream];
      if (stream < 1 || r === undefined || r === null)
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)} has no stream ${stream}`,
        );
      return r;
    }
    if (stream !== 0)
      throw new UsbError("error", `endpoint ${hex(endpoint)} has no streams`);
    const ring = this.rings[i];
    if (ring === null || this.infos[i] === null)
      throw new UsbError("error", `endpoint ${hex(endpoint)} isn't configured`);
    return ring;
  }

  transfer(
    endpoint: number,
    data: number | Uint8Array,
    options: TransferOptions = {},
  ): Promise<Uint8Array> {
    const i = dci(endpoint);
    const stream = options.stream ?? 0;
    return this.serial(i + stream * 32, async () => {
      if (this.released) throw this.gone();
      const ring = this.ringOf(i, stream, endpoint);
      const info = this.infos[i] as EndpointInfo;
      const dirIn = (endpoint & 0x80) !== 0;
      const len = typeof data === "number" ? data : data.length;
      if (dirIn !== (typeof data === "number"))
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)}: IN reads a length, OUT writes bytes`,
        );
      if (len > MAX_TRANSFER)
        throw new UsbError(
          "error",
          `transfers are limited to ${MAX_TRANSFER} bytes (${len} asked)`,
        );
      // A buffer per endpoint, or per transfer on a stream (several are in flight at once).
      let buf: DmaBuffer;
      if (stream === 0) {
        const had = this.buffers[i];
        if (had === null || had.size < len) {
          if (had !== null) this.hc.giveBuffer(had);
          this.buffers[i] = this.hc.takeBuffer(len);
        }
        buf = this.buffers[i] as DmaBuffer;
      } else buf = this.hc.takeBuffer(len);
      try {
        if (typeof data !== "number") buf.u8.set(data);
        // A TRB per piece that doesn't cross 64 KiB, chained; TD Size: the packets after it.
        const trbs: number[] = [];
        const lengths: number[] = [];
        let off = 0;
        do {
          const at = buf.phys + off;
          const n = Math.min(len - off, TRB_MAX - (at % TRB_MAX));
          const after = len - off - n;
          const last = after === 0;
          const tdSize = Math.min(
            31,
            Math.ceil(after / Math.max(1, info.maxPacket)),
          );
          trbs.push(
            ring.push(
              at % TWO_32,
              Math.floor(at / TWO_32),
              n | (tdSize << 17),
              (TRB_NORMAL << 10) | TRB_ISP | (last ? TRB_IOC : TRB_CHAIN),
            ),
          );
          lengths.push(n);
          off += n;
        } while (off < len);
        const done = this.hc.track(this.slot, ring, trbs, lengths, false);
        this.hc.ring(this.slot, i, stream);
        const residual = await this.guarded(
          i,
          stream,
          trbs[trbs.length - 1],
          done,
          options.ms,
        );
        dmaBarrier();
        return dirIn ? buf.u8.slice(0, len - residual) : new Uint8Array(0);
      } finally {
        if (stream !== 0) this.hc.giveBuffer(buf);
      }
    });
  }

  /** Settles as a transfer does; one that takes longer than `ms`, or that's cancelled, is called off. */
  private async guarded(
    index: number,
    stream: number,
    trb: number,
    done: Promise<number>,
    ms: number | undefined,
  ): Promise<number> {
    const key = index + stream * 32;
    const f: InFlight = { trb, stopping: null };
    this.inFlight.set(key, f);
    const late = ms === undefined ? null : timer(ms);
    if (late !== null)
      void late.done.then(
        () => void this.callingOff(index, stream, f, "timeout"),
      );
    try {
      return await done;
    } finally {
      late?.cancel();
      // (Before the next transfer goes on the ring: calling off moves its dequeue pointer.)
      if (f.stopping !== null) await f.stopping;
      if (this.inFlight.get(key) === f) this.inFlight.delete(key);
    }
  }

  private callingOff(
    index: number,
    stream: number,
    f: InFlight,
    status: UsbStatus,
  ): Promise<void> {
    if (f.stopping === null)
      f.stopping = this.callOff(index, stream, f.trb, status).catch(() => {});
    return f.stopping;
  }

  async cancel(endpoint: number, stream = 0): Promise<void> {
    const i = dci(endpoint);
    const f = this.inFlight.get(i + stream * 32);
    if (f !== undefined) await this.callingOff(i, stream, f, "cancelled");
  }

  /** A transfer that takes too long, or isn't wanted: the endpoint is stopped, and it taken off its ring. */
  private async callOff(
    index: number,
    stream: number,
    trb: number,
    status: UsbStatus,
  ): Promise<void> {
    try {
      if (this.released) return;
      const ep = (this.slot << 24) | (index << 16);
      if (this.state(index) === EP_RUNNING)
        await this.hc.run(
          "Stop Endpoint",
          0,
          0,
          (TRB_STOP_ENDPOINT << 10) | ep,
        );
      await this.skip(index, stream);
      // The endpoint's other streams go on.
      for (const key of this.inFlight.keys()) {
        const s = Math.floor(key / 32);
        if (key % 32 === index && s !== stream)
          this.hc.ring(this.slot, index, s);
      }
    } finally {
      this.hc.fail(
        trb,
        new UsbError(
          status,
          status === "timeout"
            ? "the transfer timed out"
            : "the transfer was called off",
        ),
      );
    }
  }

  /** An endpoint's state, as the controller last said. */
  private state(index: number): number {
    dmaBarrier();
    return this.output.r32(index * this.hc.contextSize) & 7;
  }

  /** A stopped endpoint's ring (a stream's) is taken up where the next transfer goes. */
  private async skip(index: number, stream: number): Promise<void> {
    const st = this.streams[index];
    const ring = st !== null ? st.rings[stream] : this.rings[index];
    if (ring === null || ring === undefined) return;
    const p = ring.dequeuePointer() + (st !== null ? SCT_PRIMARY << 1 : 0);
    await this.hc
      .command(
        p % TWO_32,
        Math.floor(p / TWO_32),
        stream << 16,
        (TRB_SET_TR_DEQUEUE << 10) | (this.slot << 24) | (index << 16),
      )
      .then((e) => {
        const code = e.status >>> 24;
        if (code !== COMPLETION_SUCCESS)
          throw new Error(`Set TR Dequeue Pointer: ${completionName(code)}`);
      });
    ring.retire();
  }

  /**
   * A cleared endpoint: one that's halted runs again (Reset Endpoint, then
   * its ring(s) taken up after what failed); another is configured anew.
   */
  private async recover(index: number): Promise<void> {
    if (
      this.released ||
      (this.rings[index] === null && this.streams[index] === null)
    )
      return;
    const ep = (this.slot << 24) | (index << 16);
    const state = this.state(index);
    const info = this.infos[index];
    if (state === EP_HALTED || info === null) {
      await this.hc.run(
        "Reset Endpoint",
        0,
        0,
        (TRB_RESET_ENDPOINT << 10) | ep,
      );
      const st = this.streams[index];
      if (st === null) return this.skip(index, 0);
      for (let s = 1; s < st.rings.length; s++)
        if (st.rings[s] !== null) await this.skip(index, s);
      return;
    }
    if (state === EP_RUNNING)
      await this.hc.run("Stop Endpoint", 0, 0, (TRB_STOP_ENDPOINT << 10) | ep);
    // Configured anew: its ring(s) start over (nothing's in flight: transfers are serialized with this).
    (this.rings[index] as ProducerRing | null)?.reset();
    const st = this.streams[index];
    if (st !== null) {
      for (let s = 1; s < st.rings.length; s++) {
        const r = st.rings[s];
        if (r === null) continue;
        r.reset();
        st.array.w64(s * 16, r.dequeuePointer() + (SCT_PRIMARY << 1));
      }
    }
    this.begin(1 << index, ((1 << index) | 1) >>> 0, this.entries);
    this.describe(info);
    await this.contextCommand("Configure Endpoint", TRB_CONFIGURE_ENDPOINT);
  }

  resetEndpoint(endpoint: number): Promise<void> {
    const i = dci(endpoint);
    return this.serial(i, () => this.recover(i));
  }

  /** The controller forgot it (it was reset): its memory is the next slot's. */
  forgotten(): void {
    if (this.released) return;
    this.released = true;
    this.giveBack();
  }

  private giveBack(): void {
    for (const f of this.dropAll(this.gone())) f();
    this.hc.freeSlots.push({
      input: this.input,
      output: this.output,
      ring: this.rings[1] as ProducerRing,
      control: this.buffers[1] as DmaBuffer,
    });
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    this.hc.failTransfers(this.slot, this.gone());
    try {
      await this.hc.run(
        "Disable Slot",
        0,
        0,
        (TRB_DISABLE_SLOT << 10) | (this.slot << 24),
      );
      // (Only once the controller let go of it.)
      this.giveBack();
    } finally {
      (this.hc.dcbaa as DmaBuffer).w64(this.slot * 8, 0);
      if (this.hc.slots.get(this.slot) === this)
        this.hc.slots.delete(this.slot);
    }
  }
}

export const xhciDriver: Driver = {
  name: "xhci",
  matches: [{ pci: { classCode: 0x0c, subclass: 0x03, progIf: 0x30 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const x = new Xhci(dev);
    const ready = x.bringUp().then(
      () => {},
      (e: unknown) => {
        dev.problem = `xhci: ${e instanceof Error ? e.message : String(e)}`;
        print(`xhci ${dev.name}: ${dev.problem}`);
        x.stop();
      },
    );
    return {
      status: () => x.status(),
      remove: () => x.stop(),
      ready,
    };
  },
};
