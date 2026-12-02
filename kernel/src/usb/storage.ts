// USB sticks, disks, card readers and floppy drives: the Mass Storage
// class, whose commands are SCSI's (block/scsi.ts knows those), carried by
// whichever transport the device has:
//
// - Bulk-Only (BOT, protocol 0x50): a 31-byte wrapper (CBW) on the bulk OUT
//   endpoint, then the data on either, then a 13-byte status (CSW) on the
//   bulk IN one; a device has one command under way at a time, whichever of
//   its logical units it's for. Where the two disagree an endpoint is
//   stalled, and cleared; what can't go on otherwise gets a reset recovery
//   (the class's reset, both endpoints cleared), and if even that fails,
//   the device's port is reset (core.ts UsbDevice.reset).
// - UAS (USB Attached SCSI, protocol 0x62, often a device's alternate
//   setting 1, with BOT in 0): four pipes, which pipe usage descriptors
//   say: commands (a Command IU), status (a Sense IU per command), data
//   in and out. On USB 3 the status and data pipes have streams, one per
//   command tag, and several commands are under way at once; at high speed
//   there are none, and a command's data waits for the device's Read or
//   Write Ready IU. A command that times out has the device reset.
// - CBI and CB (protocols 0x00 and 0x01, USB floppy drives' UFI commands):
//   the command block goes by a control request (ADSC), padded to 12 bytes;
//   the data on the bulk pipes; CBI's status on the interrupt pipe (UFI's:
//   the ASC and ASCQ), CB's from a REQUEST SENSE after every command.
import { print } from "jsos:intrinsics";
import {
  REQUEST_SENSE,
  SENSE_BYTES,
  ScsiDrive,
  SenseError,
  senseError,
} from "@/block/scsi";
import type { Direction, ScsiTransport } from "@/block/scsi";
import type { Driver, DriverInstance } from "@/hw/device";
import { RECIPIENT_INTERFACE, TYPE_CLASS } from "./core";
import type { UsbDevice } from "./core";
import type { Interface } from "./descriptors";
import { MAX_TRANSFER, UsbError, XFER_BULK, XFER_INTERRUPT } from "./hcd";

const CLASS_STORAGE = 0x08;
const SUBCLASS_ATAPI = 0x02;
const SUBCLASS_UFI = 0x04;
const SUBCLASS_SFF8070 = 0x05;
const SUBCLASS_SCSI = 0x06;
const PROTOCOL_CBI = 0x00;
const PROTOCOL_CB = 0x01;
const PROTOCOL_BULK_ONLY = 0x50;
const PROTOCOL_UAS = 0x62;

/** What one command may move: Linux's limits (some sticks choke on more at USB 2's speeds). */
const maxBytes = (usb: UsbDevice): number =>
  Math.min(MAX_TRANSFER, usb.superSpeed ? 1 << 20 : 120 * 1024);

/** A command's outcome as a transport sees it: whether it passed, and how many bytes of its data counted. */
type Outcome = { passed: boolean; done: number };

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** A REQUEST SENSE's CDB. */
function requestSense(lun = 0, ufi = false): Uint8Array {
  const c = new Uint8Array(6);
  c[0] = REQUEST_SENSE;
  if (ufi) c[1] = lun << 5;
  c[4] = SENSE_BYTES;
  return c;
}

/** The bulk endpoint going `dir` (0x80: IN). */
function bulk(iface: Interface, dir: number): number {
  const e = iface.endpoints.find(
    (x) => x.type === XFER_BULK && (x.address & 0x80) === dir,
  );
  if (e === undefined)
    throw new Error(`it has no bulk ${dir ? "IN" : "OUT"} endpoint`);
  return e.address;
}

/** A transport: what the driver gets units of. */
interface Transport {
  readonly name: string;
  units(): Promise<number[]>;
  unit(lun: number): ScsiTransport;
  /** The device is going: what's under way fails. */
  stop(): void;
}

// ---------------------------------------------------------------- Bulk-Only

const BULK_ONLY_RESET = 0xff;
const GET_MAX_LUN = 0xfe;
const CBW_SIGNATURE = 0x43425355;
const CBW_BYTES = 31;
const CBW_IN = 0x80;
const CSW_SIGNATURE = 0x53425355;
const CSW_BYTES = 13;
const STATUS_PASSED = 0;
const STATUS_FAILED = 1;

class BulkOnly implements Transport {
  readonly name = "Bulk-Only";
  private readonly endpointIn: number;
  private readonly endpointOut: number;
  private tag = 0;
  /** One command at a time. */
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly usb: UsbDevice,
    private readonly iface: Interface,
  ) {
    this.endpointIn = bulk(iface, 0x80);
    this.endpointOut = bulk(iface, 0);
  }

  /** Its logical units. */
  async units(): Promise<number[]> {
    let n = 1;
    try {
      const b = await this.usb.controlIn(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        GET_MAX_LUN,
        0,
        this.iface.number,
        1,
      );
      n = b.length < 1 ? 1 : Math.min(b[0] & 0xf, 15) + 1;
    } catch (e) {
      // (One that has only one may stall.)
      if (!(
        e instanceof UsbError &&
        (e.status === "stall" || e.status === "timeout")
      ))
        throw e;
    }
    return Array.from({ length: n }, (_, i) => i);
  }

  unit(lun: number): ScsiTransport {
    return {
      where: `USB ${this.usb.name}${lun > 0 ? ` unit ${lun}` : ""}`,
      maxBytes: maxBytes(this.usb),
      command: (cdb, dir, data, ms) => {
        const run = (): Promise<number> =>
          this.checked(lun, cdb, dir, data, ms);
        const next = this.busy.then(run, run);
        this.busy = next.catch(() => undefined);
        return next;
      },
    };
  }

  stop(): void {}

  /** A command; what it failed of (REQUEST SENSE says it) is thrown. */
  private async checked(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    const r = await this.recovered(lun, cdb, dir, data, ms);
    if (r.passed) return r.done;
    const sense = new Uint8Array(SENSE_BYTES);
    if (!(await this.recovered(lun, requestSense(), "in", sense, ms)).passed)
      throw new Error("the command failed, and it doesn't say why");
    throw senseError(sense);
  }

  /** A command, with the reset recovery after it if it couldn't be carried (then its error is thrown). */
  private async recovered(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<Outcome> {
    try {
      return await this.run(lun, cdb, dir, data, ms);
    } catch (e) {
      if (!this.usb.gone) await this.recover(message(e));
      throw e;
    }
  }

  private async run(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<Outcome> {
    const length = data === null ? 0 : data.length;
    const tag = (this.tag = (this.tag + 1) >>> 0);
    const cbw = new Uint8Array(CBW_BYTES);
    const v = new DataView(cbw.buffer);
    v.setUint32(0, CBW_SIGNATURE, true);
    v.setUint32(4, tag, true);
    v.setUint32(8, length, true);
    cbw[12] = dir === "in" ? CBW_IN : 0;
    cbw[13] = lun;
    cbw[14] = cdb.length;
    cbw.set(cdb, 15);
    await this.usb.transfer(this.endpointOut, cbw, { ms });
    if (data !== null && length > 0) {
      const endpoint = dir === "in" ? this.endpointIn : this.endpointOut;
      try {
        if (dir === "in")
          data.set(await this.usb.transfer(endpoint, length, { ms }));
        else await this.usb.transfer(endpoint, data, { ms });
      } catch (e) {
        // (It has no more to say, or takes no more: the status says how much counted.)
        if (!(e instanceof UsbError && e.status === "stall")) throw e;
        await this.usb.clearHalt(endpoint);
      }
    }
    const csw = await this.status(ms);
    const s = new DataView(csw.buffer, csw.byteOffset, csw.length);
    if (
      csw.length !== CSW_BYTES ||
      s.getUint32(0, true) !== CSW_SIGNATURE ||
      s.getUint32(4, true) !== tag
    )
      throw new Error("its status makes no sense");
    const left = s.getUint32(8, true);
    if (csw[12] !== STATUS_PASSED && csw[12] !== STATUS_FAILED)
      throw new Error("a phase error");
    if (left > length)
      throw new Error(`its status says ${left} of ${length} bytes are left`);
    return { passed: csw[12] === STATUS_PASSED, done: length - left };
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
      await this.usb.reset().catch(() => {});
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
const IU_READ_READY = 0x06;
const IU_WRITE_READY = 0x07;
const IU_BYTES = 32;
const SENSE_IU_BYTES = 16 + 252;
const STATUS_GOOD = 0;
const STATUS_CHECK_CONDITION = 2;
const REPORT_LUNS = 0xa0;
/** The most commands under way at once. */
const UAS_DEPTH = 32;

/** The pipe an endpoint is, by its pipe usage descriptor. */
function pipeOf(e: Interface["endpoints"][number]): number {
  const d = e.extra.find((x) => x[1] === DESC_PIPE_USAGE && x.length >= 3);
  return d === undefined ? 0 : d[2];
}

/** The interface's UAS alternate setting, if it has one with all four pipes. */
function uasSetting(usb: UsbDevice, iface: Interface): Interface | null {
  const alts =
    usb.configuration?.interfaces.filter(
      (i) =>
        i.number === iface.number &&
        i.class === CLASS_STORAGE &&
        i.protocol === PROTOCOL_UAS,
    ) ?? [];
  for (const a of alts) {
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

class Uas implements Transport {
  readonly name = "UAS";
  private command = 0;
  private status = 0;
  private dataIn = 0;
  private dataOut = 0;
  /** Streams each pipe has (0: none, high speed). */
  private streams = 0;
  /** How many tags there are (commands under way at once), and those free to use (with streams: a stream each). */
  private tags = 1;
  private free: number[] = [];
  private waiting: (() => void)[] = [];
  /** Without streams, one command at a time. */
  private busy: Promise<unknown> = Promise.resolve();
  /** A reset going on: commands wait for it. */
  private recovering: Promise<void> | null = null;
  private stopped = false;

  constructor(
    private readonly usb: UsbDevice,
    private iface: Interface,
  ) {}

  /** The UAS setting, its pipes, and their streams. */
  async start(setting: Interface): Promise<void> {
    if (this.iface.alternate !== setting.alternate)
      this.iface = await this.usb.setInterface(
        setting.number,
        setting.alternate,
      );
    for (const e of this.iface.endpoints) {
      const p = pipeOf(e);
      if (p === PIPE_COMMAND) this.command = e.address;
      else if (p === PIPE_STATUS) this.status = e.address;
      else if (p === PIPE_DATA_IN) this.dataIn = e.address;
      else if (p === PIPE_DATA_OUT) this.dataOut = e.address;
    }
    await this.setUpStreams();
  }

  private async setUpStreams(): Promise<void> {
    this.streams = this.usb.superSpeed
      ? await this.usb.setStreams(
          [this.status, this.dataIn, this.dataOut],
          UAS_DEPTH,
        )
      : 0;
    if (this.usb.superSpeed && this.streams === 0)
      throw new Error("its pipes have no streams");
    this.tags = Math.max(1, Math.min(this.streams, UAS_DEPTH));
    this.free = Array.from({ length: this.tags }, (_, i) => i + 1);
  }

  /** REPORT LUNS: its logical units (0 alone if it won't say). */
  async units(): Promise<number[]> {
    const b = new Uint8Array(8 + 8 * 16);
    const c = new Uint8Array(12);
    c[0] = REPORT_LUNS;
    new DataView(c.buffer).setUint32(6, b.length);
    try {
      await this.unit(0).command(c, "in", b, 10000);
    } catch {
      return [0];
    }
    const n = Math.min(16, new DataView(b.buffer).getUint32(0) / 8);
    const out: number[] = [];
    for (let i = 0; i < n; i++) {
      const at = 8 + i * 8;
      // (Peripheral and flat addressing: the number is in the first two bytes.)
      out.push(((b[at] & 0x3f) << 8) | b[at + 1]);
    }
    return out.length ? out.sort((x, y) => x - y) : [0];
  }

  unit(lun: number): ScsiTransport {
    return {
      where: `USB ${this.usb.name}${lun > 0 ? ` unit ${lun}` : ""}, UAS${this.streams > 0 ? ` (${this.tags} streams)` : ""}`,
      maxBytes: maxBytes(this.usb),
      depth: this.tags,
      vpd: true,
      command: (cdb, dir, data, ms) => this.queued(lun, cdb, dir, data, ms),
    };
  }

  stop(): void {
    this.stopped = true;
  }

  private async queued(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    while (this.recovering !== null) await this.recovering;
    if (this.streams === 0) {
      const run = (): Promise<number> => this.tagged(lun, cdb, dir, data, ms);
      const next = this.busy.then(run, run);
      this.busy = next.catch(() => undefined);
      return next;
    }
    return this.tagged(lun, cdb, dir, data, ms);
  }

  private async tagged(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    while (this.free.length === 0)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    const tag = this.free.shift() as number;
    try {
      return await this.run(tag, lun, cdb, dir, data, ms);
    } catch (e) {
      if (e instanceof SenseError || this.usb.gone || this.stopped) throw e;
      await this.recover(message(e));
      throw e;
    } finally {
      this.free.push(tag);
      this.waiting.shift()?.();
    }
  }

  private commandIu(tag: number, lun: number, cdb: Uint8Array): Uint8Array {
    if (cdb.length > 16) throw new Error(`a CDB of ${cdb.length} bytes`);
    const iu = new Uint8Array(IU_BYTES);
    iu[0] = IU_COMMAND;
    iu[2] = tag >> 8;
    iu[3] = tag;
    // LUN: peripheral device addressing for the first 256, flat above.
    iu[8] = lun < 256 ? 0 : 0x40 | (lun >> 8);
    iu[9] = lun;
    iu.set(cdb, 16);
    return iu;
  }

  private async run(
    tag: number,
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    const length = data === null ? 0 : data.length;
    const usb = this.usb;
    const streamed = this.streams > 0;
    const opts = { ms, stream: streamed ? tag : undefined };
    const moveData = async (): Promise<number> => {
      if (data === null || length === 0) return 0;
      if (dir === "in") {
        const got = await usb.transfer(this.dataIn, length, opts);
        data.set(got);
        return got.length;
      }
      await usb.transfer(this.dataOut, data, opts);
      return length;
    };
    let done = 0;
    let sense: Uint8Array;
    if (streamed) {
      // The status and data transfers wait on the command's streams; then the command goes.
      const status = usb.transfer(this.status, SENSE_IU_BYTES, opts);
      const moved = moveData();
      // (Their failures are seen below; neither is left unhandled meanwhile.)
      status.catch(() => {});
      moved.catch(() => {});
      await usb.transfer(this.command, this.commandIu(tag, lun, cdb), { ms });
      [sense, done] = await Promise.all([status, moved]);
    } else {
      const status = usb.transfer(this.status, SENSE_IU_BYTES, { ms });
      status.catch(() => {});
      await usb.transfer(this.command, this.commandIu(tag, lun, cdb), { ms });
      sense = await status;
      // Without streams the device says when the data can go.
      if (sense[0] === IU_READ_READY || sense[0] === IU_WRITE_READY) {
        const status2 = usb.transfer(this.status, SENSE_IU_BYTES, { ms });
        status2.catch(() => {});
        done = await moveData();
        sense = await status2;
      }
    }
    const got = (sense[2] << 8) | sense[3];
    if (got !== tag) throw new Error(`a status for tag ${got}, not ${tag}`);
    if (sense[0] === IU_RESPONSE)
      throw new Error(`a response IU (code ${sense[7]})`);
    if (sense[0] !== IU_SENSE) throw new Error(`an IU of type ${sense[0]}`);
    if (sense[6] === STATUS_GOOD) return done;
    if (sense[6] === STATUS_CHECK_CONDITION) {
      const n = (sense[14] << 8) | sense[15];
      if (n >= 14) throw senseError(sense.subarray(16, 16 + n));
      throw new Error("check condition, without sense data");
    }
    throw new Error(`SCSI status ${sense[6].toString(16)}`);
  }

  /** What's under way is called off, the device reset, its pipes and streams set up again. */
  private recover(why: string): Promise<void> {
    if (this.recovering === null) {
      this.recovering = (async () => {
        print(`usb-storage ${this.usb.name}: ${why}: resetting it`);
        try {
          for (const ep of [
            this.status,
            this.dataIn,
            this.dataOut,
            this.command,
          ])
            await this.usb.cancel(ep).catch(() => {});
          await this.usb.reset();
          if (this.streams > 0) await this.setUpStreams();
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
const INQUIRY = 0x12;

class Cbi implements Transport {
  readonly name: string;
  private readonly endpointIn: number;
  private readonly endpointOut: number;
  /** CBI's interrupt endpoint (CB has none). */
  private readonly endpointIntr: number;
  /** Command blocks are 12 bytes (UFI, ATAPI, SFF-8070i). */
  private readonly pad12: boolean;
  private readonly ufi: boolean;
  private busy: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly usb: UsbDevice,
    private readonly iface: Interface,
  ) {
    this.endpointIn = bulk(iface, 0x80);
    this.endpointOut = bulk(iface, 0);
    const intr = iface.endpoints.find(
      (e) => e.type === XFER_INTERRUPT && (e.address & 0x80) !== 0,
    );
    this.endpointIntr =
      iface.protocol === PROTOCOL_CBI && intr !== undefined ? intr.address : -1;
    this.ufi = iface.subclass === SUBCLASS_UFI;
    this.pad12 =
      this.ufi ||
      iface.subclass === SUBCLASS_ATAPI ||
      iface.subclass === SUBCLASS_SFF8070;
    this.name = this.endpointIntr >= 0 ? "CBI" : "CB";
  }

  async units(): Promise<number[]> {
    return [0];
  }

  unit(lun: number): ScsiTransport {
    return {
      where: `USB ${this.usb.name}, ${this.name}`,
      maxBytes: maxBytes(this.usb),
      command: (cdb, dir, data, ms) => {
        const run = (): Promise<number> =>
          this.checked(lun, cdb, dir, data, ms);
        const next = this.busy.then(run, run);
        this.busy = next.catch(() => undefined);
        return next;
      },
    };
  }

  stop(): void {}

  private async checked(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number> {
    let r: Outcome;
    try {
      r = await this.run(lun, cdb, dir, data, ms);
    } catch (e) {
      if (!this.usb.gone) await this.recover(message(e));
      throw e;
    }
    // CB can't say how a command went, and UFI's status is only its ASC: REQUEST SENSE says (but not of itself, or of INQUIRY).
    const asks =
      cdb[0] !== REQUEST_SENSE &&
      cdb[0] !== INQUIRY &&
      (!r.passed || this.endpointIntr < 0);
    if (!asks) {
      if (r.passed) return r.done;
      throw new Error("the command failed");
    }
    const sense = new Uint8Array(SENSE_BYTES);
    const s = await this.run(lun, requestSense(lun, this.ufi), "in", sense, ms);
    if (!s.passed)
      throw new Error("the command failed, and it doesn't say why");
    const err = senseError(sense);
    if (err.key === 0 || err.key === 1) {
      if (r.passed || this.endpointIntr < 0) return r.done;
    }
    throw err;
  }

  private async run(
    lun: number,
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<Outcome> {
    const block = new Uint8Array(
      this.pad12 ? Math.max(12, cdb.length) : cdb.length,
    );
    block.set(cdb);
    if (this.ufi) block[1] = (block[1] & 0x1f) | (lun << 5);
    try {
      await this.usb.controlOut(
        TYPE_CLASS | RECIPIENT_INTERFACE,
        ADSC,
        0,
        this.iface.number,
        block,
        ms,
      );
    } catch (e) {
      // A stall here is the command refused.
      if (e instanceof UsbError && e.status === "stall")
        return { passed: false, done: 0 };
      throw e;
    }
    const length = data === null ? 0 : data.length;
    let done = 0;
    let stalled = false;
    if (data !== null && length > 0) {
      const endpoint = dir === "in" ? this.endpointIn : this.endpointOut;
      try {
        if (dir === "in") {
          const got = await this.usb.transfer(endpoint, length, { ms });
          data.set(got);
          done = got.length;
        } else {
          await this.usb.transfer(endpoint, data, { ms });
          done = length;
        }
      } catch (e) {
        if (!(e instanceof UsbError && e.status === "stall")) throw e;
        await this.usb.clearHalt(endpoint);
        stalled = true;
      }
    }
    if (this.endpointIntr < 0) return { passed: !stalled, done };
    const b = await this.usb.transfer(this.endpointIntr, 2, { ms });
    if (b.length < 2) throw new Error(`its status came as ${b.length} bytes`);
    // UFI: the ASC and ASCQ; else bType 0 and bValue's low bits: 0 passed, 1 failed, 2 phase error, 3 persistent failure.
    if (this.ufi) return { passed: !stalled && b[0] === 0 && b[1] === 0, done };
    if (b[0] !== 0) throw new Error(`a status of type ${b[0]}`);
    if ((b[1] & 3) === 2) throw new Error("a phase error");
    return { passed: !stalled && (b[1] & 3) === 0, done };
  }

  /** The command block reset (CBI 2.2: SEND DIAGNOSTIC's), and both bulk endpoints cleared; a port reset if that fails. */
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
    } catch (e) {
      if (this.usb.gone) return;
      print(
        `usb-storage ${this.usb.name}: the command block reset failed (${message(e)})`,
      );
      await this.usb.reset().catch(() => {});
    }
  }
}

// ---------------------------------------------------------------- the driver

/** The transport for an interface (its alternate setting 0), and whether it's set up. */
async function transportFor(
  usb: UsbDevice,
  iface: Interface,
): Promise<Transport> {
  const uas = uasSetting(usb, iface);
  if (uas !== null) {
    const t = new Uas(usb, iface);
    try {
      await t.start(uas);
      return t;
    } catch (e) {
      if (iface.protocol !== PROTOCOL_BULK_ONLY) throw e;
      print(`usb-storage ${usb.name}: UAS: ${message(e)}; Bulk-Only`);
      await usb.setInterface(iface.number, iface.alternate);
    }
  }
  if (iface.protocol === PROTOCOL_BULK_ONLY) return new BulkOnly(usb, iface);
  if (iface.protocol === PROTOCOL_CBI || iface.protocol === PROTOCOL_CB)
    return new Cbi(usb, iface);
  throw new Error(`transport protocol ${iface.protocol.toString(16)}`);
}

export const storageDriver: Driver = {
  name: "usb-storage",
  matches: [
    { usb: { class: CLASS_STORAGE, subclass: SUBCLASS_SCSI } },
    { usb: { class: CLASS_STORAGE, subclass: SUBCLASS_UFI } },
    { usb: { class: CLASS_STORAGE, subclass: SUBCLASS_ATAPI } },
    { usb: { class: CLASS_STORAGE, subclass: SUBCLASS_SFF8070 } },
  ],
  probe(dev): DriverInstance | null {
    const link = dev.usb;
    if (link === null || link.interface === null) return null;
    const { device, interface: iface } = link;
    const p = iface.protocol;
    if (
      p !== PROTOCOL_BULK_ONLY &&
      p !== PROTOCOL_UAS &&
      p !== PROTOCOL_CBI &&
      p !== PROTOCOL_CB
    )
      return null;
    let transport: Transport | null = null;
    const drives: ScsiDrive[] = [];
    let state = "starting";
    const ready = (async () => {
      const t = await transportFor(device, iface);
      transport = t;
      for (const lun of await t.units()) {
        const drive = new ScsiDrive(t.unit(lun), device.serial);
        drives.push(drive);
        await drive.start(dev);
      }
      state = "";
    })().catch((e: unknown) => {
      state = `failed: ${message(e)}`;
      dev.problem = `usb-storage: ${message(e)}`;
      print(`usb-storage ${dev.name}: ${dev.problem}`);
    });
    return {
      status: () => state || drives.map((d) => d.status()).join("; "),
      remove: () => {
        (transport as Transport | null)?.stop();
        for (const d of drives) d.stop();
      },
      ready,
    };
  },
};
