// The UHCI USB host controller (PCI class 0c/03/00), Intel's USB 1.1
// controller, after the UHCI 1.1 design guide: full and low speed only,
// two ports as a rule (PORTSC's always-one bit says how many). Its
// registers are I/O ports (BAR 4). It runs a schedule in memory: a frame
// list of 1024 entries, one a millisecond (FRNUM's low bits pick it), each
// pointing at a frame's isochronous TDs and then at queue heads, which
// hold chains of TDs (transfer descriptors: a packet each, 32-bit
// addresses, the data toggle in the token). The controller goes down a
// queue as its TDs complete, writing each one's status back; it leaves the
// queue on one that fails, or that a short packet ends, for software to
// take up after.
//
// The schedule (UHCI 1.1 3.4): a skeleton of queue heads of its own.
// Eight interrupt levels, level k in every 2^k-th frame's entry, each
// going on to the level below, then the control skeleton, the bulk one,
// and one that ends it (on an inactive TD, as PIIX controllers want).
// An endpoint's queue head goes after its skeleton: an interrupt one at
// the level its interval rounds down to, at most 128 frames. Control and
// bulk queues go depth first (as many packets a frame as there's time
// for), interrupt queues a packet a frame they're in.
//
// Bring-up: the firmware's legacy keyboard emulation off (LEGSUP: its
// traps and SMIs: the PIIX4's datasheet, 6.1.12), a global reset, the controller's,
// the SOF timing the firmware set put back, the schedule, run, and the
// interrupt (INTx: it has no MSI) routed again. Its ports raise no
// interrupt: they're looked at every 100 ms, and resets, enables and
// resume signalling are timed here (UHCI leaves them to software). When an
// EHCI controller hands a port to it (its companion), the device just
// connects here; nothing here resets a port the core didn't ask for, and
// its ports go to the core only once its slot's EHCI controller has taken
// theirs (ehci.ts's ehciFirst).
//
// To the USB core (core.ts) it's a HostController (hcd.ts), and each
// device an HcDevice (UhciDevice): a queue head per endpoint, addressed by
// SET_ADDRESS on its default pipe. Any number of transfers may be on a
// queue: each one's TDs are put on the end of the chain, the first one
// (the queue's inactive last TD till then) handed over last. A short
// packet ends a transfer, the queue taken up after it (its data toggles
// put right). An error halts a bulk or interrupt endpoint: what was
// queued after fails too, until the core clears it; the default pipe goes
// on with its next transfer. A transfer called off (cancel, a timeout)
// is taken off with its queue head off the schedule, two frames later
// (when the controller can't still be on it). Isochronous transfers are a
// TD a packet, in the frames they're for. A host system or process error
// resets it and starts it again (its devices are enumerated anew), up to
// three times.
//
// Controllers that need it would be worked around by their PCI IDs
// (QUIRKS, and the usbhc.quirks= boot option: "8086:7112:nohandoff").
// Parts are derived from FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import { IoPorts } from "@/hw/device";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { hex } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep, timer } from "@/hw/wait";
import { FrameWatch, usbAddHost, usbDropHost } from "./core";
import { ehciFirst } from "./ehci";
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
  IsoOptions,
  IsoPacket,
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

// I/O registers (UHCI 1.1 2.1).
const USBCMD = 0x00;
const USBSTS = 0x02;
const USBINTR = 0x04;
const FRNUM = 0x06;
const FLBASEADD = 0x08;
const SOFMOD = 0x0c;
const PORTSC = 0x10; // + 2 per port, from port 1

const CMD_RS = 1 << 0;
const CMD_HCRESET = 1 << 1;
const CMD_GRESET = 1 << 2;
const CMD_CF = 1 << 6; // configured: a flag for software
const CMD_MAXP = 1 << 7; // 64-byte packets in the frame's last moments

const STS_HSE = 1 << 3; // host system error
const STS_HCPE = 1 << 4; // host controller process error
const STS_HALTED = 1 << 5;
/** What's written 1 to clear: the interrupts, the errors. */
const STS_ALL = 0x1f;

const INTR_TIMEOUT_CRC = 1 << 0;
const INTR_IOC = 1 << 2;
const INTR_SHORT = 1 << 3;

// PORTSC. Intel's controllers have over-current in what UHCI 1.1 leaves
// reserved (Intel's ICH10 datasheet, 16.2.7).
const PORT_CCS = 1 << 0;
const PORT_CSC = 1 << 1;
const PORT_PE = 1 << 2;
const PORT_PEC = 1 << 3;
const PORT_RD = 1 << 6; // resume detected, or driven
const PORT_ONE = 1 << 7; // always reads as one
const PORT_LSDA = 1 << 8; // a low speed device
const PORT_PR = 1 << 9;
const PORT_OCA = 1 << 10;
const PORT_OCC = 1 << 11;
const PORT_SUSP = 1 << 12;
/** What's written back as it reads: the rest is read-only, or a change bit written 1 to clear. */
const PORT_RW = PORT_PE | PORT_RD | PORT_PR | PORT_SUSP;

// Link pointers: TDs' and queue heads', and the frame list's entries.
const LINK_T = 1 << 0; // none
const LINK_QH = 1 << 1;
const LINK_VF = 1 << 2; // depth first

// A TD: link, control and status, token, buffer; then a setup packet's 8
// bytes, in the TD of its SETUP. A queue head: link, element.
const TD_LINK = 0;
const TD_STATUS = 4;
const TD_TOKEN = 8;
const TD_BUFFER = 12;
const TD_SETUP = 16;
const TD_SIZE = 32;
const QH_LINK = 0;
const QH_ELEMENT = 4;
const QH_SIZE = 16;

const TD_BITSTUFF = 1 << 17;
const TD_CRC_TIMEOUT = 1 << 18;
const TD_BABBLE = 1 << 20;
const TD_DBE = 1 << 21; // data buffer error
const TD_STALLED = 1 << 22;
const TD_ACTIVE = 1 << 23;
const TD_IOC = 1 << 24;
const TD_IOS = 1 << 25; // isochronous
const TD_LS = 1 << 26; // low speed
const TD_CERR3 = 3 << 27; // three tries
const TD_SPD = 1 << 29; // short packet detect
const TD_ERRORS =
  TD_BITSTUFF | TD_CRC_TIMEOUT | TD_BABBLE | TD_DBE | TD_STALLED;
const TOKEN_D = 1 << 19;

const PID_SETUP = 0x2d;
const PID_IN = 0x69;
const PID_OUT = 0xe1;

// PCI configuration space.
const SBRN = 0x60; // the USB release it implements
const LEGSUP = 0xc0;
/** Every trap and SMI off, their status cleared, and its interrupt held off. */
const LEGSUP_CLEAR = 0x8f00;
/** Its interrupt routed to PIRQD, nothing trapped. */
const LEGSUP_PIRQ = 0x2000;

const FRAMES = 1024;
const LEVELS = 8;
const MAX_PORTS = 8;
const TWO_32 = 4294967296;

/** How long the global reset is held, a root port's reset, and how often (and how many times) it's looked at to enable it (ms), as FreeBSD's. */
const GLOBAL_RESET_MS = 100;
const ROOT_RESET_MS = 200;
const ENABLE_POLL_MS = 50;
const ENABLE_TRIES = 12;
/** Resume signalling, which software times (USB 2.0 7.1.7.7: TDRSMDN). */
const RESUME_MS = 20;
/** How often the ports are looked at (ms). */
const PORT_POLL_MS = 100;
/** How far ahead an isochronous transfer starts when it isn't said (frames). */
const ISO_LEAD = 4;
/** How long to wait for the controller to halt, reset or run (ms). */
const TIMEOUT = 100;
/** How long a TD given back may still be read by the controller (ms): two frames. */
const TD_COOL_MS = 2;
/** How many times a controller that failed is started again. */
const RESTARTS = 3;
/** A controller that ran this long since it was started gets its RESTARTS again (ms). */
const RESTART_WINDOW = 10 * 60000;

/** What's off about controllers, by their PCI vendor and device IDs: none known yet. */
const QUIRKS: Readonly<Record<string, readonly HcQuirk[]>> = {};

/** Its registers: what an IoPorts has (the host test's simulated controller has them too). */
export type UhciRegisters = Pick<
  IoPorts,
  "size" | "in8" | "in16" | "in32" | "out8" | "out16" | "out32"
>;

// ---------------------------------------------------------------- TDs

/** A token: the PID, the packet's length (0x7ff: none), the data toggle, where it goes. */
function token(
  pid: number,
  length: number,
  toggle: number,
  address: number,
  endpoint: number,
): number {
  return (
    (((length - 1) & 0x7ff) << 21) |
    (toggle << 19) |
    ((endpoint & 0xf) << 15) |
    ((address & 0x7f) << 8) |
    pid
  );
}

/** What a TD's token says it may move, and what its status says it did (both n - 1, 0x7ff for none). */
const maxLength = (tok: number): number => ((tok >>> 21) + 1) & 0x7ff;
const actualLength = (status: number): number => (status + 1) & 0x7ff;
/** What a TD moved: no more than it was to, whatever the controller says. */
const moved = (status: number, tok: number): number =>
  Math.min(actualLength(status), maxLength(tok));
const toggleOf = (tok: number): number => (tok >>> 19) & 1;

/** An inactive TD that ends a queue's chain (it's the next transfer's first): a valid token, should the controller look. */
function idle(td: DmaBuffer): void {
  td.w32(TD_LINK, LINK_T);
  td.w32(TD_STATUS, 0);
  td.w32(TD_TOKEN, token(PID_IN, 0, 0, 0, 0));
  td.w32(TD_BUFFER, 0);
}

/** Why a TD failed, from its status. */
function tdError(status: number): UsbError {
  if ((status & TD_BABBLE) !== 0)
    return new UsbError("babble", "babble detected");
  if ((status & TD_DBE) !== 0)
    return new UsbError("data buffer", "data buffer error");
  if ((status & TD_CRC_TIMEOUT) !== 0)
    return new UsbError("transaction", "CRC or timeout error");
  if ((status & TD_BITSTUFF) !== 0)
    return new UsbError("transaction", "bit stuff error");
  return new UsbError("stall", "stall");
}

/** The interrupt level for an interval of 2^periodLog2 x 125 us: 2^level frames, rounded down, at most 128. */
const levelOf = (periodLog2: number): number =>
  Math.min(LEVELS - 1, Math.max(0, periodLog2 - 3));

function sameEndpoint(a: EndpointInfo, b: EndpointInfo): boolean {
  return (
    a.address === b.address &&
    a.type === b.type &&
    a.maxPacket === b.maxPacket &&
    a.interval === b.interval &&
    a.periodLog2 === b.periodLog2
  );
}

/** Spins for up to `ms` milliseconds until `done()` (where nothing may wait). */
function spin(ms: number, done: () => boolean): boolean {
  const until = timeNow() + ms;
  while (!done()) if (timeNow() >= until) return false;
  return true;
}

// ---------------------------------------------------------------- queues

/** A queue head of the schedule's own, and the endpoints' queues linked after it, in order. */
type Skeleton = { qh: DmaBuffer; queues: Queue[] };

/** A packet to queue: a TD's worth. */
type Packet = {
  pid: number;
  phys: number;
  length: number;
  toggle: number;
  /** IN data: a short packet ends the transfer. */
  spd: boolean;
};

/** A transfer on a queue: its TDs, and what it waits for. */
type Transfer = {
  tds: DmaBuffer[];
  /** On the default pipe: a SETUP, the data, the status stage. */
  control: boolean;
  /** What its data stage moved. */
  bytes: number;
  /** The TD a short packet ended its data stage in. */
  shortAt: number | null;
  shortNotOk: boolean;
  /** To be called off with this, once its queue is off the schedule. */
  doom: UsbError | null;
  done: boolean;
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
};

/** An endpoint's queue head, and the transfers on it, oldest first. */
type Queue = {
  device: UhciDevice;
  qh: DmaBuffer;
  skeleton: Skeleton;
  /** The endpoint (null: the default pipe). */
  info: EndpointInfo | null;
  /** What its TDs link to each other with: depth first, but for interrupt endpoints. */
  depth: number;
  /** The inactive TD its chain ends in, which the next transfer starts in. */
  dummy: DmaBuffer;
  list: Transfer[];
  /** The data toggle the next packet queued goes with (bulk, interrupt). */
  toggle: number;
  /** It failed: nothing goes until it's cleared. */
  halted: boolean;
  /** Dropped, or its device gone: nothing goes any more. */
  closed: boolean;
  /** Its memory is given back. */
  freed: boolean;
  linked: boolean;
  /** What's done with it off the schedule, one after another. */
  work: Promise<void>;
  /** It's being cleared (resetEndpoint): transfers wait for it. */
  clearing: Promise<void>;
};

/** Whether TD `k` of `t` is passed over: after a short packet, the rest of the data stage. */
const skipped = (t: Transfer, k: number): boolean =>
  t.shortAt !== null && k > t.shortAt && (!t.control || k < t.tds.length - 1);

/** An isochronous endpoint: the frame after what's queued on it, and its transfers in flight. */
type IsoEndpoint = {
  info: EndpointInfo;
  next: number | null;
  live: Set<IsoTransfer>;
};

/** An isochronous transfer: a TD a packet, in its frame. */
type IsoTransfer = {
  tds: { td: DmaBuffer; frame: number }[];
  doom: UsbError | null;
  /** Wakes what waits for it (it's called off). */
  wake: () => void;
};

// ---------------------------------------------------------------- the controller

export class Uhci implements HostController {
  readonly name: string;
  /** What's off about it (QUIRKS, and the usbhc.quirks= boot option). */
  readonly quirks: Set<HcQuirk>;
  onPortChange: ((port: number) => void) | null = null;
  /** How many interrupts it has had (the Devices app). */
  interruptCount = 0;
  private portCount = 0;
  /** What its PCI configuration says it implements ("USB 1.0"). */
  private readonly release: string;
  private readonly frameList: DmaBuffer;
  /** The interrupt skeletons by level, then control's, bulk's, and the queue head the schedule ends in. */
  private readonly levels: Skeleton[] = [];
  private readonly control: Skeleton;
  private readonly bulk: Skeleton;
  private readonly end: DmaBuffer;
  private readonly endTd: DmaBuffer;
  /** Each frame's isochronous TDs, in the order they're linked (ahead of its skeleton). */
  private readonly isoFrames: DmaBuffer[][] = [];
  private irq: PciVectors | null = null;
  /** Its devices, and the addresses they have. */
  readonly devices = new Set<UhciDevice>();
  readonly addresses = new Set<number>();
  /** TDs and queue heads to use, and TDs given back, which are only used again TD_COOL_MS after. */
  private readonly freeTds: DmaBuffer[] = [];
  private readonly coolingTds: { at: number; tds: DmaBuffer[] }[] = [];
  private readonly freeQhs: DmaBuffer[] = [];
  /** Transfer buffers that were let go of, by size. */
  private readonly freeBuffers = new Map<number, DmaBuffer[]>();
  /** The frame count: FRNUM when it was last looked at, and the frames before its last wrap. */
  private frameLast = 0;
  private frameBase = 0;
  /** How many times each port's connection changed (CSC), and how many of them the core was told. */
  private connectChanges: number[] = [];
  private connectSeen: number[] = [];
  /** Ports being reset (their changes are the reset's), and resumes under way. */
  private readonly resetting = new Set<number>();
  private readonly resumes = new Map<number, Promise<void>>();
  /** The port watch's: a new one each start, which ends the one before. */
  private generation = 0;
  /** The SOF timing the firmware set, as it was at first (null: not looked at yet). */
  private sof: number | null = null;
  private state = "starting";
  private restarts = 0;
  private restarting = false;
  /** When it was last started. */
  private runningSince = 0;
  private starting = false;
  /** Removed: nothing is done any more. */
  private dead = false;

  constructor(
    readonly dev: Device,
    private readonly regs: UhciRegisters,
  ) {
    this.name = `uhci ${dev.name}`;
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
    const sbrn = pci === null ? 0 : pci.config.u8(SBRN);
    this.release =
      sbrn >= 0x10 && sbrn < 0x20
        ? `USB ${sbrn >> 4}.${sbrn & 0xf}`
        : "USB 1.1";
    // Everything it reads has a 32-bit address.
    this.frameList = dmaPages(FRAMES * 4, true);
    for (let l = 0; l < LEVELS; l++)
      this.levels.push({ qh: this.takeQh(), queues: [] });
    this.control = { qh: this.takeQh(), queues: [] };
    this.bulk = { qh: this.takeQh(), queues: [] };
    this.end = this.takeQh();
    this.endTd = this.takeTd();
    for (let f = 0; f < FRAMES; f++) this.isoFrames.push([]);
  }

  get ports(): number {
    return this.portCount;
  }

  /** Throws if its driver let go of it: a start that waited goes no further. */
  private alive(): void {
    if (this.dead) throw new Error("the controller was removed");
  }
  private async pause(ms: number): Promise<void> {
    await sleep(ms);
    this.alive();
  }

  /** Waits until (register & mask) === value, polling every millisecond; throws after `ms`. */
  private async until(
    reg: number,
    mask: number,
    value: number,
    what: string,
    ms = TIMEOUT,
  ): Promise<void> {
    for (let waited = 0; ; waited++) {
      const v = this.regs.in16(reg);
      if (v === 0xffff) throw new Error("it doesn't answer (removed?)");
      if ((v & mask) === value) return;
      if (waited >= ms) throw new Error(`timed out waiting for ${what}`);
      await this.pause(1);
    }
  }

  /** Its ports, counted by the bit that always reads as one (UHCI says nothing else of how many there are), at most 8. */
  private countPorts(): number {
    const room = Math.min(MAX_PORTS, Math.floor((this.regs.size - PORTSC) / 2));
    let n = 0;
    while (n < room) {
      const v = this.portsc(n + 1);
      if (v === 0xffff || (v & PORT_ONE) === 0) break;
      n++;
    }
    return n;
  }

  async start(): Promise<void> {
    const pci = this.dev.pci;
    if (pci !== null) this.dev.pciEnable(true);
    if (this.regs.in16(USBSTS) === 0xffff) throw new Error("it doesn't answer");
    // The firmware may be emulating a PS/2 keyboard with it (in SMM, trapping ports 60h and 64h): no more.
    const handoff = pci !== null && !this.quirks.has("nohandoff");
    if (handoff) pci.config.w16(LEGSUP, LEGSUP_CLEAR);
    this.regs.out16(USBINTR, 0);
    this.regs.out16(USBCMD, 0);
    await this.until(USBSTS, STS_HALTED, STS_HALTED, "the controller to halt");
    // The resets lose the SOF timing the firmware set (UHCI 1.1 2.1.6), as a loss of power does: it's put back after.
    this.sof ??= this.regs.in8(SOFMOD) & 0x7f;
    // A global reset (UHCI 1.1 2.1.1: at least 10 ms), then the controller's.
    this.regs.out16(USBCMD, CMD_GRESET);
    await this.pause(GLOBAL_RESET_MS);
    this.regs.out16(USBCMD, 0);
    await this.pause(10);
    this.regs.out16(USBCMD, CMD_HCRESET);
    await this.until(USBCMD, CMD_HCRESET, 0, "the reset");
    this.regs.out8(SOFMOD, this.sof);
    this.portCount = this.countPorts();
    this.connectChanges = [];
    this.connectSeen = [];
    for (let p = 0; p <= this.portCount; p++) {
      this.connectChanges.push(0);
      this.connectSeen.push(0);
    }
    this.schedule();
    if (this.irq === null && pci !== null)
      this.irq = pciVectors(this.dev, "uhci", () => this.service(), {
        kinds: ["intx"],
      });
    this.regs.out16(USBINTR, INTR_TIMEOUT_CRC | INTR_IOC | INTR_SHORT);
    this.regs.out16(FRNUM, 0);
    this.regs.out32(FLBASEADD, this.frameList.phys);
    this.regs.out16(USBSTS, STS_ALL);
    this.regs.out16(USBCMD, CMD_RS | CMD_CF | CMD_MAXP);
    await this.until(USBSTS, STS_HALTED, 0, "the controller to run");
    if (handoff) pci.config.w16(LEGSUP, LEGSUP_PIRQ);
    this.state = "running";
  }

  /**
   * The schedule, empty: each frame's entry to the interrupt skeleton of
   * its level (frame 0's the highest), each level on to the one below,
   * then control's, bulk's, and the end: a queue head on an inactive TD.
   */
  private schedule(): void {
    idle(this.endTd);
    this.end.w32(QH_LINK, LINK_T);
    this.end.w32(QH_ELEMENT, this.endTd.phys);
    const chain: Skeleton[] = [...this.levels].reverse();
    chain.push(this.control, this.bulk);
    chain.forEach((s, i) => {
      s.queues.length = 0;
      s.qh.w32(QH_ELEMENT, LINK_T);
      s.qh.w32(
        QH_LINK,
        (i + 1 < chain.length ? chain[i + 1].qh.phys : this.end.phys) | LINK_QH,
      );
    });
    for (let f = 0; f < FRAMES; f++) {
      this.isoFrames[f].length = 0;
      const level =
        f === 0 ? LEVELS - 1 : Math.min(31 - Math.clz32(f & -f), LEVELS - 1);
      this.frameList.w32(f * 4, this.levels[level].qh.phys | LINK_QH);
    }
    dmaBarrier();
  }

  /** The frame (1 ms) it's in: FRNUM's 11 bits, counted on past their wraps (looked at every PORT_POLL_MS at least). */
  frameNumber(): number {
    const f = this.regs.in16(FRNUM) & 0x7ff;
    if (f < this.frameLast) this.frameBase = (this.frameBase + 0x800) % TWO_32;
    this.frameLast = f;
    return (this.frameBase + f) % TWO_32;
  }

  /** It runs (the schedule is being followed). */
  isRunning(): boolean {
    return !this.dead && (this.regs.in16(USBSTS) & STS_HALTED) === 0;
  }

  /** Waits until `n` frames have begun (the controller can't still be on what was taken off the schedule before them); not if it isn't running. One whose frame number stands still has stopped without a word, and is started again. */
  async frames(n: number): Promise<void> {
    const from = this.frameNumber();
    for (const watch = new FrameWatch(); this.isRunning();) {
      const now = this.frameNumber();
      if (((now - from) | 0) >= n) return;
      if (watch.stopped(now)) return void this.restart("its frames stopped");
      await sleep(1);
    }
  }

  /** The interrupt: acknowledges it, and settles what's done. */
  service(): void {
    if (this.dead) return;
    const sts = this.regs.in16(USBSTS);
    if (sts === 0xffff) {
      print(`${this.name}: it doesn't answer: removed?`);
      this.stop("it doesn't answer");
      return;
    }
    const ack = sts & STS_ALL;
    if (ack === 0) return; // (a shared line's other device)
    this.regs.out16(USBSTS, ack);
    this.interruptCount++;
    if ((sts & (STS_HSE | STS_HCPE)) !== 0) {
      const why =
        (sts & STS_HCPE) !== 0
          ? "host controller process error"
          : "host system error";
      print(`${this.name}: ${why} (USBSTS ${hex(sts)})`);
      void this.restart(why);
      return;
    }
    this.scanAll();
  }

  private scanAll(): void {
    for (const d of this.devices) for (const q of d.allQueues()) this.scan(q);
  }

  // ------------------------------------------------ memory

  takeTd(): DmaBuffer {
    if (this.freeTds.length === 0) {
      const now = timeNow();
      while (
        this.coolingTds.length > 0 &&
        now - this.coolingTds[0].at >= TD_COOL_MS
      )
        for (const td of this.coolingTds.shift()?.tds ?? [])
          this.freeTds.push(td);
    }
    const td = this.freeTds.pop();
    if (td !== undefined) return td;
    const page = dmaPages(4096, true);
    for (let off = TD_SIZE; off < 4096; off += TD_SIZE)
      this.freeTds.push(page.slice(off, TD_SIZE));
    return page.slice(0, TD_SIZE);
  }

  /** TDs the controller is done with (it may still read them for a frame: they're used again after). */
  giveTds(tds: DmaBuffer[]): void {
    if (tds.length > 0) this.coolingTds.push({ at: timeNow(), tds });
  }

  private takeQh(): DmaBuffer {
    const qh = this.freeQhs.pop();
    if (qh !== undefined) return qh;
    const page = dmaPages(4096, true);
    for (let off = QH_SIZE; off < 4096; off += QH_SIZE)
      this.freeQhs.push(page.slice(off, QH_SIZE));
    return page.slice(0, QH_SIZE);
  }

  /** A buffer for transfers of up to `bytes` (a power of two from 4 KiB). */
  takeBuffer(bytes: number): DmaBuffer {
    let size = 4096;
    while (size < bytes) size *= 2;
    return this.freeBuffers.get(size)?.pop() ?? dmaPages(size, true);
  }
  giveBuffer(b: DmaBuffer): void {
    let list = this.freeBuffers.get(b.size);
    if (list === undefined) this.freeBuffers.set(b.size, (list = []));
    list.push(b);
  }

  /** An address no device has (1-127). */
  takeAddress(): number {
    for (let a = 1; a < 128; a++)
      if (!this.addresses.has(a)) {
        this.addresses.add(a);
        return a;
      }
    throw new UsbError("error", "every address is taken");
  }

  // ------------------------------------------------ queues

  /** A queue for endpoint `info` of `device` (null: its default pipe), on the schedule. */
  openQueue(device: UhciDevice, info: EndpointInfo | null): Queue {
    const type = info === null ? XFER_CONTROL : info.type;
    const dummy = this.takeTd();
    idle(dummy);
    const qh = this.takeQh();
    qh.w32(QH_ELEMENT, dummy.phys);
    const q: Queue = {
      device,
      qh,
      skeleton:
        info === null || type === XFER_CONTROL
          ? this.control
          : type === XFER_BULK
            ? this.bulk
            : this.levels[levelOf(info.periodLog2)],
      info,
      depth: type === XFER_INTERRUPT ? 0 : LINK_VF,
      dummy,
      list: [],
      toggle: 0,
      halted: false,
      closed: false,
      freed: false,
      linked: false,
      work: Promise.resolve(),
      clearing: Promise.resolve(),
    };
    this.link(q);
    return q;
  }

  /** Puts `q` on the schedule, first after its skeleton. */
  private link(q: Queue): void {
    if (q.linked || q.closed) return;
    const s = q.skeleton;
    q.qh.w32(QH_LINK, s.qh.r32(QH_LINK));
    dmaBarrier();
    s.qh.w32(QH_LINK, q.qh.phys | LINK_QH);
    s.queues.unshift(q);
    q.linked = true;
  }

  /** Takes `q` off the schedule (the controller may be on it for the rest of a frame). */
  private unlink(q: Queue): void {
    if (!q.linked) return;
    const s = q.skeleton;
    const i = s.queues.indexOf(q);
    (i === 0 ? s.qh : s.queues[i - 1].qh).w32(QH_LINK, q.qh.r32(QH_LINK));
    s.queues.splice(i, 1);
    q.linked = false;
    dmaBarrier();
  }

  /** Runs `change` with `q` off the schedule, once the controller can't be on it; one change after another, and back on after unless it's closed. */
  private offSchedule(q: Queue, change: () => void): Promise<void> {
    const run = async (): Promise<void> => {
      this.unlink(q);
      await this.frames(2);
      try {
        change();
      } finally {
        this.link(q);
      }
    };
    const next = q.work.then(run, run);
    q.work = next.catch(() => undefined);
    return next;
  }

  /** `q` goes: what's on it fails with `why`, and its memory is given back once the controller is off it. */
  closeQueue(q: Queue, why: UsbError): Promise<void> {
    q.closed = true;
    return this.offSchedule(q, () => this.forgetQueue(q, why));
  }

  /** What's on `q` fails, and its memory goes back (the controller is off it, or forgot it). */
  forgetQueue(q: Queue, why: UsbError): void {
    q.closed = true;
    q.linked = false;
    for (const t of q.list.splice(0)) {
      this.giveTds(t.tds);
      t.done = true;
      t.reject(why);
    }
    if (q.freed) return;
    q.freed = true;
    this.giveTds([q.dummy]);
    this.freeQhs.push(q.qh);
  }

  /**
   * Puts a transfer of `packets` on `q`, after what's there: TDs chained
   * off its dummy, which is their first and is handed over last (the
   * controller may be reading it); a new dummy ends them. A setup packet
   * goes in the first TD.
   */
  enqueue(
    q: Queue,
    packets: Packet[],
    shortNotOk: boolean,
    setup: Setup | null,
  ): Transfer {
    const d = q.device;
    const status = TD_CERR3 | (d.speed === "low" ? TD_LS : 0);
    const endpoint = q.info === null ? 0 : q.info.address;
    const first = q.dummy;
    const dummy = this.takeTd();
    idle(dummy);
    const tds = packets.map((_, k) => (k === 0 ? first : this.takeTd()));
    const last = tds.length - 1;
    packets.forEach((p, k) => {
      const td = tds[k];
      td.w32(TD_LINK, (k < last ? tds[k + 1] : dummy).phys | q.depth);
      let buffer = p.phys;
      if (setup !== null && k === 0) {
        const s = td.u8;
        s[TD_SETUP] = setup.requestType;
        s[TD_SETUP + 1] = setup.request;
        s[TD_SETUP + 2] = setup.value & 0xff;
        s[TD_SETUP + 3] = (setup.value >> 8) & 0xff;
        s[TD_SETUP + 4] = setup.index & 0xff;
        s[TD_SETUP + 5] = (setup.index >> 8) & 0xff;
        s[TD_SETUP + 6] = setup.length & 0xff;
        s[TD_SETUP + 7] = (setup.length >> 8) & 0xff;
        buffer = td.phys + TD_SETUP;
      }
      td.w32(TD_BUFFER, buffer);
      td.w32(TD_TOKEN, token(p.pid, p.length, p.toggle, d.address, endpoint));
      const s =
        status | (p.spd ? TD_SPD : 0) | (k === last ? TD_IOC : 0) | TD_ACTIVE;
      td.w32(TD_STATUS, k === 0 ? s & ~TD_ACTIVE : s);
    });
    let resolve: () => void = () => {};
    let reject: (e: Error) => void = () => {};
    const promise = new Promise<void>((y, n) => {
      resolve = y;
      reject = n;
    });
    const t: Transfer = {
      tds,
      control: setup !== null,
      bytes: 0,
      shortAt: null,
      shortNotOk,
      doom: null,
      done: false,
      promise,
      resolve,
      reject,
    };
    q.dummy = dummy;
    q.list.push(t);
    dmaBarrier();
    first.w32(TD_STATUS, first.r32(TD_STATUS) | TD_ACTIVE);
    dmaBarrier();
    return t;
  }

  /** What the controller did with `q`'s transfers, oldest first: those it's done with settle, as they went even if they're being called off (it went on to the next ones). */
  scan(q: Queue): void {
    for (;;) {
      const t = q.list[0];
      if (t === undefined || !this.scanTransfer(q, t)) return;
    }
  }

  /** `t`, at the head of `q`: whether it's done (and settled). */
  private scanTransfer(q: Queue, t: Transfer): boolean {
    dmaBarrier(); // read afresh: the controller writes them
    const last = t.tds.length - 1;
    let bytes = 0;
    for (let k = 0; k <= last; k++) {
      if (skipped(t, k)) continue;
      const td = t.tds[k];
      const s = td.r32(TD_STATUS);
      if ((s & TD_ACTIVE) !== 0) return false;
      const tok = td.r32(TD_TOKEN);
      const data = !t.control || (k !== 0 && k !== last);
      if (data) bytes += moved(s, tok);
      if ((s & TD_ERRORS) !== 0) {
        if (!t.control) {
          this.halt(q, t, tdError(s));
          return true;
        }
        // The default pipe goes on with what's after it (a stall there ends with the next setup packet).
        this.restartAt(q, this.after(q, t));
        this.settle(q, t, tdError(s));
        return true;
      }
      if (data && (tok & 0xff) === PID_IN && moved(s, tok) < maxLength(tok)) {
        // A short packet: the rest of the data stage won't come, and the controller left the queue on it.
        if (t.shortAt === null) {
          t.shortAt = k;
          if (!t.control) this.retoggle(q, 1, toggleOf(tok) ^ 1);
          this.restartAt(q, t.control ? t.tds[last] : this.after(q, t));
        }
        if (!t.control) break;
      }
    }
    t.bytes = bytes;
    this.settle(
      q,
      t,
      t.shortAt !== null && t.shortNotOk
        ? new UsbError("short", "a short packet")
        : null,
    );
    return true;
  }

  /** The first TD after `t` on `q`: the next transfer's, or the dummy. */
  private after(q: Queue, t: Transfer): DmaBuffer {
    const next = q.list[q.list.indexOf(t) + 1];
    return next === undefined ? q.dummy : next.tds[0];
  }

  /** `t` is done: off `q`, its TDs given back, and it settles. */
  private settle(q: Queue, t: Transfer, why: UsbError | null): void {
    q.list.splice(q.list.indexOf(t), 1);
    this.giveTds(t.tds);
    t.done = true;
    if (why === null) t.resolve();
    else t.reject(why);
  }

  /** `q` stopped on an error in `failed`: it fails, and so does everything after it; the queue waits on its dummy until it's cleared. */
  private halt(q: Queue, failed: Transfer, why: UsbError): void {
    q.halted = true;
    this.restartAt(q, q.dummy);
    for (const u of q.list.splice(0)) {
      this.giveTds(u.tds);
      u.done = true;
      u.reject(
        u === failed
          ? why
          : (u.doom ?? new UsbError(why.status, `${why.message}, before it`)),
      );
    }
  }

  /** Takes up a stopped queue at `td` (the controller doesn't move a queue that's stopped). */
  private restartAt(q: Queue, td: DmaBuffer): void {
    dmaBarrier();
    q.qh.w32(QH_ELEMENT, td.phys);
    dmaBarrier();
  }

  /** The packets of `q`'s transfers from the `from`th on get toggles from `toggle` (what was before them didn't go as queued), and so does what's queued next. */
  private retoggle(q: Queue, from: number, toggle: number): void {
    let d = toggle;
    for (const t of q.list.slice(from))
      t.tds.forEach((td, k) => {
        if (skipped(t, k)) return;
        td.w32(TD_TOKEN, (td.r32(TD_TOKEN) & ~TOKEN_D) | (d << 19));
        d ^= 1;
      });
    q.toggle = d;
  }

  /** The toggle that goes after what of `t` went: a packet that went toggled, one that failed didn't. */
  private toggleAfter(t: Transfer): number {
    let d = toggleOf(t.tds[0].r32(TD_TOKEN));
    for (const td of t.tds) {
      const s = td.r32(TD_STATUS);
      const tok = td.r32(TD_TOKEN);
      if ((s & TD_ACTIVE) !== 0) return toggleOf(tok);
      if ((s & TD_ERRORS) !== 0) return toggleOf(tok);
      d = toggleOf(tok) ^ 1;
    }
    return d;
  }

  /** Calls `ts` (on `q`) off with `why`: once `q` is off the schedule, they're taken off it and fail. */
  callOff(q: Queue, ts: Transfer[], why: UsbError): Promise<void> {
    const live = ts.filter((t) => !t.done);
    if (live.length === 0) return Promise.resolve();
    for (const t of live) t.doom ??= why;
    return this.offSchedule(q, () => this.sweep(q));
  }

  /**
   * With `q` off the schedule: what finished settles, what was called off
   * and didn't fails, what's left is chained up again in order, ending at
   * the dummy, and the queue is taken up where it should be, with the
   * toggles that follow on.
   */
  private sweep(q: Queue): void {
    if (q.closed) return;
    this.scan(q);
    const head = q.list[0];
    if (head === undefined) return;
    const restart = head.doom !== null;
    const toggle = restart ? this.toggleAfter(head) : 0;
    for (const t of [...q.list]) {
      if (t.doom === null) continue;
      q.list.splice(q.list.indexOf(t), 1);
      this.giveTds(t.tds);
      t.done = true;
      t.reject(t.doom);
    }
    q.list.forEach((t, i) => {
      const next = i + 1 < q.list.length ? q.list[i + 1].tds[0] : q.dummy;
      t.tds[t.tds.length - 1].w32(TD_LINK, next.phys | q.depth);
    });
    if (q.info !== null) {
      if (restart) this.retoggle(q, 0, toggle);
      else {
        // The transfer in flight keeps its toggles; what was queued after it moves up.
        const tds = head.tds;
        this.retoggle(q, 1, toggleOf(tds[tds.length - 1].r32(TD_TOKEN)) ^ 1);
      }
    }
    if (restart) this.restartAt(q, q.list[0]?.tds[0] ?? q.dummy);
  }

  // ------------------------------------------------ isochronous TDs

  /** Puts isochronous TD `td` in frame `frame`'s entry, ahead of what's there. */
  isoLink(td: DmaBuffer, frame: number): void {
    const i = frame % FRAMES;
    td.w32(TD_LINK, this.frameList.r32(i * 4));
    this.isoFrames[i].unshift(td);
    dmaBarrier();
    this.frameList.w32(i * 4, td.phys);
  }

  /** Takes it out again. */
  isoUnlink(td: DmaBuffer, frame: number): void {
    const i = frame % FRAMES;
    const list = this.isoFrames[i];
    const k = list.indexOf(td);
    if (k < 0) return;
    const next = td.r32(TD_LINK);
    if (k === 0) this.frameList.w32(i * 4, next);
    else list[k - 1].w32(TD_LINK, next);
    list.splice(k, 1);
    dmaBarrier();
  }

  // ------------------------------------------------ root ports

  private portsc(port: number): number {
    return this.regs.in16(PORTSC + 2 * (port - 1));
  }

  /** Writes port `port`'s PORTSC: what of it is kept as it reads (`keep`, of PORT_RW: change bits are never written back by accident), and `set`. */
  private portWrite(port: number, set: number, keep = PORT_RW): void {
    this.regs.out16(PORTSC + 2 * (port - 1), (this.portsc(port) & keep) | set);
  }

  /** Clears what changed on a port (PORTSC `v`): whether anything did. Connection changes are counted, over-currents printed. */
  private takeChanges(port: number, v: number): boolean {
    const changes = v & (PORT_CSC | PORT_PEC | PORT_OCC);
    if (changes === 0) return false;
    if (v & PORT_CSC) this.connectChanges[port]++;
    if (v & PORT_OCC) print(`${this.name}: port ${port}: over-current`);
    this.portWrite(port, changes);
    return true;
  }

  portState(port: number): PortState {
    const v = this.portsc(port);
    if (!this.resetting.has(port)) this.takeChanges(port, v);
    const changed = this.connectChanges[port] !== this.connectSeen[port];
    this.connectSeen[port] = this.connectChanges[port];
    const connected = (v & PORT_CCS) !== 0;
    return {
      connected,
      enabled: (v & PORT_PE) !== 0,
      speed: connected ? ((v & PORT_LSDA) !== 0 ? "low" : "full") : null,
      suspended: (v & (PORT_SUSP | PORT_PE)) === (PORT_SUSP | PORT_PE),
      // It switches no power: a port that says over-current with a device still on it has power yet (an input left floating says so all the time).
      overCurrent: (v & PORT_OCA) !== 0 && !connected,
      changed,
    };
  }

  portProtocol(): string {
    return this.release;
  }

  /**
   * Port reset is software's on UHCI: PR held for 200 ms, cleared, then
   * the port enabled, as many times as it takes while what the reset
   * changed is cleared (the controller has to see the device again
   * first: Intel's ICH10 datasheet, 16.2.7), as FreeBSD's does.
   */
  async resetPort(port: number): Promise<UsbSpeed | null> {
    if ((this.portsc(port) & PORT_CCS) === 0) return null;
    this.resetting.add(port);
    try {
      this.portWrite(port, PORT_PR, 0);
      await sleep(ROOT_RESET_MS);
      this.portWrite(port, 0, PORT_RW & ~PORT_PR);
      // Some devices want exactly this long before the port is enabled.
      spin(0.1, () => false);
      this.portWrite(port, PORT_PE);
      for (let tries = 0; tries < ENABLE_TRIES; tries++) {
        await sleep(ENABLE_POLL_MS);
        const v = this.portsc(port);
        if ((v & PORT_CCS) === 0) return null;
        if ((v & (PORT_CSC | PORT_PEC)) !== 0)
          this.portWrite(port, v & (PORT_CSC | PORT_PEC));
        else if ((v & PORT_PE) !== 0)
          return (v & PORT_LSDA) !== 0 ? "low" : "full";
        else this.portWrite(port, PORT_PE);
      }
      return null;
    } finally {
      this.resetting.delete(port);
    }
  }

  async disablePort(port: number): Promise<void> {
    if (!this.quirks.has("noportdisable"))
      this.portWrite(port, 0, PORT_RW & ~PORT_PE);
  }

  async suspendPort(port: number): Promise<void> {
    if ((this.portsc(port) & PORT_PE) === 0)
      throw new UsbError("gone", `port ${port} isn't enabled`);
    this.portWrite(port, PORT_SUSP);
    // (It takes effect after the transaction under way.)
    for (let waited = 0; (this.portsc(port) & PORT_SUSP) === 0; waited++) {
      if (waited >= 10)
        throw new UsbError("error", `port ${port} didn't suspend`);
      await sleep(1);
    }
  }

  /**
   * A suspended port's resume: resume signalling (the device's, which the
   * controller drives on, or ours) for 20 ms, then Suspend and Resume
   * Detect cleared together, and the EOP that follows (UHCI 1.1 2.1.7.1).
   */
  private resume(port: number): Promise<void> {
    const busy = this.resumes.get(port);
    if (busy !== undefined) return busy;
    const run = async (): Promise<void> => {
      try {
        if ((this.portsc(port) & PORT_RD) === 0) this.portWrite(port, PORT_RD);
        await sleep(RESUME_MS);
        this.portWrite(port, 0, PORT_RW & ~(PORT_RD | PORT_SUSP));
        for (let w = 0; w < 10 && (this.portsc(port) & PORT_RD) !== 0; w++)
          await sleep(1);
      } finally {
        this.resumes.delete(port);
      }
    };
    const p = run();
    this.resumes.set(port, p);
    return p;
  }

  async resumePort(port: number): Promise<void> {
    if ((this.portsc(port) & PORT_SUSP) === 0 && !this.resumes.has(port))
      return;
    await this.resume(port);
    if ((this.portsc(port) & PORT_SUSP) !== 0)
      throw new UsbError("error", `port ${port} didn't resume`);
  }

  portPower(): number {
    return 500;
  }

  /** Looks at a port, as there's no interrupt for it: what changed is cleared and told; a device that woke itself is resumed. */
  private checkPort(port: number): void {
    if (this.resetting.has(port)) return;
    const v = this.portsc(port);
    const changed = this.takeChanges(port, v);
    if (
      (v & (PORT_SUSP | PORT_RD)) === (PORT_SUSP | PORT_RD) &&
      !this.resumes.has(port)
    )
      void this.resume(port).then(() => this.onPortChange?.(port));
    if (changed) this.onPortChange?.(port);
  }

  /** Every PORT_POLL_MS while it runs: the ports, the frame count, completions an interrupt may have been lost for, and whether it still runs (it stops without a word where it lost its power). */
  private async watch(generation: number): Promise<void> {
    for (const frames = new FrameWatch(); ;) {
      await sleep(PORT_POLL_MS);
      if (this.dead || generation !== this.generation) return;
      const sts = this.regs.in16(USBSTS);
      if (sts === 0xffff) {
        print(`${this.name}: it doesn't answer: removed?`);
        this.stop("it doesn't answer");
        return;
      }
      const still = frames.stopped(this.frameNumber());
      if ((sts & STS_HALTED) !== 0) return void this.restart("it halted");
      if (still) return void this.restart("its frames stopped");
      this.scanAll();
      for (let p = 1; p <= this.portCount; p++) this.checkPort(p);
    }
  }

  async newDevice(
    route: UsbRoute,
    speed: UsbSpeed,
    maxPacket0: number,
  ): Promise<HcDevice> {
    if (this.dead) throw new UsbError("gone", "the controller was removed");
    if (speed !== "low" && speed !== "full")
      throw new UsbError(
        "error",
        `a ${speed} speed device on port ${route.rootPort} of a USB 1.1 controller`,
      );
    const d = new UhciDevice(this, speed, maxPacket0);
    this.devices.add(d);
    return d;
  }

  // ------------------------------------------------ the controller's life

  /** "UHCI (USB 1.0), 2 ports, INTx (GSI 11 (level, active low, shared))". */
  describe(): string {
    const irq =
      this.irq === null ? "no interrupt" : describeVectors(this.dev, this.irq);
    const quirks =
      this.quirks.size === 0 ? "" : `, quirks: ${[...this.quirks].join(", ")}`;
    return `UHCI (${this.release}), ${this.portCount} ports, ${irq}${quirks}`;
  }

  status(): string {
    return this.state === "starting"
      ? this.state
      : `${this.state}: ${this.describe()}`;
  }

  /** Everything it had is forgotten: the core's devices taken away, their transfers failed, their memory kept for others. */
  private forget(why: string): void {
    usbDropHost(this);
    this.generation++;
    for (const d of this.devices) d.forgotten(why);
    this.devices.clear();
    this.addresses.clear();
  }

  /** Stops it (spinning: there's nothing to wait with): it's done with what's in memory. One that doesn't halt is reset; else a start does that. */
  private stopRunning(): void {
    this.regs.out16(USBINTR, 0);
    this.regs.out16(USBCMD, 0);
    if (spin(20, () => (this.regs.in16(USBSTS) & STS_HALTED) !== 0)) return;
    print(`${this.name}: it didn't halt: resetting it`);
    this.regs.out16(USBCMD, CMD_HCRESET);
    spin(10, () => (this.regs.in16(USBCMD) & CMD_HCRESET) === 0);
  }

  /**
   * Starts it, and has the core enumerate what's on it: a start that fails
   * stops it and tries again, RESTARTS times in all (with the restarts
   * after errors later). Throws when it gives up; a start its driver let go
   * in ends there.
   */
  async bringUp(): Promise<void> {
    for (;;) {
      this.starting = true;
      try {
        await this.start();
        // (From here on, what goes wrong starts it again, while its devices are enumerated too.)
        this.starting = this.restarting = false;
        print(`${this.name}: ${this.describe()}`);
        const generation = ++this.generation;
        void this.watch(generation);
        await ehciFirst(this.dev);
        // (Stopped meanwhile, or started again, which goes on by itself.)
        if (generation !== this.generation) return;
        this.runningSince = timeNow();
        await usbAddHost(this, this.dev);
        return;
      } catch (e) {
        this.starting = false;
        if (this.dead) return;
        const why = e instanceof Error ? e.message : String(e);
        this.stopRunning();
        this.forget(why);
        if (this.regs.in16(USBSTS) === 0xffff) throw new Error(why);
        if (++this.restarts > RESTARTS)
          throw new Error(`${why} (${RESTARTS} times)`);
        print(`${this.name}: ${why}: starting it again`);
      }
    }
  }

  /** It went wrong while it ran: it's started again, and what's on it enumerated again. */
  private async restart(why: string): Promise<void> {
    if (this.restarting || this.starting || this.dead) return;
    this.restarting = true;
    try {
      this.state = why;
      this.stopRunning();
      this.forget(`the controller is restarting (${why})`);
      if (timeNow() - this.runningSince >= RESTART_WINDOW) this.restarts = 0;
      if (++this.restarts > RESTARTS) {
        this.stop();
        this.state = `stopped: ${why}, ${RESTARTS} times in a row`;
        print(`${this.name}: ${this.state}`);
        return;
      }
      print(`${this.name}: ${why}: starting it again`);
      await this.bringUp();
    } catch (e) {
      this.stop();
      this.state = `failed: ${e instanceof Error ? e.message : String(e)}`;
      print(`${this.name}: ${this.state}`);
    }
  }

  /** Its driver lets go: its devices go, and it's stopped (its interrupt is freed after, by device.ts); one that doesn't answer (`why`) is left as it is. */
  stop(why?: string): void {
    if (this.dead) return;
    if (why === undefined) this.stopRunning();
    this.forget(why ?? "the controller was removed");
    this.dead = true;
    this.onPortChange = null;
    this.state = why === undefined ? "stopped" : `stopped: ${why}`;
  }
}

// ---------------------------------------------------------------- devices

/** A device on a UHCI controller: what the core's HcDevice is here. */
export class UhciDevice implements HcDevice {
  /** The address its TDs go to (0 until SET_ADDRESS). */
  address = 0;
  private released = false;
  /** The default pipe's queue. */
  private readonly ep0: Queue;
  /** Bulk and interrupt endpoints' queues, and isochronous endpoints, by endpoint address. */
  private readonly queues = new Map<number, Queue>();
  private readonly iso = new Map<number, IsoEndpoint>();

  constructor(
    private readonly hc: Uhci,
    readonly speed: UsbSpeed,
    private maxPacket0: number,
  ) {
    this.ep0 = hc.openQueue(this, null);
  }

  /** Its queues, the default pipe's first. */
  allQueues(): Queue[] {
    return [this.ep0, ...this.queues.values()];
  }

  private gone(): UsbError {
    return new UsbError("gone", "the device is gone");
  }

  private letAddressGo(): void {
    if (this.address !== 0) this.hc.addresses.delete(this.address);
    this.address = 0;
  }

  async setAddress(): Promise<number> {
    if (this.released) throw this.gone();
    const a = this.hc.takeAddress();
    try {
      await this.control({
        requestType: 0,
        request: 5, // SET_ADDRESS
        value: a,
        index: 0,
        length: 0,
      });
    } catch (e) {
      // (Some devices take the address before the status stage, and lose that: whether it did shows as it's spoken to there.)
      if (this.released || !(e instanceof UsbError) || e.status === "gone") {
        if (!this.released) this.hc.addresses.delete(a);
        throw e;
      }
    }
    this.address = a;
    return a;
  }

  async resetDevice(): Promise<void> {
    if (this.released) throw this.gone();
    const why = new UsbError("cancelled", "the device was reset");
    const dropped = this.dropEndpoints(why);
    await this.hc.callOff(this.ep0, this.ep0.list, why);
    this.letAddressGo();
    await Promise.all(dropped);
  }

  async setMaxPacket0(bytes: number): Promise<void> {
    this.maxPacket0 = bytes;
  }

  /** Waits for `t`; one that takes longer than `ms` is called off ("timeout"). */
  private async settled(
    q: Queue,
    t: Transfer,
    ms: number | undefined,
  ): Promise<void> {
    const late = ms === undefined ? null : timer(ms);
    if (late !== null)
      void late.done.then(() =>
        this.hc.callOff(
          q,
          [t],
          new UsbError("timeout", "the transfer timed out"),
        ),
      );
    try {
      await t.promise;
    } finally {
      late?.cancel();
    }
  }

  async control(
    setup: Setup,
    data?: Uint8Array,
    ms = CONTROL_MS,
  ): Promise<Uint8Array> {
    if (this.released) throw this.gone();
    const q = this.ep0;
    const len = setup.length;
    const dirIn = (setup.requestType & 0x80) !== 0;
    if (!dirIn && len > 0 && (data === undefined || data.length < len))
      throw new UsbError("error", "an OUT control transfer without its data");
    const buf = len > 0 ? this.hc.takeBuffer(len) : null;
    try {
      if (!dirIn && buf !== null && data !== undefined)
        buf.u8.set(data.subarray(0, len));
      // SETUP (DATA0), the data stage from DATA1, the status stage (DATA1) the other way (IN when there's no data).
      const packets: Packet[] = [
        { pid: PID_SETUP, phys: 0, length: 8, toggle: 0, spd: false },
      ];
      let toggle = 1;
      for (let off = 0; off < len && buf !== null; off += this.maxPacket0) {
        packets.push({
          pid: dirIn ? PID_IN : PID_OUT,
          phys: buf.phys + off,
          length: Math.min(this.maxPacket0, len - off),
          toggle,
          spd: dirIn,
        });
        toggle ^= 1;
      }
      packets.push({
        pid: dirIn && len > 0 ? PID_OUT : PID_IN,
        phys: 0,
        length: 0,
        toggle: 1,
        spd: false,
      });
      const t = this.hc.enqueue(q, packets, false, setup);
      await this.settled(q, t, ms);
      dmaBarrier();
      return dirIn && buf !== null
        ? buf.u8.slice(0, t.bytes)
        : new Uint8Array(0);
    } finally {
      if (buf !== null) this.hc.giveBuffer(buf);
    }
  }

  /** Nothing to do: a full speed hub's devices are reached as any others, its low speed ones with a preamble (their TDs' LS). */
  async setHub(): Promise<void> {}

  async configure(endpoints: EndpointInfo[]): Promise<void> {
    if (this.released) throw this.gone();
    const want = new Map<number, EndpointInfo>();
    // (Only the default pipe is a control endpoint here; one with no packet size, as alternate settings 0 have, can't be one at all.)
    for (const e of endpoints)
      if (e.type !== XFER_CONTROL && e.maxPacket > 0) {
        if (e.type === XFER_ISOCHRONOUS && this.speed === "low")
          throw new UsbError(
            "error",
            `endpoint ${hex(e.address)}: a low speed device has no isochronous endpoints`,
          );
        want.set(e.address, e);
      }
    const why = new UsbError("cancelled", "its endpoint was dropped");
    const closing: Promise<void>[] = [];
    for (const [a, q] of this.queues) {
      const w = want.get(a);
      if (w !== undefined && q.info !== null && sameEndpoint(q.info, w))
        continue;
      this.queues.delete(a);
      closing.push(this.hc.closeQueue(q, why));
    }
    for (const [a, ep] of this.iso) {
      const w = want.get(a);
      if (w !== undefined && sameEndpoint(ep.info, w)) continue;
      this.iso.delete(a);
      this.callOffIso(ep, why);
    }
    for (const [a, e] of want) {
      if (this.queues.has(a) || this.iso.has(a)) continue;
      if (e.type === XFER_ISOCHRONOUS)
        this.iso.set(a, { info: e, next: null, live: new Set() });
      else this.queues.set(a, this.hc.openQueue(this, e));
    }
    await Promise.all(closing);
  }

  /** Every endpoint but the default pipe goes: what's in flight fails with `why`. */
  private dropEndpoints(why: UsbError): Promise<void>[] {
    const closing = [...this.queues.values()].map((q) =>
      this.hc.closeQueue(q, why),
    );
    this.queues.clear();
    for (const ep of this.iso.values()) this.callOffIso(ep, why);
    this.iso.clear();
    return closing;
  }

  /** USB 1.1 has no streams. */
  async setStreams(): Promise<number> {
    return 0;
  }

  /** Throws if nothing may go on `q` now. */
  private usable(q: Queue, endpoint: number): void {
    if (this.released) throw this.gone();
    if (q.halted)
      throw new UsbError("stall", `endpoint ${hex(endpoint)} is halted`);
    if (q.closed || this.queues.get(endpoint) !== q)
      throw new UsbError(
        "cancelled",
        `endpoint ${hex(endpoint)} was configured anew`,
      );
  }

  async transfer(
    endpoint: number,
    data: number | Uint8Array,
    options: TransferOptions = {},
  ): Promise<Uint8Array> {
    if (this.released) throw this.gone();
    if ((options.stream ?? 0) !== 0)
      throw new UsbError("error", `endpoint ${hex(endpoint)} has no streams`);
    const q = this.queues.get(endpoint);
    if (q === undefined || q.info === null)
      throw new UsbError(
        "error",
        this.iso.has(endpoint)
          ? `endpoint ${hex(endpoint)} is isochronous: it takes packets`
          : `endpoint ${hex(endpoint)} isn't configured`,
      );
    await q.clearing;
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
    this.usable(q, endpoint);
    const mps = q.info.maxPacket;
    const buf = len > 0 ? this.hc.takeBuffer(len) : null;
    try {
      if (typeof data !== "number" && buf !== null) buf.u8.set(data);
      // A packet each maxPacket bytes (one with none, for nothing); OUT, a whole number of them, and a zero-length one wanted after.
      const packets: Packet[] = [];
      let toggle = q.toggle;
      const pid = dirIn ? PID_IN : PID_OUT;
      for (let off = 0; off < len || packets.length === 0; off += mps) {
        const n = Math.min(mps, len - off);
        packets.push({
          pid,
          phys: buf === null ? 0 : buf.phys + off,
          length: n,
          toggle,
          spd: dirIn,
        });
        toggle ^= 1;
      }
      if (!dirIn && options.zeroPacket === true && len > 0 && len % mps === 0) {
        packets.push({ pid, phys: 0, length: 0, toggle, spd: false });
        toggle ^= 1;
      }
      q.toggle = toggle;
      const t = this.hc.enqueue(q, packets, options.shortNotOk === true, null);
      await this.settled(q, t, options.ms);
      dmaBarrier();
      return dirIn && buf !== null
        ? buf.u8.slice(0, t.bytes)
        : new Uint8Array(0);
    } finally {
      if (buf !== null) this.hc.giveBuffer(buf);
    }
  }

  async isochronous(
    endpoint: number,
    packets: number[] | Uint8Array[],
    options: IsoOptions = {},
  ): Promise<IsoResult> {
    if (this.released) throw this.gone();
    const ep = this.iso.get(endpoint);
    if (ep === undefined)
      throw new UsbError(
        "error",
        `endpoint ${hex(endpoint)} isn't a configured isochronous endpoint`,
      );
    const info = ep.info;
    const dirIn = (endpoint & 0x80) !== 0;
    const sizes: number[] = [];
    for (const p of packets) {
      if (dirIn !== (typeof p === "number"))
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)}: IN reads lengths, OUT writes bytes`,
        );
      const n = typeof p === "number" ? p : p.length;
      const most = Math.min(
        1023,
        Math.max(info.bytesPerInterval, info.maxPacket),
      );
      if (n > most)
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)} moves at most ${most} bytes a frame (${n} asked)`,
        );
      sizes.push(n);
    }
    const hc = this.hc;
    if (sizes.length === 0)
      return { startFrame: hc.frameNumber(), packets: [] };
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
    // A packet each service interval, from the frame asked for, or right after what's queued, or a few frames from now.
    const interval = 2 ** Math.max(0, info.periodLog2 - 3);
    const now = hc.frameNumber();
    const start =
      options.startFrame !== undefined
        ? options.startFrame % TWO_32
        : ep.next !== null && ((ep.next - now) | 0) > 0
          ? ep.next
          : (now + ISO_LEAD) % TWO_32;
    const span = (sizes.length - 1) * interval;
    const ahead = (start - now) | 0;
    if (ahead <= 0 || ahead + span >= FRAMES)
      throw new UsbError(
        "missed",
        `frames ${start}-${(start + span) % TWO_32} aren't all ahead in the frame list (it's at frame ${now})`,
      );
    const buf = hc.takeBuffer(Math.max(total, 1));
    const x: IsoTransfer = { tds: [], doom: null, wake: () => {} };
    const woken = new Promise<void>((resolve) => (x.wake = resolve));
    try {
      if (!dirIn)
        (packets as Uint8Array[]).forEach((p, k) => buf.u8.set(p, offsets[k]));
      sizes.forEach((n, k) => {
        const td = hc.takeTd();
        const frame = (start + k * interval) % TWO_32;
        td.w32(TD_BUFFER, n > 0 ? buf.phys + offsets[k] : 0);
        td.w32(
          TD_TOKEN,
          token(dirIn ? PID_IN : PID_OUT, n, 0, this.address, endpoint),
        );
        td.w32(
          TD_STATUS,
          TD_ACTIVE | TD_IOS | (k === sizes.length - 1 ? TD_IOC : 0),
        );
        hc.isoLink(td, frame);
        x.tds.push({ td, frame });
      });
      ep.live.add(x);
      const end = (start + span + interval) % TWO_32;
      if (ep.next === null || ((end - ep.next) | 0) > 0) ep.next = end;
      // Until its last frame is over (two frames after it began), or it's called off.
      const lastFrame = (start + span) % TWO_32;
      const late = options.ms === undefined ? null : timer(options.ms);
      void late?.done.then(() => {
        x.doom ??= new UsbError("timeout", "the transfer timed out");
        x.wake();
      });
      try {
        for (;;) {
          const behind = (hc.frameNumber() - lastFrame) | 0;
          if (x.doom !== null || behind >= 2 || !hc.isRunning()) break;
          const wait = timer(Math.max(1, 2 - behind));
          await Promise.race([wait.done, woken]);
          wait.cancel();
        }
      } finally {
        late?.cancel();
      }
      if (x.doom !== null)
        for (const { td } of x.tds)
          td.w32(TD_STATUS, td.r32(TD_STATUS) & ~TD_ACTIVE);
      for (const { td, frame } of x.tds) hc.isoUnlink(td, frame);
      if (x.doom !== null) {
        // (A TD under way may still write its buffer.)
        await hc.frames(2);
        throw x.doom;
      }
      dmaBarrier();
      const out: IsoPacket[] = x.tds.map(({ td }, k) => {
        const s = td.r32(TD_STATUS);
        const status: UsbStatus | "ok" =
          (s & TD_ACTIVE) !== 0
            ? "missed"
            : (s & TD_ERRORS) !== 0
              ? tdError(s).status
              : "ok";
        const n = Math.min(actualLength(s), sizes[k]);
        return {
          status,
          data:
            status === "ok" && dirIn
              ? buf.u8.slice(offsets[k], offsets[k] + n)
              : new Uint8Array(0),
        };
      });
      return { startFrame: start, packets: out };
    } finally {
      hc.giveTds(x.tds.map((e) => e.td));
      ep.live.delete(x);
      if (ep.live.size === 0) ep.next = null;
      hc.giveBuffer(buf);
    }
  }

  /** What's in flight on an isochronous endpoint is called off with `why`. */
  private callOffIso(ep: IsoEndpoint, why: UsbError): void {
    for (const x of ep.live) {
      x.doom ??= why;
      x.wake();
    }
  }

  async cancel(endpoint: number): Promise<void> {
    const why = new UsbError("cancelled", "the transfer was called off");
    const ep = this.iso.get(endpoint);
    if (ep !== undefined) this.callOffIso(ep, why);
    const q = (endpoint & 0xf) === 0 ? this.ep0 : this.queues.get(endpoint);
    if (q !== undefined) await this.hc.callOff(q, q.list, why);
  }

  /**
   * The controller's side of clearing an endpoint: one that halted takes
   * transfers again; one that didn't has what's in flight called off.
   * Either way its toggle starts over at DATA0. (The default pipe stops on
   * nothing and has no toggle to keep; isochronous endpoints neither.)
   */
  resetEndpoint(endpoint: number): Promise<void> {
    const q = this.queues.get(endpoint);
    if ((endpoint & 0xf) === 0 || q === undefined) return Promise.resolve();
    const run = async (): Promise<void> => {
      if (!q.halted)
        await this.hc.callOff(
          q,
          q.list,
          new UsbError("cancelled", "its endpoint was cleared"),
        );
      q.halted = false;
      q.toggle = 0;
    };
    const next = q.clearing.then(run, run);
    q.clearing = next.catch(() => undefined);
    return next;
  }

  /** The controller forgot it (it's being reset): what was in flight fails, its memory is others'. */
  forgotten(why: string): void {
    if (this.released) return;
    this.released = true;
    const e = new UsbError("gone", why);
    for (const q of this.allQueues()) this.hc.forgetQueue(q, e);
    for (const ep of this.iso.values()) this.callOffIso(ep, e);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    const why = this.gone();
    const closing = this.dropEndpoints(why);
    closing.push(this.hc.closeQueue(this.ep0, why));
    this.letAddressGo();
    this.hc.devices.delete(this);
    await Promise.all(closing);
  }
}

export const uhciDriver: Driver = {
  name: "uhci",
  matches: [{ pci: { classCode: 0x0c, subclass: 0x03, progIf: 0x00 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    if (__JSOS_ARCH__ !== "x86_64")
      throw new Error(
        "its registers are in I/O space, which isn't reached here",
      );
    const regs = dev.bar(4);
    if (!(regs instanceof IoPorts)) throw new Error("it has no I/O BAR 4");
    const u = new Uhci(dev, regs);
    const ready = u.bringUp().then(
      () => {},
      (e: unknown) => {
        dev.problem = `uhci: ${e instanceof Error ? e.message : String(e)}`;
        print(`uhci ${dev.name}: ${dev.problem}`);
        u.stop();
      },
    );
    return {
      status: () => u.status(),
      remove: () => u.stop(),
      ready,
    };
  },
};
