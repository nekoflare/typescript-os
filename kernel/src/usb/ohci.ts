// The OHCI USB host controller (PCI class 0c/03/10), after OpenHCI 1.0a:
// USB 1.1's full and low speed, on its own or as an EHCI controller's
// companion (EHCI hands it the ports of what isn't high speed: they show
// up here as a connect; its ports go to the core only once its slot's
// EHCI controller has taken theirs, ehci.ts's ehciFirst). Its registers
// are in BAR 0; everything else is in memory, where addresses are 32 bits.
//
// It walks lists of endpoint descriptors (EDs), each with a queue of
// transfer descriptors (TDs) behind it: a control list and a bulk list,
// which it's told have something on them (ControlListFilled,
// BulkListFilled), and the periodic list, which it walks every frame from
// the HCCA's interrupt table: a tree of six levels here, interrupt EDs
// polled every 2^level frames, ahead of the isochronous EDs, which come
// last. Each list starts with a skeleton ED it always skips, so the lists'
// heads never change. A queue ends in a dummy TD (TailP): a transfer's TDs
// go in its place and behind it, then TailP moves to a new dummy, so the
// controller never sees part of one. A general TD moves up to a page of a
// transfer's buffer; an isochronous one (ITD) up to eight packets, a frame
// each.
//
// TDs retire in order, and HeadP says where the controller is: what's
// before it is done. So completions are found by looking at the queues
// once it says it wrote the done queue (WritebackDoneHead), rather than by
// walking the done queue. Any number of transfers may be on a queue. An
// error halts the ED: the transfer fails, and so does what was queued
// after it, until the core clears the endpoint. A short packet halts it
// too where a transfer's buffer goes on past it: the rest is passed over
// (a control transfer goes on with its status stage). One that's called
// off (cancel, a timeout) has its ED skipped for two frames, then its TDs
// are taken off the queue, the toggle kept, and the rest goes on; an ED
// that's dropped is taken off its list the same way (with the control or
// bulk list stopped meanwhile: OHCI 5.2.7.1.2).
//
// Bring-up: take it from SMM (InterruptRouting, OwnershipChangeRequest) or
// the BIOS, reset the bus, reset it, and make it operational within the
// 2 ms the reset allows (the HCCA, the lists, the frame interval); then
// power the ports. A controller that fails later (an unrecoverable error)
// is started again, and its devices enumerated anew, up to three times.
//
// To the USB core (core.ts) it's a HostController (hcd.ts): its root
// ports, and an OhciDevice (an HcDevice) per device, with an ED per
// endpoint. Addresses are its to pick (SET_ADDRESS on the default pipe).
// Controllers that need it are worked around, by their PCI IDs (QUIRKS,
// and the usbhc.quirks= boot option: "1022:7464:nohandoff"). Parts are
// derived from FreeBSD's and OpenBSD's (BSD-2-Clause: ./NOTICES.md).
import { print, timeNow } from "jsos:intrinsics";
import type { Device, Driver, DriverInstance } from "@/hw/device";
import { dmaBarrier, dmaChunk, dmaPages } from "@/hw/dma";
import type { DmaBuffer } from "@/hw/dma";
import { Phys, hex } from "@/hw/io";
import { interruptsRunning } from "@/hw/irq/irq";
import { describeVectors, pciVectors } from "@/hw/pci/msi";
import type { PciVectors } from "@/hw/pci/msi";
import { sleep, timer } from "@/hw/wait";
import { FrameWatch, Repowers, usbAddHost, usbDropHost } from "./core";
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

const REVISION = 0x00;
const CONTROL = 0x04;
const COMMAND_STATUS = 0x08;
const INTR_STATUS = 0x0c;
const INTR_ENABLE = 0x10;
const INTR_DISABLE = 0x14;
const HCCA = 0x18;
const CONTROL_HEAD_ED = 0x20;
const CONTROL_CURRENT_ED = 0x24;
const BULK_HEAD_ED = 0x28;
const BULK_CURRENT_ED = 0x2c;
const FM_INTERVAL = 0x34;
const FM_NUMBER = 0x3c;
const PERIODIC_START = 0x40;
const RH_DESCRIPTOR_A = 0x48;
const RH_STATUS = 0x50;
const RH_PORT_STATUS = 0x54; // + 4 per port, from port 1

// HcControl.
const CTL_CBSR_4 = 3; // four control EDs served to a bulk one
const CTL_PLE = 1 << 2;
const CTL_IE = 1 << 3;
const CTL_CLE = 1 << 4;
const CTL_BLE = 1 << 5;
const CTL_HCFS = 3 << 6;
const HCFS_RESET = 0 << 6;
const HCFS_RESUME = 1 << 6;
const HCFS_OPERATIONAL = 2 << 6;
const CTL_IR = 1 << 8; // interrupts go to SMM
const CTL_RWC = 1 << 9;
/** What HcControl keeps of what it was when it's made operational. */
const CTL_OURS =
  CTL_CBSR_4 | CTL_PLE | CTL_IE | CTL_CLE | CTL_BLE | CTL_HCFS | CTL_IR;

// HcCommandStatus: written 1 to set.
const CMD_HCR = 1 << 0;
const CMD_CLF = 1 << 1;
const CMD_BLF = 1 << 2;
const CMD_OCR = 1 << 3;

// HcInterruptStatus, -Enable and -Disable.
const INT_SO = 1 << 0;
const INT_WDH = 1 << 1;
const INT_SF = 1 << 2;
const INT_RD = 1 << 3;
const INT_UE = 1 << 4;
const INT_FNO = 1 << 5;
const INT_RHSC = 1 << 6;
const INT_OC = 1 << 30;
const INT_MIE = 1 << 31;
const INT_ALL =
  INT_SO | INT_WDH | INT_SF | INT_RD | INT_UE | INT_FNO | INT_RHSC | INT_OC;
/** What it interrupts for: a done queue written, the root hub, a fatal error, the frame number's high bit (so the count is kept past its wraps). */
const INT_OURS = INT_WDH | INT_RHSC | INT_UE | INT_FNO;

// HcFmInterval.
const FI_MASK = 0x3fff;
const FI_DEFAULT = 11999; // 12000 full speed bit times a frame
/** The shortest frame with room for the largest full speed packet (1023 bytes, bit stuffed): one shorter is no frame interval. */
const FI_MIN = 210 + Math.floor((1023 * 8 * 7) / 6);
const FM_FIT = 1 << 31;
/** OHCI 5.4: bit times of a transaction's overhead and the end of the frame, taken off before the 6/7 for bit stuffing. */
const MAX_OVERHEAD = 210;

// HcRhDescriptorA.
const RHA_NDP = 0xff;
const RHA_PSM = 1 << 8; // ports powered each on its own
const RHA_NPS = 1 << 9; // no power switching: always powered
const RHA_OCPM = 1 << 11; // over-current reported per port
const RHA_NOCP = 1 << 12; // no over-current protection

// HcRhStatus.
const RHS_OCI = 1 << 1;
const RHS_LPSC = 1 << 16; // (write) SetGlobalPower
const RHS_OCIC = 1 << 17;

// HcRhPortStatus: each bit means one thing read and does another written 1
// (writing 0 does nothing), so it's never written back as it was read.
const PS_CCS = 1 << 0; // (write) ClearPortEnable
const PS_PES = 1 << 1; // (write) SetPortEnable
const PS_PSS = 1 << 2; // (write) SetPortSuspend
const PS_POCI = 1 << 3; // (write) ClearSuspendStatus: resume
const PS_PRS = 1 << 4; // (write) SetPortReset
const PS_PPS = 1 << 8; // (write) SetPortPower
const PS_LSDA = 1 << 9; // (write) ClearPortPower
const PS_CSC = 1 << 16;
const PS_PESC = 1 << 17;
const PS_PSSC = 1 << 18;
const PS_OCIC = 1 << 19;
const PS_PRSC = 1 << 20;
const PS_CHANGES = PS_CSC | PS_PESC | PS_PSSC | PS_OCIC | PS_PRSC;

// Endpoint descriptors: 16 bytes, 16-byte aligned.
const ED_CONTROL = 0;
const ED_TAIL = 4;
const ED_HEAD = 8;
const ED_NEXT = 12;
const ED_DIR_OUT = 1 << 11;
const ED_DIR_IN = 2 << 11;
const ED_LOW_SPEED = 1 << 13;
const ED_SKIP = 1 << 14;
const ED_ISO = 1 << 15; // its TDs are isochronous ones
const ED_CARRY = 2; // the toggle, in HeadP

// General TDs: 16 bytes, 16-byte aligned (taken 32 at a time here, as
// ITDs are, the rest holding a control transfer's setup packet).
const TD_FLAGS = 0;
const TD_CBP = 4; // where the next byte goes (0: all of it went)
const TD_NEXT = 8;
const TD_BE = 12; // the buffer's last byte
const TD_SETUP = 16;
const TD_ROUNDING = 1 << 18; // a short packet ends it without an error
const DP_SETUP = 0 << 19;
const DP_OUT = 1 << 19;
const DP_IN = 2 << 19;
const TD_DP = 3 << 19;
const TD_TOGGLE_CARRY = 0 << 24; // the toggle from the ED
const TD_DATA0 = 2 << 24;
const TD_DATA1 = 3 << 24;
const TD_TOGGLE_OWN = 2 << 24; // the TD has its own toggle (in bit 24)
const TD_NOT_ACCESSED = 15 << 28; // its condition code before it's tried

// Isochronous TDs: 32 bytes, 32-byte aligned; eight 16-bit offsets, each
// replaced by the packet's status word.
const ITD_BP0 = 4;
const ITD_OFFSETS = 16;
/** An offset not yet used: condition code 111x, x the page (BP0's or BE's). */
const ITD_OFFSET_FRESH = 0xe000;
/** The HCCA's interrupt table, and its size (256 bytes, 256-byte aligned). */
const HCCA_BYTES = 256;

// Condition codes (OHCI 4.3.3).
const CC_NOERROR = 0;
const CC_STALL = 4;
const CC_DATA_OVERRUN = 8;
const CC_DATA_UNDERRUN = 9;
const CC_BUFFER_OVERRUN = 12;
const CC_BUFFER_UNDERRUN = 13;
const CONDITIONS: Record<number, string> = {
  1: "CRC error",
  2: "bit stuffing error",
  3: "data toggle mismatch",
  4: "stall",
  5: "device not responding",
  6: "PID check failure",
  7: "unexpected PID",
  8: "data overrun",
  9: "data underrun",
  12: "buffer overrun",
  13: "buffer underrun",
};

function conditionName(cc: number): string {
  return CONDITIONS[cc] ?? `condition code ${cc}`;
}

function usbStatus(cc: number): UsbStatus {
  switch (cc) {
    case CC_STALL:
      return "stall";
    case CC_DATA_OVERRUN:
      return "babble";
    case CC_DATA_UNDERRUN:
      return "short";
    case CC_BUFFER_OVERRUN:
    case CC_BUFFER_UNDERRUN:
      return "data buffer";
    case 1:
    case 2:
    case 3:
    case 5:
    case 6:
    case 7:
      return "transaction";
  }
  return "error";
}

/** An isochronous packet's status word (OHCI 4.3.2.4): "ok" (a short IN packet is), or what went wrong. */
function packetStatus(cc: number): UsbStatus | "ok" {
  if (cc === CC_NOERROR || cc === CC_DATA_UNDERRUN) return "ok";
  if (cc >= 14) return "missed"; // never tried: its frame went by
  return cc === CC_DATA_OVERRUN ? "overrun" : usbStatus(cc);
}

/** A general TD's bytes: a page, as FreeBSD's (OHCI 1.0a allows two). */
const TD_BYTES = 4096;
/** An ITD's packets. */
const ITD_PACKETS = 8;
/** How far ahead of now an isochronous transfer that's to start as soon as possible is put (frames). */
const ISO_LEAD = 4;
/** Isochronous frames are 16 bits in an ITD: one can be at most so far ahead. */
const ISO_REACH = 0x8000;
/** The interrupt tree's levels: polled every 1, 2, 4, 8, 16, 32 frames. */
const LEVELS = 6;
/** The ports there may be (NDP is 8 bits, but OHCI has registers for 15). */
const MAX_PORTS = 15;
const TWO_32 = 4294967296;

/** What's off about controllers, by their PCI vendor and device IDs. None is known yet: usbhc.quirks= adds them (nohandoff, noportdisable, intx). */
const QUIRKS: Readonly<Record<string, readonly HcQuirk[]>> = {};

/** How long to wait for register changes (ms). */
const TIMEOUT = 1000;
/** How long SMM gets to let go of it (ms), as long as xhci.ts gives its firmware. */
const HANDOFF_MS = 5000;
/** The bus held in reset before the controller is (FreeBSD's 100 ms; USB 2.0 7.1.7.5 asks for 50 at a root port), and resume signalled for a bus the BIOS left suspended (TDRSMDN). */
const BUS_RESET_MS = 100;
const RESUME_MS = 20;
/** A root port's reset lasts 50 ms at least (USB 2.0 7.1.7.5, TDRSTR), of which the controller signals 10 at a time (OHCI 7.4.4); the device is left alone until ROOT_RESET_MS after it began (FreeBSD's). */
const TDRSTR_MS = 50;
const PORT_RESET_MS = 10;
const ROOT_RESET_MS = 200;
/** How many times a controller that failed is started again. */
const RESTARTS = 3;
/** A controller that ran this long since it was started gets its RESTARTS again (ms). */
const RESTART_WINDOW = 10 * 60000;

/** Spins for up to `ms` milliseconds until `done()` (where nothing may wait: the reset's 2 ms, removal). */
function spin(ms: number, done: () => boolean): boolean {
  const until = timeNow() + ms;
  while (!done()) if (timeNow() >= until) return false;
  return true;
}

/** The index of the lowest bit set (`n` nonzero). */
const lowestBit = (n: number): number => 31 - Math.clz32(n & -n);

/** The frames from `from` to `to`, counted on in 32 bits: negative if `to` is before. */
const framesUntil = (from: number, to: number): number => (to - from) | 0;

// ---------------------------------------------------------------- structures

/** A list the controller walks, from a skeleton ED it always skips: the control or bulk list, a level of the interrupt tree, the isochronous EDs. */
type EdList = {
  kind: "control" | "bulk" | "periodic";
  head: DmaBuffer;
  /** What's linked after the head, in order. */
  eds: Endpoint[];
};

/** A TD of a transfer: its memory, the bytes it moves (an ITD: its packets), whether they're data (not a setup or status stage), and whether the controller was sent past it. */
type Td = {
  mem: DmaBuffer;
  bytes: number;
  data: boolean;
  packets: number;
  skipped: boolean;
};

/** A transfer on an endpoint's queue, and what it waits for. */
type Transfer = {
  ep: Endpoint;
  kind: "control" | "normal" | "isochronous";
  tds: Td[];
  /** The bytes its data TDs moved, once it's done. */
  actual: number;
  shortNotOk: boolean;
  /** A short packet ended its data early (a control transfer's status stage is still to come). */
  short: boolean;
  /** Isochronous: each packet's size asked for, then its outcome. */
  sizes: number[];
  results: { status: UsbStatus | "ok"; bytes: number }[];
  /** To be called off with this, once its ED is skipped (a timeout, cancel). */
  doom: UsbError | null;
  done: boolean;
  promise: Promise<void>;
  resolve: () => void;
  reject: (e: Error) => void;
};

/** An endpoint as the controller has it: its ED, on one of the lists, and the transfers on the ED's queue. */
class Endpoint {
  /** The ED's first word (sKip aside): the address, endpoint, direction, speed, format, packet size. */
  control = 0;
  skipped = false;
  /** The TD TailP points to: the next transfer's first. */
  dummy: DmaBuffer;
  /** Its transfers, in the order they're on the queue (those that failed with a halt stay there until it's cleared). */
  readonly list: Transfer[] = [];
  /** It halted on an error (its H bit): nothing more goes until it's cleared. */
  halted = false;
  /** Dropped: it's off its list, or being taken off. */
  gone = false;
  /** Its memory went back (it was taken off, or the controller forgot it): nothing's written there any more. */
  freed = false;
  /** Called-off transfers taken off, and clearing, one after another. */
  sweeping: Promise<void> = Promise.resolve();
  /** Being cleared (resetEndpoint): transfers wait for it. */
  clearing: Promise<void> | null = null;
  /** Isochronous: the frame after the last packet queued (null: nothing is). */
  nextFrame: number | null = null;

  constructor(
    readonly ed: DmaBuffer,
    readonly info: EndpointInfo,
    readonly where: EdList,
    dummy: DmaBuffer,
    /** The default pipe's packet size changes once the device descriptor says it. */
    public maxPacket: number,
  ) {
    this.dummy = dummy;
  }

  get address(): number {
    return this.info.address;
  }

  get iso(): boolean {
    return this.info.type === XFER_ISOCHRONOUS;
  }
}

/** The bytes a retired general TD moved: what's left from CurrentBufferPointer to BufferEnd, which may be on the next page (OHCI 4.3.1.3.1), taken off. */
function moved(td: Td): number {
  const cbp = td.mem.r32(TD_CBP);
  if (cbp === 0) return td.bytes;
  const be = td.mem.r32(TD_BE);
  const page = ((be ^ cbp) & ~0xfff) !== 0 ? 0x1000 : 0;
  const left = page + (be & 0xfff) - (cbp & 0xfff) + 1;
  return td.bytes - Math.min(left, td.bytes);
}

/** A buffer's pieces for general TDs: up to a page of whole packets each (the last may be short), at least one. */
function pieces(len: number, maxPacket: number): number[] {
  const most = TD_BYTES - (TD_BYTES % maxPacket);
  const out: number[] = [];
  for (let off = 0; off < len; off += most) out.push(Math.min(most, len - off));
  return out.length === 0 ? [0] : out;
}

// ---------------------------------------------------------------- the controller

export class Ohci implements HostController {
  readonly regs: Phys;
  readonly name: string;
  /** OpenHCI's revision, BCD (0x10: 1.0). */
  readonly revision: number;
  /** What's off about it (QUIRKS, and the usbhc.quirks= boot option). */
  readonly quirks: Set<HcQuirk>;
  onPortChange: ((port: number) => void) | null = null;
  private maxPorts = 0;
  /** How its ports are powered and protected (HcRhDescriptorA). */
  private descA = 0;
  private irq: PciVectors | null = null;
  private hcca: DmaBuffer | null = null;
  private control: EdList | null = null;
  private bulk: EdList | null = null;
  /** The interrupt tree: level n is polled every 2^n frames; level 0 leads to the isochronous list. */
  private levels: EdList[] = [];
  private iso: EdList | null = null;
  /** What HcControl is written with, but the list enables. */
  private controlWord = 0;
  /** Control and bulk EDs being taken off their list: it's stopped meanwhile. */
  private removing = { control: 0, bulk: 0 };
  /** The endpoints there are, and the devices. */
  readonly endpoints = new Set<Endpoint>();
  readonly devices = new Set<OhciDevice>();
  /** USB addresses in use. */
  private readonly addresses = new Set<number>();
  /** TDs, EDs and transfer buffers let go of, for others. */
  private readonly freeTds: DmaBuffer[] = [];
  private readonly freeEds: DmaBuffer[] = [];
  private readonly freeBuffers = new Map<number, DmaBuffer[]>();
  /** The frame count: HcFmNumber when it was last looked at, and the frames before its last wrap. */
  private frameLast = 0;
  private frameBase = 0;
  /** How many times each port's connection changed (CSC), and how many of them the core was told. */
  private readonly connectChanges: number[] = [];
  private readonly connectSeen: number[] = [];
  private state = "starting";
  private restarts = 0;
  private restarting = false;
  /** When it was last started. */
  private runningSince = 0;
  /** When ports that lost their power to over-currents get it back. */
  private readonly repowers: Repowers;
  private starting = false;
  /** Removed: nothing is done any more. */
  private dead = false;
  /** How many times it forgot everything it had (it was reset, or removed). */
  private generation = 0;
  /** How many interrupts it has had (the Devices app). */
  interruptCount = 0;

  constructor(readonly dev: Device) {
    this.name = `ohci ${dev.name}`;
    this.repowers = new Repowers(this.name);
    dev.pciEnable(false); // its BAR decodes (bus mastering waits for the reset)
    this.regs = dev.memBar(0);
    const rev = this.regs.u32(REVISION);
    if (rev === 0xffffffff) throw new Error("it doesn't answer");
    this.revision = rev & 0xff;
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
    for (let p = 0; p <= MAX_PORTS; p++) {
      this.connectChanges.push(0);
      this.connectSeen.push(0);
    }
  }

  private r(reg: number): number {
    return this.regs.u32(reg);
  }

  private w(reg: number, v: number): void {
    this.regs.w32(reg, v >>> 0);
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
      const v = this.r(reg);
      if (v === 0xffffffff) throw new Error("it doesn't answer (removed?)");
      if ((v & mask) === value >>> 0) return;
      if (waited >= ms) throw new Error(`timed out waiting for ${what}`);
      await this.pause(1);
    }
  }

  /**
   * Takes it from the firmware (OHCI 5.1.1.3): SMM, which has its
   * interrupts, is asked to let go (an ownership change); a bus the BIOS
   * left suspended is resumed. Then the bus is reset, which some
   * controllers need before they start, as FreeBSD's notes.
   */
  private async fromFirmware(): Promise<void> {
    const ctl = this.r(CONTROL);
    if ((ctl & CTL_IR) !== 0 && !this.quirks.has("nohandoff")) {
      // (The request interrupts SMM only if it's unmasked, OHCI 6.5.8, and
      // MasterInterruptEnable is a condition of every interrupt, 7.1.5.)
      this.w(INTR_ENABLE, INT_OC | INT_MIE);
      this.w(COMMAND_STATUS, CMD_OCR);
      try {
        await this.until(CONTROL, CTL_IR, 0, "SMM to let go", HANDOFF_MS);
      } catch {
        this.alive();
        print(`${this.name}: SMM kept it; taking it anyway`);
      }
    } else if (
      (ctl & CTL_HCFS) !== HCFS_RESET &&
      (ctl & CTL_HCFS) !== HCFS_OPERATIONAL
    ) {
      this.w(CONTROL, (ctl & ~CTL_HCFS) | HCFS_RESUME);
      await this.pause(RESUME_MS);
    }
    this.w(INTR_DISABLE, INT_ALL | INT_MIE);
    this.w(CONTROL, (this.r(CONTROL) & CTL_RWC) | HCFS_RESET);
    await this.pause(BUS_RESET_MS);
  }

  /** A skeleton ED: always skipped, there to head a list. */
  private skeleton(): DmaBuffer {
    const ed = dmaChunk(16, 16, true);
    ed.w32(ED_CONTROL, ED_SKIP);
    return ed;
  }

  /**
   * The lists, empty: the skeletons made once and linked as the schedule
   * has them, the interrupt table pointing frame n to level ctz(n) (frame
   * 0 to the top), from where it goes down level by level to the
   * isochronous list.
   */
  private schedule(): DmaBuffer {
    if (this.hcca === null) {
      this.hcca = dmaChunk(HCCA_BYTES, HCCA_BYTES, true);
      this.control = { kind: "control", head: this.skeleton(), eds: [] };
      this.bulk = { kind: "bulk", head: this.skeleton(), eds: [] };
      this.iso = { kind: "periodic", head: this.skeleton(), eds: [] };
      for (let l = 0; l < LEVELS; l++)
        this.levels.push({ kind: "periodic", head: this.skeleton(), eds: [] });
    }
    const hcca = this.hcca;
    hcca.clear();
    for (const list of this.lists()) {
      list.eds.length = 0;
      list.head.w32(ED_NEXT, 0);
    }
    for (let l = 1; l < LEVELS; l++)
      this.levels[l].head.w32(ED_NEXT, this.levels[l - 1].head.phys);
    this.levels[0].head.w32(ED_NEXT, (this.iso as EdList).head.phys);
    for (let i = 0; i < 32; i++) {
      const level = i === 0 ? LEVELS - 1 : Math.min(lowestBit(i), LEVELS - 1);
      hcca.w32(i * 4, this.levels[level].head.phys);
    }
    return hcca;
  }

  private lists(): EdList[] {
    return [
      this.control as EdList,
      this.bulk as EdList,
      this.iso as EdList,
      ...this.levels,
    ];
  }

  async start(): Promise<void> {
    this.dev.pciEnable(true);
    if (this.irq === null)
      this.irq = pciVectors(this.dev, "ohci", () => this.service(), {
        max: 1,
        kinds: this.quirks.has("intx") ? ["intx"] : undefined,
      });
    await this.fromFirmware();
    let fi = this.r(FM_INTERVAL) & FI_MASK;
    if (fi < FI_MIN) fi = FI_DEFAULT;
    const hcca = this.schedule();
    this.removing = { control: 0, bulk: 0 };
    dmaBarrier();
    // Its reset takes at most 10 us, and leaves it suspended, which it may
    // stay for 2 ms at most (OHCI 5.1.1.4): from here it's made
    // operational without waiting on anything.
    this.w(COMMAND_STATUS, CMD_HCR);
    if (!spin(TIMEOUT, () => (this.r(COMMAND_STATUS) & CMD_HCR) === 0))
      throw new Error("its reset didn't end");
    this.w(HCCA, hcca.phys);
    this.w(CONTROL_HEAD_ED, (this.control as EdList).head.phys);
    this.w(BULK_HEAD_ED, (this.bulk as EdList).head.phys);
    this.w(CONTROL_CURRENT_ED, 0);
    this.w(BULK_CURRENT_ED, 0);
    this.w(INTR_DISABLE, INT_ALL | INT_MIE);
    this.w(INTR_STATUS, INT_ALL);
    this.w(INTR_ENABLE, INT_OURS | INT_MIE);
    this.controlWord =
      (this.r(CONTROL) & ~CTL_OURS) | CTL_CBSR_4 | HCFS_OPERATIONAL;
    this.listEnables();
    // Its frame interval again, which it ignores until it's operational
    // (as FreeBSD's): with the largest full speed packet a frame has room
    // for, and the periodic lists started 90% of the way into a frame.
    const fit = (this.r(FM_INTERVAL) & FM_FIT) ^ FM_FIT;
    this.w(
      FM_INTERVAL,
      fit | (Math.floor(((fi - MAX_OVERHEAD) * 6) / 7) << 16) | fi,
    );
    this.w(PERIODIC_START, Math.floor((fi * 9) / 10));
    this.frameLast = 0;
    this.frameBase = 0;
    await this.powerPorts();
    this.state = "running";
  }

  /**
   * Powers the ports: globally (with NOCP set meanwhile, against a chip's
   * bug, as FreeBSD's does), and each one that's switched on its own.
   * An AMD-756 may say it has no ports at first: it's asked again. Then
   * the ports get their PowerOnToPowerGoodTime (at least USB 2.0
   * 7.1.7.3's 20 ms).
   */
  private async powerPorts(): Promise<void> {
    let a = this.r(RH_DESCRIPTOR_A);
    this.w(RH_DESCRIPTOR_A, a | RHA_NOCP);
    this.w(RH_STATUS, RHS_LPSC);
    await this.pause(5);
    this.w(RH_DESCRIPTOR_A, a);
    for (let i = 0; i < 10 && (a & RHA_NDP) === 0; i++) {
      await this.pause(5);
      a = this.r(RH_DESCRIPTOR_A);
    }
    this.descA = a;
    this.maxPorts = Math.min(a & RHA_NDP, MAX_PORTS);
    if (this.perPortPower)
      for (let p = 1; p <= this.maxPorts; p++) this.portWrite(p, PS_PPS);
    await this.pause(Math.max((a >>> 24) * 2, 20));
  }

  private get perPortPower(): boolean {
    return (this.descA & (RHA_NPS | RHA_PSM)) === RHA_PSM;
  }

  /** HcControl: operational, every list on but those an ED is being taken off. */
  private listEnables(): void {
    let ctl = this.controlWord | CTL_PLE | CTL_IE | CTL_CLE | CTL_BLE;
    if (this.removing.control > 0) ctl &= ~CTL_CLE;
    if (this.removing.bulk > 0) ctl &= ~CTL_BLE;
    this.w(CONTROL, ctl);
  }

  /** The frame (1 ms) it's in: HcFmNumber (16 bits), counted on past its wraps (looked at at least every 32 s: FrameNumberOverflow interrupts). */
  frameNumber(): number {
    const f = this.r(FM_NUMBER) & 0xffff;
    if (f < this.frameLast)
      this.frameBase = (this.frameBase + 0x10000) % TWO_32;
    this.frameLast = f;
    return (this.frameBase + f) % TWO_32;
  }

  /** Until `n` frames have begun: after that the controller isn't on an ED it may have been on. One whose frame number stands still has stopped without a word (it was reset, or lost its power), and is started again: its endpoints are forgotten then. */
  async frames(n = 2): Promise<void> {
    const from = this.frameNumber();
    for (const watch = new FrameWatch(); ;) {
      const now = this.frameNumber();
      if (this.dead || framesUntil(from, now) >= n) return;
      if (watch.stopped(now)) return void this.restart("its frames stopped");
      await sleep(1);
    }
  }

  /**
   * The interrupt: what it says is acknowledged and seen to, with its
   * interrupts off meanwhile: MSI is only sent as there's something to
   * interrupt for, so what's set after the status is read is only told of
   * if they come on again after.
   */
  service(): void {
    if (this.hcca === null || this.dead) return;
    const sts = this.r(INTR_STATUS);
    if (sts === 0xffffffff) {
      print(`${this.name}: it doesn't answer: removed?`);
      this.stop("it doesn't answer");
      return;
    }
    const now = sts & INT_OURS;
    if (now === 0) return; // (another device's, on a shared line)
    this.interruptCount++;
    this.w(INTR_DISABLE, INT_MIE);
    // (Cleared first: what's done after this is said again.)
    this.w(INTR_STATUS, now);
    if ((this.r(CONTROL) & CTL_HCFS) !== HCFS_OPERATIONAL && !this.starting) {
      void this.restart("it was reset");
      return;
    }
    if (now & INT_UE) {
      print(`${this.name}: unrecoverable error`);
      void this.restart("unrecoverable error");
      return;
    }
    this.frameNumber();
    if (now & INT_WDH)
      for (const ep of [...this.endpoints])
        if (ep.list.length > 0 && !ep.gone) this.scan(ep);
    if (now & INT_RHSC) this.rootHubChanged();
    this.w(INTR_ENABLE, INT_MIE);
  }

  // ------------------------------------------------ root hub

  get ports(): number {
    return this.maxPorts;
  }

  portStatus(n: number): number {
    return this.r(RH_PORT_STATUS + (n - 1) * 4);
  }

  /** Writes port `n`'s register: only `bits` (each a command) are 1. */
  private portWrite(n: number, bits: number): void {
    this.w(RH_PORT_STATUS + (n - 1) * 4, bits);
  }

  /** The root hub's change bits: cleared and seen to, and the core told which ports changed. */
  private rootHubChanged(): void {
    const rs = this.r(RH_STATUS);
    const global = (rs & RHS_OCIC) !== 0;
    if (global) {
      this.w(RH_STATUS, RHS_OCIC);
      print(
        `${this.name}: ${rs & RHS_OCI ? "over-current" : "over-current gone"}`,
      );
      if ((rs & RHS_OCI) === 0) void this.repower(0, this.repowers.delay(0));
    }
    for (let p = 1; p <= this.maxPorts; p++) {
      const v = this.portStatus(p);
      if ((v & PS_CHANGES) === 0 && !global) continue;
      this.portEvent(p, v);
      this.onPortChange?.(p);
    }
  }

  /** A port's change bits: cleared, and what they mean seen to (power back after an over-current). */
  private portEvent(n: number, v: number): void {
    if (v & PS_CSC) this.connectChanges[n]++;
    if (v & PS_CHANGES) this.portWrite(n, v & PS_CHANGES);
    if (v & PS_OCIC) {
      print(
        `${this.name}: port ${n}: ${v & PS_POCI ? "over-current" : "over-current gone"}`,
      );
      if ((v & PS_POCI) === 0) void this.repower(n, this.repowers.delay(n));
    }
  }

  /** A port (0: all of them) lost its power to an over-current: it gets it back once that's over, `wait` ms after. */
  private async repower(n: number, wait: number): Promise<void> {
    await sleep(100 + wait);
    if (this.dead || (this.descA & RHA_NPS) !== 0) return;
    if (this.r(RH_STATUS) & RHS_OCI) return;
    this.repowers.powered(n);
    if (n === 0 || !this.perPortPower) this.w(RH_STATUS, RHS_LPSC);
    if (!this.perPortPower) return;
    const ports =
      n === 0 ? Array.from({ length: this.maxPorts }, (_, i) => i + 1) : [n];
    for (const p of ports)
      if ((this.portStatus(p) & (PS_PPS | PS_POCI)) === 0)
        this.portWrite(p, PS_PPS);
  }

  private overCurrent(v: number): boolean {
    if (this.descA & RHA_NOCP) return false;
    if (this.descA & RHA_OCPM) return (v & PS_POCI) !== 0;
    return (this.r(RH_STATUS) & RHS_OCI) !== 0;
  }

  portState(port: number): PortState {
    const v = this.portStatus(port);
    // A change the interrupt saw (it clears CSC) or one that's there now.
    if (v & PS_CSC) {
      this.connectChanges[port]++;
      this.portWrite(port, PS_CSC);
    }
    const changed = this.connectChanges[port] !== this.connectSeen[port];
    this.connectSeen[port] = this.connectChanges[port];
    const connected = (v & PS_CCS) !== 0;
    return {
      connected,
      enabled: (v & PS_PES) !== 0,
      speed: connected ? (v & PS_LSDA ? "low" : "full") : null,
      suspended: (v & PS_PSS) !== 0,
      overCurrent: this.overCurrent(v),
      changed,
    };
  }

  portProtocol(): string {
    return "USB 1.1";
  }

  portPower(): number {
    return 500;
  }

  async resetPort(port: number): Promise<UsbSpeed | null> {
    if ((this.portStatus(port) & PS_CCS) === 0) return null;
    const began = timeNow();
    // One reset of the controller's after another: the gaps between them are to be shorter than 3 ms, so the end of each is spun for.
    do {
      this.portWrite(port, PS_PRS);
      await sleep(PORT_RESET_MS - 2);
      if (!spin(PORT_RESET_MS, () => (this.portStatus(port) & PS_PRS) === 0))
        return null;
      if ((this.portStatus(port) & PS_CCS) === 0) return null;
    } while (timeNow() - began < TDRSTR_MS);
    this.portWrite(port, PS_PRSC);
    await sleep(ROOT_RESET_MS - (timeNow() - began));
    const v = this.portStatus(port);
    if ((v & PS_CCS) === 0 || (v & PS_PES) === 0) return null;
    return v & PS_LSDA ? "low" : "full";
  }

  async disablePort(port: number): Promise<void> {
    if (!this.quirks.has("noportdisable")) this.portWrite(port, PS_CCS);
  }

  async suspendPort(port: number): Promise<void> {
    if ((this.portStatus(port) & PS_PES) === 0)
      throw new UsbError("gone", `port ${port} isn't enabled`);
    this.portWrite(port, PS_PSS);
    for (let waited = 0; (this.portStatus(port) & PS_PSS) === 0; waited++) {
      if (waited >= 50)
        throw new UsbError("error", `port ${port} didn't suspend`);
      await sleep(1);
    }
  }

  /** The controller signals resume for 20 ms, then the low speed EOP and 3 ms of resynchronization, and says so (PSSC). */
  async resumePort(port: number): Promise<void> {
    if ((this.portStatus(port) & PS_PSS) === 0) return;
    this.portWrite(port, PS_POCI);
    for (let waited = 0; this.portStatus(port) & PS_PSS; waited++) {
      if (waited >= 100)
        throw new UsbError("error", `port ${port} didn't resume`);
      await sleep(1);
    }
    this.portWrite(port, PS_PSSC);
    await sleep(10); // TRSMRCY
  }

  // ------------------------------------------------ devices and memory

  async newDevice(
    route: UsbRoute,
    speed: UsbSpeed,
    maxPacket0: number,
  ): Promise<HcDevice> {
    if (this.dead || this.hcca === null)
      throw new UsbError("gone", "the controller isn't running");
    if (speed !== "low" && speed !== "full")
      throw new UsbError("error", `a ${speed} speed device on a USB 1.1 bus`);
    const d = new OhciDevice(this, speed, maxPacket0);
    this.devices.add(d);
    return d;
  }

  /** A USB address no device has. */
  takeAddress(): number {
    for (let a = 1; a < 128; a++)
      if (!this.addresses.has(a)) {
        this.addresses.add(a);
        return a;
      }
    throw new UsbError("error", "all 127 addresses are taken");
  }
  giveAddress(a: number): void {
    this.addresses.delete(a);
  }

  /** A TD's memory (32 bytes: a general TD and its setup packet, or an ITD). */
  takeTd(): DmaBuffer {
    return this.freeTds.pop() ?? dmaChunk(32, 32, true);
  }
  giveTd(m: DmaBuffer): void {
    this.freeTds.push(m);
  }

  /** A buffer for a transfer of up to `bytes` (a power of two from 4 KiB: contiguous, page aligned). */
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

  /** An endpoint, its ED linked on the list it goes on (control, bulk, its level of the interrupt tree, isochronous), skipped until it's said otherwise. */
  addEndpoint(
    info: EndpointInfo,
    address: number,
    speed: UsbSpeed,
    maxPacket: number,
  ): Endpoint {
    const where =
      info.type === XFER_CONTROL
        ? (this.control as EdList)
        : info.type === XFER_BULK
          ? (this.bulk as EdList)
          : info.type === XFER_ISOCHRONOUS
            ? (this.iso as EdList)
            : this.levels[
                Math.max(0, Math.min(info.periodLog2 - 3, LEVELS - 1))
              ];
    const ed = this.freeEds.pop() ?? dmaChunk(16, 16, true);
    const dummy = this.takeTd();
    const ep = new Endpoint(ed, info, where, dummy, maxPacket);
    ep.control =
      (info.type === XFER_CONTROL
        ? 0
        : info.address & 0x80
          ? ED_DIR_IN
          : ED_DIR_OUT) |
      (speed === "low" ? ED_LOW_SPEED : 0) |
      (info.type === XFER_ISOCHRONOUS ? ED_ISO : 0);
    this.edAddress(ep, address);
    ed.w32(ED_TAIL, dummy.phys);
    ed.w32(ED_HEAD, dummy.phys);
    // Linked after its list's head, where the controller finds it next time round.
    ed.w32(ED_NEXT, where.head.r32(ED_NEXT));
    dmaBarrier();
    where.head.w32(ED_NEXT, ed.phys);
    where.eds.unshift(ep);
    this.endpoints.add(ep);
    return ep;
  }

  /** The ED's address, endpoint number and packet size, as the endpoint has them now (with nothing on its queue, or it skipped). */
  edAddress(ep: Endpoint, address: number): void {
    ep.control =
      (ep.control & (ED_DIR_IN | ED_DIR_OUT | ED_LOW_SPEED | ED_ISO)) |
      (address & 0x7f) |
      ((ep.address & 0xf) << 7) |
      ((ep.maxPacket & 0x7ff) << 16);
    this.writeEd(ep);
  }

  private writeEd(ep: Endpoint): void {
    if (ep.freed) return;
    dmaBarrier();
    ep.ed.w32(ED_CONTROL, (ep.control | (ep.skipped ? ED_SKIP : 0)) >>> 0);
  }

  /** Skips the ED, or not: skipped, two frames on, the controller leaves its queue alone (OHCI 5.2.7.1.3). */
  skip(ep: Endpoint, on: boolean): void {
    ep.skipped = on;
    this.writeEd(ep);
  }

  /** Tells the controller a control or bulk queue has something new: it doesn't look at the list again until it's told (OHCI 7.2: ControlListFilled, BulkListFilled). */
  filled(ep: Endpoint): void {
    if (ep.where.kind === "control") this.w(COMMAND_STATUS, CMD_CLF);
    else if (ep.where.kind === "bulk") this.w(COMMAND_STATUS, CMD_BLF);
  }

  /**
   * Takes an endpoint away: its ED off its list, then, once the
   * controller can't be on it (the control or bulk list stopped
   * meanwhile, its current ED forgotten: OHCI 5.2.7.1.2), what was on its
   * queue that hadn't finished fails with `why`, and its memory is
   * others'.
   */
  async removeEndpoint(ep: Endpoint, why: UsbError): Promise<void> {
    if (ep.gone) return;
    ep.gone = true;
    this.skip(ep, true);
    const list = ep.where;
    const i = list.eds.indexOf(ep);
    if (i >= 0) {
      const prev = i === 0 ? list.head : list.eds[i - 1].ed;
      prev.w32(ED_NEXT, ep.ed.r32(ED_NEXT));
      list.eds.splice(i, 1);
      dmaBarrier();
    }
    const kind = list.kind;
    if (kind !== "periodic" && !this.dead) {
      this.removing[kind]++;
      this.listEnables();
    }
    await this.frames();
    // (Forgotten meanwhile, the controller reset: that let go of it all.)
    if (ep.freed) return;
    if (kind !== "periodic" && !this.dead) {
      this.w(kind === "control" ? CONTROL_CURRENT_ED : BULK_CURRENT_ED, 0);
      this.removing[kind]--;
      this.listEnables();
      this.w(COMMAND_STATUS, CMD_CLF | CMD_BLF);
    }
    if (!this.dead) this.scan(ep);
    this.free(ep, why);
  }

  /** An endpoint the controller isn't on any more: what's on its queue fails with `why`, its memory goes back. */
  private free(ep: Endpoint, why: UsbError): void {
    ep.gone = true;
    this.dropQueue(ep, why);
    ep.freed = true;
    this.endpoints.delete(ep);
    this.giveTd(ep.dummy);
    this.freeEds.push(ep.ed);
  }

  /** What's on an endpoint's queue fails with `why` (what hadn't already), its TDs freed: the controller isn't on them. */
  dropQueue(ep: Endpoint, why: UsbError): void {
    for (const t of ep.list.splice(0)) {
      for (const td of t.tds) this.giveTd(td.mem);
      if (t.done) continue;
      t.done = true;
      t.reject(why);
    }
  }

  /** The endpoint's queue emptied (what was on it fails with `why`) and its HeadP at the dummy, out of a halt, with DATA0 next: it's halted or skipped. */
  clearQueue(ep: Endpoint, why: UsbError): void {
    this.dropQueue(ep, why);
    ep.ed.w32(ED_HEAD, ep.dummy.phys);
    ep.halted = false;
    ep.nextFrame = null;
    dmaBarrier();
  }

  // ------------------------------------------------ transfers

  /** A new transfer on `ep`, to be queued at once: throws if nothing may go on it now. */
  newTransfer(
    ep: Endpoint,
    kind: Transfer["kind"],
    shortNotOk: boolean,
  ): Transfer {
    if (ep.gone)
      throw new UsbError(
        "cancelled",
        `endpoint ${hex(ep.address)} was configured anew`,
      );
    if (ep.halted)
      throw new UsbError(
        "stall",
        `endpoint ${hex(ep.address)} is halted (it stalled)`,
      );
    let resolve: () => void = () => {};
    let reject: (e: Error) => void = () => {};
    const promise = new Promise<void>((y, n) => {
      resolve = y;
      reject = n;
    });
    return {
      ep,
      kind,
      tds: [],
      actual: 0,
      shortNotOk,
      short: false,
      sizes: [],
      results: [],
      doom: null,
      done: false,
      promise,
      resolve,
      reject,
    };
  }

  /** A TD for `t`: the endpoint's dummy for its first (it's made the controller's last, by TailP), new ones after it, linked. */
  addTd(t: Transfer, bytes: number, data: boolean, packets = 0): DmaBuffer {
    const mem = t.tds.length === 0 ? t.ep.dummy : this.takeTd();
    if (t.tds.length > 0) t.tds[t.tds.length - 1].mem.w32(TD_NEXT, mem.phys);
    t.tds.push({ mem, bytes, data, packets, skipped: false });
    return mem;
  }

  /** `t`'s TDs are written: a new dummy goes after them, and TailP to it, which hands them over. */
  queue(t: Transfer): void {
    const ep = t.ep;
    const dummy = this.takeTd();
    t.tds[t.tds.length - 1].mem.w32(TD_NEXT, dummy.phys);
    ep.dummy = dummy;
    ep.list.push(t);
    dmaBarrier();
    ep.ed.w32(ED_TAIL, dummy.phys);
    dmaBarrier();
    this.filled(ep);
  }

  /** `t` is done (or failed, with `why`): off its endpoint's queue, its TDs freed. */
  private settle(t: Transfer, why?: UsbError): void {
    const list = t.ep.list;
    const i = list.indexOf(t);
    if (i >= 0) list.splice(i, 1);
    for (const td of t.tds) this.giveTd(td.mem);
    if (t.ep.iso && list.length === 0) t.ep.nextFrame = null;
    t.done = true;
    if (why === undefined) t.resolve();
    else t.reject(why);
  }

  /**
   * What the controller did with `ep`'s queue since it was last looked
   * at: the transfers it's past settle, in order.
   */
  scan(ep: Endpoint): void {
    while (!ep.halted && ep.list.length > 0) {
      const t = ep.list[0];
      if (!(t.kind === "isochronous" ? this.isoProgress(t) : this.progress(t)))
        return;
    }
  }

  /** Where the controller is on `ep`'s queue (HeadP), and its halt and toggle bits. */
  private head(ep: Endpoint): { at: number; carry: number } {
    dmaBarrier();
    const h = ep.ed.r32(ED_HEAD);
    return { at: (h & ~0xf) >>> 0, carry: h & ED_CARRY };
  }

  /** Points `ep`'s HeadP at `at` (its halt cleared), with the toggle `carry`: it's halted or skipped. */
  private headTo(ep: Endpoint, at: number, carry: number): void {
    ep.ed.w32(ED_HEAD, (at | carry) >>> 0);
    dmaBarrier();
    this.filled(ep);
  }

  /** Where the controller goes after `t`: the next transfer's first TD, or the dummy. */
  private after(t: Transfer): number {
    const list = t.ep.list;
    const next = list[list.indexOf(t) + 1];
    return next === undefined ? t.ep.dummy.phys : next.tds[0].mem.phys;
  }

  /**
   * A control, bulk or interrupt transfer at the head of its queue: what
   * its retired TDs (those before HeadP) say. Whether it left the queue.
   */
  private progress(t: Transfer): boolean {
    const ep = t.ep;
    const h = this.head(ep);
    const k = t.tds.findIndex((td) => td.mem.phys === h.at);
    const retired = k < 0 ? t.tds.length : k;
    for (let j = 0; j < retired; j++) {
      const td = t.tds[j];
      if (td.skipped) continue;
      const cc = td.mem.r32(TD_FLAGS) >>> 28;
      // (The short packet that ended the data stage, which was seen to.)
      if (cc === CC_NOERROR || (cc === CC_DATA_UNDERRUN && t.short)) continue;
      return this.failedTd(t, j, cc, h.carry);
    }
    if (k >= 0) return false;
    t.actual = this.bytes(t);
    this.settle(t);
    return true;
  }

  private bytes(t: Transfer): number {
    let n = 0;
    for (const td of t.tds) if (td.data && !td.skipped) n += moved(td);
    return n;
  }

  /**
   * TD `j` of `t` retired with condition `cc`, and halted the ED. A short
   * packet where more was to come (the TD didn't round) ends the data:
   * the controller is sent on to the status stage, or the next transfer.
   * Anything else fails the transfer: the default pipe is taken out of the
   * halt at once (the next setup packet clears a stall), another endpoint
   * stays halted, with what was queued after failing too.
   */
  private failedTd(t: Transfer, j: number, cc: number, carry: number): boolean {
    const ep = t.ep;
    const td = t.tds[j];
    const dirIn = (td.mem.r32(TD_FLAGS) & TD_DP) === DP_IN;
    if (cc === CC_DATA_UNDERRUN && td.data && dirIn) {
      const last = t.tds.length - 1;
      for (let s = j + 1; s < (t.kind === "control" ? last : last + 1); s++)
        t.tds[s].skipped = true;
      t.short = true;
      if (t.kind === "control") {
        this.headTo(ep, t.tds[last].mem.phys, carry);
        return false;
      }
      this.headTo(ep, this.after(t), carry);
      t.actual = this.bytes(t);
      this.settle(
        t,
        t.shortNotOk ? new UsbError("short", "a short packet") : undefined,
      );
      return true;
    }
    const why = new UsbError(usbStatus(cc), conditionName(cc));
    if (t.kind === "control") {
      this.clearQueue(ep, why);
      return true;
    }
    this.failHalted(ep, t, why);
    return false;
  }

  /** The endpoint halted on `failed`: it fails, and so does everything after it; nothing more goes until it's cleared (its TDs stay on the queue till then). */
  private failHalted(ep: Endpoint, failed: Transfer, why: UsbError): void {
    ep.halted = true;
    for (const u of ep.list) {
      if (u.done) continue;
      u.done = true;
      u.reject(
        u === failed
          ? why
          : (u.doom ?? new UsbError(why.status, `${why.message}, before it`)),
      );
    }
  }

  /** An isochronous transfer at the head of its queue: done once HeadP is past its ITDs (they never halt it), each packet as its status word says. */
  private isoProgress(t: Transfer): boolean {
    const h = this.head(t.ep);
    if (t.tds.some((td) => td.mem.phys === h.at)) return false;
    let p = 0;
    for (const td of t.tds)
      for (let i = 0; i < td.packets; i++, p++) {
        const psw = td.mem.r32(ITD_OFFSETS + (i >> 1) * 4) >>> ((i & 1) * 16);
        const status = packetStatus((psw >>> 12) & 0xf);
        t.results.push({
          status,
          bytes: status === "ok" ? Math.min(psw & 0x7ff, t.sizes[p]) : 0,
        });
      }
    this.settle(t);
    return true;
  }

  /** Waits for `t`; one that takes longer than `ms` is called off ("timeout"). */
  async settled(t: Transfer, ms: number | undefined): Promise<void> {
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

  /** Calls `ts` (on one endpoint) off with `why`: once its ED is skipped, they're taken off its queue and fail. */
  callOff(ts: Transfer[], why: UsbError): Promise<void> {
    const live = ts.filter((t) => !t.done);
    if (live.length === 0) return Promise.resolve();
    for (const t of live) t.doom ??= why;
    return this.sweep(live[0].ep, false);
  }

  /**
   * One after another on an endpoint: what was called off taken off its
   * queue, or (`clear`) the whole queue emptied and its toggle back at
   * DATA0. A halted ED needs no skipping; another is skipped for two
   * frames first, and what finished meanwhile settles as it did.
   */
  sweep(ep: Endpoint, clear: boolean): Promise<void> {
    const run = async (): Promise<void> => {
      if (ep.gone) return;
      if (!clear && !ep.list.some((t) => !t.done && t.doom !== null)) return;
      const halted = ep.halted;
      if (!halted) {
        this.skip(ep, true);
        await this.frames();
        if (ep.gone) return;
        this.scan(ep);
      }
      if (clear)
        this.clearQueue(
          ep,
          halted
            ? new UsbError("stall", "the endpoint halted")
            : new UsbError("cancelled", "its endpoint was cleared"),
        );
      else if (!ep.halted) this.unlinkDoomed(ep);
      if (!halted) this.skip(ep, false);
      if (ep.list.length > 0) this.filled(ep);
    };
    const next = ep.sweeping.then(run, run);
    ep.sweeping = next.catch(() => {});
    return next;
  }

  /**
   * With the ED skipped and still: the transfers called off come off its
   * queue, which is linked up again around them. If the controller was in
   * the first, HeadP goes to what's left, with the toggle the TD it was
   * part way through has (the ED's carry hasn't caught up with it).
   */
  private unlinkDoomed(ep: Endpoint): void {
    const h = this.head(ep);
    let carry = h.carry;
    const first = ep.list[0];
    const doomed = ep.list.filter((t) => !t.done && t.doom !== null);
    if (doomed.length === 0) return;
    const moveHead = doomed[0] === first;
    if (moveHead && first.kind === "normal") {
      const td = first.tds.find((x) => x.mem.phys === h.at);
      const flags = td === undefined ? 0 : td.mem.r32(TD_FLAGS);
      if ((flags & TD_TOGGLE_OWN) !== 0)
        carry = flags & (1 << 24) ? ED_CARRY : 0;
    }
    const keep = ep.list.filter((t) => !doomed.includes(t));
    ep.list.length = 0;
    ep.list.push(...keep);
    keep.forEach((t, i) => {
      const next = keep[i + 1];
      t.tds[t.tds.length - 1].mem.w32(
        TD_NEXT,
        next === undefined ? ep.dummy.phys : next.tds[0].mem.phys,
      );
    });
    dmaBarrier();
    if (moveHead)
      this.headTo(
        ep,
        keep.length === 0 ? ep.dummy.phys : keep[0].tds[0].mem.phys,
        ep.iso ? 0 : carry,
      );
    if (ep.iso && keep.length === 0) ep.nextFrame = null;
    for (const t of doomed) {
      for (const td of t.tds) this.giveTd(td.mem);
      t.done = true;
      t.reject(t.doom as UsbError);
    }
  }

  // ------------------------------------------------ starting and stopping

  /** "OHCI 1.0, 3 ports, INTx". */
  describe(): string {
    const irq =
      this.irq === null ? "no interrupt" : describeVectors(this.dev, this.irq);
    const quirks =
      this.quirks.size === 0 ? "" : `, quirks: ${[...this.quirks].join(", ")}`;
    const power =
      this.descA & RHA_NPS
        ? ", always powered"
        : this.perPortPower
          ? ", powered per port"
          : "";
    return `OHCI ${this.revision >> 4}.${this.revision & 0xf}, ${this.maxPorts} ports${power}, ${irq}${quirks}`;
  }

  status(): string {
    return this.state === "starting"
      ? this.state
      : `${this.state}: ${this.describe()}`;
  }

  /** Everything it had is forgotten: the core's devices taken away, their transfers failed, their memory kept for others (it isn't running). */
  private forget(why: string): void {
    this.generation++;
    usbDropHost(this);
    const e = new UsbError("gone", why);
    for (const d of this.devices) d.forgotten();
    this.devices.clear();
    for (const ep of [...this.endpoints]) this.free(ep, e);
    this.addresses.clear();
  }

  /** Stops it: no interrupts, the bus in reset (no lists walked, no memory touched). (RemoteWakeupConnected is the firmware's to say, and stays.) */
  private resetBus(): void {
    this.w(INTR_DISABLE, INT_ALL | INT_MIE);
    this.w(CONTROL, (this.r(CONTROL) & CTL_RWC) | HCFS_RESET);
  }

  /** Starts it, and has the core enumerate what's on it: a start that fails is tried again, RESTARTS times in all (with the restarts after errors later). Throws when it gives up; a start its driver let go in ends there. */
  async bringUp(): Promise<void> {
    for (;;) {
      this.starting = true;
      try {
        await this.start();
        // (From here on, what goes wrong starts it again, while its devices are enumerated too.)
        this.starting = this.restarting = false;
        print(`${this.name}: ${this.describe()}`);
        const generation = this.generation;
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
        this.resetBus();
        this.forget(why);
        if (this.r(REVISION) === 0xffffffff) throw new Error(why);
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
      this.resetBus();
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
    if (why === undefined) this.resetBus();
    this.forget(why ?? "the controller was removed");
    this.dead = true;
    this.onPortChange = null;
    this.state = why === undefined ? "stopped" : `stopped: ${why}`;
  }
}

// ---------------------------------------------------------------- devices

/** A device as the controller has it: an address of its choosing, and an endpoint (ED) for its default pipe and each it's configured with. */
export class OhciDevice implements HcDevice {
  private address = 0;
  private readonly ep0: Endpoint;
  /** The configured endpoints, by address (0x81: endpoint 1 IN). */
  private readonly endpoints = new Map<number, Endpoint>();
  /** The default pipe's transfers (and address changes), one after another. */
  private busy0: Promise<unknown> = Promise.resolve();
  private released = false;
  /** The controller forgot it (it was reset): its address and endpoints are no longer its to give back. */
  private lost = false;

  constructor(
    private readonly hc: Ohci,
    readonly speed: UsbSpeed,
    maxPacket0: number,
  ) {
    this.ep0 = hc.addEndpoint(
      {
        address: 0,
        type: XFER_CONTROL,
        maxPacket: maxPacket0,
        extraTransactions: 0,
        interval: 0,
        maxBurst: 0,
        maxStreams: 0,
        mult: 1,
        bytesPerInterval: 0,
        periodLog2: 0,
      },
      0,
      speed,
      maxPacket0,
    );
  }

  private gone(): UsbError {
    return new UsbError(
      "gone",
      `the device at address ${this.address} is gone`,
    );
  }

  /** Runs `f` after what's on the default pipe. */
  private serial<T>(f: () => Promise<T>): Promise<T> {
    const next = this.busy0.then(f, f);
    this.busy0 = next.catch(() => undefined);
    return next;
  }

  setAddress(): Promise<number> {
    return this.serial(async () => {
      if (this.released) throw this.gone();
      const a = this.hc.takeAddress();
      try {
        await this.controlNow(
          { requestType: 0, request: 5, value: a, index: 0, length: 0 },
          undefined,
          CONTROL_MS,
        );
      } catch (e) {
        // (Some devices take the address before the status stage, and lose that: whether it did shows as it's spoken to there.)
        if (this.lost || !(e instanceof UsbError) || e.status === "gone") {
          if (!this.lost) this.hc.giveAddress(a);
          throw e;
        }
      }
      if (this.lost) throw this.gone();
      this.dropAddress();
      this.address = a;
      this.hc.edAddress(this.ep0, a);
      return a;
    });
  }

  resetDevice(): Promise<void> {
    return this.serial(async () => {
      if (this.released) throw this.gone();
      const why = new UsbError("cancelled", "the device was reset");
      const eps = [...this.endpoints.values()];
      this.endpoints.clear();
      await Promise.all(eps.map((ep) => this.hc.removeEndpoint(ep, why)));
      this.dropAddress();
      await this.hc.sweep(this.ep0, true);
      this.hc.edAddress(this.ep0, 0);
    });
  }

  setMaxPacket0(bytes: number): Promise<void> {
    return this.serial(async () => {
      if (this.released) throw this.gone();
      this.ep0.maxPacket = bytes;
      this.hc.edAddress(this.ep0, this.address);
    });
  }

  control(
    setup: Setup,
    data?: Uint8Array,
    ms = CONTROL_MS,
  ): Promise<Uint8Array> {
    return this.serial(() => this.controlNow(setup, data, ms));
  }

  /**
   * A control transfer, the default pipe's to itself: a setup TD
   * (DATA0), the data stage's TDs (from DATA1, a toggle each packet, the
   * last rounding a short packet), and a status TD the other way (DATA1).
   */
  private async controlNow(
    setup: Setup,
    data: Uint8Array | undefined,
    ms: number,
  ): Promise<Uint8Array> {
    if (this.released) throw this.gone();
    const ep = this.ep0;
    const len = setup.length;
    if (len > 65535)
      throw new UsbError("error", `a control transfer of ${len} bytes`);
    const dirIn = (setup.requestType & 0x80) !== 0;
    if (!dirIn && len > 0 && (data === undefined || data.length < len))
      throw new UsbError("error", "an OUT control transfer without its data");
    const hc = this.hc;
    const buf = hc.takeBuffer(Math.max(len, 1));
    try {
      if (!dirIn && len > 0) buf.u8.set((data as Uint8Array).subarray(0, len));
      const t = hc.newTransfer(ep, "control", false);
      const s = hc.addTd(t, 8, false);
      s.w32(
        TD_SETUP,
        setup.requestType |
          (setup.request << 8) |
          ((setup.value & 0xffff) << 16),
      );
      s.w32(TD_SETUP + 4, (setup.index & 0xffff) | (len << 16));
      s.w32(TD_FLAGS, (DP_SETUP | TD_DATA0 | TD_NOT_ACCESSED) >>> 0);
      s.w32(TD_CBP, s.phys + TD_SETUP);
      s.w32(TD_BE, s.phys + TD_SETUP + 7);
      let off = 0;
      let packets = 1;
      if (len > 0) {
        const sizes = pieces(len, ep.maxPacket);
        sizes.forEach((n, i) => {
          const td = hc.addTd(t, n, true);
          const last = i === sizes.length - 1;
          td.w32(
            TD_FLAGS,
            ((dirIn ? DP_IN : DP_OUT) |
              (packets % 2 === 1 ? TD_DATA1 : TD_DATA0) |
              (dirIn && last ? TD_ROUNDING : 0) |
              TD_NOT_ACCESSED) >>>
              0,
          );
          td.w32(TD_CBP, buf.phys + off);
          td.w32(TD_BE, buf.phys + off + n - 1);
          off += n;
          packets += Math.ceil(n / ep.maxPacket);
        });
      }
      const st = hc.addTd(t, 0, false);
      st.w32(
        TD_FLAGS,
        ((dirIn && len > 0 ? DP_OUT : DP_IN) | TD_DATA1 | TD_NOT_ACCESSED) >>>
          0,
      );
      st.w32(TD_CBP, 0);
      st.w32(TD_BE, 0);
      hc.queue(t);
      await hc.settled(t, ms);
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, t.actual) : new Uint8Array(0);
    } finally {
      hc.giveBuffer(buf);
    }
  }

  /** OHCI has no transaction translators: a hub needs nothing of it. */
  async setHub(): Promise<void> {
    if (this.released) throw this.gone();
  }

  async configure(endpoints: EndpointInfo[]): Promise<void> {
    if (this.released) throw this.gone();
    const want = new Map<number, EndpointInfo>();
    // (Only the default pipe is a control endpoint here; one with no packet size, as alternate settings 0 have, can't be one at all.)
    for (const e of endpoints)
      if (e.type !== XFER_CONTROL && e.maxPacket > 0) {
        if (e.type === XFER_ISOCHRONOUS && this.speed === "low")
          throw new UsbError(
            "error",
            `endpoint ${hex(e.address)}: low speed devices have no isochronous endpoints`,
          );
        want.set(e.address, e);
      }
    const why = new UsbError("cancelled", "its endpoint was dropped");
    const drops: Promise<void>[] = [];
    for (const [a, ep] of this.endpoints) {
      const w = want.get(a);
      if (w !== undefined && sameEndpoint(ep.info, w)) {
        want.delete(a);
        continue;
      }
      this.endpoints.delete(a);
      drops.push(this.hc.removeEndpoint(ep, why));
    }
    await Promise.all(drops);
    if (this.released) throw this.gone();
    for (const [a, e] of want)
      this.endpoints.set(
        a,
        this.hc.addEndpoint(e, this.address, this.speed, e.maxPacket),
      );
  }

  /** OHCI has no streams. */
  async setStreams(): Promise<number> {
    return 0;
  }

  /** A configured endpoint, once it's not being cleared. */
  private async endpoint(address: number, iso: boolean): Promise<Endpoint> {
    if (this.released) throw this.gone();
    let ep = this.endpoints.get(address);
    while (ep !== undefined && ep.clearing !== null) {
      await ep.clearing;
      ep = this.endpoints.get(address);
    }
    if (this.released) throw this.gone();
    if (ep === undefined)
      throw new UsbError("error", `endpoint ${hex(address)} isn't configured`);
    if (ep.iso !== iso)
      throw new UsbError(
        "error",
        iso
          ? `endpoint ${hex(address)} isn't isochronous`
          : `endpoint ${hex(address)} is isochronous: it takes packets`,
      );
    return ep;
  }

  async transfer(
    endpoint: number,
    data: number | Uint8Array,
    options: TransferOptions = {},
  ): Promise<Uint8Array> {
    const dirIn = (endpoint & 0x80) !== 0;
    if (dirIn !== (typeof data === "number"))
      throw new UsbError(
        "error",
        `endpoint ${hex(endpoint)}: IN reads a length, OUT writes bytes`,
      );
    if ((options.stream ?? 0) !== 0)
      throw new UsbError("error", `endpoint ${hex(endpoint)} has no streams`);
    const len = typeof data === "number" ? data : data.length;
    if (len > MAX_TRANSFER)
      throw new UsbError(
        "error",
        `transfers are limited to ${MAX_TRANSFER} bytes (${len} asked)`,
      );
    const ep = await this.endpoint(endpoint, false);
    const hc = this.hc;
    const buf = hc.takeBuffer(Math.max(len, 1));
    try {
      if (typeof data !== "number") buf.u8.set(data);
      const t = hc.newTransfer(ep, "normal", options.shortNotOk === true);
      // The toggle carries over from the ED; only the last TD of an IN transfer may be short, unless that's to fail it.
      const sizes = pieces(len, ep.maxPacket);
      // OUT, a whole number of packets, and a zero-length one is wanted after them: a TD of its own.
      if (
        !dirIn &&
        options.zeroPacket === true &&
        len > 0 &&
        len % ep.maxPacket === 0
      )
        sizes.push(0);
      let off = 0;
      sizes.forEach((n, i) => {
        const td = hc.addTd(t, n, true);
        const last = i === sizes.length - 1;
        td.w32(
          TD_FLAGS,
          ((dirIn ? DP_IN : DP_OUT) |
            TD_TOGGLE_CARRY |
            (dirIn && last && !t.shortNotOk ? TD_ROUNDING : 0) |
            TD_NOT_ACCESSED) >>>
            0,
        );
        td.w32(TD_CBP, n === 0 ? 0 : buf.phys + off);
        td.w32(TD_BE, n === 0 ? 0 : buf.phys + off + n - 1);
        off += n;
      });
      hc.queue(t);
      await hc.settled(t, options.ms);
      dmaBarrier();
      return dirIn ? buf.u8.slice(0, t.actual) : new Uint8Array(0);
    } finally {
      hc.giveBuffer(buf);
    }
  }

  /**
   * Isochronous packets, a frame each (or each service interval apart):
   * ITDs of up to eight consecutive frames whose packets lie back to back
   * in one page, or an ITD a packet where the interval is longer than a
   * frame. An ITD may reach into a second page (OHCI 4.3.2.3.1), but none
   * does here: no packet crosses a page, or starts at a page's first byte
   * (a zero-length one there ends a byte before it, on the page before),
   * as controllers that get those wrong exist.
   */
  async isochronous(
    endpoint: number,
    packets: number[] | Uint8Array[],
    options: IsoOptions = {},
  ): Promise<IsoResult> {
    const ep = await this.endpoint(endpoint, true);
    const hc = this.hc;
    const dirIn = (endpoint & 0x80) !== 0;
    const most = Math.max(ep.info.bytesPerInterval, ep.maxPacket);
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
          `endpoint ${hex(endpoint)} moves at most ${most} bytes a frame (${n} asked)`,
        );
      sizes.push(n);
    }
    if (sizes.length === 0)
      return { startFrame: hc.frameNumber(), packets: [] };
    const offsets: number[] = [];
    let total = 0;
    let at = 1;
    for (const n of sizes) {
      const off = at % 4096;
      if (off === 0) at += 1;
      else if (off + n > 4096) at += 4096 - off + 1;
      offsets.push(at);
      at += n;
      total += n;
    }
    if (total > MAX_TRANSFER)
      throw new UsbError(
        "error",
        `transfers are limited to ${MAX_TRANSFER} bytes (${total} asked)`,
      );
    const every = 2 ** Math.max(0, ep.info.periodLog2 - 3);
    const now = hc.frameNumber();
    const start =
      options.startFrame !== undefined
        ? options.startFrame >>> 0
        : ep.nextFrame !== null && framesUntil(now, ep.nextFrame) > 0
          ? ep.nextFrame
          : (now + ISO_LEAD) % TWO_32;
    const ahead = framesUntil(now, start);
    if (ahead <= 0 || ahead >= ISO_REACH)
      throw new UsbError(
        "missed",
        `frame ${start} is ${ahead <= 0 ? "gone" : "too far ahead"} (it's frame ${now})`,
      );
    const buf = hc.takeBuffer(at);
    try {
      if (!dirIn)
        (packets as Uint8Array[]).forEach((p, k) => buf.u8.set(p, offsets[k]));
      const t = hc.newTransfer(ep, "isochronous", false);
      t.sizes = sizes;
      const pageOf = (k: number): number => Math.floor(offsets[k] / 4096);
      for (let p = 0; p < sizes.length;) {
        let n = 1;
        while (
          every === 1 &&
          n < ITD_PACKETS &&
          p + n < sizes.length &&
          pageOf(p + n) === pageOf(p)
        )
          n++;
        const frame = (start + p * every) & 0xffff;
        const last = p + n - 1;
        const itd = hc.addTd(
          t,
          offsets[last] + sizes[last] - offsets[p],
          false,
          n,
        );
        itd.w32(TD_FLAGS, (frame | ((n - 1) << 24) | TD_NOT_ACCESSED) >>> 0);
        itd.w32(ITD_BP0, buf.phys + pageOf(p) * 4096);
        // The last byte (with no data: the byte before the first).
        itd.w32(TD_BE, buf.phys + offsets[last] + sizes[last] - 1);
        const word = (i: number): number =>
          i < n ? ITD_OFFSET_FRESH | (offsets[p + i] % 4096) : 0;
        for (let i = 0; i < ITD_PACKETS; i += 2)
          itd.w32(ITD_OFFSETS + i * 2, (word(i) | (word(i + 1) << 16)) >>> 0);
        p += n;
      }
      const end = (start + sizes.length * every) % TWO_32;
      if (ep.nextFrame === null || framesUntil(ep.nextFrame, end) > 0)
        ep.nextFrame = end;
      hc.queue(t);
      await hc.settled(t, options.ms);
      dmaBarrier();
      return {
        startFrame: start,
        packets: t.results.map((r, k) => ({
          status: r.status,
          data:
            dirIn && r.status === "ok"
              ? buf.u8.slice(offsets[k], offsets[k] + r.bytes)
              : new Uint8Array(0),
        })),
      };
    } finally {
      hc.giveBuffer(buf);
    }
  }

  async cancel(endpoint: number): Promise<void> {
    const ep = endpoint === 0 ? this.ep0 : this.endpoints.get(endpoint);
    if (ep === undefined) return;
    await this.hc.callOff(
      ep.list,
      new UsbError("cancelled", "the transfer was called off"),
    );
  }

  /** Clears an endpoint: halted, what failed comes off its queue; not, what's on it is called off; either way its toggle starts at DATA0 again. Transfers wait for it. */
  resetEndpoint(endpoint: number): Promise<void> {
    if (endpoint === 0) return this.serial(() => this.hc.sweep(this.ep0, true));
    const ep = this.endpoints.get(endpoint);
    if (ep === undefined) return Promise.resolve();
    const done = this.hc.sweep(ep, true);
    const gate = done.then(
      () => {},
      () => {},
    );
    ep.clearing = gate;
    void gate.then(() => {
      if (ep.clearing === gate) ep.clearing = null;
    });
    return done;
  }

  /** The controller forgot it (it's being reset): its endpoints are the controller's to drop. */
  forgotten(): void {
    this.released = true;
    this.lost = true;
    this.endpoints.clear();
  }

  /** Its address is free again (unless the controller forgot it, and its addresses). */
  private dropAddress(): void {
    if (this.address !== 0 && !this.lost) this.hc.giveAddress(this.address);
    this.address = 0;
  }

  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    const why = this.gone();
    const eps = [this.ep0, ...this.endpoints.values()];
    this.endpoints.clear();
    try {
      await Promise.all(eps.map((ep) => this.hc.removeEndpoint(ep, why)));
    } finally {
      this.dropAddress();
      this.hc.devices.delete(this);
    }
  }
}

function sameEndpoint(a: EndpointInfo, b: EndpointInfo): boolean {
  return (
    a.address === b.address &&
    a.type === b.type &&
    a.maxPacket === b.maxPacket &&
    a.interval === b.interval &&
    a.bytesPerInterval === b.bytesPerInterval &&
    a.periodLog2 === b.periodLog2
  );
}

export const ohciDriver: Driver = {
  name: "ohci",
  matches: [{ pci: { classCode: 0x0c, subclass: 0x03, progIf: 0x10 } }],
  probe(dev): DriverInstance | null {
    if (!interruptsRunning()) return null;
    const o = new Ohci(dev);
    const ready = o.bringUp().then(
      () => {},
      (e: unknown) => {
        dev.problem = `ohci: ${e instanceof Error ? e.message : String(e)}`;
        print(`ohci ${dev.name}: ${dev.problem}`);
        o.stop();
      },
    );
    return {
      status: () => o.status(),
      remove: () => o.stop(),
      ready,
    };
  },
};
