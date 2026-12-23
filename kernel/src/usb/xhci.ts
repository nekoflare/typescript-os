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
// route an Intel chipset's ports to it rather than to EHCI; run it; power
// its ports; a No-Op command is the self-test. It all happens in async code
// (waiting on registers with hw/wait.ts's sleep, on commands through their
// completion events), so the boot waits on `ready`. A host controller or
// host system error later resets it and starts it again (its devices are
// enumerated anew), up to three times. A command that takes too long is
// aborted, and the ring goes on with the next; a controller that can't
// abort it is started again too.
//
// To the USB core (core.ts) it's a HostController (hcd.ts): root ports,
// and a device slot per device (XhciDevice, an HcDevice) with an input and
// an output device context and a transfer ring per endpoint (per stream,
// on one with streams). Addressing is the controller's (Address Device
// sends SET_ADDRESS itself). Data goes through DMA buffers of its own: the
// core only sees bytes. What a slot had is kept, once it's disabled, for
// the next device's.
//
// Any number of transfers may be on an endpoint's ring: each is one TD (an
// isochronous transfer a TD a packet), its first TRB handed over last so
// the controller never sees half of one. A transfer that fails with the
// endpoint halted (a stall, babble, a transaction error) fails what was
// queued after it too, and the endpoint stays halted until the core
// clears it; a transaction error, which may only have been a disturbance,
// is first tried again in place (a soft retry). One that's called off
// (cancel, a timeout) has the endpoint stopped and is taken off the ring:
// at its head by moving the dequeue pointer past it, elsewhere by turning
// it into No-Ops; the rest goes on.
//
// Controllers that need it are worked around, by their PCI IDs (QUIRKS,
// and the usbhc.quirks= boot option: "8086:8c31:intx+nostreams"). Parts
// are derived from FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { Phys, hex } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { COMMAND_BUS_MASTER, pciCommand } from "@/hw/pci/pci";
import { sleep, timer } from "@/hw/wait";
import { Repowers, usbAddHost, usbDropHost } from "./core";
import {
  CONTROL_MS,
  MAX_TRANSFER,
  UsbError,
  XFER_BULK,
  XFER_CONTROL,
  XFER_INTERRUPT,
  XFER_ISOCHRONOUS,
  isSuperSpeed,
} from "./hcd";
import type {
  EndpointInfo,
  HcDevice,
  HostController,
  HubInfo,
  IsoOptions,
  IsoResult,
  PortState,
  Setup,
  TransferOptions,
  UsbRoute,
  UsbSpeed,
  UsbStatus,
} from "./hcd";
import { HC_QUIRK_NAMES, quirksOf } from "./quirks";
import type { HcQuirk } from "./quirks";

// ---------------------------------------------------------------- registers

// Capability registers, from BAR 0.
const CAPLENGTH = 0x00; // HCIVERSION in its upper half
const HCSPARAMS1 = 0x04;
const HCSPARAMS2 = 0x08;
const HCCPARAMS1 = 0x10;
const HCCPARAMS1_PPC = 1 << 3; // port power control
const DBOFF = 0x14;
const RTSOFF = 0x18;

// Operational registers, from CAPLENGTH.
const USBCMD = 0x00;
const USBSTS = 0x04;
const PAGESIZE = 0x08;
const CRCR = 0x18;
const CRCR_CA = 1 << 2; // command abort
const CRCR_CRR = 1 << 3; // command ring running
const DCBAAP = 0x30;
const DNCTRL = 0x14;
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

// The microframe index and interrupter 0, from RTSOFF.
const MFINDEX = 0x00;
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
const PORT_PLC_MASK = PORT_PLC;
const PORT_KEEP = 0x0e00ffe9; // CCS, OCA, PLS, PP, speed, PIC, WCE/WDE/WOE (and CAS, DR below)
const PORT_CAS = 1 << 24; // cold attach: a USB 3 device it couldn't train a link with
const PORT_RO_HIGH = PORT_CAS | (1 << 30); // CAS, DR
const PORT_CHANGES = 0x00fe0000; // CSC, PEC, WRC, OCC, PRC, PLC, CEC
const PLS_SHIFT = 5;
const PLS_MASK = 0xf << PLS_SHIFT;
// Port link states.
const PLS_U0 = 0;
const PLS_U3 = 3;
const PLS_RX_DETECT = 5;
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
export const TRB_ISOCH = 5;
export const TRB_LINK = 6;
export const TRB_NOOP = 8;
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
const TRB_BEI = 1 << 9; // block the event's interrupt
export const TRB_TSP = 1 << 9; // Reset Endpoint: its transfer's state is kept, for a soft retry
export const TRB_SP = 1 << 23; // Stop Endpoint: its port is about to be suspended
const TRB_DIR_IN = 1 << 16;
const TRB_SIA = 1 << 31; // isochronous: start as soon as possible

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
  18: "bandwidth overrun",
  19: "context state error",
  21: "event ring full",
  23: "missed service",
  24: "command ring stopped",
  25: "command aborted",
  26: "stopped",
  27: "stopped, length invalid",
  28: "stopped, short packet",
  31: "isochronous buffer overrun",
  35: "secondary bandwidth error",
  36: "split transaction error",
};
export const COMPLETION_SUCCESS = 1;
const COMPLETION_TRANSACTION = 4;
const COMPLETION_SLOT_NOT_ENABLED = 11;
const COMPLETION_SHORT_PACKET = 13;
const COMPLETION_RING_UNDERRUN = 14;
const COMPLETION_RING_OVERRUN = 15;
const COMPLETION_MISSED_SERVICE = 23;
const COMPLETION_RING_STOPPED = 24;
const COMPLETION_ABORTED = 25;
const COMPLETION_STOPPED = 26;
const COMPLETION_STOPPED_SHORT = 28;

function usbStatus(code: number): UsbStatus {
  switch (code) {
    case 6:
      return "stall";
    case 3:
      return "babble";
    case 4:
    case 36:
      return "transaction";
    case 2:
      return "data buffer";
    case 18:
    case 31:
      return "overrun";
    case 23:
      return "missed";
    case 8:
    case 35:
      return "bandwidth";
  }
  return "error";
}

/** What leaves the endpoint halted (xHCI 4.10.2: stall, babble, transaction errors, split transaction errors). */
const halting = (code: number): boolean =>
  code === 6 || code === 3 || code === 4 || code === 36;

/** A completion code's name. */
export function completionName(code: number): string {
  return COMPLETION[code] ?? `completion code ${code}`;
}

// PORTSC's and the slot context's speed IDs (the default Protocol Speed IDs, xHCI 7.2.1).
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
  "super++": 5,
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
/** The event ring, one segment (all of the segment table that some controllers take). */
const EVENT_TRBS = 1024;

/** What's off about controllers, by their PCI vendor and device IDs. */
const QUIRKS: Readonly<Record<string, readonly HcQuirk[]>> = {
  "1022:43b9": ["nosoftretry"], // AMD Promontory (300 series chipsets)
  "1022:43bb": ["nosoftretry"], // AMD Promontory (300 series chipsets)
  "1033:0194": ["no64bit"], // NEC uPD720200
  "1106:3432": ["nostreams"], // VIA VL80x
  "1912:0014": ["no64bit"], // Renesas uPD720201
  "1b21:1042": ["nostreams"], // ASMedia ASM1042
  "1b21:1142": ["no64bit"], // ASMedia ASM1042A
  "1b6f:7023": ["nostreams"], // Etron EJ168
  "1b6f:7052": ["nostreams"], // Etron EJ188
  "1b73:1000": ["intx", "nostreams"], // Fresco Logic FL1000
  "1b73:1009": ["nostreams"], // Fresco Logic FL1009
  "1b73:1400": ["intx"], // Fresco Logic FL1400
  "8086:0f35": ["portrouting", "ctrlstep", "slowimod"], // Intel Bay Trail
  "8086:9c31": ["portrouting", "ctrlstep", "slowimod"], // Intel Lynx Point-LP
  "8086:1e31": ["portrouting", "ctrlstep", "slowimod"], // Intel Panther Point
  "8086:8c31": ["portrouting", "ctrlstep", "slowimod"], // Intel Lynx Point
  "8086:8cb1": ["portrouting", "ctrlstep", "slowimod"], // Intel Wildcat Point
  "8086:9cb1": ["portrouting", "ctrlstep", "slowimod"], // Intel Wildcat Point-LP
};

/** How long to wait for the controller's reset and state changes (ms). */
const TIMEOUT = 1000;
/** How long the firmware gets to let go of it (ms), and the pause after a reset before it's looked at. */
const HANDOFF_MS = 5000;
const RESET_SETTLE = 10;
/** How long none of its registers is touched once a reset has begun (ms): Intel's may hang the machine if one is. */
const RESET_QUIET = 1;
/** After its ports are powered: a SuperSpeed port's receiver detection may take up to 120 ms before it shows a device (ms). */
const RECONNECT_MS = 180;
/** Interrupt moderation (250 ns units): 8000 interrupts a second, or 4000 ("slowimod"). */
const IMOD_DEFAULT = 500;
const IMOD_LP = 1016;
/** How long a command may take before it's aborted (ms), as Linux's. */
const COMMAND_MS = 5000;
/** The commands transfers can't be called off, or an endpoint cleared, without: a controller they never end on is started again. */
const ENDPOINT_COMMANDS: readonly number[] = [
  TRB_RESET_ENDPOINT,
  TRB_STOP_ENDPOINT,
  TRB_SET_TR_DEQUEUE,
];
/** How many times a transfer that failed with a transaction error is tried again in place. */
const SOFT_RETRIES = 3;
/** How many times a controller that failed is started again. */
const RESTARTS = 3;
/** A controller that ran this long since it was started gets its RESTARTS again (ms). */
const RESTART_WINDOW = 10 * 60000;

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

  /** How many TRBs go before the next link. */
  beforeLink(): number {
    return SEGMENT_TRBS - 1 - this.enqueue;
  }

  /** The TRB a dequeue pointer means: one at a link, what the link leads to. */
  landing(at: number): number {
    const n = this.segments.length;
    for (let i = 0; i < n; i++)
      if (at === this.segments[i].phys + (SEGMENT_TRBS - 1) * 16)
        return this.segments[(i + 1) % n].phys;
    return at;
  }

  /** The controller is done with `n` of its TRBs (all of them: everything). */
  retire(n = Infinity): void {
    this.used = Math.max(0, this.used - n);
  }

  /**
   * Puts a TRB on the ring (the cycle bit is the ring's); its physical
   * address. Throws if it's full. A TD that goes on past a link TRB has the
   * link chained into it (TRB_CHAIN in `control`). `hold`: it's written
   * with the other cycle bit, not the controller's until give() (a TD's
   * first TRB, so the controller never sees part of one).
   */
  push(
    p0: number,
    p1: number,
    status: number,
    control: number,
    hold = false,
  ): number {
    if (this.used >= this.capacity)
      throw new UsbError("error", "the ring is full");
    this.used++;
    const m = this.segments[this.seg];
    const off = this.enqueue * 16;
    m.w32(off, p0);
    m.w32(off + 4, p1);
    m.w32(off + 8, status);
    dmaBarrier(); // the rest before the cycle bit hands it over
    this.heldCycle = this.cycle;
    m.w32(
      off + 12,
      (control & ~TRB_CYCLE) | (hold ? this.cycle ^ 1 : this.cycle),
    );
    if (++this.enqueue === SEGMENT_TRBS - 1) {
      // The link TRB: hand it over too, and go on in the next segment (round with the other cycle after the last).
      const link = this.enqueue * 16;
      dmaBarrier();
      m.w32(
        link + 12,
        (m.r32(link + 12) & ~(TRB_CYCLE | TRB_CHAIN)) |
          (control & TRB_CHAIN) |
          this.cycle,
      );
      this.enqueue = 0;
      if (++this.seg === this.segments.length) {
        this.seg = 0;
        this.cycle ^= 1;
      }
    }
    return m.phys + off;
  }

  /** The cycle bit the last push gave its TRB (what give() hands it over with). */
  heldCycle = 1;

  /** Hands over a TRB push() held (written with `cycle`, push's heldCycle then). */
  give(at: number, cycle: number): void {
    const m = this.segments.find((x) => at >= x.phys && at < x.phys + x.size);
    if (m === undefined) return;
    const off = at - m.phys + 12;
    dmaBarrier();
    m.w32(off, (m.r32(off) & ~TRB_CYCLE) | cycle);
  }

  /** Turns a TRB on the ring into a No-Op (its cycle and chain bits kept, no event): a transfer called off where the controller hasn't come yet. */
  noop(at: number): void {
    const m = this.segments.find((x) => at >= x.phys && at < x.phys + x.size);
    if (m === undefined) return;
    const off = at - m.phys + 12;
    const c = m.r32(off);
    m.w32(off, (c & (TRB_CYCLE | TRB_CHAIN)) | (TRB_NOOP << 10));
  }
}

// ---------------------------------------------------------------- the controller

type Protocol = {
  major: number;
  minor: number;
  first: number;
  count: number;
  slotType: number;
  /** Protocol Speed IDs it defines (xHCI 7.2.1): ID -> bits a second (none: the default IDs). */
  psi: Map<number, number>;
};

/** A transfer on a ring: its TRBs, and what it waits for. */
export type Transfer = {
  device: XhciDevice;
  /** Its endpoint's device context index, + 32 x its stream. */
  key: number;
  ring: ProducerRing;
  trbs: number[];
  /** Each TRB's length, and whether it ends a TD (isochronous: a packet). */
  lengths: number[];
  ends: boolean[];
  kind: "control" | "normal" | "isochronous";
  /** Its first TRB's address with its cycle bit: a dequeue pointer to it. */
  start: number;
  /** Bytes not transferred, from a short packet's event. */
  residual: number;
  /** How many times it was tried again in place after a transaction error. */
  retries: number;
  shortNotOk: boolean;
  /** Isochronous: each packet's bytes and completion code, once it's known. */
  packets: ({ bytes: number; code: number } | null)[];
  /** CTRL_STEP: the status stage, written but not handed over until the data stage is done. */
  held: { at: number; cycle: number } | null;
  /** To be called off with this, once its endpoint is stopped (a timeout, cancel, an error that didn't halt it). */
  doom: UsbError | null;
  /** Settled; its TRBs may still be on the ring (turned into No-Ops), for the controller to pass. */
  done: boolean;
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
};

type Command = {
  /** Its TRB's last word: what it is. */
  control: number;
  /** It took too long, and was aborted. */
  aborted: boolean;
  resolve: (e: XhciEvent) => void;
  reject: (e: Error) => void;
};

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
  private events: DmaBuffer | null = null;
  private erst: DmaBuffer | null = null;
  private dequeue = 0;
  private eventCycle = 1;
  /** Commands on the ring waiting for their completion event, by their TRB's address, the oldest first. */
  private readonly pending = new Map<number, Command>();
  /** What times the oldest of them (or its abort). */
  private commandTimer: { cancel(): void } | null = null;
  /** The command ring is being stopped, to abort the oldest. */
  private aborting = false;
  /** Transfers in flight, by each of their TRBs' addresses. */
  readonly transfers = new Map<number, Transfer>();
  /** The slots there are, by number. */
  readonly slots = new Map<number, XhciDevice>();
  /** What disabled slots had, and transfer buffers that were let go of, by size. */
  readonly freeSlots: SlotMemory[] = [];
  readonly freeRings: ProducerRing[] = [];
  readonly freeBuffers = new Map<number, DmaBuffer[]>();
  /** What's off about it (QUIRKS, and the usbhc.quirks= boot option). */
  readonly quirks: Set<HcQuirk>;
  /** The frame count: MFINDEX's frame when it was last looked at, and the frames before its last wrap. */
  private frameLast = 0;
  private frameBase = 0;
  /** How many times each port's connection changed (an event's CSC), and how many of them the core was told. */
  private readonly connectChanges: number[] = [];
  private readonly connectSeen: number[] = [];
  private state = "starting";
  private restarts = 0;
  private restarting = false;
  /** When it was last started. */
  private runningSince = 0;
  /** When root ports that lost their power to over-currents get it back. */
  private readonly repowers: Repowers;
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
    this.repowers = new Repowers(this.name);
    dev.pciEnable(false); // its BARs decode (bus mastering waits for the reset)
    this.cap = dev.memBar(0);
    // CAPLENGTH and HCIVERSION are read together: some controllers (QEMU's) only answer dword reads.
    const first = this.cap.u32(CAPLENGTH);
    if (first === 0xffffffff) throw new Error("it doesn't answer");
    const capLength = first & 0xff;
    this.version = first >>> 16;
    const p1 = this.cap.u32(HCSPARAMS1);
    this.maxSlots = p1 & 0xff;
    this.maxPorts = p1 >>> 24;
    if (this.maxPorts === 0) throw new Error("it says it has no ports");
    // Its registers, which have to be in its BAR: an offset that isn't is no offset.
    const inBar = (what: string, offset: number, length: number): Phys => {
      if (offset + length > this.cap.length)
        throw new Error(`it says its ${what} registers are outside its BAR`);
      return new Phys(this.cap.base + offset, length, true);
    };
    this.op = inBar("operational", capLength, PORTSC + this.maxPorts * 16);
    this.rt = inBar("runtime", (this.cap.u32(RTSOFF) & ~0x1f) >>> 0, 0x40);
    this.db = inBar(
      "doorbell",
      (this.cap.u32(DBOFF) & ~3) >>> 0,
      4 * (this.maxSlots + 1),
    );
    const c1 = this.cap.u32(HCCPARAMS1);
    this.ac64 = (c1 & 1) !== 0;
    this.bigContexts = (c1 & 4) !== 0;
    const psa = (c1 >>> 12) & 0xf;
    const pci = dev.pci;
    this.quirks =
      pci === null
        ? new Set()
        : quirksOf(
            QUIRKS,
            HC_QUIRK_NAMES,
            "usbhc.quirks",
            pci.vendorId,
            pci.deviceId,
          );
    this.maxStreamArray =
      psa === 0 || this.quirks.has("nostreams") ? 0 : 2 ** (psa + 1);
    for (let p = 0; p <= this.maxPorts; p++) {
      this.connectChanges.push(0);
      this.connectSeen.push(0);
    }
  }

  get below4G(): boolean {
    return !this.ac64 || this.quirks.has("no64bit");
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

  /** Sleeps; throws if it was removed meanwhile, so that a start that waits goes no further. */
  private async pause(ms: number): Promise<void> {
    await sleep(ms);
    if (this.dead) throw new Error("it was removed");
  }

  /** Waits until (register & mask) === value, polling every millisecond; throws after `ms`. */
  private async until(
    regs: Phys,
    reg: number,
    mask: number,
    value: number,
    what: string,
    ms = TIMEOUT,
  ): Promise<void> {
    for (let waited = 0; ; waited++) {
      const v = regs.u32(reg);
      if (v === 0xffffffff) throw new Error("it doesn't answer (removed?)");
      if ((v & mask) === value) return;
      if (waited >= ms) throw new Error(`timed out waiting for ${what}`);
      await this.pause(1);
    }
  }

  /** Takes it from the firmware, which may be using it to emulate PS/2 (USB Legacy Support). */
  private async fromBios(): Promise<void> {
    this.protocols.length = 0;
    for (const [id, off] of this.extendedCapabilities()) {
      if (id === XCAP_LEGACY) {
        if (this.quirks.has("nohandoff")) continue;
        // (Its owner is said whether or not the BIOS had it, xHCI 4.22.1.)
        const v = this.cap.u32(off);
        this.cap.w32(off, v | LEGACY_OS_OWNED);
        if ((v & LEGACY_BIOS_OWNED) !== 0) {
          try {
            await this.until(
              this.cap,
              off,
              LEGACY_BIOS_OWNED,
              0,
              "the BIOS to let go",
              HANDOFF_MS,
            );
          } catch (e) {
            if (this.dead) throw e;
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
        // Its Protocol Speed IDs: the ID, then the rate as a mantissa and a power of 1000 (b/s to Gb/s).
        const psi = new Map<number, number>();
        for (let i = 0; i < ports >>> 28; i++) {
          const d = this.cap.u32(off + 16 + 4 * i);
          psi.set(d & 0xf, (d >>> 16) * 1000 ** ((d >>> 4) & 3));
        }
        this.protocols.push({
          major: v >>> 24,
          minor: (v >>> 16) & 0xff,
          first: ports & 0xff,
          count: (ports >>> 8) & 0xff,
          slotType: this.cap.u32(off + 12) & 0x1f,
          psi,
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
    await this.pause(RESET_QUIET);
    await this.until(this.op, USBCMD, CMD_RESET, 0, "the reset");
    await this.pause(RESET_SETTLE);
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
    this.op.w32(DNCTRL, 0);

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
      this.events = within64K(EVENT_TRBS * 16, below4G);
      this.erst = dmaChunk(16, 64, below4G);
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

    // The event ring: its one segment, in the segment table.
    const erst = this.erst as DmaBuffer;
    const events = this.events as DmaBuffer;
    events.clear();
    erst.w64(0, events.phys);
    erst.w32(8, EVENT_TRBS);
    this.dequeue = 0;
    this.eventCycle = 1;
    this.rt.w32(ERSTSZ, (this.rt.u32(ERSTSZ) & ~0xffff) | 1);
    this.w64(this.rt, ERDP, events.phys);
    this.w64(this.rt, ERSTBA, erst.phys);

    // Interrupter 0, moderated.
    if (this.irq === null)
      this.irq = pciVectors(this.dev, "xhci", () => this.service(), {
        max: 1,
        kinds: this.quirks.has("intx") ? ["intx"] : undefined,
      });
    this.rt.w32(IMOD, this.quirks.has("slowimod") ? IMOD_LP : IMOD_DEFAULT);
    this.rt.w32(IMAN, IMAN_IE | IMAN_IP);
    this.op.w32(USBSTS, STS_EINT | STS_PCD | STS_HSE);
    // An Intel chipset's ports go to the EHCI controller until they're
    // switched over: every one that can be (USB3_PSSEN from USB3PRM,
    // XUSB2PR from XUSB2PRM: Intel's 9 Series PCH datasheet, 16.1.36-39).
    const pci = this.dev.pci;
    if (pci !== null && this.quirks.has("portrouting")) {
      pci.config.w32(0xd8, pci.config.u32(0xdc));
      pci.config.w32(0xd0, pci.config.u32(0xd4));
    }
    this.op.w32(USBCMD, CMD_RUN | CMD_INTE | CMD_HSEE);
    await this.until(this.op, USBSTS, STS_HALTED, 0, "the controller to run");
    this.frameLast = 0;

    // Self-test: a No-Op command, completed through the event ring and the interrupt.
    const nop = await this.command(0, 0, 0, TRB_NOOP_COMMAND << 10);
    const code = nop.status >>> 24;
    if (code !== COMPLETION_SUCCESS)
      throw new Error(`No-Op command: ${completionName(code)}`);
    // Ports that need it are powered (they take 20 ms to settle: USB 2.0 7.1.7.3).
    if (this.cap.u32(HCCPARAMS1) & HCCPARAMS1_PPC) {
      let powered = false;
      for (let p = 1; p <= this.maxPorts; p++)
        if ((this.portStatus(p) & PORT_PP) === 0) {
          this.portWrite(p, PORT_PP);
          powered = true;
        }
      if (powered) await this.pause(20);
    }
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
      this.pending.set(at, { control, aborted: false, resolve, reject });
      if (this.pending.size === 1) this.timeCommand();
      // (A ring that's stopping for an abort is started again once it has.)
      if (!this.aborting) this.commandDoorbell();
    });
  }

  private commandDoorbell(): void {
    dmaBarrier();
    this.db.w32(0, 0);
  }

  /** The oldest command on the ring is the one the controller is at: it's timed from now on (commands run one after another, xHCI 4.6.1). */
  private timeCommand(): void {
    this.commandTimer?.cancel();
    this.commandTimer = null;
    if (this.pending.size === 0) return;
    const late = timer(COMMAND_MS);
    this.commandTimer = late;
    void late.done.then(() => {
      if (this.commandTimer === late) this.commandLate();
    });
  }

  /**
   * The oldest command isn't done after COMMAND_MS: it's aborted, which
   * stops the ring (xHCI 4.6.1.2). The controller is started again where
   * that isn't done in time either, where the ring wasn't running, or the
   * command was aborted before, and where nothing goes on without it.
   */
  private commandLate(): void {
    const c = [...this.pending.values()][0];
    if (c === undefined || this.dead) return;
    if (
      this.aborting ||
      c.aborted ||
      ENDPOINT_COMMANDS.includes((c.control >>> 10) & 0x3f) ||
      (this.op.u32(CRCR) & CRCR_CRR) === 0
    ) {
      const why = this.aborting
        ? "a command couldn't be aborted"
        : "a command never finished";
      // (While it's being started, the start fails, and is tried again.)
      if (this.starting) this.failCommands(why);
      else void this.restart(why);
      return;
    }
    print(
      `xhci ${this.dev.name}: a command took over ${COMMAND_MS / 1000} s: aborting it`,
    );
    c.aborted = true;
    this.aborting = true;
    // (Both halves are written, as some take it only then: the upper one is
    // the ring's, which it keeps should the ring have stopped by itself.)
    const ring = (this.commands as ProducerRing).phys;
    this.w64(this.op, CRCR, ring - (ring % TWO_32) + CRCR_CA);
    this.timeCommand();
  }

  /** Every command fails: those on the ring, and those waiting for room on it. */
  private failCommands(why: string): void {
    this.aborting = false;
    const all = [...this.pending.values()];
    this.pending.clear();
    this.timeCommand();
    for (const c of all) c.reject(new Error(why));
    for (const w of this.roomWaiters.splice(0)) w();
  }

  /** A command's completion event, or the ring's having stopped. */
  private commandDone(e: XhciEvent): void {
    if (e.status >>> 24 === COMPLETION_RING_STOPPED) {
      // It stopped for an abort, at the command the event names, which
      // hasn't run: the doorbell has it go on there (xHCI 4.6.1.1).
      this.aborting = false;
      this.timeCommand();
      if (this.pending.size > 0) this.commandDoorbell();
      return;
    }
    const at = e.p1 * TWO_32 + e.p0;
    if (!this.pending.has(at)) {
      print(
        `xhci ${this.dev.name}: completion for a command it wasn't given (${hex(at)})`,
      );
      return;
    }
    // (Those before it that never said so are done too: taken as aborted.)
    for (const [a, c] of [...this.pending]) {
      this.pending.delete(a);
      (this.commands as ProducerRing).retire(1);
      this.roomWaiters.shift()?.();
      c.resolve(a === at ? e : { ...e, status: COMPLETION_ABORTED << 24 });
      if (a === at) break;
    }
    // (While the ring's being stopped, that's what is timed.)
    if (!this.aborting) this.timeCommand();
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

  /** The frame (1 ms) it's in: MFINDEX's frame (11 bits, xHCI 5.5.1), counted on past its wraps (it's looked at more often than every 2 s while it matters: each interrupt). */
  frameNumber(): number {
    const f = (this.rt.u32(MFINDEX) >>> 3) & 0x7ff;
    if (f < this.frameLast) this.frameBase = (this.frameBase + 0x800) % TWO_32;
    this.frameLast = f;
    return (this.frameBase + f) % TWO_32;
  }

  /** The interrupt: acknowledges it and handles every event on the ring. */
  service(): void {
    const events = this.events;
    if (events === null || this.dead) return;
    const sts = this.op.u32(USBSTS);
    if (sts === 0xffffffff) {
      // (Its registers read all ones: it isn't there any more.)
      print(`xhci ${this.dev.name}: it doesn't answer: removed?`);
      this.stop("it doesn't answer");
      return;
    }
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
    this.frameNumber();
    let handled = 0;
    for (;;) {
      dmaBarrier(); // read it afresh: the controller writes it
      const off = this.dequeue * 16;
      const control = events.r32(off + 12);
      if ((control & TRB_CYCLE) !== this.eventCycle) break;
      dmaBarrier(); // the rest of it only counts once the cycle bit says so
      this.event({
        type: (control >>> 10) & 0x3f,
        p0: events.r32(off),
        p1: events.r32(off + 4),
        status: events.r32(off + 8),
        control: events.r32(off + 12),
      });
      handled++;
      if (++this.dequeue === EVENT_TRBS) {
        this.dequeue = 0;
        this.eventCycle ^= 1;
      }
    }
    this.eventCount += handled;
    // Tell it how far we got (and clear Event Handler Busy).
    this.w64(this.rt, ERDP, events.phys + this.dequeue * 16 + ERDP_EHB);
  }

  private event(e: XhciEvent): void {
    if (e.type === TRB_COMMAND_COMPLETION) this.commandDone(e);
    else if (e.type === TRB_TRANSFER_EVENT) {
      const at = e.p1 * TWO_32 + e.p0;
      const code = e.status >>> 24;
      const t = this.transfers.get(at);
      if (t !== undefined)
        t.device.completed(t, t.trbs.indexOf(at), code, e.status & 0xffffff);
      // (No transfer's TRB: one that's settled already, or none at all.)
      else
        this.slots
          .get(e.control >>> 24)
          ?.eventWithout((e.control >>> 16) & 0x1f, code);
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
      // (Event Ring Full: it waits for room, and loses nothing, xHCI 4.9.4.)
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

  /**
   * A port's change bits: cleared, and what they mean seen to, until none
   * is left: the port only sends another event for the first that's set
   * after that (xHCI 4.19.2), so none for one that comes meanwhile.
   */
  private portEvent(n: number): void {
    for (let round = 0; round < 16; round++) {
      const v = this.portStatus(n);
      if (v === 0xffffffff || (v & PORT_CHANGES) === 0) return;
      this.portWrite(n, v & PORT_CHANGES);
      this.portChanged(n, v);
    }
  }

  /** What changed on port `n`, whose PORTSC was `v` then (a remote wakeup finished, power back after an over-current). */
  private portChanged(n: number, v: number): void {
    if (v & PORT_CSC) this.connectChanges[n]++;
    if (v & PORT_OCC) {
      print(
        `xhci ${this.dev.name}: port ${n}: ${v & PORT_OCA ? "over-current" : "over-current gone"}`,
      );
      // The port lost its power: it gets it back once that's over.
      if ((v & PORT_OCA) === 0 && (v & PORT_PP) === 0)
        void this.repower(n, this.repowers.delay(n));
    }
    // A device woke itself up: a USB 2 port signals resume, which software
    // ends after 20 ms; a USB 3 one is put in U0 at once (xHCI 4.15.2.3).
    if (v & PORT_PLC && (v & PLS_MASK) >>> PLS_SHIFT === PLS_RESUME) {
      if (this.superSpeedPort(n))
        this.portWrite(
          n,
          PORT_LWS | (PLS_U0 << PLS_SHIFT),
          PORT_KEEP & ~PLS_MASK,
        );
      else void this.finishResume(n);
    }
  }

  private async repower(n: number, wait: number): Promise<void> {
    await sleep(100 + wait);
    if (this.dead || (this.portStatus(n) & PORT_OCA) !== 0) return;
    this.portWrite(n, PORT_PP);
    this.repowers.powered(n);
  }

  private async finishResume(n: number): Promise<void> {
    await sleep(20);
    if (this.dead) return;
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

  superSpeedPort(port: number): boolean {
    const p = this.protocolOf(port);
    return p !== null && p.major >= 3;
  }

  /**
   * Whether a USB 3 port's link is stuck where only a warm reset brings
   * back what's on it (xHCI 4.19.1.2, 4.19.8): SS.Inactive, compliance
   * mode, or a device it couldn't train with when it was attached (CAS).
   * There's something there then, whatever CCS says.
   */
  private stuck(port: number, v: number): boolean {
    const pls = (v & PLS_MASK) >>> PLS_SHIFT;
    return (
      this.superSpeedPort(port) &&
      (v & PORT_PP) !== 0 &&
      (pls === PLS_INACTIVE || pls === PLS_COMPLIANCE || (v & PORT_CAS) !== 0)
    );
  }

  portState(port: number): PortState {
    const v = this.portStatus(port);
    const present = (v & PORT_CCS) !== 0;
    const connected = present || this.stuck(port, v);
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
      speed: present ? this.speedOf(port, (v >>> 10) & 0xf) : null,
      suspended: (v & PORT_PED) !== 0 && (pls === PLS_U3 || pls === PLS_RESUME),
      overCurrent: (v & PORT_OCA) !== 0,
      changed,
    };
  }

  /** What a port's speed ID means: the default IDs, or what its protocol's PSIs say (by the rate). */
  private speedOf(port: number, id: number): UsbSpeed | null {
    const p = this.protocolOf(port);
    const rate = p?.psi.get(id);
    if (p === undefined || p === null || rate === undefined)
      return SPEEDS[id] ?? (id > 5 ? "super++" : null);
    if (p.major < 3)
      return rate <= 1.5e6 ? "low" : rate <= 12e6 ? "full" : "high";
    return rate <= 5e9 ? "super" : rate <= 10e9 ? "super+" : "super++";
  }

  /** The speed ID a port has now (what a slot context of a device on it says). */
  portSpeedId(port: number): number {
    return (this.portStatus(port) >>> 10) & 0xf;
  }

  private protocolOf(port: number): Protocol | null {
    return (
      this.protocols.find((x) => port >= x.first && port < x.first + x.count) ??
      null
    );
  }

  /** Waits up to `ms` for port `port`'s reset to end with it enabled: its speed, or null if nothing's there any more (after a warm reset, a device may only show once its link has trained). */
  private async resetDone(
    port: number,
    ms: number,
    warm = false,
  ): Promise<UsbSpeed | null | undefined> {
    for (let waited = 0; waited < ms; waited++) {
      const now = this.portStatus(port);
      if ((now & PORT_CCS) === 0 && !warm && !this.stuck(port, now))
        return null;
      if ((now & (PORT_PR | PORT_WPR)) === 0 && (now & PORT_PED) !== 0)
        return this.speedOf(port, (now >>> 10) & 0xf);
      await sleep(1);
    }
    return undefined;
  }

  async resetPort(port: number): Promise<UsbSpeed | null> {
    const v = this.portStatus(port);
    const stuck = this.stuck(port, v);
    if ((v & PORT_CCS) === 0 && !stuck) return null;
    if (!this.superSpeedPort(port)) {
      this.portWrite(port, PORT_PR);
      return (await this.resetDone(port, 500)) ?? null;
    }
    // USB 3 ports enable themselves once the link trains; one that's enabled
    // gets a hot reset (PR) to start the device over; a link that's stuck or
    // never trains, a warm reset (WPR).
    const pls = (v & PLS_MASK) >>> PLS_SHIFT;
    if (!stuck) {
      if (v & PORT_PED) this.portWrite(port, PORT_PR);
      const speed = await this.resetDone(port, 500);
      if (speed !== undefined) return speed;
    }
    print(
      `xhci ${this.dev.name}: port ${port}: ${pls === PLS_INACTIVE ? "link inactive" : pls === PLS_COMPLIANCE ? "link in compliance mode" : "link didn't train"}: a warm reset`,
    );
    this.portWrite(port, PORT_WPR);
    return (await this.resetDone(port, 500, true)) ?? null;
  }

  /**
   * A USB 3 port's device then goes on as a USB 2 one, on the port beside
   * it (its link is in SS.Disabled: USB 3.2 7.5.1). The port is left that
   * way, whatever's plugged in, until detectPort.
   */
  async disablePort(port: number): Promise<void> {
    if (!this.quirks.has("noportdisable")) this.portWrite(port, PORT_PED);
  }

  /** (xHCI 4.19.1.2.1.) */
  async detectPort(port: number): Promise<void> {
    this.portWrite(
      port,
      PORT_LWS | (PLS_RX_DETECT << PLS_SHIFT),
      (PORT_KEEP | PORT_RO_HIGH) & ~PLS_MASK,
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
    if (!this.superSpeedPort(port) && pls !== PLS_RESUME) {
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
    return this.superSpeedPort(port) ? 900 : 500;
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
    const quirks =
      this.quirks.size === 0 ? "" : `, quirks: ${[...this.quirks].join(", ")}`;
    return `xHCI ${v}, ${this.maxSlots} slots, ${this.maxPorts} ports${protos ? ` (${protos})` : ""}, ${this.bigContexts ? "64" : "32"}-byte contexts${page}, ${irq}${quirks}`;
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
    for (const d of this.slots.values()) d.forgotten(why);
    this.slots.clear();
    this.transfers.clear();
    this.failCommands(why);
  }

  /** Whether it isn't there any more: its registers read all ones. */
  private get absent(): boolean {
    return this.op.u32(USBSTS) === 0xffffffff;
  }

  /**
   * Halts it: it's done with what's in memory, which may be used again
   * (spinning: there's nothing to wait with). One that doesn't halt loses
   * the bus instead.
   */
  private halt(): void {
    if (this.absent) return;
    this.op.w32(USBCMD, this.op.u32(USBCMD) & ~(CMD_RUN | CMD_INTE | CMD_HSEE));
    if (spin(20, () => (this.op.u32(USBSTS) & STS_HALTED) !== 0)) return;
    print(`xhci ${this.dev.name}: it didn't halt`);
    if (this.dev.pci !== null) pciCommand(this.dev.pci, 0, COMMAND_BUS_MASTER);
  }

  /** Resets it: it does nothing more until it's started. (Only once it's halted: resetting one that runs is undefined, xHCI 5.4.1.) */
  private reset(): void {
    if (this.absent || (this.op.u32(USBSTS) & STS_HALTED) === 0) return;
    this.op.w32(USBCMD, CMD_RESET);
    spin(RESET_QUIET, () => false);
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
        // (From here on, what goes wrong starts it again, while its devices are enumerated too.)
        this.starting = this.restarting = false;
        print(
          `xhci ${this.dev.name}: ${this.describe()}; No-Op command completed`,
        );
        this.runningSince = timeNow();
        await usbAddHost(this, this.dev);
        // A USB 3 device may take a while to show after the reset (its receiver detection): looked for again then.
        void sleep(RECONNECT_MS).then(() => {
          for (let p = 1; p <= this.maxPorts && !this.dead; p++)
            if (this.portStatus(p) & PORT_CCS) this.onPortChange?.(p);
        });
        return;
      } catch (e) {
        this.starting = false;
        if (this.dead) throw e;
        const why = e instanceof Error ? e.message : String(e);
        this.halt();
        this.forget(why);
        if (this.absent) throw new Error(why);
        this.reset();
        if (++this.restarts > RESTARTS)
          throw new Error(`${why} (${RESTARTS} times)`);
        print(`xhci ${this.dev.name}: ${why}: starting it again`);
      }
    }
  }

  /** It went wrong while it ran: it's reset and started again, and what's on it enumerated again. */
  async restart(why: string): Promise<void> {
    if (this.restarting || this.starting || this.dead) return;
    this.restarting = true;
    try {
      this.state = why;
      this.halt();
      this.forget(`the controller is restarting (${why})`);
      this.reset();
      if (timeNow() - this.runningSince >= RESTART_WINDOW) this.restarts = 0;
      if (++this.restarts > RESTARTS) {
        this.stop();
        this.state = `stopped: ${why}, ${RESTARTS} times in a row`;
        print(`xhci ${this.dev.name}: ${this.state}`);
        return;
      }
      print(`xhci ${this.dev.name}: ${why}: starting it again`);
      await this.bringUp();
    } catch (e) {
      this.stop();
      this.state = `failed: ${e instanceof Error ? e.message : String(e)}`;
      print(`xhci ${this.dev.name}: ${this.state}`);
    }
  }

  /** Its driver lets go: its devices go, it's halted and reset (its interrupt is freed after, by device.ts); one that doesn't answer (`why`) is left as it is. */
  stop(why?: string): void {
    if (this.dead) return;
    if (why === undefined) this.halt();
    this.forget(why ?? "the controller was removed");
    this.dead = true;
    this.onPortChange = null;
    if (why === undefined) this.reset();
    this.state = why === undefined ? "stopped" : `stopped: ${why}`;
  }
}

// ---------------------------------------------------------------- devices

// Endpoint context types.
const EP_CONTROL = 4;
/** Isochronous, bulk, interrupt: OUT is the type, IN adds 4. */
const EP_TYPES = [EP_CONTROL, 1, 2, 3];
/** Average TRB lengths by transfer type (xHCI 4.14.1.1, as Linux's): control, isochronous, bulk, interrupt. */
const AVG_TRB = [8, 3072, 3072, 1024];
const CONTROL_BUFFER = 4096;
/** What one TRB can say, and its buffer mustn't cross. */
const TRB_MAX = 65536;
// Endpoint states, as the output context says them.
const EP_RUNNING = 1;
const EP_HALTED = 2;
const EP_STOPPED = 3;
/** How long an endpoint whose doorbell was rung may go on saying it's stopped (ms), as Linux's. */
const STOP_MS = 100;
/** A stream context's type: a primary transfer ring. */
const SCT_PRIMARY = 1;
const COMPLETION_CONTEXT_STATE = 19;
const COMPLETION_STOPPED_LENGTH = 27;

/** Memory of so many bytes that doesn't cross a 64 KiB boundary: a control transfer's (a data stage is one TRB), a ring's segment. */
function within64K(bytes: number, below4G: boolean): DmaBuffer {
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

/** The TRBs `len` bytes at `phys` take: a piece each that doesn't cross 64 KiB (one, if there are none). */
function trbsFor(phys: number, len: number): number {
  let n = 0;
  for (let off = 0; off < len; n++)
    off += Math.min(len - off, TRB_MAX - ((phys + off) % TRB_MAX));
  return Math.max(n, 1);
}

/** Whether they're cut there inside a packet: such a TD can't go on past a link TRB (xHCI 4.11.7.1). */
function cutsPacket(phys: number, len: number, maxPacket: number): boolean {
  for (let off = TRB_MAX - (phys % TRB_MAX); off < len; off += TRB_MAX)
    if (off % maxPacket !== 0) return true;
  return false;
}

/** The room they may take on a ring: with the No-Ops up to a link, where they're cut inside a packet. */
function roomFor(phys: number, len: number, maxPacket: number): number {
  const n = trbsFor(phys, len);
  return cutsPacket(phys, len, maxPacket) ? 2 * n - 1 : n;
}

function sameEndpoint(a: EndpointInfo, b: EndpointInfo): boolean {
  return (
    a.address === b.address &&
    a.type === b.type &&
    a.maxPacket === b.maxPacket &&
    a.extraTransactions === b.extraTransactions &&
    a.interval === b.interval &&
    a.maxBurst === b.maxBurst &&
    a.mult === b.mult &&
    a.bytesPerInterval === b.bytesPerInterval &&
    a.periodLog2 === b.periodLog2
  );
}

/** An endpoint's streams: the primary stream array, and a ring each (index 0 unused). */
type Streams = { array: DmaBuffer; rings: (ProducerRing | null)[] };

/** A ring's transfers, in the order they're on it: those whose TRBs the controller may not have passed yet. */
type Queue = {
  ring: ProducerRing;
  list: Transfer[];
  room: (() => void)[];
  /** Resolves once the last transfer that asked for its place on the ring has it (or won't). */
  last: Promise<void>;
};

/** A device slot: what the core's HcDevice is on xHCI. */
export class XhciDevice implements HcDevice {
  /** Input context: the input control context, then slot and endpoint contexts to apply. */
  private readonly input: DmaBuffer;
  /** Output (device) context: what the controller says the slot and endpoints are. */
  private readonly output: DmaBuffer;
  /** Transfer rings, by device context index. */
  private readonly rings: (ProducerRing | null)[] = [];
  /** Endpoints' streams, by device context index. */
  private readonly streams: (Streams | null)[] = [];
  /** The default pipe's DMA buffer (its transfers go one at a time). */
  private control0: DmaBuffer;
  /** The default pipe's transfers, one after another. */
  private busy0: Promise<unknown> = Promise.resolve();
  /** What's on each ring, by device context index + 32 x stream. */
  private readonly queues = new Map<number, Queue>();
  /** Endpoints that halted (by device context index): nothing more goes until resetEndpoint. */
  private readonly halted = new Set<number>();
  /** Endpoints that are stopped (by device context index): how many times over; their doorbells wait. */
  private readonly stopping = new Map<number, number>();
  /** What they're stopped for: the last of it, after the rest. */
  private readonly stops = new Map<number, Promise<void>>();
  /** Endpoints whose doorbell was rung since they were last stopped (by device context index): they run, or are about to, if their context says stopped. */
  private readonly rung = new Set<number>();
  /** Endpoints being cleared: their transfers wait for it. */
  private readonly clearing = new Map<number, Promise<void>>();
  /** The endpoints Configure Endpoint gave it, by device context index. */
  private readonly infos: (EndpointInfo | null)[] = [];
  /** The slot context's Context Entries: the last endpoint context in use. */
  private entries = 1;
  /** If it's a hub: what the slot context says of it. */
  private hubInfo: HubInfo | null = null;
  /** Its speed, as the slot context says it: the root port's ID (its PSIs may define it), or the default IDs behind a hub. */
  private readonly speedId: number;
  private released = false;
  /** Its slot couldn't be disabled: the controller may still have its memory and its transfers' buffers, which are left to it. */
  private abandoned = false;
  /** The context command under way: one goes at a time, as they share the input context. */
  private turn: Promise<unknown> = Promise.resolve();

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
      this.infos.push(null);
    }
    const id = route.hubPorts.length === 0 ? hc.portSpeedId(route.rootPort) : 0;
    this.speedId = id !== 0 ? id : SPEED_IDS[speed];
    const old = hc.freeSlots.pop();
    if (old !== undefined && old.output.size >= 32 * size) {
      old.input.clear();
      old.output.clear();
      old.ring.reset();
      this.input = old.input;
      this.output = old.output;
      this.rings[1] = old.ring;
      this.control0 = old.control;
    } else {
      this.output = dmaChunk(32 * size, 64, below4G);
      this.input = dmaChunk(33 * size, 64, below4G);
      this.rings[1] = new ProducerRing(below4G);
      this.control0 = dmaChunk(CONTROL_BUFFER, 64, below4G);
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
        (this.speedId << 20) |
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
    const ttSlot = tt === null ? 0 : (tt.hub as unknown as XhciDevice).slot;
    inp.w32(
      s + 8,
      ttSlot |
        ((tt === null ? 0 : tt.port) << 8) |
        ((hub === null ? 0 : hub.thinkTime) << 16),
    );
  }

  /**
   * Endpoint context `index` in the input context: its ring's dequeue
   * pointer (`ring`), or its stream array's (`st`).
   */
  private endpoint(
    index: number,
    type: number,
    maxPacket: number,
    ring: ProducerRing | null,
    st: Streams | null,
    opts: {
      interval?: number;
      burst?: number;
      mult?: number;
      avgTrb: number;
      esit?: number;
    },
  ): void {
    const inp = this.input;
    const o = this.at(1 + index);
    const cerr = type === 1 || type === 5 ? 0 : 3; // isochronous: no retries
    const esit = opts.esit ?? 0;
    // With streams: MaxPStreams (the array has 2^(n+1) entries) and a linear array, which the dequeue pointer is.
    const maxP = st === null ? 0 : Math.log2(st.array.size / 16) - 1;
    inp.w32(
      o,
      (((opts.mult ?? 1) - 1) << 8) |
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
      st !== null ? st.array.phys : (ring as ProducerRing).dequeuePointer(),
    );
    inp.w32(o + 16, opts.avgTrb | ((esit & 0xffff) << 16));
  }

  /**
   * Runs `f` once the device's context commands before it are done: they
   * all fill the one input context, which the controller reads until the
   * command completes (xHCI 3.2.5: "After a command is complete, software
   * may reuse or free the Input Context data structure").
   */
  private inTurn<T>(f: () => Promise<T>): Promise<T> {
    const next = this.turn.then(f, f);
    this.turn = next.catch(() => undefined);
    return next;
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

  setAddress(): Promise<number> {
    return this.inTurn(() => this.setAddressNow());
  }

  private async setAddressNow(): Promise<number> {
    if (this.released) throw this.gone();
    this.begin(0, 0b11, 1);
    this.endpoint(1, EP_CONTROL, this.maxPacket0, this.rings[1], null, {
      avgTrb: AVG_TRB[XFER_CONTROL],
    });
    await this.contextCommand("Address Device", TRB_ADDRESS_DEVICE);
    dmaBarrier();
    return this.output.r32(12) & 0xff; // the slot context's USB Device Address
  }

  resetDevice(): Promise<void> {
    return this.inTurn(() => this.resetDeviceNow());
  }

  private async resetDeviceNow(): Promise<void> {
    if (this.released) throw this.gone();
    await this.hc.run(
      "Reset Device",
      0,
      0,
      (TRB_RESET_DEVICE << 10) | (this.slot << 24),
    );
    // Its endpoints but the default pipe are gone, and the memory of theirs is ours again (xHCI 4.6.11: only now).
    const why = new UsbError("cancelled", "the device was reset");
    for (const f of this.dropAll(why)) f();
    // The default pipe starts over.
    const q = this.queues.get(1);
    if (q !== undefined) this.failQueue(q, why);
    (this.rings[1] as ProducerRing).reset();
    this.halted.delete(1);
    this.entries = 1;
  }

  setMaxPacket0(bytes: number): Promise<void> {
    return this.inTurn(() => this.setMaxPacket0Now(bytes));
  }

  private async setMaxPacket0Now(bytes: number): Promise<void> {
    this.maxPacket0 = bytes;
    this.begin(0, 0b10, this.entries);
    this.endpoint(1, EP_CONTROL, bytes, this.rings[1], null, {
      avgTrb: AVG_TRB[XFER_CONTROL],
    });
    await this.contextCommand("Evaluate Context", TRB_EVALUATE_CONTEXT);
  }

  private gone(): UsbError {
    return new UsbError("gone", `slot ${this.slot} is disabled`);
  }

  // ------------------------------------------------ transfers

  /** The queue of ring `ring`, key `key` (a new one if the ring is new). */
  private queueOf(key: number, ring: ProducerRing): Queue {
    let q = this.queues.get(key);
    if (q === undefined || q.ring !== ring) {
      q = { ring, list: [], room: [], last: Promise.resolve() };
      this.queues.set(key, q);
    }
    return q;
  }

  /** The queues of endpoint `i` (each stream's), with their keys. */
  private queuesOf(i: number): [number, Queue][] {
    return [...this.queues].filter(([key]) => key % 32 === i);
  }

  /** What's in flight on endpoint `i` (on one stream of it). */
  private liveOf(i: number, stream?: number): Transfer[] {
    const out: Transfer[] = [];
    for (const [key, q] of this.queuesOf(i))
      if (stream === undefined || Math.floor(key / 32) === stream)
        for (const t of q.list) if (!t.done) out.push(t);
    return out;
  }

  /** Throws if nothing may go on `q` now. */
  private usable(key: number, q: Queue, endpoint: number): void {
    if (this.released) throw this.gone();
    if (this.halted.has(key % 32))
      throw new UsbError(
        "stall",
        `endpoint ${hex(endpoint)} is halted (it stalled)`,
      );
    if (this.queues.get(key) !== q)
      throw new UsbError(
        "cancelled",
        `endpoint ${hex(endpoint)} was configured anew`,
      );
  }

  /** Waits until `q`'s ring has room for `n` TRBs. */
  private async room(
    key: number,
    q: Queue,
    n: number,
    endpoint: number,
  ): Promise<void> {
    if (n > q.ring.capacity)
      throw new UsbError(
        "error",
        `a transfer of ${n} TRBs doesn't fit on its ring`,
      );
    while (q.ring.room() < n) {
      // What's there was all called off: the room it takes comes back once the dequeue pointer is moved past it.
      if (q.list.every((t) => t.done)) await this.sweep(key % 32);
      this.usable(key, q, endpoint);
      if (q.ring.room() >= n) break;
      await new Promise<void>((resolve) => q.room.push(resolve));
      this.usable(key, q, endpoint);
    }
    this.usable(key, q, endpoint);
  }

  /**
   * `put` puts up to `n` TRBs on `q`'s ring, once the transfers queued
   * before are on it (they go in order), there's room, and its endpoint
   * isn't being cleared: in the turn that sees so, before that changes.
   */
  private async inOrder<T>(
    key: number,
    q: Queue,
    n: number,
    endpoint: number,
    put: () => T,
  ): Promise<T> {
    const before = q.last;
    let done = (): void => {};
    q.last = new Promise((resolve) => (done = resolve));
    try {
      await before;
      do {
        await this.clearing.get(key % 32);
        await this.room(key, q, n, endpoint);
      } while (this.clearing.has(key % 32));
      this.usable(key, q, endpoint);
      return put();
    } finally {
      done();
    }
  }

  private wake(q: Queue): void {
    for (const w of q.room.splice(0)) w();
  }

  private newTransfer(
    key: number,
    q: Queue,
    kind: Transfer["kind"],
    shortNotOk: boolean,
  ): Transfer {
    let resolve: () => void = () => {};
    let reject: (e: Error) => void = () => {};
    const promise = new Promise<void>((y, n) => {
      resolve = y;
      reject = n;
    });
    return {
      device: this,
      key,
      ring: q.ring,
      trbs: [],
      lengths: [],
      ends: [],
      kind,
      start: 0,
      residual: 0,
      retries: 0,
      shortNotOk,
      packets: [],
      held: null,
      doom: null,
      done: false,
      promise,
      resolve,
      reject,
    };
  }

  /** Puts a TRB of `t` on its ring (its first held back until go()). `end`: it ends a TD. */
  private push(
    t: Transfer,
    p0: number,
    p1: number,
    status: number,
    control: number,
    length: number,
    end: boolean,
  ): void {
    const first = t.trbs.length === 0;
    const at = t.ring.push(p0, p1, status, control, first);
    if (first) t.start = at + t.ring.heldCycle;
    t.trbs.push(at);
    t.lengths.push(length);
    t.ends.push(end);
  }

  /**
   * A TD of `len` bytes at `phys`: a TRB a piece that doesn't cross 64 KiB,
   * chained, each saying how much is still to come (TD Size: packets after
   * it, xHCI 4.11.2.4; before xHCI 1.0 KiB, its own among them). The first
   * TRB is `first` (its type and flags), every one has `all`, the last
   * `last`. One that would meet a link inside a packet goes after the link.
   */
  private pushTd(
    t: Transfer,
    phys: number,
    len: number,
    maxPacket: number,
    first: number,
    all: number,
    last: number,
  ): void {
    if (cutsPacket(phys, len, maxPacket))
      while (t.ring.beforeLink() < trbsFor(phys, len))
        this.push(t, 0, 0, 0, TRB_NOOP << 10, 0, false);
    const packets = Math.ceil(len / maxPacket);
    let off = 0;
    let isFirst = true;
    do {
      const at = phys + off;
      const n = Math.min(len - off, TRB_MAX - (at % TRB_MAX));
      const kib = (len - off) >> 10;
      off += n;
      const end = off >= len;
      const tdSize = Math.min(
        31,
        this.hc.version < 0x100
          ? kib
          : end
            ? 0
            : packets - Math.floor(off / maxPacket),
      );
      this.push(
        t,
        at % TWO_32,
        Math.floor(at / TWO_32),
        n | (tdSize << 17),
        (isFirst ? first : TRB_NORMAL << 10) | all | (end ? last : TRB_CHAIN),
        n,
        end,
      );
      isFirst = false;
    } while (off < len);
  }

  /** `t` is all on its ring: it's on the books, handed over (its first TRB), and its doorbell rung (unless the endpoint's being stopped). */
  private go(t: Transfer, q: Queue, i: number, stream: number): void {
    for (const a of t.trbs) this.hc.transfers.set(a, t);
    q.list.push(t);
    t.ring.give(t.trbs[0], t.start & 1);
    this.ring(i, stream);
  }

  /** Rings endpoint `i`'s doorbell (for a stream), unless it's being stopped: it's rung once that's over. */
  private ring(i: number, stream: number): void {
    if (this.stopping.has(i)) return;
    this.rung.add(i);
    this.hc.ring(this.slot, i, stream);
  }

  /** Waits for `t`; one that takes longer than `ms` is called off ("timeout"). */
  private async settled(t: Transfer, ms: number | undefined): Promise<void> {
    const late = ms === undefined ? null : timer(ms);
    if (late !== null)
      void late.done.then(() =>
        this.callOff([t], new UsbError("timeout", "the transfer timed out")),
      );
    try {
      await t.promise;
    } finally {
      late?.cancel();
    }
  }

  /** Its TRBs are off the books, and their room on the ring free again. */
  private forgetTrbs(t: Transfer): void {
    for (const a of t.trbs)
      if (this.hc.transfers.get(a) === t) this.hc.transfers.delete(a);
    t.ring.retire(t.trbs.length);
  }

  /** The controller is past `t`: it, and what was before it on its ring, are off the books. */
  private passed(t: Transfer): void {
    const q = this.queues.get(t.key);
    const k = q === undefined ? -1 : q.list.indexOf(t);
    if (q === undefined || k < 0) {
      this.forgetTrbs(t);
      return;
    }
    for (const u of q.list.splice(0, k + 1)) {
      this.forgetTrbs(u);
      if (u.done || u === t) continue;
      // (Isochronous: what the controller skipped was missed. Nothing else is skipped.)
      u.done = true;
      if (u.kind === "isochronous") {
        u.packets = u.packets.map(
          (p) => p ?? { bytes: 0, code: COMPLETION_MISSED_SERVICE },
        );
        u.resolve();
      } else u.reject(new UsbError("error", "the controller skipped it"));
    }
    this.wake(q);
  }

  private settle(t: Transfer): void {
    t.done = true;
    this.passed(t);
    t.resolve();
  }

  /** The endpoint halted on `failed`: it fails, and so does everything after it on the endpoint; nothing more goes until it's cleared. */
  private halt(i: number, failed: Transfer | null, why: UsbError): void {
    this.halted.add(i);
    for (const [, q] of this.queuesOf(i)) {
      for (const u of q.list) {
        if (u.done) continue;
        u.done = true;
        u.reject(
          u === failed
            ? why
            : (u.doom ?? new UsbError(why.status, `${why.message}, before it`)),
        );
      }
      this.wake(q);
    }
  }

  /** What the controller said of TRB `k` of `t` (xhci.ts's event()). */
  completed(t: Transfer, k: number, code: number, residual: number): void {
    if (t.done || k < 0) return;
    // (An endpoint stopped on it: it goes on from there, unless it's being called off.)
    if (
      code === COMPLETION_STOPPED ||
      code === COMPLETION_STOPPED_LENGTH ||
      code === COMPLETION_STOPPED_SHORT
    )
      return;
    if (t.kind === "isochronous")
      return this.isoCompleted(t, k, code, residual);
    const last = t.trbs.length - 1;
    const i = t.key % 32;
    if (code === COMPLETION_SUCCESS || code === COMPLETION_SHORT_PACKET) {
      // (Normal TRBs only say success where they end the transfer; a short packet ends it anywhere.)
      if (k !== last && code === COMPLETION_SUCCESS && t.kind !== "control")
        return;
      if (k !== last || t.kind !== "control") {
        // What the TRBs after it had room for didn't come either.
        let left = residual;
        for (let j = k + 1; j <= last; j++) left += t.lengths[j];
        t.residual = left;
      }
      if (t.kind === "control" && k !== last) {
        // The data stage is done: the status stage it held back goes now ("ctrlstep").
        if (t.held !== null) {
          t.ring.give(t.held.at, t.held.cycle);
          t.held = null;
          this.ring(1, 0);
        }
        return;
      }
      if (code === COMPLETION_SHORT_PACKET && t.shortNotOk) {
        t.done = true;
        this.passed(t);
        t.reject(new UsbError("short", "a short packet"));
        return;
      }
      return this.settle(t);
    }
    const why = new UsbError(usbStatus(code), completionName(code));
    // (Not behind a transaction translator: xHCI 4.6.8.1.)
    if (
      code === COMPLETION_TRANSACTION &&
      t.kind === "normal" &&
      t.retries < SOFT_RETRIES &&
      t.doom === null &&
      this.route.tt === null &&
      !this.hc.quirks.has("nosoftretry") &&
      !this.stopping.has(i)
    )
      return this.retry(i, t, why);
    if (halting(code) || this.state(i) === EP_HALTED)
      return this.halt(i, t, why);
    // Another error: it's called off once the endpoint is stopped (the controller may still be on it).
    t.doom = why;
    void this.sweep(i);
  }

  /** An isochronous TD's event: packet `p`'s outcome (and those before it that got none were missed). */
  private isoCompleted(
    t: Transfer,
    k: number,
    code: number,
    residual: number,
  ): void {
    let p = 0;
    let first = 0;
    for (let j = 0; j < k; j++)
      if (t.ends[j]) {
        p++;
        first = j + 1;
      }
    let end = k;
    while (end < t.trbs.length - 1 && !t.ends[end]) end++;
    let size = 0;
    for (let j = first; j <= end; j++) size += t.lengths[j];
    let left = residual;
    for (let j = k + 1; j <= end; j++) left += t.lengths[j];
    const ok = code === COMPLETION_SUCCESS || code === COMPLETION_SHORT_PACKET;
    // (One that ended short may say so again at its last TRB. Nothing came of one that was missed, though its event has no residual.)
    t.packets[p] ??= {
      bytes: code === COMPLETION_MISSED_SERVICE ? 0 : Math.max(0, size - left),
      code: ok ? COMPLETION_SUCCESS : code,
    };
    if (end === t.trbs.length - 1) this.settle(t);
    else this.missed(t, p);
  }

  /** The controller passed the first `n` packets of `t`: those it said nothing of were missed. */
  private missed(t: Transfer, n: number): void {
    for (let p = 0; p < n; p++)
      t.packets[p] ??= { bytes: 0, code: COMPLETION_MISSED_SERVICE };
    if (!t.packets.includes(null)) this.settle(t);
  }

  /** An event of endpoint `i` that names no TRB of a transfer in flight. */
  eventWithout(i: number, code: number): void {
    if (this.infos[i]?.type === XFER_ISOCHRONOUS) {
      const t = this.liveOf(i)[0];
      if (t === undefined) return;
      // An interval was missed, of a TRB it doesn't say: the oldest packet nothing's known of.
      if (code === COMPLETION_MISSED_SERVICE)
        this.missed(t, t.packets.indexOf(null) + 1);
      // The ring ran dry, though there are packets on it: it passed them
      // without a word, or they came after that. Stopped, it says which.
      else if (
        (code === COMPLETION_RING_UNDERRUN ||
          code === COMPLETION_RING_OVERRUN) &&
        !this.stopping.has(i)
      )
        void this.sweep(i);
    } else if (
      halting(code) &&
      !this.halted.has(i) &&
      this.state(i) === EP_HALTED
    )
      this.halt(i, null, new UsbError(usbStatus(code), completionName(code)));
  }

  /** Calls `ts` off with `why`: once their endpoint is stopped, they're taken off its ring(s) and fail. */
  private callOff(ts: Transfer[], why: UsbError): Promise<void> {
    const live = ts.filter((t) => !t.done);
    if (live.length === 0) return Promise.resolve();
    for (const t of live) t.doom ??= why;
    return this.sweep(live[0].key % 32);
  }

  /** Runs `f` with endpoint `i` stopped (by `f`, or halted already), after what else it's stopped for; its doorbells wait meanwhile. */
  private whileStopped(i: number, f: () => Promise<void>): Promise<void> {
    this.stopping.set(i, (this.stopping.get(i) ?? 0) + 1);
    const run = async (): Promise<void> => {
      try {
        await f();
      } finally {
        const n = (this.stopping.get(i) ?? 1) - 1;
        if (n > 0) this.stopping.set(i, n);
        else {
          this.stopping.delete(i);
          this.doorbells(i);
        }
      }
    };
    const next = (this.stops.get(i) ?? Promise.resolve()).then(run);
    this.stops.set(i, next);
    return next;
  }

  /** What was called off on endpoint `i` is taken off its ring(s). */
  private sweep(i: number): Promise<void> {
    return this.whileStopped(i, async () => {
      try {
        await this.sweepNow(i);
      } catch (e) {
        // The controller may still be on what was called off, whose buffers
        // can't be anybody else's then: they are once it's halted.
        if (!this.released)
          void this.hc.restart(
            `slot ${this.slot}: ${e instanceof Error ? e.message : String(e)}`,
          );
      }
    });
  }

  /**
   * `t` failed with `why`, a transaction error, which halted the endpoint;
   * the device knows nothing of that, and waits for another try: the
   * endpoint goes on where it was (a soft retry, xHCI 4.6.8.1).
   */
  private retry(i: number, t: Transfer, why: UsbError): void {
    t.retries++;
    void this.whileStopped(i, async () => {
      if (this.released || t.done) return;
      try {
        await this.hc.run(
          "Reset Endpoint",
          0,
          0,
          (TRB_RESET_ENDPOINT << 10) | TRB_TSP | (this.slot << 24) | (i << 16),
        );
      } catch {
        if (!this.released && !t.done) this.halt(i, t, why);
      }
    });
  }

  /** Endpoint `i` goes on with what's queued on it (each stream). */
  private doorbells(i: number): void {
    if (this.released || this.halted.has(i)) return;
    for (const [key, q] of this.queuesOf(i))
      if (q.list.some((t) => !t.done)) this.ring(i, Math.floor(key / 32));
  }

  /**
   * Stops endpoint `i`, if it runs (it may halt instead). Until the
   * controller has got to its doorbell, its context goes on saying it's
   * stopped, and Stop Endpoint fails, though it's about to run: that's
   * tried again then.
   */
  private async stopEndpoint(i: number, flags = 0): Promise<void> {
    const until = timeNow() + STOP_MS;
    while (!this.released) {
      const state = this.state(i);
      if (state !== EP_RUNNING && !(state === EP_STOPPED && this.rung.has(i)))
        break;
      const e = await this.hc.command(
        0,
        0,
        0,
        (TRB_STOP_ENDPOINT << 10) | flags | (this.slot << 24) | (i << 16),
      );
      const code = e.status >>> 24;
      if (code === COMPLETION_SUCCESS) break;
      const late = timeNow() >= until;
      // (What says it's stopped after all that time is: its doorbell came to nothing.)
      if (late && this.state(i) === EP_STOPPED) break;
      if (late || code !== COMPLETION_CONTEXT_STATE)
        throw new Error(`Stop Endpoint: ${completionName(code)}`);
      if (this.state(i) !== EP_HALTED) await sleep(1);
    }
    this.rung.delete(i);
  }

  private async sweepNow(i: number): Promise<void> {
    // (An isochronous ring's packets may have been passed, too.)
    const wanted = this.queuesOf(i).some(([, q]) =>
      q.list.some((t) => t.done || t.doom !== null || t.kind === "isochronous"),
    );
    if (this.released || this.halted.has(i) || !wanted) return;
    await this.stopEndpoint(i);
    if (this.released || this.halted.has(i)) return;
    if (this.state(i) === EP_HALTED)
      return this.halt(i, null, new UsbError("stall", "the endpoint halted"));
    for (const [key, q] of this.queuesOf(i))
      await this.sweepRing(q, i, Math.floor(key / 32));
  }

  /**
   * With the endpoint stopped: what was called off on `q` settles. The
   * run of settled transfers at its head is passed: unless the controller
   * is past it, its dequeue pointer is moved after it; the others settled
   * are turned into No-Ops, for the controller to pass. Isochronous
   * packets it's past and said nothing of were missed.
   */
  private async sweepRing(q: Queue, i: number, stream: number): Promise<void> {
    // Where the controller is: in the transfer `at` of the list, or after them all.
    const hw = q.ring.landing(this.hwDequeue(i, stream));
    const end = q.ring.dequeuePointer();
    const on = (): number =>
      hw === end - (end % 16)
        ? q.list.length
        : q.list.findIndex((t) => t.trbs.includes(hw));
    for (const t of q.list.slice(0, on() + 1))
      if (t.kind === "isochronous" && !t.done && t.doom === null) {
        const k = t.trbs.indexOf(hw);
        this.missed(
          t,
          k < 0 ? t.packets.length : t.ends.slice(0, k).filter((e) => e).length,
        );
      }
    const off = q.list.filter((t) => !t.done && t.doom !== null);
    let n = 0;
    while (n < q.list.length && (q.list[n].done || off.includes(q.list[n])))
      n++;
    const head = q.list.slice(0, n);
    if (n > 0 && on() < n)
      await this.setDequeue(
        i,
        stream,
        n < q.list.length ? q.list[n].start : q.ring.dequeuePointer(),
      );
    // Only now does what was called off fail, which lets its buffers go.
    // (The list may have grown meanwhile, at its end, or been emptied.)
    while (q.list.length > 0 && head.includes(q.list[0]))
      this.forgetTrbs(q.list.shift() as Transfer);
    for (const t of off) {
      if (t.done) continue;
      t.done = true;
      if (q.list.includes(t)) for (const a of t.trbs) q.ring.noop(a);
      t.reject(t.doom as UsbError);
    }
    this.wake(q);
  }

  /** Where the controller is on a stopped endpoint's ring (a stream's): its dequeue pointer. */
  private hwDequeue(i: number, stream: number): number {
    dmaBarrier();
    const st = this.streams[i];
    const lo =
      st !== null && stream > 0
        ? st.array.r64(stream * 16)
        : this.output.r64(i * this.hc.contextSize + 8);
    return lo - (lo % 16);
  }

  /** Moves a stopped endpoint's dequeue pointer (a stream's): `to` has its cycle bit. */
  private async setDequeue(
    i: number,
    stream: number,
    to: number,
  ): Promise<void> {
    const p = to + (this.streams[i] !== null ? SCT_PRIMARY << 1 : 0);
    const e = await this.hc.command(
      p % TWO_32,
      Math.floor(p / TWO_32),
      stream << 16,
      (TRB_SET_TR_DEQUEUE << 10) | (this.slot << 24) | (i << 16),
    );
    const code = e.status >>> 24;
    if (code !== COMPLETION_SUCCESS)
      throw new Error(`Set TR Dequeue Pointer: ${completionName(code)}`);
  }

  /** What's on `q` fails (once the controller isn't on it any more), its room freed. */
  private failQueue(q: Queue, why: UsbError): void {
    for (const t of q.list.splice(0)) {
      this.forgetTrbs(t);
      if (t.done) continue;
      t.done = true;
      t.reject(why);
    }
    this.wake(q);
  }

  control(
    setup: Setup,
    data?: Uint8Array,
    ms = CONTROL_MS,
  ): Promise<Uint8Array> {
    const run = async (): Promise<Uint8Array> => {
      if (this.released) throw this.gone();
      const ring = this.rings[1] as ProducerRing;
      const len = setup.length;
      if (len > 65535)
        throw new UsbError("error", `a control transfer of ${len} bytes`);
      if (this.control0.size < len)
        this.control0 = within64K(len, this.hc.below4G);
      const buf = this.control0;
      const dirIn = (setup.requestType & 0x80) !== 0;
      if (!dirIn && len > 0) {
        if (data === undefined || data.length < len)
          throw new UsbError(
            "error",
            "an OUT control transfer without its data",
          );
        buf.u8.set(data.subarray(0, len));
      }
      const q = this.queueOf(1, ring);
      // Some controllers want the status stage on the ring only once the data stage is done.
      const step = len > 0 && this.hc.quirks.has("ctrlstep");
      await this.room(1, q, 2 + (len > 0 ? trbsFor(buf.phys, len) : 0), 0);
      const t = this.newTransfer(1, q, "control", false);
      const trt = len === 0 ? 0 : dirIn ? 3 : 2;
      this.push(
        t,
        setup.requestType |
          (setup.request << 8) |
          ((setup.value & 0xffff) << 16),
        (setup.index & 0xffff) | (len << 16),
        8,
        (TRB_SETUP << 10) | TRB_IDT | (trt << 16),
        0,
        true,
      );
      if (len > 0)
        this.pushTd(
          t,
          buf.phys,
          len,
          this.maxPacket0,
          (TRB_DATA << 10) | (dirIn ? TRB_DIR_IN : 0),
          dirIn ? TRB_ISP : 0,
          step ? TRB_IOC : 0,
        );
      // The status stage goes the other way from the data (IN when there's none).
      const status =
        (TRB_STATUS << 10) | TRB_IOC | (len === 0 || !dirIn ? TRB_DIR_IN : 0);
      if (step) {
        const at = ring.push(0, 0, 0, status, true);
        t.held = { at, cycle: ring.heldCycle };
        t.trbs.push(at);
        t.lengths.push(0);
        t.ends.push(true);
      } else this.push(t, 0, 0, 0, status, 0, true);
      this.go(t, q, 1, 0);
      try {
        await this.settled(t, ms);
      } catch (e) {
        // A stall on the default pipe is cleared by the next setup packet, but the controller halted it.
        if (e instanceof UsbError && e.status !== "gone")
          await this.recover(1).catch(() => {});
        throw e;
      }
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, len - t.residual) : new Uint8Array(0);
    };
    const next = this.busy0.then(run, run);
    this.busy0 = next.catch(() => undefined);
    return next;
  }

  /** The slot context's hub fields are taken by Configure Endpoint (xHCI 6.2.2.2), with only the slot context added. */
  setHub(info: HubInfo): Promise<void> {
    return this.inTurn(() => this.setHubNow(info));
  }

  private async setHubNow(info: HubInfo): Promise<void> {
    if (this.released) throw this.gone();
    this.hubInfo = info;
    this.begin(0, 1, this.entries);
    await this.contextCommand(
      "Configure Endpoint (hub)",
      TRB_CONFIGURE_ENDPOINT,
    );
  }

  configure(endpoints: EndpointInfo[]): Promise<void> {
    return this.inTurn(() => this.configureNow(endpoints));
  }

  private async configureNow(endpoints: EndpointInfo[]): Promise<void> {
    if (this.released) throw this.gone();
    const want = new Map<number, EndpointInfo>();
    // (Only the default pipe is a control endpoint here; one with no packet size, as alternate settings 0 have, can't be one at all.)
    for (const e of endpoints)
      if (e.type !== XFER_CONTROL && e.maxPacket > 0)
        want.set(dci(e.address), e);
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
    // What's added gets a ring of its own; nothing changes here until the controller took it.
    const fresh = new Map<number, ProducerRing>();
    for (const i of want.keys())
      if ((add & (1 << i)) !== 0) fresh.set(i, this.hc.takeRing());
    this.begin(drop, add, entries);
    for (const [i, e] of want)
      if ((add & (1 << i)) !== 0) this.describe(e, fresh.get(i) ?? null);
    try {
      await this.contextCommand("Configure Endpoint", TRB_CONFIGURE_ENDPOINT);
    } catch (e) {
      this.hc.freeRings.push(...fresh.values());
      throw e;
    }
    // What was dropped stopped: its transfers fail, its rings are let go of.
    const why = new UsbError("cancelled", "its endpoint was dropped");
    for (let i = 2; i < 32; i++)
      if ((drop & (1 << i)) !== 0) this.dropEndpoint(i, why)();
    for (const [i, r] of fresh) this.rings[i] = r;
    for (const [i, e] of want) this.infos[i] = e;
    this.entries = entries;
  }

  /** Endpoint `i` goes (it's dropped, or the device reset): how to fail what's in flight and let go of its memory, once the controller has. */
  private dropEndpoint(i: number, why: UsbError): () => void {
    const queues = this.queuesOf(i);
    for (const [key] of queues) this.queues.delete(key);
    this.halted.delete(i);
    const r = this.rings[i];
    const st = this.streams[i];
    this.rings[i] = null;
    this.streams[i] = null;
    this.infos[i] = null;
    return () => {
      for (const [, q] of queues) this.failQueue(q, why);
      if (r !== null) this.hc.freeRings.push(r);
      if (st !== null)
        for (const sr of st.rings) if (sr !== null) this.hc.freeRings.push(sr);
    };
  }

  /** Every endpoint but the default pipe goes. */
  private dropAll(why: UsbError): (() => void)[] {
    const later: (() => void)[] = [];
    for (let i = 2; i < 32; i++)
      if (this.infos[i] !== null || this.rings[i] !== null)
        later.push(this.dropEndpoint(i, why));
    return later;
  }

  /**
   * A configuration's endpoint, in the input context: on `fresh`, a new
   * ring, or on its own ring or streams.
   */
  private describe(e: EndpointInfo, fresh: ProducerRing | null): void {
    const i = dci(e.address);
    const type = EP_TYPES[e.type] + ((e.address & 0x80) !== 0 ? 4 : 0);
    const periodic = e.type === XFER_INTERRUPT || e.type === XFER_ISOCHRONOUS;
    const ss = isSuperSpeed(this.speed);
    const ring = fresh ?? this.rings[i];
    this.endpoint(
      i,
      type,
      e.maxPacket,
      ring,
      fresh === null ? this.streams[i] : null,
      {
        interval: Math.min(15, e.periodLog2),
        // SuperSpeed: the burst, and isochronous bursts per interval (Mult); high speed periodic: transactions per microframe.
        burst: ss
          ? e.maxBurst
          : this.speed === "high" && periodic
            ? e.mult - 1
            : 0,
        mult: ss && e.type === XFER_ISOCHRONOUS ? e.mult : 1,
        avgTrb: AVG_TRB[e.type],
        esit: periodic ? e.bytesPerInterval : 0,
      },
    );
  }

  setStreams(endpoints: number[], count: number): Promise<number> {
    return this.inTurn(() => this.setStreamsNow(endpoints, count));
  }

  private async setStreamsNow(
    endpoints: number[],
    count: number,
  ): Promise<number> {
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
    // A linear primary stream array of 2^n entries (at least 4: MaxPStreams 1), stream 0 reserved.
    if (count > 0 && max >= 4) streams = Math.min(streams, max - 1);
    else streams = 0;
    let add = 1;
    const old: ProducerRing[] = [];
    const before: (Streams | null)[] = [];
    for (const i of indexes) {
      add |= 1 << i;
      const had = this.streams[i];
      before.push(had);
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
    // Dropped and added again: whatever was on its ring(s) goes (it takes up its own where it's to go on).
    this.begin(add & ~1, add, this.entries);
    for (const i of indexes) this.describe(this.infos[i] as EndpointInfo, null);
    try {
      await this.contextCommand(
        "Configure Endpoint (streams)",
        TRB_CONFIGURE_ENDPOINT,
      );
    } catch (e) {
      indexes.forEach((i, k) => {
        const st = this.streams[i];
        if (st !== null)
          for (const r of st.rings) if (r !== null) this.hc.freeRings.push(r);
        this.streams[i] = before[k];
      });
      throw e;
    }
    const why = new UsbError("cancelled", "its streams changed");
    for (const i of indexes)
      for (const [key, q] of this.queuesOf(i)) {
        this.queues.delete(key);
        this.failQueue(q, why);
      }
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

  async transfer(
    endpoint: number,
    data: number | Uint8Array,
    options: TransferOptions = {},
  ): Promise<Uint8Array> {
    if (this.released) throw this.gone();
    const i = dci(endpoint);
    await this.clearing.get(i);
    const stream = options.stream ?? 0;
    const key = i + stream * 32;
    const ring = this.ringOf(i, stream, endpoint);
    const info = this.infos[i] as EndpointInfo;
    const dirIn = (endpoint & 0x80) !== 0;
    const len = typeof data === "number" ? data : data.length;
    if (dirIn !== (typeof data === "number"))
      throw new UsbError(
        "error",
        `endpoint ${hex(endpoint)}: IN reads a length, OUT writes bytes`,
      );
    if (info.type === XFER_ISOCHRONOUS)
      throw new UsbError(
        "error",
        `endpoint ${hex(endpoint)} is isochronous: it takes packets`,
      );
    if (len > MAX_TRANSFER)
      throw new UsbError(
        "error",
        `transfers are limited to ${MAX_TRANSFER} bytes (${len} asked)`,
      );
    const q = this.queueOf(key, ring);
    this.usable(key, q, endpoint);
    const buf = this.hc.takeBuffer(Math.max(len, 1));
    try {
      if (typeof data !== "number") buf.u8.set(data);
      // OUT, a whole number of packets, and a zero-length one is wanted after them: a TD of its own.
      const zlp =
        !dirIn &&
        options.zeroPacket === true &&
        len > 0 &&
        len % info.maxPacket === 0;
      const n = roomFor(buf.phys, len, info.maxPacket) + (zlp ? 1 : 0);
      const t = await this.inOrder(key, q, n, endpoint, () => {
        const t = this.newTransfer(
          key,
          q,
          "normal",
          options.shortNotOk === true,
        );
        // (A short packet is only IN's.)
        this.pushTd(
          t,
          buf.phys,
          len,
          info.maxPacket,
          TRB_NORMAL << 10,
          dirIn ? TRB_ISP : 0,
          zlp ? 0 : TRB_IOC,
        );
        if (zlp) this.push(t, 0, 0, 0, (TRB_NORMAL << 10) | TRB_IOC, 0, true);
        this.go(t, q, i, stream);
        return t;
      });
      await this.settled(t, options.ms);
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, len - t.residual) : new Uint8Array(0);
    } finally {
      if (!this.abandoned) this.hc.giveBuffer(buf);
    }
  }

  async isochronous(
    endpoint: number,
    packets: number[] | Uint8Array[],
    options: IsoOptions = {},
  ): Promise<IsoResult> {
    if (this.released) throw this.gone();
    const i = dci(endpoint);
    await this.clearing.get(i);
    const ring = this.ringOf(i, 0, endpoint);
    const info = this.infos[i] as EndpointInfo;
    const dirIn = (endpoint & 0x80) !== 0;
    if (info.type !== XFER_ISOCHRONOUS)
      throw new UsbError(
        "error",
        `endpoint ${hex(endpoint)} isn't isochronous`,
      );
    const sizes: number[] = [];
    for (const p of packets) {
      if (dirIn !== (typeof p === "number"))
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)}: IN reads lengths, OUT writes bytes`,
        );
      const n = typeof p === "number" ? p : p.length;
      if (n > Math.max(info.bytesPerInterval, info.maxPacket))
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)} moves at most ${info.bytesPerInterval} bytes an interval (${n} asked)`,
        );
      sizes.push(n);
    }
    if (sizes.length === 0)
      return { startFrame: this.hc.frameNumber(), packets: [] };
    const offsets: number[] = [];
    let total = 0;
    for (const n of sizes) {
      offsets.push(total);
      total += n;
    }
    if (total > MAX_TRANSFER)
      throw new UsbError(
        "error",
        `transfers are limited to ${MAX_TRANSFER} bytes (${total} asked)`,
      );
    const q = this.queueOf(i, ring);
    this.usable(i, q, endpoint);
    const buf = this.hc.takeBuffer(Math.max(total, 1));
    try {
      if (!dirIn)
        (packets as Uint8Array[]).forEach((p, k) => buf.u8.set(p, offsets[k]));
      let need = 0;
      sizes.forEach(
        (n, k) => (need += roomFor(buf.phys + offsets[k], n, info.maxPacket)),
      );
      let start = 0;
      const t = await this.inOrder(i, q, need, endpoint, () => {
        const t = this.newTransfer(i, q, "isochronous", false);
        t.packets = sizes.map(() => null);
        // Packets a burst (TBC, TLBPC: xHCI 4.11.2.3), in the frame each is for, or as soon as may be (SIA).
        const burst = isSuperSpeed(this.speed)
          ? info.maxBurst + 1
          : this.speed === "high"
            ? info.mult
            : 1;
        const asap = options.startFrame === undefined;
        start = asap
          ? this.hc.frameNumber()
          : (options.startFrame as number) % TWO_32;
        sizes.forEach((n, k) => {
          const tdpc = n === 0 ? 1 : Math.ceil(n / info.maxPacket);
          const tbc = Math.ceil(tdpc / burst) - 1;
          const residue = tdpc % burst;
          const tlbpc = residue === 0 ? burst - 1 : residue - 1;
          const frame =
            (start + Math.floor((k * 2 ** info.periodLog2) / 8)) & 0x7ff;
          const first =
            (TRB_ISOCH << 10) |
            ((tbc & 3) << 7) |
            ((tlbpc & 0xf) << 16) |
            (asap ? TRB_SIA : frame << 20);
          this.pushTd(
            t,
            buf.phys + offsets[k],
            n,
            info.maxPacket,
            first,
            dirIn ? TRB_ISP : 0,
            // An event each, but only the last one's interrupt.
            TRB_IOC | (k === sizes.length - 1 ? 0 : TRB_BEI),
          );
        });
        this.go(t, q, i, 0);
        return t;
      });
      await this.settled(t, options.ms);
      dmaBarrier();
      return {
        startFrame: start,
        packets: t.packets.map((p, k) => ({
          status:
            p === null
              ? "missed"
              : p.code === COMPLETION_SUCCESS
                ? "ok"
                : usbStatus(p.code),
          data:
            dirIn && p !== null
              ? buf.u8.slice(
                  offsets[k],
                  offsets[k] + Math.min(p.bytes, sizes[k]),
                )
              : new Uint8Array(0),
        })),
      };
    } finally {
      if (!this.abandoned) this.hc.giveBuffer(buf);
    }
  }

  async cancel(endpoint: number, stream?: number): Promise<void> {
    await this.callOff(
      this.liveOf(dci(endpoint), stream),
      new UsbError("cancelled", "the transfer was called off"),
    );
  }

  /** An endpoint's state, as the controller last said. */
  private state(index: number): number {
    dmaBarrier();
    return this.output.r32(index * this.hc.contextSize) & 7;
  }

  /**
   * A cleared endpoint: one that's halted runs again (Reset Endpoint, then
   * its ring(s) taken up after what failed); another has what's in flight
   * called off and is configured anew (its toggle or sequence starts over).
   * The default pipe is only ever taken out of a halt.
   */
  private async recover(index: number): Promise<void> {
    await this.stops.get(index);
    if (
      this.released ||
      (this.rings[index] === null && this.streams[index] === null)
    )
      return;
    const ep = (this.slot << 24) | (index << 16);
    const state = this.state(index);
    if (state === EP_HALTED || this.halted.has(index)) {
      if (state === EP_HALTED)
        await this.hc.run(
          "Reset Endpoint",
          0,
          0,
          (TRB_RESET_ENDPOINT << 10) | ep,
        );
      this.rung.delete(index); // (it halted since: it's stopped now)
      // Its rings go on after what's on them (all of it failed with the halt).
      const why = new UsbError("stall", "the endpoint halted");
      const st = this.streams[index];
      for (
        let s = st === null ? 0 : 1;
        s < (st === null ? 1 : st.rings.length);
        s++
      ) {
        const r = st === null ? this.rings[index] : st.rings[s];
        if (r === null) continue;
        const key = index + s * 32;
        const q = this.queues.get(key);
        if (
          state === EP_HALTED &&
          (s === 0 || (q !== undefined && q.list.length > 0))
        )
          await this.setDequeue(index, s, r.dequeuePointer());
        if (q !== undefined) this.failQueue(q, why);
      }
      this.halted.delete(index);
      return;
    }
    const info = this.infos[index];
    if (index === 1 || info === null) return;
    const why = new UsbError("cancelled", "its endpoint was cleared");
    await this.callOff(this.liveOf(index), why);
    await this.stopEndpoint(index);
    if (this.released) throw this.gone();
    for (const [, q] of this.queuesOf(index)) this.failQueue(q, why);
    // Configured anew: its ring(s) start over.
    this.rings[index]?.reset();
    const st = this.streams[index];
    if (st !== null) {
      for (let s = 1; s < st.rings.length; s++) {
        const r = st.rings[s];
        if (r === null) continue;
        r.reset();
        st.array.w64(s * 16, r.dequeuePointer() + (SCT_PRIMARY << 1));
      }
    }
    await this.inTurn(async () => {
      this.begin(1 << index, ((1 << index) | 1) >>> 0, this.entries);
      this.describe(info, null);
      await this.contextCommand("Configure Endpoint", TRB_CONFIGURE_ENDPOINT);
    });
    this.halted.delete(index); // (it may have, before it was stopped)
  }

  resetEndpoint(endpoint: number): Promise<void> {
    const i = dci(endpoint);
    if (i === 1) {
      const run = (): Promise<void> => this.recover(1);
      const next = this.busy0.then(run, run);
      this.busy0 = next.catch(() => undefined);
      return next;
    }
    // (Transfers wait for it.)
    const prev = this.clearing.get(i) ?? Promise.resolve();
    const next = prev.then(() => this.recover(i));
    const gate = next.then(
      () => {},
      () => {},
    );
    this.clearing.set(i, gate);
    void gate.then(() => {
      if (this.clearing.get(i) === gate) this.clearing.delete(i);
    });
    return next;
  }

  /** Its endpoints stop, told it's for a suspend, before its port's link goes to U3 (xHCI 4.15.1.1); their next doorbells start them again. */
  async suspend(): Promise<void> {
    for (let i = 1; i < 32; i++) await this.stopEndpoint(i, TRB_SP);
  }

  /** The controller forgot it (it was reset): what was in flight fails, its memory is the next slot's. */
  forgotten(why: string): void {
    if (this.released) return;
    this.released = true;
    this.giveBack(new UsbError("gone", why));
  }

  /** What's in flight fails, and its memory goes back (the controller let go of it). */
  private giveBack(why: UsbError): void {
    for (const f of this.dropAll(why)) f();
    const q = this.queues.get(1);
    if (q !== undefined) this.failQueue(q, why);
    this.queues.clear();
    this.hc.freeSlots.push({
      input: this.input,
      output: this.output,
      ring: this.rings[1] as ProducerRing,
      control: this.control0,
    });
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    try {
      const e = await this.hc.command(
        0,
        0,
        0,
        (TRB_DISABLE_SLOT << 10) | (this.slot << 24),
      );
      const code = e.status >>> 24;
      if (code !== COMPLETION_SUCCESS && code !== COMPLETION_SLOT_NOT_ENABLED)
        throw new Error(`Disable Slot: ${completionName(code)}`);
      // (Only once the controller let go of it: a slot that isn't enabled has nothing of ours, xHCI 4.6.4.)
      this.giveBack(this.gone());
    } catch (e) {
      // (Its memory may still be the controller's: it's left to it, but what was in flight fails.)
      this.abandoned = true;
      for (const [, q] of this.queues) {
        for (const t of q.list)
          if (!t.done) {
            t.done = true;
            t.reject(this.gone());
          }
      }
      throw e;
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
