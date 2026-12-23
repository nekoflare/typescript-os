// The EHCI USB 2.0 host controller (PCI class 0c/03/20), after the EHCI 1.0
// specification. Its registers are in BAR 0: capability registers (what it
// has), then operational ones (run, reset, the schedules, the ports). It
// works through two schedules in memory, which software builds and it
// walks: the asynchronous one, a ring of queue heads (QHs) for control and
// bulk endpoints, gone round from the head of the reclamation list; and the
// periodic one, a list of 1024 frames, each a chain of isochronous
// descriptors and then interrupt QHs, one frame a millisecond. An
// endpoint's transfers are queue element transfer descriptors (qTDs)
// chained from its QH, whose overlay is the controller's copy of the one
// it's on.
//
// Bring-up: take it from the BIOS (USB Legacy Support, in its PCI
// configuration space), apply its chipset's fixes, stop and reset it, give
// it the schedules (structures below 4 GiB, CTRLDSSEGMENT 0; transfers'
// memory anywhere where it takes 64-bit addresses) and an interrupt (MSI or
// INTx, msi.ts), run it, then set CONFIGFLAG: every port is its own from
// then on rather than its companion controllers' (the UHCI or OHCI
// functions of its PCI slot, uhci.ts and ohci.ts), and powered. A low or
// full speed device is handed to them (PORT_OWNER) when the port's line
// state says it's low speed, or the reset leaves the port disabled (EHCI
// 4.2.2); its disconnect gives the port back. The companions wait for that
// (ehciFirst) before they look at their ports, so they never take a high
// speed device first. A host system error resets it and starts it again
// (its devices enumerated anew), up to three times.
//
// To the USB core (core.ts) it's a HostController (hcd.ts): root ports, and
// a QH per endpoint of each device (EhciDevice, an HcDevice). Addressing is
// software's: SET_ADDRESS on the default pipe, an address of its choosing.
// Low and full speed devices behind a high speed hub are reached by split
// transactions through its transaction translator (USB 2.0 11.14-11.22),
// which their QHs name. Interrupt QHs hang from a tree by their interval,
// in the microframes with the least bandwidth taken (the TT's, for split
// transactions); isochronous transfers are iTDs (high speed) or siTDs
// (split), at the head of the frames they're for.
//
// Any number of transfers may be queued on a QH: each is a chain of qTDs,
// the first of them the QH's spare (the one the controller stops at) and
// handed over last, a new spare after it. A transfer that fails halts its
// QH (a stall, babble, too many transaction errors): it fails, what was
// queued after it fails, and nothing more goes until the core clears it.
// One that's called off (cancel, a timeout) has its QH taken off the
// schedule; once the controller has let go of it (the async advance
// doorbell, or two frames for the periodic schedule) its qTDs are taken
// out, and the QH goes back.
//
// Controllers that need it are worked around, by their PCI IDs (QUIRKS,
// and the usbhc.quirks= boot option: "8086:293a:intx+noportdisable"). Parts
// are derived from FreeBSD's (BSD-2-Clause: ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import type { PciIds } from "@/hw/agent";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { hex } from "@/hw/io";
import type { Phys } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { ask } from "@/hw/link";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { COMMAND_BUS_MASTER, pciCommand } from "@/hw/pci/pci";
import { sleep, timer } from "@/hw/wait";
import { FrameWatch, Repowers, usbAddHost, usbDropHost } from "./core";
import {
  CONTROL_MS,
  MAX_TRANSFER,
  UsbError,
  XFER_CONTROL,
  XFER_INTERRUPT,
  XFER_ISOCHRONOUS,
} from "./hcd";
import type {
  EndpointInfo,
  HcDevice,
  HostController,
  HubInfo,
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

// Capability registers, from BAR 0.
const CAPLENGTH = 0x00; // HCIVERSION in its upper half
const HCSPARAMS = 0x04;
const HCCPARAMS = 0x08;

// Operational registers, from CAPLENGTH.
const USBCMD = 0x00;
const USBSTS = 0x04;
const USBINTR = 0x08;
const FRINDEX = 0x0c;
const CTRLDSSEGMENT = 0x10;
const PERIODICLISTBASE = 0x14;
const ASYNCLISTADDR = 0x18;
const CONFIGFLAG = 0x40;
const PORTSC = 0x44; // + 4 per port, from port 1

const CMD_RUN = 1 << 0;
const CMD_RESET = 1 << 1;
const CMD_PSE = 1 << 4; // periodic schedule enable
const CMD_ASE = 1 << 5; // asynchronous schedule enable
const CMD_IAAD = 1 << 6; // interrupt on async advance doorbell
const CMD_ITC_1 = 1 << 16; // interrupts at most every microframe

const STS_USBINT = 1 << 0;
const STS_ERRINT = 1 << 1;
const STS_PCD = 1 << 2; // port change detect
const STS_FLR = 1 << 3; // frame list rollover
const STS_HSE = 1 << 4; // host system error
const STS_IAA = 1 << 5; // interrupt on async advance
const STS_HALTED = 1 << 12;
/** What's acknowledged (written 1 to clear), and what interrupts. */
const STS_ACK = STS_USBINT | STS_ERRINT | STS_PCD | STS_FLR | STS_HSE | STS_IAA;
const INTERRUPTS = STS_USBINT | STS_ERRINT | STS_PCD | STS_HSE | STS_IAA;

// PORTSC. The change bits are written 1 to clear; the rest is written back as read.
const PORT_CCS = 1 << 0;
const PORT_CSC = 1 << 1;
const PORT_PE = 1 << 2;
const PORT_PEC = 1 << 3;
const PORT_OCA = 1 << 4;
const PORT_OCC = 1 << 5;
const PORT_FPR = 1 << 6; // force port resume
const PORT_SUSPEND = 1 << 7;
const PORT_PR = 1 << 8;
const PORT_LINE = 3 << 10; // line status: D+, D-
const PORT_LINE_K = 1 << 10; // a low speed device's idle state
const PORT_PP = 1 << 12;
const PORT_OWNER = 1 << 13; // the companion controller has it
const PORT_CHANGES = PORT_CSC | PORT_PEC | PORT_OCC;

// USB Legacy Support (EHCI 2.1.7, 2.1.8), in PCI configuration space.
const LEGACY_ID = 1;
const LEGACY_BIOS_OWNED = 1 << 16;

// Link pointers' low bits: terminate, and what's linked.
const T = 1;
const TYPE_ITD = 0 << 1;
const TYPE_QH = 1 << 1;
const TYPE_SITD = 2 << 1;

// qTDs (EHCI 3.5, B-3).
const TD_NEXT = 0x00;
const TD_ALT = 0x04;
const TD_TOKEN = 0x08;
const TD_BUF = 0x0c; // five page pointers
const TD_BUF_HI = 0x20; // and their upper halves
const QTD_SIZE = 64;
/** The pages a qTD's buffer may span. */
const QTD_PAGES = 5;

// Tokens: a qTD's, and a QH overlay's.
const TOKEN_ACTIVE = 1 << 7;
const TOKEN_HALTED = 1 << 6;
const TOKEN_DBE = 1 << 5; // data buffer error
const TOKEN_BABBLE = 1 << 4;
const TOKEN_XACT = 1 << 3; // transaction error
const TOKEN_MMF = 1 << 2; // missed microframe (a complete-split)
const TOKEN_CERR = 3 << 10; // three tries
const TOKEN_IOC = 1 << 15;
const TOKEN_DT = 1 << 31;
const PID_OUT = 0;
const PID_IN = 1;
const PID_SETUP = 2;

// QHs (EHCI 3.6, B-4): static endpoint state, then the overlay.
const QH_LINK = 0x00;
const QH_CHAR = 0x04;
const QH_CAPS = 0x08;
const QH_CURRENT = 0x0c;
const QH_NEXT = 0x10;
const QH_ALT = 0x14;
const QH_TOKEN = 0x18;
const QH_BUF = 0x1c;
const QH_SIZE = 96;
const CHAR_DTC = 1 << 14; // toggles from the qTDs (control endpoints)
const CHAR_HEAD = 1 << 15; // the head of the reclamation list
const CHAR_CONTROL = 1 << 27; // a low or full speed control endpoint
/** Endpoint speeds, as a QH says them. */
const EPS: Record<UsbSpeed, number> = {
  full: 0,
  low: 1,
  high: 2,
  super: 2,
  "super+": 2,
  "super++": 2,
};
/** NAKs a high speed asynchronous endpoint may answer before it's skipped for the round (EHCI 4.9). */
const NAK_RELOAD = 4;

// iTDs (EHCI 3.3, B-1).
const ITD_TRANS = 0x04; // eight transactions, a microframe each
const ITD_PAGE = 0x24; // seven page pointers
const ITD_PAGE_HI = 0x40;
const ITD_SIZE = 96;
const ITD_ACTIVE = 1 << 31;
const ITD_DBE = 1 << 30;
const ITD_BABBLE = 1 << 29;
const ITD_XACT = 1 << 28;
const ITD_IOC = 1 << 15;

// siTDs (EHCI 3.4, B-2).
const SITD_ENDPOINT = 0x04;
const SITD_SCHEDULE = 0x08;
const SITD_STATE = 0x0c;
const SITD_PAGE = 0x10; // two page pointers
const SITD_BACK = 0x18;
const SITD_PAGE_HI = 0x1c;
const SITD_SIZE = 64;
const SITD_IOC = 1 << 31;
const SITD_ACTIVE = 1 << 7;
const SITD_ERR = 1 << 6;
const SITD_DBE = 1 << 5;
const SITD_BABBLE = 1 << 4;
const SITD_XACT = 1 << 3;
const SITD_MMF = 1 << 2;

const TWO_32 = 4294967296;
const PAGE = 4096;
/** The frame list's frames, and the interrupt tree's levels (level n: every 2^n frames). */
const FRAMES = 1024;
const LEVELS = 9;
/**
 * Isochronous split transactions take a TT's first four microframes, at
 * 188 full speed bytes each (USB 2.0 11.18.4).
 */
const FS_ISO_UFRAMES = 4;
/**
 * Interrupt ones start in the first four too: all their complete-splits, up
 * to four microframes later (USB 2.0 11.18.4), are in the frame then.
 */
const WHOLE_UFRAMES = 4;
/** The microframes start-splits go in, from the frame's first. */
const SPLIT_UFRAMES = 6;
const FS_BYTES_PER_UFRAME = 188;

/** What's off about controllers, by their PCI vendor and device IDs. */
const QUIRKS: Readonly<Record<string, readonly HcQuirk[]>> = {
  "1002:*": ["lostinterrupts"], // ATI and AMD
  "1106:*": ["lostinterrupts"], // VIA
  // NVIDIA's nForce3 and nForce4 (NVIDIA says so, as Linux notes).
  "10de:003c": ["below2g"],
  "10de:005b": ["below2g"],
  "10de:00d8": ["below2g"],
  "10de:00e8": ["below2g"],
};
/** "below2g": the QHs, iTDs and siTDs it has, taken as its driver starts, when low memory is still there to have. */
const POOL_QHS = 128;
const POOL_ISO = 256;
const TWO_31 = 0x80000000;

/** How long to wait for the controller to halt, reset and run (ms). */
const TIMEOUT = 1000;
/** How long the firmware gets to let go of it (ms). */
const HANDOFF_MS = 5000;
/** A root port's reset (USB 2.0 7.1.7.5: TDRSTR), and how long the controller may take to end one, or a resume (EHCI 2.3.9: 2 ms) (ms). */
const ROOT_RESET_MS = 50;
const PORT_SETTLE_MS = 10;
/** Resume signalling, which software times (USB 2.0 7.1.7.7: TDRSMDN; EHCI 4.3.1) (ms). */
const RESUME_MS = 20;
/** How long the async advance doorbell may take before it's taken as rung (some controllers lose it) (ms). */
const ADVANCE_MS = 50;
/** "lostinterrupts": how soon it's looked at again after an interrupt (a 128th of a second) (ms). */
const LOST_MS = 8;
/** How many times an interrupt's status is acknowledged, more of it coming each time. */
const ACK_TRIES = 32;
/** Frames between asking for an isochronous transfer and its first packet, unless it says. */
const ISO_LEAD = 4;
/** How many times a controller that failed is started again. */
const RESTARTS = 3;
/** A controller that ran this long since it was started gets its RESTARTS again (ms). */
const RESTART_WINDOW = 10 * 60000;
/** The default pipe's buffer: the setup packet, then the data stage from DATA_AT. */
const CONTROL_BUFFER = 4096;
const DATA_AT = 64;

// ---------------------------------------------------------------- helpers

/** `b` minus `a` frames, as a signed 32-bit count (frame numbers wrap). */
const ahead = (b: number, a: number): number => (b - a) | 0;

/** Whether two configurations' endpoints are the same (else it's dropped and added again). */
function sameEndpoint(a: EndpointInfo, b: EndpointInfo): boolean {
  return (
    a.address === b.address &&
    a.type === b.type &&
    a.maxPacket === b.maxPacket &&
    a.mult === b.mult &&
    a.bytesPerInterval === b.bytesPerInterval &&
    a.periodLog2 === b.periodLog2
  );
}

/**
 * The microframes of a frame a high speed periodic endpoint is served in,
 * from the first: every one, every second, every fourth, or once a frame
 * (its interval in microframes is 2^periodLog2).
 */
function highSpeedMask(periodLog2: number): number {
  return periodLog2 === 0
    ? 0xff
    : periodLog2 === 1
      ? 0x55
      : periodLog2 === 2
        ? 0x11
        : 0x01;
}

/**
 * The microframe from `start` to before `end` where `mask` (bit n: n
 * microframes after it) finds the least load, the latest of equals; the
 * mask never runs past the frame's end.
 */
function bestSlot(
  load: readonly number[],
  start: number,
  end: number,
  mask: number,
): number {
  let best = start;
  let least = Infinity;
  for (let x = start; x < end; x++) {
    let sum = 0;
    for (let z = x; z < end; z++) if (mask & (1 << (z - x))) sum += load[z];
    if (sum <= least) {
      least = sum;
      best = x;
    }
    if (mask & (1 << (end - 1 - x))) break;
  }
  return best;
}

/**
 * The microframe an interrupt split transaction of `bytes` starts in, by its
 * TT's load: one of the first four while there's room; else the fifth or
 * the sixth if there's less there, whose complete-splits are cut short by
 * the frame's end.
 */
function splitSlot(load: readonly number[], bytes: number): number {
  let slot = bestSlot(load, 0, WHOLE_UFRAMES, 1);
  if (load[slot] + bytes > FS_BYTES_PER_UFRAME)
    for (let x = WHOLE_UFRAMES; x < SPLIT_UFRAMES; x++)
      if (load[x] < load[slot]) slot = x;
  return slot;
}

/** The skeleton QH frame `f` starts at: the highest level whose interval divides it. */
function levelOf(f: number): number {
  return f === 0 ? LEVELS - 1 : Math.min(31 - Math.clz32(f & -f), LEVELS - 1);
}

/**
 * `length` bytes at `phys` as qTDs' pieces: up to five pages each, every
 * one but the last a whole number of `maxPacket` packets (one empty piece
 * if there are none).
 */
function pieces(
  phys: number,
  length: number,
  maxPacket: number,
): { phys: number; length: number }[] {
  const out: { phys: number; length: number }[] = [];
  let off = 0;
  do {
    const at = phys + off;
    let n = Math.min(length - off, QTD_PAGES * PAGE - (at % PAGE));
    if (off + n < length) n -= n % maxPacket;
    out.push({ phys: at, length: n });
    off += n;
  } while (off < length);
  return out;
}

/** Writes a 64-bit address as two words (the upper one where the 64-bit structures have it). */
function address64(
  mem: DmaBuffer,
  lo: number,
  hi: number,
  a: number,
  keep = 0,
): void {
  mem.w32(lo, ((a % TWO_32) | keep) >>> 0);
  mem.w32(hi, Math.floor(a / TWO_32));
}

/**
 * Why a halted qTD failed. The error bits stay set once a retry went well,
 * so they only say why where no tries are left (CERR); with some left it's
 * a stall, but for a missed complete-split IN, which halts at once (EHCI
 * 3.5.3, Table 4-13).
 */
function haltError(token: number): UsbError {
  if (token & TOKEN_BABBLE) return new UsbError("babble", "babble detected");
  const missed = (token & TOKEN_MMF) !== 0;
  if ((token & TOKEN_CERR) !== 0 && !(missed && ((token >>> 8) & 3) === PID_IN))
    return new UsbError("stall", "stall");
  if (token & TOKEN_DBE)
    return new UsbError("data buffer", "data buffer error");
  return new UsbError(
    "transaction",
    missed ? "a complete-split was missed" : "USB transaction error",
  );
}

/** A promise, and how to settle it. */
function pending(): {
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
} {
  let resolve: () => void = () => {};
  let reject: (e: Error) => void = () => {};
  const promise = new Promise<void>((y, n) => {
    resolve = y;
    reject = n;
  });
  return { promise, resolve, reject };
}

/** Spins for up to `ms` milliseconds until `done()` (where nothing may wait: removal). */
function spin(ms: number, done: () => boolean): boolean {
  const until = timeNow() + ms;
  while (!done()) if (timeNow() >= until) return false;
  return true;
}

/** The PCI functions agent 0 found (none if it can't say). */
async function pciFunctions(): Promise<PciIds[]> {
  try {
    return (await ask(0, "pci.functions")) as PciIds[];
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------- queues

/** A stage of a transfer, a qTD: a control transfer's setup, data or status, or a piece of a bulk or interrupt transfer's data. */
type Stage = { pid: number; phys: number; length: number; toggle: boolean };

/** A qTD of a transfer's. */
type Qtd = { mem: DmaBuffer; pid: number; length: number };

/** A transfer on a QH: its qTDs, and what it waits for. */
type Transfer = {
  qtds: Qtd[];
  control: boolean;
  shortNotOk: boolean;
  /** Bytes moved (its data stage's), once it's settled. */
  actual: number;
  /** To be called off with this, once its QH is off the schedule. */
  doom: UsbError | null;
  done: boolean;
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
};

/** Where an interrupt endpoint is polled (or a high speed isochronous one served): its tree level, its microframes, and the bandwidth it takes there. */
type Periodic = {
  level: number;
  /** The microframe it starts in, and those it takes from there (bit n: n after). */
  slot: number;
  mask: number;
  bytes: number;
  /** The load on the TT its split transactions go through, which it adds to. */
  tt: number[] | null;
  /** S-mask and C-mask, as its QH says them. */
  smask: number;
  cmask: number;
};

/**
 * An endpoint's QH and what's queued on it, oldest first; the chain of
 * their qTDs ends at the spare, which the controller stops at.
 */
class Queue {
  readonly qh: DmaBuffer;
  spare: DmaBuffer;
  readonly list: Transfer[] = [];
  readonly periodic: Periodic | null;
  /** It failed (a stall, babble, errors): nothing goes until it's cleared. */
  halted = false;
  /** On its schedule. */
  linked = false;
  /** Dropped, or its device released: it's never put back. */
  gone = false;
  /** Its memory went back (forget): nothing more is done to it. */
  private freed = false;
  /** Times it was taken off the schedule, one after another. */
  private sweeps: Promise<void> = Promise.resolve();
  /** Its TT being rid of what it was taken away from (leave): it goes on after. */
  private leaving: Promise<void> | null = null;

  constructor(
    readonly hc: Ehci,
    readonly device: EhciDevice,
    /** Null: the default pipe. */
    readonly info: EndpointInfo | null,
  ) {
    this.qh = hc.takeQh();
    this.spare = hc.takeQtd();
    this.periodic =
      info !== null && info.type === XFER_INTERRUPT
        ? hc.schedule(device, info)
        : null;
    this.describe();
    this.qh.w32(QH_LINK, T);
    this.qh.w32(QH_NEXT, this.spare.phys);
    this.qh.w32(QH_ALT, T);
  }

  /**
   * The QH's static endpoint state: the device's address and speed, the
   * endpoint and its packets, the TT for split transactions, and an
   * interrupt endpoint's microframes. (Changed only off the schedule.)
   */
  describe(): void {
    const d = this.device;
    const info = this.info;
    const high = d.speed === "high";
    const maxPacket = info === null ? d.maxPacket0 : info.maxPacket;
    let ch =
      d.address |
      ((info === null ? 0 : info.address & 0xf) << 8) |
      (EPS[d.speed] << 12) |
      (maxPacket << 16);
    if (info === null) ch |= CHAR_DTC | (high ? 0 : CHAR_CONTROL);
    if (this.periodic === null && high) ch |= NAK_RELOAD << 28;
    let caps = (info === null ? 1 : Math.max(1, info.mult)) << 30;
    const tt = d.route.tt;
    if (!high && tt !== null)
      caps |= (hubOf(tt).address << 16) | (tt.port << 23);
    const p = this.periodic;
    if (p !== null) caps |= p.smask | (p.cmask << 8);
    this.qh.w32(QH_CHAR, ch >>> 0);
    this.qh.w32(QH_CAPS, caps >>> 0);
  }

  /** Throws if nothing may go on it now. */
  usable(endpoint: number): void {
    if (this.gone)
      throw new UsbError(
        "cancelled",
        `endpoint ${hex(endpoint)} was configured anew`,
      );
    if (this.halted)
      throw new UsbError(
        "stall",
        `endpoint ${hex(endpoint)} is halted (it stalled)`,
      );
  }

  /**
   * Queues a transfer of `stages`, after what's there: its first qTD is the
   * spare (the controller stops at it, and takes it once it's active), the
   * rest follow, then a new spare. A short packet IN skips what's left: to
   * a control transfer's status stage, or past the transfer.
   */
  submit(stages: Stage[], control: boolean, shortNotOk: boolean): Transfer {
    const hc = this.hc;
    const spare = hc.takeQtd();
    spare.w32(TD_NEXT, T);
    spare.w32(TD_ALT, T);
    const qtds: Qtd[] = stages.map((s, k) => ({
      mem: k === 0 ? this.spare : hc.takeQtd(),
      pid: s.pid,
      length: s.length,
    }));
    const last = qtds.length - 1;
    const status = control ? qtds[last].mem : null;
    let first = 0;
    stages.forEach((s, k) => {
      const d = qtds[k].mem;
      d.w32(TD_NEXT, (k < last ? qtds[k + 1].mem : spare).phys);
      d.w32(
        TD_ALT,
        s.pid === PID_IN && d !== status ? (status ?? spare).phys : T,
      );
      const page = Math.floor(s.phys / PAGE);
      const pages = Math.ceil(((s.phys % PAGE) + s.length) / PAGE);
      for (let i = 0; i < QTD_PAGES; i++)
        address64(
          d,
          TD_BUF + 4 * i,
          TD_BUF_HI + 4 * i,
          i === 0 ? s.phys : i < pages ? (page + i) * PAGE : 0,
        );
      const token =
        (s.toggle ? TOKEN_DT : 0) |
        (s.length << 16) |
        (k === last ? TOKEN_IOC : 0) |
        TOKEN_CERR |
        (s.pid << 8) |
        TOKEN_ACTIVE;
      if (k === 0) first = token;
      else d.w32(TD_TOKEN, token >>> 0);
    });
    this.spare = spare;
    const t: Transfer = {
      qtds,
      control,
      shortNotOk,
      actual: 0,
      doom: null,
      done: false,
      ...pending(),
    };
    this.list.push(t);
    hc.busy.add(this);
    dmaBarrier(); // the rest before the first qTD hands it over
    qtds[0].mem.w32(TD_TOKEN, first >>> 0);
    return t;
  }

  /**
   * What became of `t`: null while the controller has it; else the bytes
   * it moved, whether a packet came short, and the error it halted on.
   */
  private outcome(
    t: Transfer,
  ): { actual: number; short: boolean; error: UsbError | null } | null {
    dmaBarrier(); // read them afresh: the controller writes them
    const status = t.control ? t.qtds[t.qtds.length - 1] : null;
    let actual = 0;
    let short = false;
    for (const d of t.qtds) {
      if (d === status) break;
      const token = d.mem.r32(TD_TOKEN);
      // (Still the controller's, or skipped after a short packet.)
      if (token & TOKEN_ACTIVE) {
        if (short) break;
        return null;
      }
      const moved = d.length - Math.min((token >>> 16) & 0x7fff, d.length);
      if (d.pid !== PID_SETUP) actual += moved;
      if (token & TOKEN_HALTED)
        return { actual, short, error: haltError(token) };
      if (d.pid === PID_IN && moved < d.length) short = true;
    }
    if (status !== null) {
      const token = status.mem.r32(TD_TOKEN);
      if (token & TOKEN_ACTIVE) return null;
      if (token & TOKEN_HALTED)
        return { actual, short, error: haltError(token) };
    }
    return { actual, short, error: null };
  }

  /** The qTD the controller is to go on with in `t`, which it has begun or not: the first it still has, a control transfer's status stage after a short packet. */
  private goesOn(t: Transfer): DmaBuffer {
    const last = t.qtds[t.qtds.length - 1].mem;
    for (const d of t.qtds) {
      const token = d.mem.r32(TD_TOKEN);
      if (token & TOKEN_ACTIVE) return d.mem;
      if (d.pid === PID_IN && ((token >>> 16) & 0x7fff) !== 0) return last;
    }
    return last;
  }

  /** What the controller finished, oldest first, settles; one that failed halts the queue. */
  scan(): void {
    while (this.list.length > 0) {
      const t = this.list[0];
      const o = this.outcome(t);
      if (o === null) return;
      this.list.shift();
      this.free(t);
      t.done = true;
      t.actual = o.actual;
      if (o.error !== null) return this.halt(t, o.error);
      if (o.short && t.shortNotOk)
        t.reject(new UsbError("short", "a short packet"));
      else t.resolve();
    }
    this.hc.busy.delete(this);
  }

  /** `t` failed and halted the QH: it fails, and so does what was queued after it (the controller doesn't go on); nothing more goes until it's cleared. */
  private halt(t: Transfer, why: UsbError): void {
    this.halted = true;
    t.reject(why);
    for (const u of this.list.splice(0)) {
      this.free(u);
      if (u.done) continue;
      u.done = true;
      u.reject(u.doom ?? new UsbError(why.status, `${why.message}, before it`));
    }
    this.hc.busy.delete(this);
  }

  /** `t`'s qTDs go back. */
  private free(t: Transfer): void {
    for (const d of t.qtds) this.hc.freeQtds.push(d.mem);
  }

  /**
   * Off the schedule, `work` (if it's `wanted` once it's this one's turn),
   * with the controller not looking; then back on, unless it's gone. One
   * after another.
   */
  offSchedule(
    work: () => void,
    wanted: () => boolean = () => true,
  ): Promise<void> {
    const run = async (): Promise<void> => {
      if (!wanted() || this.freed) return;
      await this.hc.unlink(this);
      if (this.freed) return;
      try {
        work();
        if (!this.gone) await this.leaving;
      } finally {
        this.leaving = null;
        if (!this.gone) this.hc.link(this);
      }
    };
    const next = this.sweeps.then(run, run);
    this.sweeps = next.catch(() => {});
    return next;
  }

  /**
   * Off the schedule, not to go on with what the overlay has: where that's a
   * split transaction, its TT may wait for a complete-split that won't come,
   * and is cleared (the core does that).
   */
  private leave(): void {
    dmaBarrier();
    const token = this.qh.r32(QH_TOKEN);
    if (
      (token & TOKEN_ACTIVE) === 0 ||
      this.periodic !== null ||
      this.device.speed === "high"
    )
      return;
    const number = this.info === null ? 0 : this.info.address & 0xf;
    const dirIn = ((token >>> 8) & 3) === PID_IN;
    this.leaving =
      this.device.onSplitLeft?.(number | (dirIn ? 0x80 : 0)) ?? null;
  }

  /** Calls `ts` off with `why`: once the QH is off the schedule, they're taken out of it and fail. */
  callOff(ts: Transfer[], why: UsbError): Promise<void> {
    const live = ts.filter((t) => !t.done);
    if (live.length === 0) return Promise.resolve();
    for (const t of live) t.doom ??= why;
    return this.offSchedule(
      () => this.sweep(),
      () => this.list.some((t) => t.doom !== null),
    );
  }

  /**
   * With the QH off the schedule: what finished settles, what was called
   * off is taken out (and fails), the rest are chained again, and the
   * overlay made to agree: where the controller is part way through a qTD
   * of the first that's left, it leads on from there; else it starts again
   * at the first qTD of that one that's still to go.
   */
  private sweep(): void {
    this.scan();
    if (this.halted) return;
    const qh = this.qh;
    const current = (qh.r32(QH_CURRENT) & ~0x1f) >>> 0;
    const token = qh.r32(QH_TOKEN);
    // (Before they fail: the core clears the TT for some errors itself.)
    if (this.list[0]?.doom) this.leave();
    const keep: Transfer[] = [];
    for (const t of this.list) {
      if (t.doom === null) {
        keep.push(t);
        continue;
      }
      this.free(t);
      t.done = true;
      t.reject(t.doom);
    }
    this.list.splice(0, this.list.length, ...keep);
    const after = (i: number): DmaBuffer =>
      i + 1 < keep.length ? keep[i + 1].qtds[0].mem : this.spare;
    keep.forEach((t, i) => {
      const next = after(i);
      t.qtds[t.qtds.length - 1].mem.w32(TD_NEXT, next.phys);
      if (!t.control)
        for (const d of t.qtds)
          if (d.mem.r32(TD_ALT) !== T) d.mem.w32(TD_ALT, next.phys);
    });
    const head = keep[0];
    const k =
      head === undefined
        ? -1
        : head.qtds.findIndex((d) => d.mem.phys === current);
    if (k < 0 || (token & TOKEN_ACTIVE) === 0) {
      qh.w32(QH_CURRENT, 0);
      qh.w32(
        QH_NEXT,
        (head === undefined ? this.spare : this.goesOn(head)).phys,
      );
      qh.w32(QH_ALT, T);
      qh.w32(QH_TOKEN, (token & TOKEN_DT) >>> 0);
    } else {
      // (What the overlay copied of the qTD it's on.)
      qh.w32(
        QH_NEXT,
        (k + 1 < head.qtds.length ? head.qtds[k + 1].mem : after(0)).phys,
      );
      if (!head.control && (qh.r32(QH_ALT) & T) === 0)
        qh.w32(QH_ALT, after(0).phys);
    }
    if (this.list.length === 0) this.hc.busy.delete(this);
  }

  /** The overlay at the spare, not halted, DATA0: as new (on the schedule only while halted or idle). */
  private reload(): void {
    const qh = this.qh;
    qh.w32(QH_CURRENT, 0);
    qh.w32(QH_NEXT, (this.list[0]?.qtds[0].mem ?? this.spare).phys);
    qh.w32(QH_ALT, T);
    for (let i = 0; i < QTD_PAGES; i++) qh.w32(QH_BUF + 4 * i, 0);
    dmaBarrier();
    qh.w32(QH_TOKEN, 0);
  }

  /** Out of a halt: transfers go again, from DATA0. */
  clearHalt(): void {
    if (!this.halted) return;
    this.reload();
    this.halted = false;
  }

  /**
   * Cleared, halted or not: out of a halt, or what's in flight called off
   * with `why`; either way its toggle starts over (DATA0).
   */
  async clear(why: UsbError): Promise<void> {
    if (this.halted) return this.clearHalt();
    if (this.list.length === 0) {
      // (Idle: the controller writes nothing back to the overlay.)
      this.qh.w32(QH_TOKEN, (this.qh.r32(QH_TOKEN) & ~TOKEN_DT) >>> 0);
      return;
    }
    for (const t of this.list) t.doom ??= why;
    await this.offSchedule(() => {
      this.sweep();
      // (It may have halted on its way off.)
      if (this.halted) this.clearHalt();
      else if (this.list.length === 0) this.reload();
    });
  }

  /** It goes for good: off the schedule, then what's on it fails with `why` and its memory goes back. */
  drop(why: UsbError): Promise<void> {
    if (this.gone) return Promise.resolve();
    this.gone = true;
    if (this.periodic !== null) this.hc.adjustLoad(this.periodic, -1);
    return this.offSchedule(() => {
      this.leave();
      this.forget(why);
    });
  }

  /** What's on it fails with `why` (the controller isn't on it). */
  private failAll(why: UsbError): void {
    for (const t of this.list.splice(0)) {
      this.free(t);
      if (t.done) continue;
      t.done = true;
      t.reject(why);
    }
    this.hc.busy.delete(this);
  }

  /** Off the schedule: what's on it fails with `why`, and it's as new (its device was reset). */
  reset(why: UsbError): void {
    this.leave();
    this.failAll(why);
    this.halted = false;
    this.reload();
  }

  /** What's on it fails with `why`, and its memory goes back (the controller isn't using it). */
  forget(why: UsbError): void {
    if (this.freed) return;
    this.gone = true;
    this.freed = true;
    this.failAll(why);
    this.hc.freeQtds.push(this.spare);
    this.hc.freeQhs.push(this.qh);
  }
}

/** The hub whose TT a route's split transactions go through. */
const hubOf = (tt: NonNullable<UsbRoute["tt"]>): EhciDevice =>
  tt.hub as unknown as EhciDevice;

// ---------------------------------------------------------------- isochronous

/** An iTD or siTD in a frame of the frame list. */
type IsoDesc = {
  mem: DmaBuffer;
  kind: "itd" | "sitd";
  /** Its frame list entry (0-1023). */
  frame: number;
  linked: boolean;
  /** iTD: the packet each transaction (microframe) is, -1 for none; siTD: its packet. */
  packets: number[];
  /** siTD: its bytes, the load of the TT it goes through, and whether the TT had no room left in its frame (it's skipped). */
  bytes: number;
  tt: number[] | null;
  dropped: boolean;
};

/** An isochronous transfer: its descriptors, frames, and what it waits for. */
type IsoTransfer = {
  stream: IsoStream;
  descs: IsoDesc[];
  buf: DmaBuffer;
  sizes: number[];
  offsets: number[];
  dirIn: boolean;
  /** Its first frame and its last descriptor's, as frameNumber counts. */
  start: number;
  last: number;
  doom: UsbError | null;
  /** When it was called off: its descriptors are freed two frames later. */
  calledOffAt: number;
  result: IsoResult | null;
  done: boolean;
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
};

/** An isochronous endpoint: its microframes (high speed), and what's queued on it. */
class IsoStream {
  readonly periodic: Periodic | null = null;
  readonly transfers: IsoTransfer[] = [];
  /** The frame after those what's queued takes, while anything is. */
  next: number | null = null;
  gone = false;

  constructor(
    readonly hc: Ehci,
    readonly device: EhciDevice,
    readonly info: EndpointInfo,
  ) {
    if (device.speed === "high") this.periodic = hc.schedule(device, info);
    else if (device.route.tt === null)
      throw new UsbError(
        "error",
        "a full speed isochronous endpoint takes a high speed hub's TT",
      );
  }

  /**
   * Queues `sizes` packets of `buf` (at `offsets`), from `startFrame` or
   * right after what's queued (or as soon as may be): a high speed
   * endpoint's as iTDs, a transaction a service interval in the
   * microframes it has; a full speed one's as siTDs, one a packet, in the
   * TT's first microframes it has room in. Throws if it can't all be laid
   * out before the controller comes round to its first frame again.
   */
  submit(
    sizes: number[],
    offsets: number[],
    buf: DmaBuffer,
    dirIn: boolean,
    startFrame: number | undefined,
  ): IsoTransfer {
    const hc = this.hc;
    const now = hc.frameNumber();
    const interval = 2 ** this.info.periodLog2; // microframes
    const high = this.periodic !== null;
    const perFrame = high ? 8 / Math.min(interval, 8) : 1;
    const step = Math.max(1, interval / 8); // frames between descriptors
    const count = Math.ceil(sizes.length / perFrame);
    const start =
      startFrame !== undefined
        ? startFrame % TWO_32
        : this.next !== null && ahead(this.next, now) >= 2
          ? this.next
          : (now + ISO_LEAD) % TWO_32;
    const lead = ahead(start, now);
    if (lead < 2)
      throw new UsbError("missed", `frame ${start} has gone by (it's ${now})`);
    if (lead + (count - 1) * step + 1 > FRAMES)
      throw new UsbError(
        "error",
        `an isochronous transfer from frame ${start} would end more than ${FRAMES} frames ahead`,
      );
    const t: IsoTransfer = {
      stream: this,
      descs: [],
      buf,
      sizes,
      offsets,
      dirIn,
      start,
      last: (start + (count - 1) * step) % TWO_32,
      doom: null,
      calledOffAt: 0,
      result: null,
      done: false,
      ...pending(),
    };
    try {
      for (let i = 0; i < count; i++) {
        const frame = (start + i * step) % FRAMES;
        t.descs.push(
          high
            ? this.itd(t, frame, i * perFrame, perFrame, Math.min(interval, 8))
            : this.sitd(t, frame, i),
        );
      }
    } catch (e) {
      // (No memory for them all.)
      hc.giveIso(t.descs);
      throw e;
    }
    for (const d of t.descs) hc.linkIso(d);
    const end = (start + count * step) % TWO_32;
    if (this.next === null || ahead(end, this.next) > 0) this.next = end;
    this.transfers.push(t);
    hc.isoActive.push(t);
    hc.watchIso();
    return t;
  }

  /** An iTD of packets from `first`, `perFrame` of them `every` microframes from the stream's first. */
  private itd(
    t: IsoTransfer,
    frame: number,
    first: number,
    perFrame: number,
    every: number,
  ): IsoDesc {
    const p = this.periodic as Periodic;
    const d = this.device;
    const info = this.info;
    const mem = this.hc.takeItd();
    const last = Math.min(t.sizes.length, first + perFrame) - 1;
    const from = t.buf.phys + t.offsets[first];
    const to = t.buf.phys + t.offsets[last] + t.sizes[last];
    const base = Math.floor(from / PAGE);
    // (Seven pages hold eight transactions of 3 KiB, wherever they start: EHCI 3.3.3.)
    const pages = Math.max(1, Math.ceil(to / PAGE) - base);
    const packets = [-1, -1, -1, -1, -1, -1, -1, -1];
    for (let n = first; n <= last; n++) {
      const slot = p.slot + (n - first) * every;
      const at = t.buf.phys + t.offsets[n];
      packets[slot] = n;
      mem.w32(
        ITD_TRANS + 4 * slot,
        (ITD_ACTIVE |
          (t.sizes[n] << 16) |
          (n === t.sizes.length - 1 ? ITD_IOC : 0) |
          ((Math.floor(at / PAGE) - base) << 12) |
          (at % PAGE)) >>>
          0,
      );
    }
    for (let g = 0; g < 7; g++) {
      const keep =
        g === 0
          ? d.address | ((info.address & 0xf) << 8)
          : g === 1
            ? info.maxPacket | (t.dirIn ? 1 << 11 : 0)
            : g === 2
              ? Math.max(1, info.mult)
              : 0;
      address64(
        mem,
        ITD_PAGE + 4 * g,
        ITD_PAGE_HI + 4 * g,
        g < pages ? (base + g) * PAGE : 0,
        keep,
      );
    }
    return {
      mem,
      kind: "itd",
      frame,
      linked: false,
      packets,
      bytes: 0,
      tt: null,
      dropped: false,
    };
  }

  /**
   * An siTD for packet `n`: started in the TT's first microframe with room
   * after the other isochronous packets it carries in that frame. IN: a
   * start-split, then complete-splits from two microframes later; OUT: a
   * start-split per 188 bytes (EHCI 4.12.3).
   */
  private sitd(t: IsoTransfer, frame: number, n: number): IsoDesc {
    const d = this.device;
    const tt = d.route.tt as NonNullable<UsbRoute["tt"]>;
    const load = this.hc.ttLoadOf(d.route);
    const mem = this.hc.takeSitd();
    const len = t.sizes[n];
    let start = this.hc.splitStart(frame, load);
    const splits = t.dirIn
      ? 1
      : Math.max(1, Math.ceil(len / FS_BYTES_PER_UFRAME));
    // (Start-splits go in microframes 0 to 5: EHCI 3.4.2, 4.12.3.)
    const dropped = start >= FS_ISO_UFRAMES || start + splits > SPLIT_UFRAMES;
    if (dropped) start = Math.min(start, FS_ISO_UFRAMES - 1);
    const at = t.buf.phys + t.offsets[n];
    const page1 =
      len > 0 && Math.floor((at + len - 1) / PAGE) > Math.floor(at / PAGE)
        ? (Math.floor(at / PAGE) + 1) * PAGE
        : Math.floor(at / PAGE) * PAGE;
    mem.w32(
      SITD_ENDPOINT,
      ((t.dirIn ? 1 << 31 : 0) |
        (tt.port << 24) |
        (hubOf(tt).address << 16) |
        ((this.info.address & 0xf) << 8) |
        d.address) >>>
        0,
    );
    let positions = 0;
    if (t.dirIn) {
      const smask = (1 << start) & 0x3f;
      const cmask = (0x100 - (0x04 << start)) & 0xfe;
      mem.w32(SITD_SCHEDULE, smask | (cmask << 8));
    } else {
      const end = start + splits >= 8 ? 0 : 1 << (start + splits);
      mem.w32(SITD_SCHEDULE, (end - (1 << start)) & 0x3f);
      // Transaction position: all of it in one split, else it begins here; and how many.
      positions = ((splits === 1 ? 0 : 1) << 3) | splits;
    }
    mem.w32(
      SITD_STATE,
      ((len << 16) |
        (n === t.sizes.length - 1 ? SITD_IOC : 0) |
        (dropped ? 0 : SITD_ACTIVE)) >>>
        0,
    );
    address64(mem, SITD_PAGE, SITD_PAGE_HI, at);
    address64(mem, SITD_PAGE + 4, SITD_PAGE_HI + 4, page1, positions);
    mem.w32(SITD_BACK, T);
    return {
      mem,
      kind: "sitd",
      frame,
      linked: false,
      packets: [n],
      bytes: len,
      tt: load,
      dropped,
    };
  }

  /** What became of `t`'s packets (those still active or skipped: missed). */
  results(t: IsoTransfer): IsoPacket[] {
    const out: IsoPacket[] = t.sizes.map(() => ({
      status: "missed",
      data: new Uint8Array(0),
    }));
    const got = (n: number, bytes: number, status: UsbStatus | "ok"): void => {
      const at = t.offsets[n];
      out[n] = {
        status,
        data: t.dirIn
          ? t.buf.u8.slice(at, at + Math.min(bytes, t.sizes[n]))
          : new Uint8Array(0),
      };
    };
    dmaBarrier();
    for (const d of t.descs) {
      if (d.kind === "itd") {
        d.packets.forEach((n, slot) => {
          if (n < 0) return;
          const tr = d.mem.r32(ITD_TRANS + 4 * slot);
          if (tr & ITD_ACTIVE) return;
          got(
            n,
            t.dirIn ? (tr >>> 16) & 0xfff : t.sizes[n],
            tr & ITD_BABBLE
              ? "babble"
              : tr & ITD_DBE
                ? "overrun"
                : tr & ITD_XACT
                  ? "transaction"
                  : "ok",
          );
        });
        continue;
      }
      const state = d.mem.r32(SITD_STATE);
      if (d.dropped || state & SITD_ACTIVE) continue;
      const n = d.packets[0];
      const left = Math.min((state >>> 16) & 0x3ff, d.bytes);
      got(
        n,
        t.dirIn ? d.bytes - left : d.bytes,
        state & SITD_BABBLE
          ? "babble"
          : state & SITD_DBE
            ? "overrun"
            : state & (SITD_XACT | SITD_ERR)
              ? "transaction"
              : state & SITD_MMF
                ? "missed"
                : "ok",
      );
    }
    return out;
  }

  /** Calls `ts` off with `why`: their descriptors come out of the frame list now, and they fail two frames later. */
  callOff(ts: IsoTransfer[], why: UsbError): Promise<void> {
    const now = this.hc.frameNumber();
    const live = ts.filter((t) => !t.done);
    for (const t of live) {
      if (t.doom !== null) continue;
      t.doom = why;
      t.calledOffAt = now;
      for (const d of t.descs) this.hc.unlinkIso(d);
    }
    this.hc.watchIso();
    return Promise.all(live.map((t) => t.promise.catch(() => {}))).then(
      () => {},
    );
  }

  /** It goes for good: what's queued is called off with `why`, its bandwidth freed. */
  async drop(why: UsbError): Promise<void> {
    if (this.gone) return;
    this.gone = true;
    if (this.periodic !== null) this.hc.adjustLoad(this.periodic, -1);
    await this.callOff(this.transfers, why);
  }

  /** What's queued fails with `why` (the controller isn't using its descriptors). */
  forget(why: UsbError): void {
    this.gone = true;
    for (const t of this.transfers.splice(0)) this.hc.isoFinish(t, why);
  }
}

// ---------------------------------------------------------------- the controller

export class Ehci implements HostController {
  readonly regs: Phys;
  /** Where the operational registers start (CAPLENGTH). */
  private readonly opBase: number;
  readonly version: number;
  readonly ports: number;
  /** Its ports have power switches (HCSPARAMS.PPC). */
  private readonly powerSwitches: boolean;
  /** Companion controllers (N_CC), and the ports each has (N_PCC). */
  readonly companions: number;
  private readonly companionPorts: number;
  /** It takes 64-bit addresses (HCCPARAMS): transfers' memory may be above 4 GiB. */
  readonly ac64: boolean;
  /** Its extended capabilities, in PCI configuration space (EECP). */
  private readonly eecp: number;
  /** What's off about it (QUIRKS, and the usbhc.quirks= boot option). */
  readonly quirks: Set<HcQuirk>;
  readonly name: string;
  onPortChange: ((port: number) => void) | null = null;

  private irq: PciVectors | null = null;
  // The schedules.
  private frameList: DmaBuffer | null = null;
  private asyncHead: DmaBuffer | null = null;
  /** The interrupt tree: level n's (halted) QH is in every 2^n-th frame, then level n - 1's. */
  private readonly skeleton: DmaBuffer[] = [];
  /** The QHs after the asynchronous schedule's head, in the controller's order. */
  private readonly asyncQueues: Queue[] = [];
  /** The interrupt QHs after each level's skeleton QH, in order. */
  private readonly levels: Queue[][] = [];
  /** The isochronous descriptors at the head of each frame, in order. */
  private readonly frameIso: IsoDesc[][] = [];
  /** Bytes of each microframe's periodic bandwidth taken. */
  private readonly load = [0, 0, 0, 0, 0, 0, 0, 0];
  /** Queues with transfers on them, looked at each interrupt; isochronous transfers in flight. */
  readonly busy = new Set<Queue>();
  readonly isoActive: IsoTransfer[] = [];
  private isoWatching = false;
  /** Waiting for the async advance doorbell rung now, and for the next one (they were unlinked after it was rung). */
  private advanceWaiters: (() => void)[] = [];
  private advanceNext: (() => void)[] = [];
  private advanceLate: { cancel(): void } | null = null;
  /** Memory let go of, for the next to take. */
  readonly freeQtds: DmaBuffer[] = [];
  readonly freeQhs: DmaBuffer[] = [];
  private readonly freeItds: DmaBuffer[] = [];
  private readonly freeSitds: DmaBuffer[] = [];
  private readonly freeBuffers = new Map<number, DmaBuffer[]>();
  readonly freeControl: DmaBuffer[] = [];
  /** Device addresses in use, and the devices. */
  private readonly addresses = new Set<number>();
  private readonly devices = new Set<EhciDevice>();
  /** How many times each port's connection changed (CSC), and how many of them the core was told. */
  private readonly connectChanges: number[] = [];
  private readonly connectSeen: number[] = [];
  /** Ports being resumed (by us, or a device's remote wakeup we end), and those whose reset or resume is being ended. */
  private readonly resumes = new Map<number, Promise<void>>();
  private readonly ending = new Set<number>();
  /** The frame count: FRINDEX's frame when it was last looked at, and the frames before its last wrap. */
  private frameLast = 0;
  private frameBase = 0;
  private state = "starting";
  private restarts = 0;
  private restarting = false;
  /** When it was last started. */
  private runningSince = 0;
  /** When ports that lost their power to over-currents get it back. */
  private readonly repowers: Repowers;
  /** Being started (bringUp): what fails, fails the start. */
  private starting = false;
  /** Its schedules are running. */
  private running = false;
  /** Removed: nothing is done any more. */
  private dead = false;
  /** How many times it forgot everything it had (it was reset, or removed). */
  private generation = 0;
  /** "below2g": its structures are those it has. */
  private pooled = false;
  /** "lostinterrupts": a look is due shortly. */
  private relook = false;

  constructor(readonly dev: Device) {
    this.name = `ehci ${dev.name}`;
    this.repowers = new Repowers(this.name);
    dev.pciEnable(false); // its BARs decode (bus mastering waits for the reset)
    this.regs = dev.memBar(0);
    // CAPLENGTH and HCIVERSION are read together: some controllers only answer dword reads.
    const first = this.regs.u32(CAPLENGTH);
    if (first === 0xffffffff) throw new Error("it doesn't answer");
    this.opBase = first & 0xff;
    this.version = first >>> 16;
    const sp = this.regs.u32(HCSPARAMS);
    this.ports = sp & 0xf;
    if (this.ports === 0) throw new Error("it says it has no ports");
    this.powerSwitches = (sp & (1 << 4)) !== 0;
    this.companionPorts = (sp >>> 8) & 0xf;
    this.companions = (sp >>> 12) & 0xf;
    const cp = this.regs.u32(HCCPARAMS);
    this.ac64 = (cp & 1) !== 0;
    this.eecp = (cp >>> 8) & 0xff;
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
    for (let p = 0; p <= this.ports; p++) {
      this.connectChanges.push(0);
      this.connectSeen.push(0);
    }
    for (let f = 0; f < FRAMES; f++) this.frameIso.push([]);
    for (let l = 0; l < LEVELS; l++) this.levels.push([]);
    if (this.quirks.has("below2g")) {
      for (let i = 0; i < POOL_QHS; i++)
        this.freeQhs.push(this.structure(QH_SIZE, 64));
      for (let i = 0; i < POOL_ISO; i++) {
        this.freeItds.push(this.structure(ITD_SIZE, 32));
        this.freeSitds.push(this.structure(SITD_SIZE, 32));
      }
      this.pooled = true;
    }
  }

  /** Transfers' memory has to be below 4 GiB (structures always are: one segment, CTRLDSSEGMENT 0). */
  get dataBelow4G(): boolean {
    return !this.ac64 || this.quirks.has("no64bit");
  }

  private op(reg: number): number {
    return this.regs.u32(this.opBase + reg);
  }
  private setOp(reg: number, v: number): void {
    this.regs.w32(this.opBase + reg, v >>> 0);
  }

  /** Throws if its driver let go of it: a start that waited goes no further. */
  private alive(): void {
    if (this.dead) throw new Error("the controller was removed");
  }
  private async pause(ms: number): Promise<void> {
    await sleep(ms);
    this.alive();
  }

  /** Waits until (operational register `reg` & mask) === value, polling every millisecond; throws after `ms`. */
  private async until(
    reg: number,
    mask: number,
    value: number,
    what: string,
    ms = TIMEOUT,
  ): Promise<void> {
    for (let waited = 0; ; waited++) {
      const v = this.op(reg);
      if (v === 0xffffffff) throw new Error("it doesn't answer (removed?)");
      if ((v & mask) === value) return;
      if (waited >= ms) throw new Error(`timed out waiting for ${what}`);
      await this.pause(1);
    }
  }

  /** Takes it from the firmware, which may be using it to emulate PS/2 (USB Legacy Support, EHCI 5.1). */
  private async fromBios(): Promise<void> {
    const pci = this.dev.pci;
    if (pci === null || this.quirks.has("nohandoff")) return;
    const cfg = pci.config;
    let off = this.eecp;
    for (let guard = 0; off >= 0x40 && guard < 32; guard++) {
      const v = cfg.u32(off);
      if ((v & 0xff) === LEGACY_ID) {
        if (v & LEGACY_BIOS_OWNED) {
          cfg.w8(off + 3, 1); // HC OS Owned Semaphore
          let waited = 0;
          while (cfg.u32(off) & LEGACY_BIOS_OWNED && waited++ < HANDOFF_MS)
            await this.pause(1);
          if (cfg.u32(off) & LEGACY_BIOS_OWNED) {
            print(`${this.name}: the BIOS kept it; taking it anyway`);
            cfg.w8(off + 2, 0);
          }
        }
        // No more SMIs: their enables off, what they said cleared.
        cfg.w32(off + 4, 0xe0000000);
      }
      off = (v >>> 8) & 0xff;
    }
  }

  /**
   * Chipsets whose controllers want a bit of their configuration space
   * set before they're reset: AMD's SB600, and its SB700 with some
   * revisions of its SMBus controller (1002:4385, revision 3ah or 3bh), at
   * 53h (a bit its register reference calls reserved); VIA's (3104h,
   * revision 6xh) at 4bh, which sets its schedule's sleep time to 10 us.
   */
  private async chipsetFixes(): Promise<void> {
    const pci = this.dev.pci;
    if (pci === null) return;
    const cfg = pci.config;
    const set = (off: number, bit: number, what: string): void => {
      const v = cfg.u8(off);
      if ((v & bit) !== 0) return;
      cfg.w8(off, v | bit);
      print(`${this.name}: ${what}'s fix applied`);
    };
    if (
      pci.vendorId === 0x1002 &&
      (pci.deviceId === 0x4386 || pci.deviceId === 0x4396)
    ) {
      if (pci.deviceId === 0x4396) {
        const smbus = (await pciFunctions()).find(
          (f) => f.vendorId === 0x1002 && f.deviceId === 0x4385,
        );
        this.alive();
        if (
          smbus === undefined ||
          (smbus.revision !== 0x3a && smbus.revision !== 0x3b)
        )
          return;
      }
      set(0x53, 0x08, pci.deviceId === 0x4386 ? "the SB600" : "the SB700");
    }
    if (
      pci.vendorId === 0x1106 &&
      pci.deviceId === 0x3104 &&
      (pci.revision & 0xf0) === 0x60
    )
      set(0x4b, 0x20, "VIA");
  }

  async start(): Promise<void> {
    this.dev.pciEnable(true);
    await this.fromBios();
    await this.chipsetFixes();
    // Stop, then reset (which gives the ports back to the companions).
    this.running = false;
    this.setOp(USBINTR, 0);
    this.setOp(USBCMD, this.op(USBCMD) & ~CMD_RUN);
    await this.until(
      USBSTS,
      STS_HALTED,
      STS_HALTED,
      "the controller to halt",
      20,
    ).catch(() => {
      this.alive();
      print(`${this.name}: it didn't halt`);
    });
    this.setOp(USBCMD, CMD_RESET);
    await this.until(USBCMD, CMD_RESET, 0, "the reset");

    // The schedules (made once: a restart uses them again).
    if (this.frameList === null) {
      this.frameList = dmaPages(FRAMES * 4, true);
      this.asyncHead = this.takeQh();
      for (let l = 0; l < LEVELS; l++) this.skeleton.push(this.takeQh());
    }
    const frames = this.frameList;
    // The head of the reclamation list: on the asynchronous schedule for
    // good, halted (it moves nothing), the one QH with H set (EHCI 4.8.3).
    const head = this.asyncHead as DmaBuffer;
    head.clear();
    head.w32(QH_LINK, head.phys | TYPE_QH);
    head.w32(QH_CHAR, CHAR_HEAD | (EPS.high << 12));
    head.w32(QH_CAPS, 1 << 30);
    head.w32(QH_NEXT, T);
    head.w32(QH_ALT, T);
    head.w32(QH_TOKEN, TOKEN_HALTED);
    this.asyncQueues.length = 0;
    // The interrupt tree: each level's QH (halted too) leads to the level
    // below; frame f starts at the highest level whose interval divides it.
    this.skeleton.forEach((s, l) => {
      s.clear();
      s.w32(QH_LINK, l === 0 ? T : this.skeleton[l - 1].phys | TYPE_QH);
      s.w32(QH_CHAR, EPS.high << 12);
      s.w32(QH_CAPS, 1 << 30);
      s.w32(QH_NEXT, T);
      s.w32(QH_ALT, T);
      s.w32(QH_TOKEN, TOKEN_HALTED);
      this.levels[l].length = 0;
    });
    for (let f = 0; f < FRAMES; f++) {
      frames.w32(f * 4, this.skeleton[levelOf(f)].phys | TYPE_QH);
      this.frameIso[f].length = 0;
    }
    this.load.fill(0);
    dmaBarrier();
    if (this.ac64) this.setOp(CTRLDSSEGMENT, 0);
    this.setOp(PERIODICLISTBASE, frames.phys);
    this.setOp(ASYNCLISTADDR, head.phys);

    if (this.irq === null)
      this.irq = pciVectors(this.dev, "ehci", () => this.look(true), {
        max: 1,
        kinds: this.quirks.has("intx") ? ["intx"] : undefined,
      });
    this.setOp(USBSTS, STS_ACK);
    this.setOp(USBCMD, CMD_ITC_1 | CMD_PSE | CMD_ASE | CMD_RUN);
    await this.until(USBSTS, STS_HALTED, 0, "the controller to run");
    this.running = true;
    // (From now on they're acknowledged.)
    this.setOp(USBINTR, INTERRUPTS);
    this.frameLast = 0;
    // Every port is its own from now on (EHCI 4.2.1); the write's read back, so it's done.
    this.setOp(CONFIGFLAG, 1);
    this.op(CONFIGFLAG);
    if (this.powerSwitches)
      for (let p = 1; p <= this.ports; p++) {
        const v = this.portStatus(p);
        if ((v & PORT_PP) === 0) this.portWrite(p, v | PORT_PP);
      }
    // Power settles before connects are trusted (USB 2.0 7.1.7.3).
    await this.pause(20);
    this.state = "running";
  }

  /** The frame (1 ms) it's in: FRINDEX's frame (11 bits, EHCI 2.3.4), counted on past its wraps (it's looked at more often than every 2 s while it matters: each interrupt, and while isochronous transfers are queued). */
  frameNumber(): number {
    const f = (this.op(FRINDEX) >>> 3) & 0x7ff;
    if (f < this.frameLast) this.frameBase = (this.frameBase + 0x800) % TWO_32;
    this.frameLast = f;
    return (this.frameBase + f) % TWO_32;
  }

  /**
   * The interrupt (`interrupt`), or a look of our own: acknowledges what
   * it says, and sees to it: transfers that finished, the async advance,
   * ports that changed, a host system error. Acknowledged until it says
   * nothing: MSI is only sent as the first bit is set, so one set between
   * the read and the write would be the last it interrupts for.
   */
  private look(interrupt: boolean): void {
    if (this.dead || !this.running) return;
    let sts = 0;
    for (let i = 0; i < ACK_TRIES; i++) {
      const now = this.op(USBSTS);
      if (now === 0xffffffff) {
        // (Its registers read all ones: it isn't there any more.)
        print(`${this.name}: it doesn't answer: removed?`);
        this.stop("it doesn't answer");
        return;
      }
      sts |= now;
      if ((now & STS_ACK) === 0) break;
      this.setOp(USBSTS, now & STS_ACK);
    }
    const ack = sts & STS_ACK;
    if (ack === 0 && interrupt) return; // (a shared line's other device)
    if (sts & STS_HSE) {
      print(`${this.name}: host system error (USBSTS ${hex(sts)})`);
      void this.restart("host system error");
      return;
    }
    this.frameNumber();
    for (const q of [...this.busy]) q.scan();
    if (this.isoActive.length > 0) this.scanIso();
    // (The doorbell's still set: what's set is an old one's.)
    if (ack & STS_IAA && (this.op(USBCMD) & CMD_IAAD) === 0) this.advanced();
    if (ack & STS_PCD)
      for (let p = 1; p <= this.ports; p++)
        if (this.portEvent(p)) this.onPortChange?.(p);
    if (ack !== 0 && this.quirks.has("lostinterrupts") && !this.relook) {
      this.relook = true;
      void sleep(LOST_MS).then(() => {
        this.relook = false;
        this.look(false);
      });
    }
  }

  // ------------------------------------------------ the schedules

  /** Puts `q` on its schedule: after the asynchronous head, or after its level's skeleton QH. */
  link(q: Queue): void {
    if (q.linked || q.gone || this.dead) return;
    const p = q.periodic;
    const before =
      p === null ? (this.asyncHead as DmaBuffer) : this.skeleton[p.level];
    q.qh.w32(QH_LINK, before.r32(QH_LINK));
    dmaBarrier();
    before.w32(QH_LINK, q.qh.phys | TYPE_QH);
    (p === null ? this.asyncQueues : this.levels[p.level]).unshift(q);
    q.linked = true;
  }

  /**
   * Takes `q` off its schedule (its own link still leads on, for a
   * controller that's on it: EHCI 4.8.2); settles once the controller
   * can't be using it: after the async advance doorbell, twice, as Intel's
   * controllers write to the QH and its last qTD once more after the first
   * (which Linux found); or two frames.
   */
  async unlink(q: Queue): Promise<void> {
    if (!q.linked) return;
    const p = q.periodic;
    const list = p === null ? this.asyncQueues : this.levels[p.level];
    const i = list.indexOf(q);
    const before =
      i > 0
        ? list[i - 1].qh
        : p === null
          ? (this.asyncHead as DmaBuffer)
          : this.skeleton[p.level];
    before.w32(QH_LINK, q.qh.r32(QH_LINK));
    dmaBarrier();
    if (i >= 0) list.splice(i, 1);
    q.linked = false;
    if (p === null) {
      await this.asyncAdvance();
      await this.asyncAdvance();
    } else await this.framesPass(2);
  }

  /** Settles once the controller has let go of what was taken off the asynchronous schedule before now (the doorbell, EHCI 4.8.2). */
  private asyncAdvance(): Promise<void> {
    return new Promise((resolve) => {
      if (this.dead || !this.running) return resolve();
      if (this.advanceLate !== null) this.advanceNext.push(resolve);
      else {
        this.advanceWaiters.push(resolve);
        this.ringDoorbell();
      }
    });
  }

  private ringDoorbell(): void {
    this.setOp(USBCMD, this.op(USBCMD) | CMD_IAAD);
    const late = timer(ADVANCE_MS);
    this.advanceLate = late;
    void late.done.then(() => {
      if (this.advanceLate !== late || this.dead) return;
      // (Lost: taken as rung, as a controller that was going to has by now.)
      if (this.op(USBSTS) & STS_IAA) this.setOp(USBSTS, STS_IAA);
      this.advanced();
    });
  }

  /** The doorbell rang (USBSTS.IAA): those waiting for it go on; those that came after wait for the next. */
  private advanced(): void {
    this.advanceLate?.cancel();
    this.advanceLate = null;
    const done = this.advanceWaiters.splice(0);
    if (this.advanceNext.length > 0 && !this.dead && this.running) {
      this.advanceWaiters = this.advanceNext.splice(0);
      this.ringDoorbell();
    }
    for (const f of done) f();
  }

  /** Settles once `n` frames have gone by (the periodic schedule's let go of then), or at once if it isn't running. One whose frame number stands still is started again. */
  private async framesPass(n: number): Promise<void> {
    const from = this.frameNumber();
    for (const watch = new FrameWatch(); !this.dead && this.running;) {
      const now = this.frameNumber();
      if (ahead(now, from) >= n) return;
      if (watch.stopped(now)) return void this.restart("its frames stopped");
      await sleep(1);
    }
  }

  /**
   * Where an interrupt endpoint is polled (or a high speed isochronous one
   * served): its level in the tree by its interval, and the microframes
   * with the least load: any for high speed, splitSlot's for a split
   * transaction, its complete-splits from two microframes later to the
   * frame's end.
   */
  schedule(d: EhciDevice, info: EndpointInfo): Periodic {
    const level = Math.min(LEVELS - 1, Math.max(0, info.periodLog2 - 3));
    let p: Periodic;
    if (d.speed === "high") {
      const mask = highSpeedMask(info.periodLog2);
      const slot = bestSlot(this.load, 0, 8, mask);
      p = {
        level,
        slot,
        mask,
        bytes: info.bytesPerInterval,
        tt: null,
        smask: (mask << slot) & 0xff,
        cmask: 0,
      };
    } else {
      const tt = this.ttLoadOf(d.route);
      // (Low speed bytes take eight times as long.)
      const bytes = info.bytesPerInterval * (d.speed === "low" ? 8 : 1);
      const slot = splitSlot(tt ?? this.load, bytes);
      p = {
        level,
        slot,
        mask: 1,
        bytes,
        tt,
        smask: 1 << slot,
        cmask: (0x100 - (0x04 << slot)) & 0xfe,
      };
    }
    this.adjustLoad(p, 1);
    return p;
  }

  /** Adds `p`'s bandwidth to the bus's (and its TT's), or (-1) takes it away. */
  adjustLoad(p: Periodic, sign: number): void {
    for (let x = p.slot; x < 8; x++) {
      if ((p.mask & (1 << (x - p.slot))) === 0) continue;
      this.load[x] += sign * p.bytes;
      if (p.tt !== null) p.tt[x] += sign * p.bytes;
    }
  }

  /** The load on the TT a route's split transactions go through (by microframe; the hub's own, or its port's), or null if there's none. */
  ttLoadOf(route: UsbRoute): number[] | null {
    const tt = route.tt;
    if (tt === null) return null;
    const hub = hubOf(tt);
    const key = tt.multi ? tt.port : 0;
    let load = hub.ttLoad.get(key);
    if (load === undefined) {
      load = [0, 0, 0, 0, 0, 0, 0, 0];
      hub.ttLoad.set(key, load);
    }
    return load;
  }

  /**
   * The microframe a full speed isochronous packet starts in through TT
   * `tt` in frame `frame`: after what its other isochronous packets there
   * take, with bit stuffing and overhead; FS_ISO_UFRAMES or more if the TT
   * has no room left in that frame.
   */
  splitStart(frame: number, tt: number[] | null): number {
    let bytes = 0;
    for (const d of this.frameIso[frame])
      if (d.kind === "sitd" && !d.dropped && d.tt === tt)
        bytes += Math.floor(((d.bytes + 8) * 7) / 6);
    return Math.floor(bytes / FS_BYTES_PER_UFRAME);
  }

  /** Puts an isochronous descriptor at the head of its frame. */
  linkIso(d: IsoDesc): void {
    const frames = this.frameList as DmaBuffer;
    d.mem.w32(0, frames.r32(d.frame * 4));
    dmaBarrier();
    frames.w32(
      d.frame * 4,
      d.mem.phys | (d.kind === "itd" ? TYPE_ITD : TYPE_SITD),
    );
    this.frameIso[d.frame].unshift(d);
    d.linked = true;
  }

  /** Takes one out of its frame (its memory is the controller's for two frames more). */
  unlinkIso(d: IsoDesc): void {
    if (!d.linked) return;
    const list = this.frameIso[d.frame];
    const i = list.indexOf(d);
    if (i === 0) (this.frameList as DmaBuffer).w32(d.frame * 4, d.mem.r32(0));
    else if (i > 0) list[i - 1].mem.w32(0, d.mem.r32(0));
    dmaBarrier();
    if (i >= 0) list.splice(i, 1);
    d.linked = false;
  }

  /** Isochronous transfers are looked at every 2 ms while any is queued. */
  watchIso(): void {
    if (this.isoWatching) return;
    this.isoWatching = true;
    void (async () => {
      const watch = new FrameWatch();
      while (this.isoActive.length > 0 && !this.dead) {
        await sleep(2);
        this.scanIso();
        if (this.isoActive.length > 0 && watch.stopped(this.frameNumber()))
          void this.restart("its frames stopped");
      }
      this.isoWatching = false;
    })();
  }

  /** Those whose frames are two behind (the controller's done with them), or that were called off two frames ago, settle. */
  private scanIso(): void {
    const now = this.frameNumber();
    for (const t of [...this.isoActive]) {
      if (t.doom !== null) {
        if (ahead(now, t.calledOffAt) >= 2) this.isoFinish(t, t.doom);
      } else if (ahead(now, t.last) >= 2) this.isoFinish(t, null);
    }
  }

  /** `t` is done with: its descriptors out and back, and it settles (with `why`, or its packets). */
  isoFinish(t: IsoTransfer, why: UsbError | null): void {
    if (t.done) return;
    t.done = true;
    for (const d of t.descs) this.unlinkIso(d);
    if (why === null)
      t.result = { startFrame: t.start, packets: t.stream.results(t) };
    this.giveIso(t.descs);
    const i = this.isoActive.indexOf(t);
    if (i >= 0) this.isoActive.splice(i, 1);
    const s = t.stream;
    const j = s.transfers.indexOf(t);
    if (j >= 0) s.transfers.splice(j, 1);
    if (s.transfers.length === 0) s.next = null;
    if (why === null) t.resolve();
    else t.reject(why);
  }

  // ------------------------------------------------ memory

  /** Memory for a QH, an iTD or a siTD, where the controller reaches it. */
  private structure(bytes: number, align: number): DmaBuffer {
    if (this.pooled)
      throw new UsbError(
        "error",
        "the memory below 2 GiB it has for its schedules is taken",
      );
    const m = dmaChunk(bytes, align, true);
    if (this.quirks.has("below2g") && m.phys + bytes > TWO_31)
      throw new Error(
        "no memory below 2 GiB, which its schedules have to be in",
      );
    return m;
  }
  takeQtd(): DmaBuffer {
    const m = this.freeQtds.pop() ?? dmaChunk(QTD_SIZE, 64, true);
    m.clear();
    return m;
  }
  takeQh(): DmaBuffer {
    const m = this.freeQhs.pop() ?? this.structure(QH_SIZE, 64);
    m.clear();
    return m;
  }
  takeItd(): DmaBuffer {
    const m = this.freeItds.pop() ?? this.structure(ITD_SIZE, 32);
    m.clear();
    return m;
  }
  takeSitd(): DmaBuffer {
    const m = this.freeSitds.pop() ?? this.structure(SITD_SIZE, 32);
    m.clear();
    return m;
  }

  giveIso(ds: IsoDesc[]): void {
    for (const d of ds)
      (d.kind === "itd" ? this.freeItds : this.freeSitds).push(d.mem);
  }

  /** A buffer for transfers of up to `bytes` (a power of two from 4 KiB), page aligned. */
  takeBuffer(bytes: number): DmaBuffer {
    let size = PAGE;
    while (size < bytes) size *= 2;
    return (
      this.freeBuffers.get(size)?.pop() ?? dmaPages(size, this.dataBelow4G)
    );
  }
  giveBuffer(b: DmaBuffer): void {
    let list = this.freeBuffers.get(b.size);
    if (list === undefined) this.freeBuffers.set(b.size, (list = []));
    list.push(b);
  }

  /** A device address of its own (1-127). */
  takeAddress(): number {
    for (let a = 1; a < 128; a++)
      if (!this.addresses.has(a)) {
        this.addresses.add(a);
        return a;
      }
    throw new UsbError("error", "no device addresses left");
  }
  giveAddress(a: number): void {
    this.addresses.delete(a);
  }

  // ------------------------------------------------ ports

  /** PORTSC of port `n` (from 1). */
  portStatus(n: number): number {
    return this.op(PORTSC + (n - 1) * 4);
  }

  /**
   * Writes port `n`'s PORTSC: `v` as read but for the change bits and
   * Suspend (a 0 written to which does nothing), then `set` (change bits
   * to clear, Suspend to suspend). A reset or resume being ended (its bit
   * written 0) isn't started again by a write of what read 1 meanwhile.
   */
  private portWrite(n: number, v: number, set = 0): void {
    let w = (v & ~(PORT_CHANGES | PORT_SUSPEND)) | set;
    if (this.ending.has(n)) w &= ~(PORT_PR | PORT_FPR);
    this.setOp(PORTSC + (n - 1) * 4, w);
  }

  /**
   * A port's change bits: cleared, and what they mean seen to (power back
   * after an over-current, a device's remote wakeup ended). Whether
   * anything changed.
   */
  private portEvent(n: number): boolean {
    const v = this.portStatus(n);
    const wakeup =
      (v & (PORT_SUSPEND | PORT_FPR)) === (PORT_SUSPEND | PORT_FPR) &&
      (v & PORT_OWNER) === 0 &&
      !this.resumes.has(n);
    if ((v & PORT_CHANGES) === 0 && !wakeup) return false;
    this.portWrite(n, v, v & PORT_CHANGES);
    if (v & PORT_CSC) this.connectChanges[n]++;
    if (v & PORT_OCC) {
      print(
        `${this.name}: port ${n}: ${v & PORT_OCA ? "over-current" : "over-current gone"}`,
      );
      // The port may have lost its power: it gets it back once that's over.
      if ((v & PORT_OCA) === 0 && this.powerSwitches && (v & PORT_PP) === 0)
        void this.repower(n, this.repowers.delay(n));
    }
    // A device woke itself up: the port signals resume, which software
    // ends after 20 ms (EHCI 4.3.1); the core hears of it after.
    if (wakeup) {
      const done = (async () => {
        await sleep(RESUME_MS);
        await this.endResume(n).catch((e: unknown) =>
          print(`${this.name}: ${e instanceof Error ? e.message : String(e)}`),
        );
        this.resumes.delete(n);
        this.onPortChange?.(n);
      })();
      this.resumes.set(n, done);
    }
    return true;
  }

  private async repower(n: number, wait: number): Promise<void> {
    await sleep(100 + wait);
    if (this.dead) return;
    const v = this.portStatus(n);
    if ((v & PORT_OCA) !== 0) return;
    this.portWrite(n, v | PORT_PP);
    this.repowers.powered(n);
  }

  portProtocol(): string {
    return "USB 2.0";
  }

  portPower(): number {
    return 500;
  }

  portState(port: number): PortState {
    const v = this.portStatus(port);
    // A change the interrupt saw (it clears CSC) or one that's there now.
    if (v & PORT_CSC) {
      this.connectChanges[port]++;
      this.portWrite(port, v, PORT_CSC);
    }
    const changed = this.connectChanges[port] !== this.connectSeen[port];
    this.connectSeen[port] = this.connectChanges[port];
    // (A port the companion has is empty here.)
    const connected = (v & (PORT_OWNER | PORT_CCS)) === PORT_CCS;
    const enabled = connected && (v & PORT_PE) !== 0;
    return {
      connected,
      enabled,
      speed: !connected
        ? null
        : enabled
          ? "high"
          : (v & PORT_LINE) === PORT_LINE_K
            ? "low"
            : null,
      suspended: enabled && (v & PORT_SUSPEND) !== 0,
      overCurrent: (v & PORT_OCA) !== 0,
      changed,
    };
  }

  /**
   * Resets port `port`: 50 ms of reset, which the controller ends within
   * 2 ms; enabled after it, the device is high speed. A low speed device
   * (its line state before, K) or a full speed one (the port disabled
   * after) is handed to the companion controller. One the controller was
   * started again in says nothing of the device.
   */
  async resetPort(port: number): Promise<UsbSpeed | null> {
    const generation = this.generation;
    const v = this.portStatus(port);
    if ((v & (PORT_OWNER | PORT_CCS)) !== PORT_CCS) return null;
    if ((v & PORT_PE) === 0 && (v & PORT_LINE) === PORT_LINE_K)
      return this.handOver(port, "low");
    this.portWrite(port, (v & ~PORT_PE) | PORT_PR);
    await sleep(ROOT_RESET_MS);
    if (generation !== this.generation) return null;
    this.ending.add(port);
    let now = this.portStatus(port);
    try {
      this.portWrite(port, now);
      now = this.portStatus(port);
      for (let waited = 0; now & PORT_PR && waited < PORT_SETTLE_MS; waited++) {
        await sleep(1);
        if (generation !== this.generation) return null;
        now = this.portStatus(port);
      }
    } finally {
      this.ending.delete(port);
    }
    if (now & PORT_PR) {
      print(`${this.name}: port ${port}: its reset didn't end`);
      return null;
    }
    if ((now & PORT_CCS) === 0) return null;
    if (now & PORT_PE) return "high";
    return this.handOver(port, "full");
  }

  /** A low or full speed device on a root port is the companion controller's (null: not ours). */
  private handOver(port: number, speed: "low" | "full"): null {
    if (this.companions === 0) {
      print(
        `${this.name}: port ${port}: a ${speed} speed device, and no companion controller to hand it to (it takes a high speed hub)`,
      );
      return null;
    }
    this.portWrite(port, this.portStatus(port) | PORT_OWNER);
    return null;
  }

  async disablePort(port: number): Promise<void> {
    if (this.quirks.has("noportdisable")) return;
    this.portWrite(port, this.portStatus(port) & ~PORT_PE);
  }

  async suspendPort(port: number): Promise<void> {
    const v = this.portStatus(port);
    if ((v & (PORT_OWNER | PORT_PE)) !== PORT_PE)
      throw new UsbError("gone", `port ${port} isn't enabled`);
    this.portWrite(port, v, PORT_SUSPEND);
    // (It's taken at a frame's end at the latest.)
    for (let waited = 0; waited < PORT_SETTLE_MS; waited++) {
      if (this.portStatus(port) & PORT_SUSPEND) return;
      await sleep(1);
    }
    throw new UsbError("error", `port ${port} didn't suspend`);
  }

  /** Resume signalling for 20 ms, then the port's ended it (EHCI 4.3.1); one a device started is waited for. */
  async resumePort(port: number): Promise<void> {
    const under = this.resumes.get(port);
    if (under !== undefined) return under;
    const v = this.portStatus(port);
    if ((v & PORT_SUSPEND) === 0) return;
    const done = (async () => {
      try {
        this.portWrite(port, v | PORT_FPR);
        await sleep(RESUME_MS);
        await this.endResume(port);
      } finally {
        this.resumes.delete(port);
      }
    })();
    this.resumes.set(port, done);
    return done;
  }

  /** Ends resume signalling (Force Port Resume to 0): the controller takes the port out of suspend within 2 ms. */
  private async endResume(port: number): Promise<void> {
    this.ending.add(port);
    try {
      this.portWrite(port, this.portStatus(port));
      for (let waited = 0; waited < PORT_SETTLE_MS; waited++) {
        if ((this.portStatus(port) & (PORT_FPR | PORT_SUSPEND)) === 0) return;
        await sleep(1);
      }
    } finally {
      this.ending.delete(port);
    }
    throw new UsbError("error", `port ${port} didn't resume`);
  }

  // ------------------------------------------------ devices

  async newDevice(
    route: UsbRoute,
    speed: UsbSpeed,
    maxPacket0: number,
  ): Promise<HcDevice> {
    if (this.dead || !this.running)
      throw new UsbError("gone", "the controller isn't running");
    const d = new EhciDevice(this, route, speed, maxPacket0);
    this.devices.add(d);
    return d;
  }

  /** Its device went. */
  dropDevice(d: EhciDevice): void {
    this.devices.delete(d);
  }

  /** "EHCI 1.0, 6 ports, 3 companion controllers (2 ports each), 64-bit, MSI". */
  describe(): string {
    const v = `${this.version >> 8}.${(this.version >> 4) & 0xf}`;
    const companions =
      this.companions === 0
        ? ", no companion controllers"
        : `, ${this.companions} companion controller${this.companions === 1 ? "" : "s"}${this.companionPorts ? ` (${this.companionPorts} ports each)` : ""}`;
    const irq =
      this.irq === null ? "no interrupt" : describeVectors(this.dev, this.irq);
    const quirks =
      this.quirks.size === 0 ? "" : `, quirks: ${[...this.quirks].join(", ")}`;
    return `EHCI ${v}, ${this.ports} ports${companions}${this.ac64 ? ", 64-bit" : ""}, ${irq}${quirks}`;
  }

  status(): string {
    return this.state === "starting"
      ? this.state
      : `${this.state}: ${this.describe()}`;
  }

  /** Everything it had is forgotten: the core's devices taken away, their transfers failed, their memory kept for others. */
  private forget(why: string): void {
    this.generation++;
    usbDropHost(this);
    for (const d of this.devices) d.forgotten(why);
    this.devices.clear();
    this.addresses.clear();
    this.busy.clear();
    const gone = new UsbError("gone", why);
    for (const t of [...this.isoActive]) this.isoFinish(t, gone);
    this.running = false;
    this.advanceLate?.cancel();
    this.advanceLate = null;
    for (const f of [
      ...this.advanceWaiters.splice(0),
      ...this.advanceNext.splice(0),
    ])
      f();
  }

  /** Halts it, then resets it (its ports going back to the companions): it does nothing more until it's started (spinning: there's nothing to wait with). */
  private haltAndReset(): void {
    this.running = false;
    this.setOp(USBINTR, 0);
    this.setOp(USBCMD, this.op(USBCMD) & ~CMD_RUN);
    if (spin(20, () => (this.op(USBSTS) & STS_HALTED) !== 0)) {
      this.setOp(USBCMD, CMD_RESET);
      if (!spin(TIMEOUT, () => (this.op(USBCMD) & CMD_RESET) === 0))
        print(`${this.name}: its reset didn't end`);
    } else {
      // (It isn't to be reset while it runs, EHCI 2.3.1: it loses the bus, and with it our memory.)
      print(`${this.name}: it didn't halt`);
      if (this.dev.pci !== null)
        pciCommand(this.dev.pci, 0, COMMAND_BUS_MASTER);
    }
    this.setOp(CONFIGFLAG, 0);
  }

  /**
   * Starts it, and has the core enumerate what's on it: a start that fails
   * resets it and tries again, RESTARTS times in all (with the restarts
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
        this.runningSince = timeNow();
        await usbAddHost(this, this.dev);
        return;
      } catch (e) {
        this.starting = false;
        if (this.dead) return;
        const why = e instanceof Error ? e.message : String(e);
        const absent = this.op(USBSTS) === 0xffffffff;
        if (!absent) this.haltAndReset();
        this.forget(why);
        if (absent) throw new Error(why);
        if (++this.restarts > RESTARTS)
          throw new Error(`${why} (${RESTARTS} times)`);
        print(`${this.name}: ${why}: starting it again`);
      }
    }
  }

  /** It went wrong while it ran: it's reset and started again, and what's on it enumerated again. */
  private async restart(why: string): Promise<void> {
    if (this.restarting || this.starting || this.dead) return;
    this.restarting = true;
    try {
      this.state = why;
      this.haltAndReset();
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

  /** Its driver lets go: it's halted and reset (its ports the companions' again), its devices go (its interrupt is freed after, by device.ts); one that doesn't answer (`why`) is left as it is. */
  stop(why?: string): void {
    if (this.dead) return;
    if (why === undefined) this.haltAndReset();
    this.forget(why ?? "the controller was removed");
    this.dead = true;
    this.onPortChange = null;
    this.state = why === undefined ? "stopped" : `stopped: ${why}`;
  }
}

// ---------------------------------------------------------------- devices

/** A device on the controller: what the core's HcDevice is on EHCI. */
export class EhciDevice implements HcDevice {
  address = 0;
  onSplitLeft: ((endpoint: number) => Promise<void>) | null = null;
  /** If it's a hub: the load on its transaction translator(s), by microframe, by port (0: the hub's one). */
  readonly ttLoad = new Map<number, number[]>();
  private readonly ep0: Queue;
  /** The default pipe's buffer: the setup packet, then the data stage (DATA_AT). */
  private control0: DmaBuffer;
  /** The default pipe's transfers, one after another. */
  private busy0: Promise<unknown> = Promise.resolve();
  /** Its configured endpoints, by address: a QH each, or an isochronous one's stream. */
  private readonly endpoints = new Map<number, Queue | IsoStream>();
  /** Endpoints being cleared: their transfers wait for it. */
  private readonly clearing = new Map<number, Promise<void>>();
  private released = false;

  constructor(
    private readonly hc: Ehci,
    readonly route: UsbRoute,
    readonly speed: UsbSpeed,
    public maxPacket0: number,
  ) {
    this.control0 =
      hc.freeControl.pop() ?? dmaChunk(CONTROL_BUFFER, 64, hc.dataBelow4G);
    this.ep0 = new Queue(hc, this, null);
    hc.link(this.ep0);
  }

  private gone(): UsbError {
    return new UsbError(
      "gone",
      `the device at address ${this.address} is gone`,
    );
  }

  /** SET_ADDRESS on the default pipe, with an address of the controller's; its QH says it from then on. */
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
        if (!this.released) this.hc.giveAddress(a);
        throw e;
      }
    }
    const was = this.address;
    await this.ep0.offSchedule(() => {
      this.address = a;
      this.ep0.describe();
    });
    if (was !== 0) this.hc.giveAddress(was);
    return a;
  }

  async resetDevice(): Promise<void> {
    if (this.released) throw this.gone();
    const why = new UsbError("cancelled", "the device was reset");
    const drops = [...this.endpoints.values()].map((e) => e.drop(why));
    this.endpoints.clear();
    await Promise.all(drops);
    // The default pipe: what's on it fails, and it's at address 0 again.
    await this.ep0.offSchedule(() => {
      this.ep0.reset(why);
      if (this.address !== 0) this.hc.giveAddress(this.address);
      this.address = 0;
      this.ep0.describe();
    });
  }

  async setMaxPacket0(bytes: number): Promise<void> {
    if (this.released) throw this.gone();
    await this.ep0.offSchedule(() => {
      this.maxPacket0 = bytes;
      this.ep0.describe();
    });
  }

  /** Waits for `t`; one that takes longer than `ms` is called off ("timeout"). */
  private async settled(
    on: Queue | IsoStream,
    t: Transfer | IsoTransfer,
    ms: number | undefined,
  ): Promise<void> {
    const late = ms === undefined ? null : timer(ms);
    if (late !== null)
      void late.done.then(() => {
        const why = new UsbError("timeout", "the transfer timed out");
        if (on instanceof Queue) void on.callOff([t as Transfer], why);
        else void on.callOff([t as IsoTransfer], why);
      });
    try {
      await t.promise;
    } finally {
      late?.cancel();
    }
  }

  control(
    setup: Setup,
    data?: Uint8Array,
    ms = CONTROL_MS,
  ): Promise<Uint8Array> {
    const run = async (): Promise<Uint8Array> => {
      if (this.released) throw this.gone();
      const len = setup.length;
      if (len > 65535)
        throw new UsbError("error", `a control transfer of ${len} bytes`);
      if (this.control0.size < DATA_AT + len)
        this.control0 = dmaPages(DATA_AT + len, this.hc.dataBelow4G);
      const buf = this.control0;
      const dirIn = (setup.requestType & 0x80) !== 0;
      if (!dirIn && len > 0) {
        if (data === undefined || data.length < len)
          throw new UsbError(
            "error",
            "an OUT control transfer without its data",
          );
        buf.u8.set(data.subarray(0, len), DATA_AT);
      }
      const s = buf.u8;
      s[0] = setup.requestType;
      s[1] = setup.request;
      s[2] = setup.value & 0xff;
      s[3] = (setup.value >> 8) & 0xff;
      s[4] = setup.index & 0xff;
      s[5] = (setup.index >> 8) & 0xff;
      s[6] = len & 0xff;
      s[7] = len >> 8;
      const q = this.ep0;
      q.clearHalt();
      // SETUP is DATA0; the data stage starts at DATA1, toggling each packet; the status stage, the other way, is DATA1.
      const stages: Stage[] = [
        { pid: PID_SETUP, phys: buf.phys, length: 8, toggle: false },
      ];
      let toggle = true;
      if (len > 0)
        for (const p of pieces(buf.phys + DATA_AT, len, this.maxPacket0)) {
          stages.push({ pid: dirIn ? PID_IN : PID_OUT, ...p, toggle });
          if (Math.max(1, Math.ceil(p.length / this.maxPacket0)) % 2 === 1)
            toggle = !toggle;
        }
      stages.push({
        pid: len === 0 || !dirIn ? PID_IN : PID_OUT,
        phys: buf.phys,
        length: 0,
        toggle: true,
      });
      const t = q.submit(stages, true, false);
      try {
        await this.settled(q, t, ms);
      } finally {
        // (A failure halted the QH: the next setup packet clears a stall, so it goes on.)
        if (!this.released) q.clearHalt();
      }
      dmaBarrier();
      return dirIn
        ? buf.u8.slice(DATA_AT, DATA_AT + t.actual)
        : new Uint8Array(0);
    };
    const next = this.busy0.then(run, run);
    this.busy0 = next.catch(() => undefined);
    return next;
  }

  /** Nothing for the controller to do (its TT's load is kept as its devices' endpoints come). */
  async setHub(_info: HubInfo): Promise<void> {
    if (this.released) throw this.gone();
  }

  async configure(endpoints: EndpointInfo[]): Promise<void> {
    if (this.released) throw this.gone();
    const want = new Map<number, EndpointInfo>();
    // (Only the default pipe is a control endpoint here; one with no packet size, as alternate settings 0 have, can't be one at all.)
    for (const e of endpoints)
      if (e.type !== XFER_CONTROL && e.maxPacket > 0) want.set(e.address, e);
    const why = new UsbError("cancelled", "its endpoint was dropped");
    const drops: Promise<void>[] = [];
    for (const [a, had] of [...this.endpoints]) {
      const w = want.get(a);
      if (w !== undefined && sameEndpoint(had.info as EndpointInfo, w)) {
        want.delete(a);
        continue;
      }
      this.endpoints.delete(a);
      drops.push(had.drop(why));
    }
    await Promise.all(drops);
    if (this.released) throw this.gone();
    for (const [a, e] of want) {
      if (e.type === XFER_ISOCHRONOUS) {
        this.endpoints.set(a, new IsoStream(this.hc, this, e));
        continue;
      }
      const q = new Queue(this.hc, this, e);
      this.endpoints.set(a, q);
      this.hc.link(q);
    }
  }

  async setStreams(): Promise<number> {
    return 0; // (USB 3's)
  }

  async transfer(
    endpoint: number,
    data: number | Uint8Array,
    options: TransferOptions = {},
  ): Promise<Uint8Array> {
    if (this.released) throw this.gone();
    await this.clearing.get(endpoint);
    const q = this.endpoints.get(endpoint);
    if (!(q instanceof Queue))
      throw new UsbError(
        "error",
        q === undefined
          ? `endpoint ${hex(endpoint)} isn't configured`
          : `endpoint ${hex(endpoint)} is isochronous: it takes packets`,
      );
    if ((options.stream ?? 0) !== 0)
      throw new UsbError("error", `endpoint ${hex(endpoint)} has no streams`);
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
    q.usable(endpoint);
    const info = q.info as EndpointInfo;
    const buf = this.hc.takeBuffer(Math.max(len, 1));
    try {
      if (typeof data !== "number") buf.u8.set(data);
      const pid = dirIn ? PID_IN : PID_OUT;
      const stages: Stage[] = pieces(buf.phys, len, info.maxPacket).map(
        (p) => ({ pid, ...p, toggle: false }),
      );
      // OUT, a whole number of packets, and a zero-length one is wanted after them.
      if (
        !dirIn &&
        options.zeroPacket === true &&
        len > 0 &&
        len % info.maxPacket === 0
      )
        stages.push({ pid, phys: buf.phys, length: 0, toggle: false });
      const t = q.submit(stages, false, options.shortNotOk === true);
      await this.settled(q, t, options.ms);
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, t.actual) : new Uint8Array(0);
    } finally {
      this.hc.giveBuffer(buf);
    }
  }

  async isochronous(
    endpoint: number,
    packets: number[] | Uint8Array[],
    options: IsoOptions = {},
  ): Promise<IsoResult> {
    if (this.released) throw this.gone();
    await this.clearing.get(endpoint);
    const s = this.endpoints.get(endpoint);
    if (!(s instanceof IsoStream) || s.gone)
      throw new UsbError(
        "error",
        `endpoint ${hex(endpoint)} isn't isochronous${s === undefined ? " (or configured)" : ""}`,
      );
    const dirIn = (endpoint & 0x80) !== 0;
    const info = s.info;
    // A transaction a microframe (up to three packets), or a full speed one's frame.
    const most = Math.min(
      Math.max(info.bytesPerInterval, info.maxPacket),
      this.speed === "high" ? 3072 : 1023,
    );
    const sizes: number[] = [];
    for (const p of packets) {
      if (dirIn !== (typeof p === "number"))
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)}: IN reads lengths, OUT writes bytes`,
        );
      const n = typeof p === "number" ? p : p.length;
      if (n > most)
        throw new UsbError(
          "error",
          `endpoint ${hex(endpoint)} moves at most ${most} bytes an interval (${n} asked)`,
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
    const buf = this.hc.takeBuffer(Math.max(total, 1));
    try {
      if (!dirIn)
        (packets as Uint8Array[]).forEach((p, k) => buf.u8.set(p, offsets[k]));
      const t = s.submit(sizes, offsets, buf, dirIn, options.startFrame);
      await this.settled(s, t, options.ms);
      return t.result as IsoResult;
    } finally {
      this.hc.giveBuffer(buf);
    }
  }

  async cancel(endpoint: number): Promise<void> {
    const why = new UsbError("cancelled", "the transfer was called off");
    if ((endpoint & 0xf) === 0) return this.ep0.callOff(this.ep0.list, why);
    const e = this.endpoints.get(endpoint);
    if (e instanceof Queue) await e.callOff(e.list, why);
    else if (e !== undefined) await e.callOff(e.transfers, why);
  }

  resetEndpoint(endpoint: number): Promise<void> {
    if ((endpoint & 0xf) === 0) {
      // (The default pipe is only ever taken out of a halt.)
      const run = async (): Promise<void> => this.ep0.clearHalt();
      const next = this.busy0.then(run, run);
      this.busy0 = next.catch(() => undefined);
      return next;
    }
    // (Transfers wait for it.)
    const prev = this.clearing.get(endpoint) ?? Promise.resolve();
    const next = prev.then(async () => {
      const e = this.endpoints.get(endpoint);
      if (e instanceof Queue)
        await e.clear(new UsbError("cancelled", "its endpoint was cleared"));
    });
    const gate = next.then(
      () => {},
      () => {},
    );
    this.clearing.set(endpoint, gate);
    void gate.then(() => {
      if (this.clearing.get(endpoint) === gate) this.clearing.delete(endpoint);
    });
    return next;
  }

  /** The controller forgot it (it was reset): what was in flight fails, its memory is others'. */
  forgotten(why: string): void {
    if (this.released) return;
    this.released = true;
    const e = new UsbError("gone", why);
    this.ep0.forget(e);
    for (const x of this.endpoints.values()) x.forget(e);
    this.endpoints.clear();
    this.hc.freeControl.push(this.control0);
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    const why = this.gone();
    const drops = [this.ep0, ...this.endpoints.values()].map((e) =>
      e.drop(why),
    );
    this.endpoints.clear();
    try {
      await Promise.all(drops);
    } finally {
      if (this.address !== 0) this.hc.giveAddress(this.address);
      this.hc.freeControl.push(this.control0);
      this.hc.dropDevice(this);
    }
  }
}

// ---------------------------------------------------------------- companions

/** The PCI slots of EHCI controllers ("0000:00:1d"): each settles once its controller has the ports and handed over what's low or full speed (or failed, or declined). */
const slots = new Map<string, { done: Promise<void>; settle: () => void }>();

function slotOf(segment: number, bus: number, device: number) {
  const key = `${hex(segment, 4).slice(2)}:${hex(bus, 2).slice(2)}:${hex(device, 2).slice(2)}`;
  let s = slots.get(key);
  if (s === undefined) {
    let settle: () => void = () => {};
    const done = new Promise<void>((resolve) => (settle = resolve));
    s = { done, settle };
    slots.set(key, s);
  }
  return s;
}

/** How long a companion waits for its slot's EHCI controller to be probed at all (ms). */
const EHCI_WAIT_MS = 10000;

/**
 * For the driver of a companion controller (a UHCI or OHCI function,
 * uhci.ts and ohci.ts), before it looks at its root ports: settles once
 * the EHCI controller of its PCI slot has taken the ports (CONFIGFLAG)
 * and handed back what's low or full speed, its first look at its ports
 * done; so a companion never enumerates a high speed device at full speed,
 * to lose it a moment later. At once if agent 0 found no EHCI function in
 * the slot, or once it failed or declined. (Companions come first in PCI
 * order, as lower function numbers: EHCI 4.2.)
 */
export async function ehciFirst(dev: Device): Promise<void> {
  const f = dev.pci;
  if (f === null) return;
  if (
    !(await pciFunctions()).some(
      (g) =>
        g.segment === f.segment &&
        g.bus === f.bus &&
        g.device === f.device &&
        g.classCode === 0x0c &&
        g.subclass === 0x03 &&
        g.progIf === 0x20,
    )
  )
    return;
  const late = timer(EHCI_WAIT_MS);
  const gaveUp = await Promise.race([
    slotOf(f.segment, f.bus, f.device).done.then(() => false),
    late.done.then(() => true),
  ]);
  late.cancel();
  if (gaveUp)
    print(
      `usb ${dev.name}: its slot's EHCI controller hasn't started; going on without it`,
    );
}

export const ehciDriver: Driver = {
  name: "ehci",
  matches: [{ pci: { classCode: 0x0c, subclass: 0x03, progIf: 0x20 } }],
  probe(dev): DriverInstance | null {
    const f = dev.pci;
    const slot = f === null ? null : slotOf(f.segment, f.bus, f.device);
    if (!interruptsRunning()) {
      slot?.settle();
      return null;
    }
    let e: Ehci;
    try {
      e = new Ehci(dev);
    } catch (err) {
      slot?.settle();
      throw err;
    }
    const ready = e
      .bringUp()
      .then(
        () => {},
        (err: unknown) => {
          dev.problem = `ehci: ${err instanceof Error ? err.message : String(err)}`;
          print(`ehci ${dev.name}: ${dev.problem}`);
          e.stop();
        },
      )
      .finally(() => slot?.settle());
    return {
      status: () => e.status(),
      remove: () => e.stop(),
      ready,
    };
  },
};
