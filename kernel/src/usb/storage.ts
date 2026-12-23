// USB sticks, disks, card readers, floppy and CD drives: the Mass Storage
// class, whose commands are SCSI's (block/scsi.ts knows those), or the
// subsets of them the class's other subclasses say, carried by whichever
// transport the device has:
//
// - Bulk-Only (BOT, protocol 0x50): a 31-byte wrapper (CBW) on the bulk OUT
//   endpoint, then the data on either, then a 13-byte status (CSW) on the
//   bulk IN one, whose residue says how much of the data didn't count (no
//   more counts than came); a device has one command under way at a time,
//   whichever of its logical units it's for (GET MAX LUN says how many).
//   Where the two disagree an endpoint is stalled, and cleared, or the
//   status comes in place of the data; what can't go on otherwise gets a
//   reset recovery (the class's reset, both endpoints cleared), and if even
//   that fails, the device's port is reset (core.ts UsbDevice.reset).
// - UAS (USB Attached SCSI, protocol 0x62, often a device's alternate
//   setting 1, with BOT in 0): four pipes, which pipe usage descriptors
//   say: commands (a Command IU), status (a Sense IU per command), data
//   in and out. On USB 3 the status and data pipes have streams, one per
//   command tag and one for task management, and several commands are
//   under way at once (fewer on a unit that says its task set is full); at
//   high speed there are none, and a command's data waits for the device's
//   Read or Write Ready IU. A check condition calls
//   off what's left of the data. A command that fails as a transfer (it
//   times out) is aborted (ABORT TASK); if that doesn't do, its logical
//   unit is reset (LOGICAL UNIT RESET), and if that doesn't either, the
//   device.
// - CBI and CB (protocols 0x00 and 0x01, USB floppy drives, old cameras
//   and CD drives): the command block goes by a control request (ADSC);
//   the data on the bulk pipes; CBI's status on the interrupt pipe (UFI's:
//   the ASC and ASCQ, which INQUIRY and REQUEST SENSE leave alone), a
//   REQUEST SENSE after what failed, or whose outcome CB can't say.
//
// The subclass says the command set: SCSI's (6, and 0, which says none),
// RBC's (1), ATAPI's (2, MMC; 3, QIC-157; 5, SFF-8070i: 12-byte command
// blocks, no six-byte MODE SENSE) or UFI's (4: floppies, 12 bytes, the LUN
// in the second byte, no SYNCHRONIZE CACHE). Whatever carried it, a check
// condition whose sense is NO SENSE or RECOVERED ERROR went through.
//
// Devices that get things wrong are known by their IDs (storagequirks.ts,
// and the usbstorage.quirks= boot option): the transport or command set
// their descriptors don't say, commands they can't take (TEST UNIT READY,
// START STOP UNIT, SYNCHRONIZE CACHE, INQUIRY, GET MAX LUN: taken as done,
// or answered here), what their CSWs and READ CAPACITY get wrong, a vendor
// request they need first. A device whose first configuration (of several)
// is a CD, of its driver as a rule (modems, wireless adapters), is put in
// its second; one known to be a CD of its driver until that's ejected is
// ejected and left unconfigured, to come back as what it is.
//
// Each logical unit is a ScsiDrive of its own: one that fails leaves the
// others be. Parts are derived from FreeBSD's and SerenityOS's
// (BSD-2-Clause: ./NOTICES.md).
import { print } from "jsos:intrinsics";
import {
  BusyError,
  GoneError,
  REQUEST_SENSE,
  SENSE_BYTES,
  SENSE_ILLEGAL_REQUEST,
  SENSE_NO_SENSE,
  SENSE_RECOVERED_ERROR,
  SENSE_UNIT_ATTENTION,
  ScsiDrive,
  SenseError,
  UnsaidError,
  senseOf,
} from "@/block/scsi";
import type { Direction, ScsiTransport } from "@/block/scsi";
import type { Driver, DriverInstance } from "@/hw/device";
import { hex } from "@/hw/io";
import { sleep } from "@/hw/wait";
import {
  RECIPIENT_DEVICE,
  RECIPIENT_INTERFACE,
  TYPE_CLASS,
  TYPE_VENDOR,
} from "./core";
import type { UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import {
  HALTS,
  MAX_TRANSFER,
  UsbError,
  XFER_BULK,
  XFER_INTERRUPT,
} from "./hcd";
import type { TransferOptions } from "./hcd";
import { quirksOf } from "./quirks";
import { STORAGE_QUIRKS, STORAGE_QUIRK_NAMES } from "./storagequirks";
import type { StorageQuirk } from "./storagequirks";

const CLASS_STORAGE = 0x08;
// Subclasses: the command set.
const SUBCLASS_UNSAID = 0x00;
const SUBCLASS_RBC = 0x01;
const SUBCLASS_ATAPI = 0x02;
const SUBCLASS_QIC157 = 0x03;
const SUBCLASS_UFI = 0x04;
const SUBCLASS_SFF8070 = 0x05;
const SUBCLASS_SCSI = 0x06;
// Protocols: the transport.
const PROTOCOL_CBI = 0x00;
const PROTOCOL_CB = 0x01;
/** Bulk-Only's old number, which the class has as obsolete but some devices still say. */
const PROTOCOL_BULK_ONLY_OLD = 0x02;
const PROTOCOL_BULK_ONLY = 0x50;
const PROTOCOL_UAS = 0x62;

// Commands seen to here.
const TEST_UNIT_READY = 0x00;
const INQUIRY = 0x12;
const MODE_SENSE_6 = 0x1a;
const START_STOP_UNIT = 0x1b;
const READ_CAPACITY_10 = 0x25;
const SYNCHRONIZE_CACHE_10 = 0x35;
const TYPE_CD = 0x05;
const ASC_INVALID_OPCODE = 0x20;
const ASC_INVALID_FIELD = 0x24;

/** How long REQUEST SENSE, a CBW, and the checks of a CD to leave may take (ms). */
const SENSE_MS = 5000;
const CBW_MS = 5000;
const CHECK_MS = 2000;

type Quirks = ReadonlySet<StorageQuirk>;

/** A command set, as its commands are carried. */
type CommandSet = "scsi" | "rbc" | "atapi" | "ufi";

/** A transport but UAS. */
type Wire = "bulkonly" | "cb" | "cbi";
const WIRE_NAMES: Record<Wire, string> = {
  bulkonly: "Bulk-Only",
  cb: "CB",
  cbi: "CBI",
};

/**
 * What one command may move: Linux's limits on Bulk-Only and CB(I) (some
 * sticks choke on more at USB 2's speeds); UAS's bridges take more at high
 * speed.
 */
const maxBytes = (usb: UsbDevice, uas: boolean): number =>
  Math.min(
    MAX_TRANSFER,
    usb.superSpeed ? 1 << 20 : uas ? 256 * 1024 : 120 * 1024,
  );

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** The bulk endpoint going `dir` (0x80: IN). */
function bulk(iface: Interface, dir: number): number {
  const e = iface.endpoints.find(
    (x) => x.type === XFER_BULK && (x.address & 0x80) === dir,
  );
  if (e === undefined)
    throw new Error(`it has no bulk ${dir ? "IN" : "OUT"} endpoint`);
  return e.address;
}

/**
 * How a command block goes for a command set: ATAPI's and UFI's (and RBC's,
 * with the pad12 quirk) as 12 bytes, UFI's with the LUN in their second
 * byte's top bits.
 */
class Shape {
  readonly pad12: boolean;

  constructor(
    readonly set: CommandSet,
    quirks: Quirks,
  ) {
    this.pad12 =
      set === "atapi" ||
      set === "ufi" ||
      (set === "rbc" && quirks.has("pad12"));
  }

  /** `cdb` as it goes to unit `lun`. */
  block(cdb: Uint8Array, lun: number): Uint8Array {
    const b = new Uint8Array(
      this.pad12 ? Math.max(12, cdb.length) : cdb.length,
    );
    b.set(cdb);
    if (this.set === "ufi") b[1] = (b[1] & 0x1f) | ((lun & 7) << 5);
    return b;
  }

  /** REQUEST SENSE, for unit `lun`. */
  requestSense(lun: number): Uint8Array {
    return this.block(
      Uint8Array.of(REQUEST_SENSE, 0, 0, 0, SENSE_BYTES, 0),
      lun,
    );
  }
}

/** A command as a transport carries it: its block shaped (Shape), for logical unit `lun`, with its data (in: filled, out: sent). */
type Command = {
  lun: number;
  cdb: Uint8Array;
  dir: Direction;
  data: Uint8Array | null;
  ms: number;
};

/** How a command ended, as a transport has it: the bytes of its data that counted, and if it failed, or may have, the sense data (null: it passed); `failed`: its status said so, whatever the sense data does. */
type Result = { done: number; sense: Uint8Array | null; failed?: boolean };

/** A transport: what carries the commands of the device's units. */
interface Transport {
  /** "Bulk-Only", "UAS (31 streams)", for people. */
  readonly name: string;
  readonly shape: Shape;
  /** How many commands may be under way at once. */
  readonly depth: number;
  /** Whether a unit may be asked for vital product data (Bulk-Only and CB devices often can't take it, as Linux has it). */
  readonly vpd: boolean;
  readonly maxBytes: number;
  /** Its logical units, as commands are to name them. */
  units(): Promise<number[]>;
  /** Runs a command; what kept it from being carried is thrown. */
  run(c: Command): Promise<Result>;
  /** The device is going: what's under way fails. */
  stop(): void;
}

// ---------------------------------------------------------------- Bulk-Only

const BULK_ONLY_RESET = 0xff;
const GET_MAX_LUN = 0xfe;
/** The highest LUN a CBW can say. */
const MAX_LUN = 15;
const CBW_SIGNATURE = 0x43425355;
const CBW_BYTES = 31;
const CBW_IN = 0x80;
const CSW_SIGNATURE = 0x53425355;
/** What some cameras' CSWs have for a signature (Olympus's). */
const CSW_SIGNATURE_OLYMPUS = 0x55425355;
const CSW_BYTES = 13;
const STATUS_PASSED = 0;
const STATUS_FAILED = 1;

/** A Bulk-Only command's outcome: whether its CSW said it passed, and how many bytes of its data counted. */
type Outcome = { passed: boolean; done: number };

/** Whether what came is command `tag`'s status: some devices send it in place of data they don't have. */
function isCswOf(b: Uint8Array, tag: number): boolean {
  if (b.length !== CSW_BYTES) return false;
  const v = new DataView(b.buffer, b.byteOffset, b.length);
  return v.getUint32(0, true) === CSW_SIGNATURE && v.getUint32(4, true) === tag;
}

class BulkOnly implements Transport {
  readonly name = "Bulk-Only";
  readonly depth = 1;
  readonly vpd = false;
  readonly maxBytes: number;
  private readonly endpointIn: number;
  private readonly endpointOut: number;
  private tag = 0;
  /** One command at a time. */
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly usb: UsbDevice,
    private readonly iface: Interface,
    readonly shape: Shape,
    private readonly quirks: Quirks,
  ) {
    this.endpointIn = bulk(iface, 0x80);
    this.endpointOut = bulk(iface, 0);
    this.maxBytes = maxBytes(usb, false);
  }

  /** GET MAX LUN's (BOT 3.2): one if it isn't asked, stalls the request (as one with one may), or answers what can't be. */
  async units(): Promise<number[]> {
    let most = 0;
    if (!this.quirks.has("nogetmaxlun")) {
      try {
        const b = await this.usb.controlIn(
          TYPE_CLASS | RECIPIENT_INTERFACE,
          GET_MAX_LUN,
          0,
          this.iface.number,
          1,
        );
        if (b.length === 1 && b[0] <= MAX_LUN) most = b[0];
      } catch (e) {
        if (!(
          e instanceof UsbError &&
          (e.status === "stall" || e.status === "timeout")
        ))
          throw e;
      }
    }
    return Array.from({ length: most + 1 }, (_, i) => i);
  }

  run(c: Command): Promise<Result> {
    const go = (): Promise<Result> => this.checked(c);
    const next = this.busy.then(go, go);
    this.busy = next.catch(() => undefined);
    return next;
  }

  stop(): void {}

  /** A command, and REQUEST SENSE after it if it failed. */
  private async checked(c: Command): Promise<Result> {
    const r = await this.recovered(c);
    if (r.passed) return { done: r.done, sense: null };
    const sense = new Uint8Array(SENSE_BYTES);
    const s = await this.recovered({
      lun: c.lun,
      cdb: this.shape.requestSense(c.lun),
      dir: "in",
      data: sense,
      ms: SENSE_MS,
    });
    if (!s.passed) throw new UnsaidError();
    return { done: r.done, sense: sense.subarray(0, s.done), failed: true };
  }

  /** A command, with the reset recovery after it if it couldn't be carried (then its error is thrown). */
  private async recovered(c: Command): Promise<Outcome> {
    try {
      return await this.once(c);
    } catch (e) {
      if (!this.usb.gone) await this.recover(message(e));
      throw e;
    }
  }

  private async once(c: Command): Promise<Outcome> {
    const length = c.data === null ? 0 : c.data.length;
    const tag = (this.tag = (this.tag + 1) >>> 0);
    const cbw = new Uint8Array(CBW_BYTES);
    const v = new DataView(cbw.buffer);
    v.setUint32(0, CBW_SIGNATURE, true);
    v.setUint32(4, tag, true);
    v.setUint32(8, length, true);
    cbw[12] = c.dir === "in" ? CBW_IN : 0;
    cbw[13] = c.lun;
    cbw[14] = c.cdb.length;
    cbw.set(c.cdb, 15);
    await this.usb.transfer(this.endpointOut, cbw, { ms: CBW_MS });
    // What of the data came or went (null: not known, as the stage stalled).
    let came: number | null = 0;
    let csw: Uint8Array | null = null;
    if (c.data !== null && length > 0) {
      const endpoint = c.dir === "in" ? this.endpointIn : this.endpointOut;
      try {
        if (c.dir === "in") {
          const got = await this.usb.transfer(endpoint, length, { ms: c.ms });
          if (length > CSW_BYTES && isCswOf(got, tag)) csw = got;
          else {
            c.data.set(got);
            came = got.length;
          }
        } else {
          await this.usb.transfer(endpoint, c.data, { ms: c.ms });
          came = length;
        }
      } catch (e) {
        // (It has no more to say, or takes no more: the status says how much counted.)
        if (!(e instanceof UsbError && e.status === "stall")) throw e;
        await this.usb.clearHalt(endpoint);
        came = null;
      }
    }
    csw ??= await this.status(c.ms);
    const s = new DataView(csw.buffer, csw.byteOffset, csw.length);
    const signature = csw.length >= 4 ? s.getUint32(0, true) : 0;
    const signed =
      signature === CSW_SIGNATURE ||
      (this.quirks.has("cswsignature") &&
        (signature === CSW_SIGNATURE_OLYMPUS || signature === CBW_SIGNATURE));
    if (csw.length !== CSW_BYTES || !signed || s.getUint32(4, true) !== tag)
      throw new Error("its status makes no sense");
    if (csw[12] !== STATUS_PASSED && csw[12] !== STATUS_FAILED)
      throw new Error("a phase error");
    const passed = csw[12] === STATUS_PASSED;
    if (this.quirks.has("ignoreresidue")) return { passed, done: came ?? 0 };
    const left = s.getUint32(8, true);
    if (left > length)
      throw new Error(`its status says ${left} of ${length} bytes are left`);
    // BOT 6.7: the residue says what of the data didn't count, which doesn't make more of it count than came.
    return { passed, done: Math.min(came ?? length, length - left) };
  }

  private async status(ms: number): Promise<Uint8Array> {
    try {
      return await this.usb.transfer(this.endpointIn, CSW_BYTES, { ms });
    } catch (e) {
      if (!(e instanceof UsbError && e.status === "stall")) throw e;
      await this.usb.clearHalt(this.endpointIn);
      return this.usb.transfer(this.endpointIn, CSW_BYTES, { ms });
    }
  }

  /** The reset recovery (BOT 5.3.4); a port reset if it fails too. */
  private async recover(why: string): Promise<void> {
    print(`usb-storage ${this.usb.name}: ${why}: a reset recovery`);
    try {
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        BULK_ONLY_RESET,
        0,
        this.iface.number,
      );
      await this.usb.clearHalt(this.endpointIn);
      await this.usb.clearHalt(this.endpointOut);
    } catch (e) {
      if (this.usb.gone) return;
      print(
        `usb-storage ${this.usb.name}: the reset recovery failed (${message(e)})`,
      );
      await this.usb.reset(this.iface.number).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------- UAS

const DESC_PIPE_USAGE = 0x24;
const PIPE_COMMAND = 1;
const PIPE_STATUS = 2;
const PIPE_DATA_IN = 3;
const PIPE_DATA_OUT = 4;
const IU_COMMAND = 0x01;
const IU_SENSE = 0x03;
const IU_RESPONSE = 0x04;
const IU_TASK_MANAGEMENT = 0x05;
const IU_READ_READY = 0x06;
const IU_WRITE_READY = 0x07;
const IU_BYTES = 32;
const TASK_IU_BYTES = 16;
const SENSE_IU_BYTES = 16 + 252;
// Task management functions, and the response codes that say one was done.
const TASK_ABORT = 0x01;
const TASK_LOGICAL_UNIT_RESET = 0x08;
const RESPONSE_COMPLETE = 0x00;
const RESPONSE_SUCCEEDED = 0x08;
// SCSI status.
const STATUS_GOOD = 0x00;
const STATUS_CHECK_CONDITION = 0x02;
const STATUS_BUSY = 0x08;
const STATUS_TASK_SET_FULL = 0x28;
const REPORT_LUNS = 0xa0;
/** The most commands under way at once (with streams; without, they go one at a time, their tags still going round). */
const UAS_DEPTH = 32;
/** How long task management may take (ms). */
const TASK_MS = 5000;
/** How long a command's status may take once the data pipe stalled, with streams (ms). */
const STALLED_MS = 2000;

/** How often REPORT LUNS is asked again of a unit that has something to say first, or is busy. */
const LUNS_TRIES = 5;

/** A command the device is done with (its status came) that failed all the same: there's nothing to abort. */
class Finished extends Error {}

/** A command its unit has no room for: it has as many under way as it takes. */
class FullError extends BusyError {}

/** How many commands a unit is given at once: how many that is now, how many it has, how many went since that last changed, and who waits for their turn. */
type Share = {
  limit: number;
  running: number;
  went: number;
  waiting: (() => void)[];
};

/** A command under way: its logical unit, and whether it was called off by a reset (of its unit or the device), which it isn't to abort again. */
type InFlight = { lun: number; reset: boolean };

/** The pipe a bulk endpoint is, by its pipe usage descriptor. */
function pipeOf(e: Interface["endpoints"][number]): number {
  const d = e.extra.find((x) => x[1] === DESC_PIPE_USAGE && x.length >= 3);
  return d === undefined || e.type !== XFER_BULK ? 0 : d[2];
}

/** Bytes 8-15 of a Command or Task Management IU: the LUN, the first two of its bytes as the device gave it (Uas.units). */
function putLun(iu: Uint8Array, lun: number): void {
  iu[8] = lun >> 8;
  iu[9] = lun;
}

class Uas implements Transport {
  readonly vpd = true;
  readonly maxBytes: number;
  readonly shape: Shape;
  private command = 0;
  private status = 0;
  private dataIn = 0;
  private dataOut = 0;
  /** Streams each pipe has (0: none, at high speed). */
  private streams = 0;
  /** Commands' tags are 1 to `tags`; task management's is the one after. */
  private tags = UAS_DEPTH;
  private free: number[] = [];
  private waiting: (() => void)[] = [];
  /** Without streams, one command at a time. */
  private busy: Promise<unknown> = Promise.resolve();
  /** Task management, one function at a time. */
  private managing: Promise<unknown> = Promise.resolve();
  /** Tag -> the command under way with it. */
  private readonly inFlight = new Map<number, InFlight>();
  /** Each unit's share of the tags. */
  private readonly shares = new Map<number, Share>();
  /** Pipes being cleared: a halt ends what's on every stream of one, and it's cleared once for all of them (again, it would call off what's been queued since). */
  private readonly clearing = new Map<number, Promise<void>>();
  /** A reset going on: commands wait for it. */
  private recovering: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly usb: UsbDevice,
    private iface: Interface,
    quirks: Quirks,
  ) {
    this.maxBytes = maxBytes(usb, true);
    this.shape = new Shape("scsi", quirks);
  }

  get name(): string {
    return this.streams > 0 ? `UAS (${this.tags} streams)` : "UAS";
  }

  get depth(): number {
    return this.streams > 0 ? this.tags : 1;
  }

  private get taskTag(): number {
    return this.tags + 1;
  }

  /** The UAS setting, its pipes, and their streams (one per tag and one for task management; USB 3 only). */
  async start(setting: Interface): Promise<void> {
    if (this.iface.alternate !== setting.alternate)
      this.iface = await this.usb.setInterface(
        setting.number,
        setting.alternate,
      );
    for (const e of this.iface.endpoints) {
      const p = pipeOf(e);
      const into = (e.address & 0x80) !== 0;
      if (p === PIPE_COMMAND && !into) this.command = e.address;
      else if (p === PIPE_STATUS && into) this.status = e.address;
      else if (p === PIPE_DATA_IN && into) this.dataIn = e.address;
      else if (p === PIPE_DATA_OUT && !into) this.dataOut = e.address;
    }
    if (!(this.command && this.status && this.dataIn && this.dataOut))
      throw new Error("its pipes aren't all there");
    if (this.usb.superSpeed) {
      this.streams = await this.usb.setStreams(this.streamed(), UAS_DEPTH + 1);
      if (this.streams < 2) throw new Error("its pipes have no streams");
      this.tags = Math.min(this.streams - 1, UAS_DEPTH);
    }
    this.free = Array.from({ length: this.tags }, (_, i) => i + 1);
  }

  private streamed(): number[] {
    return [this.status, this.dataIn, this.dataOut];
  }

  /**
   * REPORT LUNS: its logical units (0 alone if it won't say), each as the
   * first two bytes of its LUN. Those are all there is to it of one with a
   * single level, by the peripheral device (on bus 0) or the flat space
   * addressing method, and others can't be reached.
   */
  async units(): Promise<number[]> {
    const b = new Uint8Array(8 + 8 * 16);
    const c = new Uint8Array(12);
    c[0] = REPORT_LUNS;
    new DataView(c.buffer).setUint32(6, b.length);
    let r: Result | null = null;
    for (let tries = 0; r === null; tries++) {
      try {
        r = await this.run({ lun: 0, cdb: c, dir: "in", data: b, ms: 10000 });
        // (It was reset, or the like: it only says so once.)
        const key = r.sense === null ? null : senseOf(r.sense)?.key;
        if (key === SENSE_UNIT_ATTENTION && tries < LUNS_TRIES) r = null;
      } catch (e) {
        if (this.usb.gone) throw e;
        if (!(e instanceof BusyError) || tries >= LUNS_TRIES) return [0];
        await sleep(100);
      }
    }
    if (r.sense !== null || r.done < 8) return [0];
    const n = Math.min(
      16,
      Math.floor(new DataView(b.buffer).getUint32(0) / 8),
      Math.floor((r.done - 8) / 8),
    );
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const at = 8 + i * 8;
      const lun = (b[at] << 8) | b[at + 1];
      if (
        (b[at] === 0 || b[at] >> 6 === 1) &&
        b.subarray(at + 2, at + 8).every((x) => x === 0) &&
        !out.includes(lun)
      )
        out.push(lun);
    }
    return out.length ? out.sort((x, y) => x - y) : [0];
  }

  stop(): void {
    this.stopped = true;
  }

  async run(c: Command): Promise<Result> {
    while (this.recovering !== null) await this.recovering;
    if (this.streams > 0) return this.shared(c);
    const go = (): Promise<Result> => this.tagged(c);
    const next = this.busy.then(go, go);
    this.busy = next.catch(() => undefined);
    return next;
  }

  /**
   * A command among others of its unit. One that says its task set is full
   * has as many as it takes: from then on it's given no more than that
   * (and one more, after that many went without it saying so again), and
   * the command goes again once another is done.
   */
  private async shared(c: Command): Promise<Result> {
    let s = this.shares.get(c.lun);
    if (s === undefined) {
      s = { limit: this.tags, running: 0, went: 0, waiting: [] };
      this.shares.set(c.lun, s);
    }
    for (;;) {
      while (s.running >= s.limit) {
        const { waiting } = s;
        await new Promise<void>((resolve) => waiting.push(resolve));
      }
      while (this.recovering !== null) await this.recovering;
      s.running++;
      try {
        const r = await this.tagged(c);
        if (s.limit < this.tags && ++s.went >= s.limit) {
          s.limit++;
          s.went = 0;
          s.waiting.shift()?.();
        }
        return r;
      } catch (e) {
        if (!(e instanceof FullError) || s.running === 1) throw e;
        s.limit = s.running - 1;
        s.went = 0;
      } finally {
        s.running--;
        s.waiting.shift()?.();
      }
    }
  }

  private async tagged(c: Command): Promise<Result> {
    while (this.free.length === 0)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    // (Tags go round, so that a late IU of a command called off can't pass for a new one's.)
    const tag = this.free.shift() as number;
    const flight: InFlight = { lun: c.lun, reset: false };
    this.inFlight.set(tag, flight);
    try {
      return await this.once(tag, c);
    } catch (e) {
      if (
        e instanceof Finished ||
        e instanceof BusyError ||
        flight.reset ||
        this.usb.gone ||
        this.stopped
      )
        throw e;
      await this.abort(tag, c.lun, message(e));
      throw e;
    } finally {
      this.inFlight.delete(tag);
      this.free.push(tag);
      this.waiting.shift()?.();
    }
  }

  private commandIu(tag: number, c: Command): Uint8Array {
    if (c.cdb.length > 16) throw new Error(`a CDB of ${c.cdb.length} bytes`);
    const iu = new Uint8Array(IU_BYTES);
    iu[0] = IU_COMMAND;
    iu[2] = tag >> 8;
    iu[3] = tag;
    // (Byte 4: task attribute SIMPLE.)
    putLun(iu, c.lun);
    iu.set(c.cdb, 16);
    return iu;
  }

  /** A transfer on one of its pipes. One that halts its pipe clears it too: whatever comes next, task management too, is to go there. */
  private async pipe(
    endpoint: number,
    data: number | Uint8Array,
    options: TransferOptions,
  ): Promise<Uint8Array> {
    try {
      return await this.usb.transfer(endpoint, data, options);
    } catch (e) {
      if (e instanceof UsbError && HALTS.has(e.status))
        await this.clear(endpoint);
      throw e;
    }
  }

  private clear(endpoint: number): Promise<void> {
    let c = this.clearing.get(endpoint);
    if (c === undefined) {
      const over = (): void => void this.clearing.delete(endpoint);
      c = this.usb.clearHalt(endpoint).then(over, over);
      this.clearing.set(endpoint, c);
    }
    return c;
  }

  /** The status IU (or Response IU) for `tag`, on its stream if there are streams; late ones of commands called off are passed over. */
  private async statusOf(tag: number, ms: number): Promise<Uint8Array> {
    const stream = this.streams > 0 ? tag : undefined;
    for (let late = 0; ; late++) {
      const iu = await this.pipe(this.status, SENSE_IU_BYTES, { ms, stream });
      if (iu.length >= 4 && ((iu[2] << 8) | iu[3]) === tag) return iu;
      if (late === this.tags)
        throw new Error(
          `status IUs for other tags (${iu.length >= 4 ? (iu[2] << 8) | iu[3] : "none"}), not ${tag}`,
        );
    }
  }

  private async once(tag: number, c: Command): Promise<Result> {
    const usb = this.usb;
    const length = c.data === null ? 0 : c.data.length;
    const stream = this.streams > 0 ? tag : undefined;
    const pipe = c.dir === "in" ? this.dataIn : this.dataOut;
    let stalled = false;
    const moveData = async (): Promise<number> => {
      if (c.data === null || length === 0) return 0;
      try {
        if (c.dir === "in") {
          const got = await this.pipe(pipe, length, { ms: c.ms, stream });
          c.data.set(got);
          return got.length;
        }
        await this.pipe(pipe, c.data, { ms: c.ms, stream });
        return length;
      } catch (e) {
        // A stall ends the data early: the status still comes, now that the pipe's cleared.
        if (!(e instanceof UsbError && e.status === "stall")) throw e;
        stalled = true;
        return 0;
      }
    };
    // The status, unless the data is lost first: a device that waits for it
    // sends none. With streams a stall may have been another command's data,
    // whose halt ended this one's too: then none comes either.
    const outcome = (
      status: Promise<Uint8Array>,
      moved: Promise<number> | null,
    ): Promise<Uint8Array> =>
      moved === null
        ? status
        : new Promise((resolve, reject) => {
            status.then(resolve, reject);
            moved.then(
              async () => {
                if (!stalled || stream === undefined) return;
                await sleep(STALLED_MS);
                reject(new Error("its data stalled, and no status came"));
              },
              (e: unknown) => {
                if (!(e instanceof UsbError && e.status === "cancelled"))
                  reject(e);
              },
            );
          });
    // (Its data is to be on the pipe, where it can be called off, before the command goes.)
    await this.clearing.get(pipe);
    // The data (with streams) and the status wait on the command's tag; then the command goes.
    let moved: Promise<number> | null =
      stream !== undefined ? moveData() : null;
    let status = this.statusOf(tag, c.ms);
    // (Their failures are seen below; neither is left unhandled meanwhile.)
    moved?.catch(() => {});
    status.catch(() => {});
    await this.pipe(this.command, this.commandIu(tag, c), { ms: c.ms });
    let iu = await outcome(status, moved);
    while (iu[0] === IU_READ_READY || iu[0] === IU_WRITE_READY) {
      // Without streams the device says when the data can go (with them it needn't, and it's passed over).
      if (stream === undefined) {
        if (
          moved !== null ||
          length === 0 ||
          (iu[0] === IU_READ_READY) !== (c.dir === "in")
        )
          throw new Error(
            `a ${iu[0] === IU_READ_READY ? "Read" : "Write"} Ready IU it can't have`,
          );
        status = this.statusOf(tag, c.ms);
        status.catch(() => {});
        moved = moveData();
        moved.catch(() => {});
      } else status = this.statusOf(tag, c.ms);
      iu = await outcome(status, moved);
    }
    if (iu[0] === IU_RESPONSE) {
      // (Nothing of it may be left on the stream, for the next command with this tag.)
      if (moved !== null) {
        await usb.cancel(pipe, stream).catch(() => {});
        await moved.catch(() => {});
      }
      throw new Finished(`it didn't take the command (response code ${iu[7]})`);
    }
    if (iu[0] !== IU_SENSE || iu.length < 16)
      throw new Error(`an IU of type ${iu[0]}`);
    const scsi = iu[6];
    // UASP 5.4.3, 5.4.4: the status ends the command; what's left of its data (after a check condition) is called off.
    if (scsi !== STATUS_GOOD && moved !== null)
      await usb.cancel(pipe, stream).catch(() => {});
    const done =
      moved === null
        ? 0
        : await moved.catch((e: unknown) => {
            if (e instanceof UsbError && e.status === "cancelled") return 0;
            throw e;
          });
    if (scsi === STATUS_GOOD) return { done, sense: null };
    if (scsi === STATUS_CHECK_CONDITION) {
      const n = Math.min((iu[14] << 8) | iu[15], iu.length - 16);
      return { done, sense: iu.slice(16, 16 + Math.max(0, n)) };
    }
    if (scsi === STATUS_BUSY) throw new BusyError();
    if (scsi === STATUS_TASK_SET_FULL)
      throw new FullError("its task set is full");
    throw new Finished(`SCSI status ${hex(scsi, 2)}`);
  }

  /** Calls off the transfers of the command with `tag` (without streams, whatever's on the status and data pipes). */
  private async callOff(tag: number): Promise<void> {
    const stream = this.streams > 0 ? tag : undefined;
    for (const ep of this.streamed())
      await this.usb.cancel(ep, stream).catch(() => {});
  }

  /**
   * A command that failed as a transfer may still be the device's: its
   * transfers are called off, and it's aborted (ABORT TASK); if that
   * doesn't do, its logical unit is reset (LOGICAL UNIT RESET, which
   * ends the unit's other commands too), and if that doesn't either, the
   * device.
   */
  private async abort(tag: number, lun: number, why: string): Promise<void> {
    print(`usb-storage ${this.usb.name}: ${why}: aborting the command`);
    await this.callOff(tag);
    if (await this.manage(TASK_ABORT, tag, lun)) return;
    print(
      `usb-storage ${this.usb.name}: ABORT TASK didn't do: resetting unit ${lun}`,
    );
    if (await this.manage(TASK_LOGICAL_UNIT_RESET, 0, lun)) {
      for (const [t, f] of this.inFlight)
        if (t !== tag && f.lun === lun) {
          f.reset = true;
          await this.callOff(t);
        }
      return;
    }
    await this.recover("LOGICAL UNIT RESET didn't do either");
  }

  /** A task management function (on its own tag, and stream): whether the device says it was done. */
  private manage(fn: number, target: number, lun: number): Promise<boolean> {
    const go = async (): Promise<boolean> => {
      if (this.usb.gone || this.stopped) return false;
      const tag = this.taskTag;
      const iu = new Uint8Array(TASK_IU_BYTES);
      iu[0] = IU_TASK_MANAGEMENT;
      iu[2] = tag >> 8;
      iu[3] = tag;
      iu[4] = fn;
      iu[6] = target >> 8;
      iu[7] = target;
      putLun(iu, lun);
      const response = this.statusOf(tag, TASK_MS);
      response.catch(() => {});
      try {
        await this.pipe(this.command, iu, { ms: TASK_MS });
        const r = await response;
        return (
          r[0] === IU_RESPONSE &&
          r.length >= 8 &&
          (r[7] === RESPONSE_COMPLETE || r[7] === RESPONSE_SUCCEEDED)
        );
      } catch {
        await this.callOff(tag);
        return false;
      }
    };
    const next = this.managing.then(go, go);
    this.managing = next.catch(() => undefined);
    return next;
  }

  /** What's under way is called off, the device reset, its streams set up again. */
  private recover(why: string): Promise<void> {
    if (this.recovering === null) {
      this.recovering = (async () => {
        print(`usb-storage ${this.usb.name}: ${why}: resetting it`);
        for (const f of this.inFlight.values()) f.reset = true;
        try {
          for (const ep of [...this.streamed(), this.command])
            await this.usb.cancel(ep).catch(() => {});
          await this.usb.reset(this.iface.number);
          if (
            this.streams > 0 &&
            (await this.usb.setStreams(this.streamed(), this.streams)) <
              this.streams
          )
            throw new Error("its streams didn't all come back");
        } catch (e) {
          print(
            `usb-storage ${this.usb.name}: its reset failed (${message(e)})`,
          );
        } finally {
          this.recovering = null;
        }
      })();
    }
    return this.recovering;
  }
}

// ---------------------------------------------------------------- CBI and CB

const ADSC = 0x00;

/** A CB(I) command's outcome: whether it passed, failed, or doesn't say (CB, or a status that isn't a completion's). */
type Said = { status: "passed" | "failed" | "unknown"; done: number };

class Cbi implements Transport {
  readonly name: string;
  readonly depth = 1;
  readonly vpd = false;
  readonly maxBytes: number;
  private readonly endpointIn: number;
  private readonly endpointOut: number;
  /** CBI's interrupt endpoint (CB has none). */
  private readonly endpointIntr: number | null;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly usb: UsbDevice,
    private readonly iface: Interface,
    wire: Wire,
    readonly shape: Shape,
  ) {
    this.endpointIn = bulk(iface, 0x80);
    this.endpointOut = bulk(iface, 0);
    const intr = iface.endpoints.find(
      (e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0,
    );
    // (CBI without its interrupt endpoint is CB.)
    this.endpointIntr =
      wire === "cbi" && intr !== undefined ? intr.address : null;
    this.name = this.endpointIntr !== null ? "CBI" : "CB";
    this.maxBytes = maxBytes(usb, false);
  }

  async units(): Promise<number[]> {
    return [0];
  }

  run(c: Command): Promise<Result> {
    const go = (): Promise<Result> => this.checked(c);
    const next = this.busy.then(go, go);
    this.busy = next.catch(() => undefined);
    return next;
  }

  stop(): void {}

  /** A command, then REQUEST SENSE if it failed or didn't say (but not of REQUEST SENSE, or of an INQUIRY that didn't fail). */
  private async checked(c: Command): Promise<Result> {
    const r = await this.recovered(c);
    if (r.status === "passed") return { done: r.done, sense: null };
    if (
      c.cdb[0] === REQUEST_SENSE ||
      (c.cdb[0] === INQUIRY && r.status === "unknown")
    ) {
      if (r.status === "unknown") return { done: r.done, sense: null };
      throw new UnsaidError();
    }
    const sense = new Uint8Array(SENSE_BYTES);
    const s = await this.recovered({
      lun: c.lun,
      cdb: this.shape.requestSense(c.lun),
      dir: "in",
      data: sense,
      ms: SENSE_MS,
    });
    if (s.status === "failed") throw new UnsaidError();
    return {
      done: r.done,
      sense: sense.subarray(0, s.done),
      failed: r.status === "failed",
    };
  }

  private async recovered(c: Command): Promise<Said> {
    try {
      return await this.once(c);
    } catch (e) {
      if (!this.usb.gone) await this.recover(message(e));
      throw e;
    }
  }

  private async once(c: Command): Promise<Said> {
    try {
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        ADSC,
        0,
        this.iface.number,
        c.cdb,
        c.ms,
      );
    } catch (e) {
      // A stall here is the command refused, and nothing follows it (CBI 2.3.2.1).
      if (e instanceof UsbError && e.status === "stall")
        return { status: "failed", done: 0 };
      throw e;
    }
    const length = c.data === null ? 0 : c.data.length;
    let done = 0;
    let stalled = false;
    if (c.data !== null && length > 0) {
      const endpoint = c.dir === "in" ? this.endpointIn : this.endpointOut;
      try {
        if (c.dir === "in") {
          const got = await this.usb.transfer(endpoint, length, { ms: c.ms });
          c.data.set(got);
          done = got.length;
        } else {
          await this.usb.transfer(endpoint, c.data, { ms: c.ms });
          done = length;
        }
      } catch (e) {
        if (!(e instanceof UsbError && e.status === "stall")) throw e;
        await this.usb.clearHalt(endpoint);
        stalled = true;
      }
    }
    if (this.endpointIntr === null)
      return { status: stalled ? "failed" : "unknown", done };
    let b: Uint8Array;
    try {
      b = await this.usb.transfer(this.endpointIntr, 2, { ms: c.ms });
    } catch (e) {
      if (!(e instanceof UsbError && e.status === "stall")) throw e;
      await this.usb.clearHalt(this.endpointIntr);
      return { status: stalled ? "failed" : "unknown", done };
    }
    if (b.length < 2) throw new Error(`its status came as ${b.length} bytes`);
    let status: Said["status"];
    if (this.shape.set === "ufi") {
      // UFI (CBI 3.4.3.1.3): the ASC and ASCQ, which INQUIRY and REQUEST SENSE leave as they were (UFI 4.2, 4.10).
      status =
        c.cdb[0] === INQUIRY ||
        c.cdb[0] === REQUEST_SENSE ||
        (b[0] === 0 && b[1] === 0)
          ? "passed"
          : "failed";
    } else if (b[0] !== 0) {
      // Not a command completion interrupt (CBI 3.4.3.1.1).
      status = "unknown";
    } else if ((b[1] & 3) === 2) throw new Error("a phase error");
    else status = (b[1] & 3) === 0 ? "passed" : "failed";
    if (stalled && status !== "failed") status = "failed";
    // CBI 2.4.3.1.3: a failed command's bulk IN pipe may stall after its data.
    if (status === "failed" && !stalled && c.dir === "in" && length > 0)
      await this.usb.clearHalt(this.endpointIn);
    return { status, done };
  }

  /** The command block reset (CBI 2.2: SEND DIAGNOSTIC's), and its endpoints cleared (a lost packet halts CBI's interrupt one, too); a port reset if that fails. */
  private async recover(why: string): Promise<void> {
    print(`usb-storage ${this.usb.name}: ${why}: a command block reset`);
    try {
      const reset = new Uint8Array(12).fill(0xff);
      reset[0] = 0x1d;
      reset[1] = 0x04;
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        ADSC,
        0,
        this.iface.number,
        reset,
      );
      await this.usb.clearHalt(this.endpointIn);
      await this.usb.clearHalt(this.endpointOut);
      if (this.endpointIntr !== null)
        await this.usb.clearHalt(this.endpointIntr);
    } catch (e) {
      if (this.usb.gone) return;
      print(
        `usb-storage ${this.usb.name}: the command block reset failed (${message(e)})`,
      );
      await this.usb.reset(this.iface.number).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------- units

/**
 * A logical unit, as block/scsi.ts has it: its commands shaped for the
 * command set and carried, what the device can't take seen to here (the
 * quirks), a check condition's sense judged, and a device that's gone
 * said so (GoneError).
 */
class Unit implements ScsiTransport {
  readonly where: string;
  readonly maxBytes: number;
  readonly depth: number;
  readonly vpd: boolean;

  constructor(
    private readonly usb: UsbDevice,
    private readonly t: Transport,
    private readonly quirks: Quirks,
    private readonly lun: number,
  ) {
    // (Its number: a LUN's top bits say how it's addressed.)
    this.where = `USB ${usb.name}${lun > 0 ? ` unit ${lun & 0x3fff}` : ""}, ${t.name}`;
    this.maxBytes = t.maxBytes;
    this.depth = t.depth;
    this.vpd = t.vpd && !quirks.has("noinquiry");
  }

  async command(
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    const q = this.quirks;
    const set = this.t.shape.set;
    const op = cdb[0];
    if (this.usb.gone) throw new GoneError(`USB ${this.usb.name} is unplugged`);
    if (op === TEST_UNIT_READY && q.has("notur"))
      return q.has("nostartstop")
        ? 0
        : this.command(
            Uint8Array.of(START_STOP_UNIT, 0, 0, 0, 1, 0),
            dir,
            null,
            ms,
          );
    if (
      (op === START_STOP_UNIT && q.has("nostartstop")) ||
      (op === SYNCHRONIZE_CACHE_10 && (q.has("nosynccache") || set === "ufi"))
    )
      return 0;
    if (op === INQUIRY && q.has("noinquiry")) return this.inquiry(cdb, data);
    if (op === MODE_SENSE_6 && (set === "atapi" || set === "ufi"))
      throw new SenseError(SENSE_ILLEGAL_REQUEST, ASC_INVALID_OPCODE, 0);
    let r: Result;
    try {
      r = await this.t.run({
        lun: this.lun,
        cdb: this.t.shape.block(cdb, this.lun),
        dir,
        data,
        ms,
      });
    } catch (e) {
      if (this.usb.gone || (e instanceof UsbError && e.status === "gone"))
        throw new GoneError(`USB ${this.usb.name} is gone (${message(e)})`);
      throw e;
    }
    if (r.sense !== null) {
      const e = senseOf(r.sense);
      if (e === null) throw new UnsaidError();
      // NO SENSE and RECOVERED ERROR went through (and NO SENSE is all CB says
      // of a command that did), but a deferred error is an earlier command's,
      // and this one wasn't carried out; nor is there anything in empty sense
      // data to make one that failed by its status go through.
      if (
        r.failed === true &&
        !e.deferred &&
        e.key === SENSE_NO_SENSE &&
        e.asc === 0 &&
        e.ascq === 0
      )
        throw new UnsaidError();
      const through =
        !e.deferred &&
        (e.key === SENSE_NO_SENSE ||
          e.key === SENSE_RECOVERED_ERROR ||
          (e.key === SENSE_UNIT_ATTENTION &&
            op === INQUIRY &&
            q.has("stickyua")));
      if (!through) throw e;
    }
    // (The block count, where the last block's number belongs.)
    if (
      op === READ_CAPACITY_10 &&
      q.has("capacityoffbyone") &&
      data !== null &&
      r.done >= 4
    ) {
      const v = new DataView(data.buffer, data.byteOffset, 4);
      const last = v.getUint32(0);
      if (last > 0 && last !== 0xffffffff) v.setUint32(0, last - 1);
    }
    return r.done;
  }

  /** INQUIRY's answer for a device that can't take INQUIRY: a removable disk, by its descriptors' names; no VPD pages. */
  private inquiry(cdb: Uint8Array, data: Uint8Array | null): number {
    if ((cdb[1] & 1) !== 0)
      throw new SenseError(SENSE_ILLEGAL_REQUEST, ASC_INVALID_FIELD, 0);
    const b = new Uint8Array(36).fill(0x20);
    b.set([0x00, 0x80, 0x02, 0x02, 31, 0, 0, 0]);
    const put = (at: number, n: number, s: string): void => {
      for (let i = 0; i < Math.min(n, s.length); i++) {
        const ch = s.charCodeAt(i);
        b[at + i] = ch >= 0x20 && ch < 0x7f ? ch : 0x20;
      }
    };
    put(8, 8, this.usb.manufacturer);
    put(16, 16, this.usb.product);
    put(32, 4, hex(this.usb.descriptor?.release ?? 0, 4).slice(2));
    if (data === null) return 0;
    const n = Math.min(b.length, data.length);
    data.set(b.subarray(0, n));
    return n;
  }
}

// ---------------------------------------------------------------- the driver

/** The transport the quirks say, whatever the interface does. */
function forcedWire(quirks: Quirks): Wire | null {
  if (quirks.has("bulkonly")) return "bulkonly";
  if (quirks.has("cbi")) return "cbi";
  if (quirks.has("cb")) return "cb";
  return null;
}

/** The transport a protocol says. */
function wireOf(protocol: number): Wire | null {
  if (protocol === PROTOCOL_BULK_ONLY || protocol === PROTOCOL_BULK_ONLY_OLD)
    return "bulkonly";
  if (protocol === PROTOCOL_CBI) return "cbi";
  if (protocol === PROTOCOL_CB) return "cb";
  return null;
}

/** The command set the quirks say, else the subclass. */
function commandSetOf(subclass: number, quirks: Quirks): CommandSet | null {
  for (const s of ["scsi", "atapi", "ufi", "rbc"] as const)
    if (quirks.has(s)) return s;
  switch (subclass) {
    case SUBCLASS_UNSAID:
    case SUBCLASS_SCSI:
      return "scsi";
    case SUBCLASS_RBC:
      return "rbc";
    case SUBCLASS_ATAPI:
    case SUBCLASS_QIC157:
    case SUBCLASS_SFF8070:
      return "atapi";
    case SUBCLASS_UFI:
      return "ufi";
  }
  return null;
}

/** An interface's alternate settings. */
function alternates(usb: UsbDevice, iface: Interface): Interface[] {
  return (
    usb.configuration?.interfaces.filter((i) => i.number === iface.number) ?? [
      iface,
    ]
  );
}

/** A Bulk-Only, CB or CBI setting, and its command set. */
type Legacy = { setting: Interface; wire: Wire; set: CommandSet };

/**
 * The setting to use without UAS: the one it's in (alternate setting 1
 * with the altsetting1 quirk), by its descriptor and the quirks; failing
 * that, the first that says Bulk-Only, CB or CBI itself.
 */
function legacySetting(
  usb: UsbDevice,
  iface: Interface,
  quirks: Quirks,
): Legacy | null {
  const alts = alternates(usb, iface);
  const first =
    (quirks.has("altsetting1") && alts.find((a) => a.alternate === 1)) || iface;
  const of = (a: Interface, wire: Wire | null): Legacy | null => {
    const set = commandSetOf(a.subclass, quirks);
    return a.class === CLASS_STORAGE && wire !== null && set !== null
      ? { setting: a, wire, set }
      : null;
  };
  return (
    of(first, forcedWire(quirks) ?? wireOf(first.protocol)) ??
    alts.map((a) => of(a, wireOf(a.protocol))).find((l) => l !== null) ??
    null
  );
}

/** The interface's UAS alternate setting, if it has one with all four pipes, and UAS can be (high speed or better, no other transport forced). */
function uasSetting(
  usb: UsbDevice,
  iface: Interface,
  quirks: Quirks,
): Interface | null {
  if (usb.speed === "low" || usb.speed === "full" || forcedWire(quirks))
    return null;
  for (const a of alternates(usb, iface)) {
    if (
      a.class !== CLASS_STORAGE ||
      a.subclass !== SUBCLASS_SCSI ||
      a.protocol !== PROTOCOL_UAS
    )
      continue;
    const pipes = new Set(a.endpoints.map(pipeOf));
    if (
      [PIPE_COMMAND, PIPE_STATUS, PIPE_DATA_IN, PIPE_DATA_OUT].every((p) =>
        pipes.has(p),
      )
    )
      return a;
  }
  return null;
}

/** Devices whose first interface was looked at for a CD to leave (once a device). */
const checked = new WeakSet<UsbDevice>();

/** Whether unit 0 says it's a CD: INQUIRY, three times a second apart if it refuses it. */
async function isCd(t: BulkOnly): Promise<boolean> {
  const b = new Uint8Array(36);
  const cdb = t.shape.block(Uint8Array.of(INQUIRY, 0, 0, 0, b.length, 0), 0);
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) await sleep(1000);
    let r: Result;
    try {
      r = await t.run({ lun: 0, cdb, dir: "in", data: b, ms: CHECK_MS });
    } catch {
      return false;
    }
    if (r.sense === null) return r.done > 0 && (b[0] & 0x1f) === TYPE_CD;
  }
  return false;
}

/**
 * A device's first interface, on Bulk-Only: if its first configuration
 * (of several, not chosen by a quirk) is a CD, it's put in its second; if
 * it's known to be a CD of its driver until that's ejected, it's ejected
 * (TEST UNIT READY, then START STOP UNIT with LoEj) and left unconfigured,
 * for it to come back as what it is. Whether to go on with it.
 */
async function leaveCd(
  usb: UsbDevice,
  iface: Interface,
  t: BulkOnly,
  quirks: Quirks,
): Promise<boolean> {
  const cfg = usb.configuration;
  if (
    cfg === null ||
    cfg.interfaces[0]?.number !== iface.number ||
    wireOf(iface.protocol) !== "bulkonly" ||
    ![SUBCLASS_SCSI, SUBCLASS_UFI, SUBCLASS_ATAPI, SUBCLASS_SFF8070].includes(
      iface.subclass,
    )
  )
    return true;
  const once = !checked.has(usb);
  checked.add(usb);
  const second = usb.configurations.find((c) => c.index === 1);
  if (
    once &&
    cfg.index === 0 &&
    second !== undefined &&
    !usb.quirks.has("firstconfig") &&
    !usb.quirks.has("secondconfig") &&
    !quirks.has("noinquiry") &&
    (await isCd(t))
  ) {
    print(
      `usb-storage ${usb.name}: a CD in its first configuration: configuration ${second.value} instead`,
    );
    try {
      await usb.chooseConfiguration(second.value);
      return false;
    } catch (e) {
      if (usb.gone) return false;
      print(
        `usb-storage ${usb.name}: configuration ${second.value}: ${message(e)}`,
      );
    }
  }
  if (!quirks.has("eject")) return true;
  const command = (cdb: Uint8Array): Promise<unknown> =>
    t
      .run({ lun: 0, cdb, dir: "none", data: null, ms: CHECK_MS })
      .catch(() => null);
  // (What either comes to doesn't matter.)
  await command(
    t.shape.block(Uint8Array.of(TEST_UNIT_READY, 0, 0, 0, 0, 0), 0),
  );
  await command(
    t.shape.block(Uint8Array.of(START_STOP_UNIT, 0, 0, 0, 2, 0), 0),
  );
  print(`usb-storage ${usb.name}: ejected, to come back as what it is`);
  try {
    await usb.chooseConfiguration(0);
    usb.unconfigured = "ejected its driver's CD";
  } catch (e) {
    if (!usb.gone)
      print(`usb-storage ${usb.name}: unconfiguring it: ${message(e)}`);
  }
  return false;
}

/** The vendor request Shuttle's bridges (and SigmaTel's) want first; what they answer doesn't matter. */
async function shuttle(usb: UsbDevice, iface: Interface): Promise<void> {
  try {
    await usb.controlIn(TYPE_VENDOR | RECIPIENT_DEVICE, 1, 0, iface.number, 2);
  } catch (e) {
    if (usb.gone) throw e;
  }
}

/** The transport, set up: UAS if it has it (else what it falls back on), or Bulk-Only, CB or CBI; null if the device goes to another mode instead. */
async function transportFor(
  usb: UsbDevice,
  iface: Interface,
  uas: Interface | null,
  legacy: Legacy | null,
  quirks: Quirks,
): Promise<Transport | null> {
  if (uas !== null) {
    const t = new Uas(usb, iface, quirks);
    try {
      await t.start(uas);
      return t;
    } catch (e) {
      if (legacy === null || usb.gone) throw e;
      print(
        `usb-storage ${usb.name}: UAS: ${message(e)}; ${WIRE_NAMES[legacy.wire]}`,
      );
    }
  }
  if (legacy === null) throw new Error("it has no transport to use");
  const setting =
    (usb.alternates.get(iface.number) ?? 0) === legacy.setting.alternate
      ? legacy.setting
      : await usb.setInterface(iface.number, legacy.setting.alternate);
  const shape = new Shape(legacy.set, quirks);
  if (legacy.wire !== "bulkonly")
    return new Cbi(usb, setting, legacy.wire, shape);
  const t = new BulkOnly(usb, setting, shape, quirks);
  if (!(await leaveCd(usb, iface, t, quirks))) return null;
  if (quirks.has("shuttle")) await shuttle(usb, setting);
  return t;
}

export const storageDriver: Driver = {
  name: "usb-storage",
  matches: [{ usb: { class: CLASS_STORAGE } }],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device: usb, interface: iface } = link;
    const d = usb.descriptor;
    if (d === null) return null;
    const quirks = quirksOf(
      STORAGE_QUIRKS,
      STORAGE_QUIRK_NAMES,
      "usbstorage.quirks",
      d.vendor,
      d.product,
      d.release,
    );
    if (quirks.has("ignore")) return null;
    const uas = uasSetting(usb, iface, quirks);
    const legacy = legacySetting(usb, iface, quirks);
    if (uas === null && legacy === null) return null;
    if (quirks.size > 0)
      print(`usb-storage ${dev.name}: ${usb.ids}: ${[...quirks].join(", ")}`);
    let transport: Transport | null = null;
    let removed = false;
    const drives: ScsiDrive[] = [];
    const failed: string[] = [];
    let state = "starting";
    const ready = (async () => {
      const t = await transportFor(usb, iface, uas, legacy, quirks);
      if (t === null) {
        state = "it went to its other mode";
        return;
      }
      transport = t;
      for (const lun of await t.units()) {
        if (removed) return;
        const drive = new ScsiDrive(new Unit(usb, t, quirks, lun), usb.serial);
        drives.push(drive);
        try {
          if (!(await drive.start(dev)))
            drives.splice(drives.indexOf(drive), 1);
        } catch (e) {
          drive.stop();
          drives.splice(drives.indexOf(drive), 1);
          if (e instanceof GoneError || usb.gone) return;
          // (The others are what they are.)
          failed.push(`unit ${lun}: ${message(e)}`);
          print(`usb-storage ${dev.name}: unit ${lun}: ${message(e)}`);
        }
      }
      state = "";
      if (drives.length === 0 && failed.length > 0) {
        state = `failed: ${failed.join("; ")}`;
        dev.problem = `usb-storage: ${failed.join("; ")}`;
      }
    })().catch((e: unknown) => {
      state = `failed: ${message(e)}`;
      dev.problem = `usb-storage: ${message(e)}`;
      print(`usb-storage ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () =>
        state || [...drives.map((x) => x.status()), ...failed].join("; "),
      remove: () => {
        removed = true;
        (transport as Transport | null)?.stop();
        for (const x of drives) x.stop();
      },
      ready,
    };
  },
};
