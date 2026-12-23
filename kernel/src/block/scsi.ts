// SCSI disks and CD/DVD drives, whatever carries their commands: the command
// layer over a transport (USB's Bulk-Only, UAS and CBI ones, usb/storage.ts),
// after SPC and SBC. A transport moves commands (one at a time, or as many as
// its depth), with their data, and says how they ended (a SenseError: why the
// device refused one; an UnsaidError: it failed one, and doesn't say why; a
// BusyError: it's busy; a GoneError: it's unplugged); this layer knows what
// to send.
//
// INQUIRY says what's there; TEST UNIT READY and READ CAPACITY whether there's
// a medium, and how big. With one it's a Disk (block/disk.ts): sda, sdb, ...,
// or sr0, sr1, ... (read-only). Media that come and go (card readers) are asked
// after every two seconds; one that changed takes the disk away, and what's in
// now makes another; one that can't be read is asked after again, too. A
// medium is ejected (PREVENT ALLOW MEDIUM REMOVAL, then START STOP UNIT), and
// a disk spun down before the power goes.
//
// A unit that's busy, or not ready yet (NOT READY, but for a medium that
// isn't there), is asked again every 100 ms, for up to 20 s; one that says
// it has to be started (NOT READY, 04h/02h: a disk that spun down) is sent
// START STOP UNIT first. A unit attention, an aborted command or one that
// couldn't be carried is tried again a few times; the rest fail, a request
// to a unit that's gone as "gone". A deferred error is an earlier command's
// (a write the cache had taken): the command that hears of it wasn't carried
// out and goes again, and the next flush fails. A unit that hangs on being
// asked whether it's write protected is only asked that once.
import type { Device } from "@/hw/device";
import { sleep } from "@/hw/wait";
import { BlockError, addDisk, diskLog, formatSize, removeDisk } from "./disk";
import type { Disk } from "./disk";

/** Which way a command's data goes. */
export type Direction = "none" | "in" | "out";

/** What carries commands to one logical unit. */
export interface ScsiTransport {
  /** "USB", for people. */
  readonly where: string;
  /** The most bytes one command may move. */
  readonly maxBytes: number;
  /** How many commands may be under way at once (default 1). */
  readonly depth?: number;
  /** Whether it may be asked for vital product data (the unit's serial number): USB's Bulk-Only devices often can't take it, as Linux has it. */
  readonly vpd?: boolean;
  /**
   * Runs a command with `data` (in: filled; out: sent; its length is the
   * transfer's): how many bytes of it counted. Throws a SenseError when the
   * device refused it, anything else when it couldn't be carried.
   */
  command(
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<number>;
}

const SENSE_KEYS = [
  "NO SENSE",
  "RECOVERED ERROR",
  "NOT READY",
  "MEDIUM ERROR",
  "HARDWARE ERROR",
  "ILLEGAL REQUEST",
  "UNIT ATTENTION",
  "DATA PROTECT",
  "BLANK CHECK",
  "VENDOR SPECIFIC",
  "COPY ABORTED",
  "ABORTED COMMAND",
  "",
  "VOLUME OVERFLOW",
  "MISCOMPARE",
  "",
];

/** A command that ended in a check condition: what REQUEST SENSE said. */
export class SenseError extends Error {
  constructor(
    readonly key: number,
    readonly asc: number,
    readonly ascq: number,
    /** It's of an earlier command (SPC-4 4.5.5): the one it came in answer to wasn't carried out. */
    readonly deferred = false,
  ) {
    super(
      `${SENSE_KEYS[key] || `sense key ${key}`}, ASC/ASCQ ${asc.toString(16).padStart(2, "0")}/${ascq.toString(16).padStart(2, "0")}`,
    );
    this.name = "SenseError";
  }
}

/** A command the device failed without saying why. */
export class UnsaidError extends Error {
  constructor() {
    super("the command failed, and it doesn't say why");
    this.name = "UnsaidError";
  }
}

/** A medium that can't be a disk. */
class MediumError extends Error {}

/** A command that ended in status BUSY or TASK SET FULL: it's sent again a little later. */
export class BusyError extends Error {
  constructor(message = "it's busy") {
    super(message);
    this.name = "BusyError";
  }
}

/** What a transport throws once its device is gone (unplugged): nothing is tried again, and requests fail as "gone". */
export class GoneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GoneError";
  }
}

// Commands.
const TEST_UNIT_READY = 0x00;
export const REQUEST_SENSE = 0x03;
const INQUIRY = 0x12;
const VPD_SERIAL = 0x80;
const MODE_SENSE_6 = 0x1a;
const START_STOP_UNIT = 0x1b;
const PREVENT_ALLOW_MEDIUM_REMOVAL = 0x1e;
const MODE_SENSE_10 = 0x5a;
const READ_CAPACITY_10 = 0x25;
const READ_10 = 0x28;
const WRITE_10 = 0x2a;
const SYNCHRONIZE_CACHE_10 = 0x35;
const READ_16 = 0x88;
const WRITE_16 = 0x8a;
const SERVICE_ACTION_IN_16 = 0x9e;
const READ_CAPACITY_16 = 0x10;

export const SENSE_BYTES = 18;
export const SENSE_NO_SENSE = 0;
export const SENSE_RECOVERED_ERROR = 1;
const SENSE_NOT_READY = 2;
const SENSE_MEDIUM_ERROR = 3;
export const SENSE_ILLEGAL_REQUEST = 5;
export const SENSE_UNIT_ATTENTION = 6;
const SENSE_DATA_PROTECT = 7;
const SENSE_ABORTED_COMMAND = 0x0b;
/** NOT READY's: on its way to being ready (ASCQ 01h), or to be started (02h, START STOP UNIT). */
const ASC_NOT_READY = 0x04;
const ASCQ_START_REQUIRED = 0x02;
const ASC_MEDIUM_CHANGED = 0x28;
const ASC_NO_MEDIUM = 0x3a;

// Peripheral device types.
const TYPE_DISK = 0x00;
const TYPE_CD = 0x05;
const TYPE_OPTICAL = 0x07;
const TYPE_RBC = 0x0e;
const TYPE_NONE = 0x1f;

const COMMAND_MS = 30000;
/** START STOP UNIT may take a disk's spinning up. */
const START_MS = 60000;
const RETRIES = 3;
/** How often it's looked whether there's another medium (ms). */
const POLL_MS = 2000;
/** How long a medium may take to be ready (ms). */
const READY_MS = 20000;

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);
const text = (b: Uint8Array): string =>
  [...b]
    .map((c) => (c >= 0x20 && c < 0x7f ? String.fromCharCode(c) : " "))
    .join("")
    .trim();
const be32 = (b: Uint8Array, at: number): number =>
  ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;

function put32(b: Uint8Array, at: number, v: number): void {
  b[at] = v >>> 24;
  b[at + 1] = v >>> 16;
  b[at + 2] = v >>> 8;
  b[at + 3] = v;
}

/**
 * Sense data (REQUEST SENSE's answer, or what came with a check
 * condition), as an error: fixed format (70h, 71h) or descriptor format
 * (72h, 73h), the ASC and ASCQ 0 where it's too short to have them; null
 * if it isn't sense data at all.
 */
export function senseOf(b: Uint8Array): SenseError | null {
  const code = b.length > 0 ? b[0] & 0x7f : 0;
  const deferred = (code & 1) !== 0;
  if ((code === 0x72 || code === 0x73) && b.length >= 2)
    return new SenseError(b[1] & 0xf, b[2] ?? 0, b[3] ?? 0, deferred);
  if ((code === 0x70 || code === 0x71) && b.length >= 3)
    return b.length >= 14
      ? new SenseError(b[2] & 0xf, b[12], b[13], deferred)
      : new SenseError(b[2] & 0xf, 0, 0, deferred);
  return null;
}

/** Whether a unit says that its medium is another than it was. */
const mediumChanged = (e: unknown): boolean =>
  e instanceof SenseError &&
  e.key === SENSE_UNIT_ATTENTION &&
  e.asc === ASC_MEDIUM_CHANGED;

/** Whether a unit says that it has no medium. */
const noMedium = (e: unknown): boolean =>
  e instanceof SenseError &&
  e.key === SENSE_NOT_READY &&
  e.asc === ASC_NO_MEDIUM;

/** Whether a unit says it has to be started (a disk that spun down). */
const needsStart = (e: unknown): boolean =>
  e instanceof SenseError &&
  e.key === SENSE_NOT_READY &&
  e.asc === ASC_NOT_READY &&
  e.ascq === ASCQ_START_REQUIRED;

/** Whether a command is worth waiting for: the unit's busy, or on its way to being ready (or has to be started). */
const notReady = (e: unknown): boolean =>
  e instanceof BusyError ||
  (e instanceof SenseError && e.key === SENSE_NOT_READY && !noMedium(e));

/** A logical unit: a disk or a drive, with or without a medium. */
export class ScsiDrive {
  private disk: Disk | null = null;
  private node: Device | null = null;
  private type = TYPE_DISK;
  private removable = false;
  private model = "";
  private sectors = 0;
  private sectorSize = 512;
  private readOnly = false;
  private cached = true;
  /** It has mode parameters to ask for, as far as is known. */
  private modes = true;
  private state = "starting";
  /** What a deferred error said of a write that had counted as done: the next flush fails with it. */
  private lost: SenseError | null = null;

  constructor(
    private readonly t: ScsiTransport,
    private serial: string,
  ) {}

  status(): string {
    return this.disk === null
      ? this.state
      : `${this.disk.name}, ${formatSize(this.disk.size)}`;
  }

  /**
   * Asks what it is, and adds its Disk, as a child of `node`, if there's a
   * medium: whether there's a unit there at all (INQUIRY's peripheral
   * qualifier 3, or type 1Fh: none).
   */
  async start(node: Device): Promise<boolean> {
    this.node = node;
    const b = new Uint8Array(36);
    const c = new Uint8Array(6);
    c[0] = INQUIRY;
    c[4] = b.length;
    await this.retried(() => this.t.command(c, "in", b, COMMAND_MS));
    this.type = b[0] & 0x1f;
    if (b[0] >>> 5 === 3 || this.type === TYPE_NONE) {
      this.state = "no unit";
      this.node = null;
      return false;
    }
    // (Qualifier 0: there's something there.)
    if (
      b[0] >>> 5 !== 0 ||
      (this.type !== TYPE_DISK &&
        this.type !== TYPE_CD &&
        this.type !== TYPE_OPTICAL &&
        this.type !== TYPE_RBC)
    ) {
      this.state = `a SCSI device of type ${this.type}`;
      return true;
    }
    this.removable = (b[1] & 0x80) !== 0;
    this.model =
      `${text(b.subarray(8, 16))} ${text(b.subarray(16, 32))}`.trim();
    if (this.t.vpd) this.serial = (await this.unitSerial()) || this.serial;
    try {
      await this.look();
    } catch (e) {
      // (A medium that won't do may be taken out for one that does; a unit that can't be reached is given up on.)
      if (
        !this.removable ||
        !(
          e instanceof SenseError ||
          e instanceof UnsaidError ||
          e instanceof BusyError ||
          e instanceof MediumError
        )
      )
        throw e;
      this.state = message(e);
      diskLog("scsi", `${this.model}, ${this.t.where}: ${this.state}`);
    }
    if (this.removable) void this.poll();
    return true;
  }

  /** The Unit Serial Number VPD page's, if it has one. */
  private async unitSerial(): Promise<string> {
    const b = new Uint8Array(252);
    const c = Uint8Array.of(INQUIRY, 1, VPD_SERIAL, 0, b.length, 0);
    try {
      const n = await this.t.command(c, "in", b, COMMAND_MS);
      if (n < 4 || b[1] !== VPD_SERIAL) return "";
      return text(b.subarray(4, 4 + Math.min(b[3], n - 4)));
    } catch {
      return "";
    }
  }

  /** It's gone (or its driver goes). */
  stop(): void {
    this.node = null;
    this.drop();
  }

  private drop(): void {
    if (this.disk !== null) removeDisk(this.disk);
    this.disk = null;
    this.lost = null;
  }

  /** Whether `e` is a deferred error: what it says of an earlier write is kept for the next flush, and the command it came in answer to is to go again. */
  private deferred(e: unknown): boolean {
    if (!(e instanceof SenseError) || !e.deferred) return false;
    if (e.key !== SENSE_NO_SENSE && e.key !== SENSE_RECOVERED_ERROR) {
      this.lost = e;
      diskLog(this.disk?.name ?? "scsi", `an earlier write: ${e.message}`);
    }
    return true;
  }

  /**
   * Runs `op`, again where that may help: a few times where the device only
   * had something to say first (a unit attention, but a removable medium
   * changed; a deferred error), aborted it, or it couldn't be carried
   * (unless `carried`: it's one that devices hang on); every 100 ms, for up
   * to READY_MS, while it's busy or not ready yet, once started if it says
   * it has to be.
   */
  private async retried<T>(op: () => Promise<T>, carried = false): Promise<T> {
    let started = false;
    for (let attempt = 0, waited = 0; ;) {
      try {
        return await op();
      } catch (e) {
        if (e instanceof GoneError || this.node === null) throw e;
        const deferred = this.deferred(e);
        if (!deferred && notReady(e)) {
          if (waited >= READY_MS) throw e;
          if (needsStart(e) && !started) {
            started = true;
            await this.startUnit();
          } else {
            await sleep(100);
            waited += 100;
          }
          continue;
        }
        if (++attempt > RETRIES || (carried && !(e instanceof SenseError)))
          throw e;
        if (
          e instanceof SenseError &&
          !deferred &&
          e.key !== SENSE_ABORTED_COMMAND &&
          (e.key !== SENSE_UNIT_ATTENTION ||
            (this.removable && mediumChanged(e)))
        )
          throw e;
      }
    }
  }

  /** START STOP UNIT with Start, for a unit that says it has to be started: what it comes to shows in what's asked next. */
  private async startUnit(): Promise<void> {
    try {
      await this.t.command(
        Uint8Array.of(START_STOP_UNIT, 0, 0, 0, 0x01, 0),
        "none",
        null,
        START_MS,
      );
    } catch (e) {
      if (e instanceof GoneError) throw e;
    }
  }

  /** Whether there's a medium, once it's ready (or started): the one the disk is, while there's a disk (it's said once that it changed). */
  private async ready(): Promise<boolean> {
    let started = false;
    let unsaid = 0;
    for (let waited = 0; ; waited += 100) {
      try {
        await this.t.command(
          Uint8Array.of(TEST_UNIT_READY, 0, 0, 0, 0, 0),
          "none",
          null,
          COMMAND_MS,
        );
        return true;
      } catch (e) {
        if (e instanceof UnsaidError) {
          // (One that keeps failing it without a reason may still answer READ CAPACITY.)
          if (++unsaid > RETRIES) return true;
          await sleep(100);
          continue;
        }
        if (!(e instanceof SenseError || e instanceof BusyError)) throw e;
        if (waited < READY_MS && this.deferred(e)) continue;
        if (e instanceof SenseError) {
          if (noMedium(e) || (this.disk !== null && mediumChanged(e)))
            return false;
          // (One that has no TEST UNIT READY may still answer READ CAPACITY.)
          if (e.key === SENSE_ILLEGAL_REQUEST) return true;
        }
        if (waited >= READY_MS) throw e;
        if (needsStart(e) && !started) {
          started = true;
          await this.startUnit();
        } else if (notReady(e)) await sleep(100);
        else if (
          e instanceof SenseError &&
          e.key !== SENSE_UNIT_ATTENTION &&
          e.key !== SENSE_ABORTED_COMMAND
        )
          throw e;
      }
    }
  }

  /** Adds the disk, if there's one to add. */
  private async look(): Promise<void> {
    this.state = "no medium";
    if (!(await this.ready())) return;
    await this.capacity();
    this.readOnly = this.type === TYPE_CD || (await this.writeProtected());
    if (this.node === null) return;
    const cd = this.type === TYPE_CD;
    const most = Math.max(
      1,
      Math.min(Math.floor(this.t.maxBytes / this.sectorSize), 65535),
    );
    const disk = addDisk(this.node, cd ? "sr" : "sd", {
      sectorSize: this.sectorSize,
      sectors: this.sectors,
      readOnly: this.readOnly,
      removable: this.removable,
      partitioned: !cd,
      maxSectors: most,
      depth: this.t.depth ?? 1,
      model: this.model,
      serial: this.serial,
      read: (lba, count, into) => this.transfer(false, lba, count, into),
      write: (lba, count, data) => this.transfer(true, lba, count, data),
      flush: () => this.flush(),
      eject: this.removable ? () => this.eject() : undefined,
      stop: cd ? undefined : () => this.spinDown(),
      describe: () => `${this.model}, ${this.t.where}`,
    });
    this.disk = disk;
    const features = [
      this.removable ? "removable" : "",
      this.readOnly ? "read-only" : "",
    ].filter((x) => x);
    diskLog(
      disk.name,
      `SCSI ${this.model}, ${formatSize(disk.size)} (${this.sectors} sectors of ${this.sectorSize} bytes)${features.map((f) => `, ${f}`).join("")}, ${this.t.where}`,
    );
  }

  private async capacity(): Promise<void> {
    const b = new Uint8Array(8);
    const c = new Uint8Array(10);
    c[0] = READ_CAPACITY_10;
    await this.retried(() => this.t.command(c, "in", b, COMMAND_MS));
    let last = be32(b, 0);
    let size = be32(b, 4);
    if (last === 0xffffffff) {
      const big = new Uint8Array(32);
      const c16 = new Uint8Array(16);
      c16[0] = SERVICE_ACTION_IN_16;
      c16[1] = READ_CAPACITY_16;
      put32(c16, 10, big.length);
      try {
        await this.retried(() => this.t.command(c16, "in", big, COMMAND_MS));
        last = be32(big, 0) * 4294967296 + be32(big, 4);
        size = be32(big, 8);
      } catch (e) {
        // (Without it, the first 2^32 blocks are what can be reached.)
        if (!(e instanceof SenseError && e.key === SENSE_ILLEGAL_REQUEST))
          throw e;
      }
    }
    // (Some drives say 2352, or 0, of audio discs: data is read in 2048s.)
    if (this.type === TYPE_CD && size !== 512 && size !== 4096) size = 2048;
    if (!(size >= 512 && size <= 65536 && (size & (size - 1)) === 0))
      throw new MediumError(`blocks of ${size} bytes`);
    if (!Number.isSafeInteger(last + 1)) throw new MediumError("it's too big");
    this.sectors = last + 1;
    this.sectorSize = size;
  }

  /** Whether the mode parameters' header says so (what doesn't have them can be written): MODE SENSE(6), or (10) where that isn't there (UFI's floppies). */
  private async writeProtected(): Promise<boolean> {
    if (!this.modes) return false;
    const b = new Uint8Array(192);
    const c = new Uint8Array(6);
    c[0] = MODE_SENSE_6;
    c[2] = 0x3f;
    c[4] = b.length;
    try {
      return (
        (await this.retried(
          () => this.t.command(c, "in", b, COMMAND_MS),
          true,
        )) >= 4 && (b[2] & 0x80) !== 0
      );
    } catch {
      // (Not there: the ten-byte one.)
    }
    const c10 = new Uint8Array(10);
    c10[0] = MODE_SENSE_10;
    c10[2] = 0x3f;
    c10[7] = b.length >> 8;
    c10[8] = b.length;
    try {
      return (
        (await this.retried(
          () => this.t.command(c10, "in", b, COMMAND_MS),
          true,
        )) >= 8 && (b[3] & 0x80) !== 0
      );
    } catch (e) {
      // (A medium that changed meanwhile says nothing of the device.)
      this.modes =
        e instanceof BusyError ||
        (e instanceof SenseError && e.key !== SENSE_ILLEGAL_REQUEST);
      return false;
    }
  }

  /** The medium out: its removal allowed, then START STOP UNIT with LoEj; the disk goes. */
  private async eject(): Promise<void> {
    const allow = new Uint8Array(6);
    allow[0] = PREVENT_ALLOW_MEDIUM_REMOVAL;
    try {
      await this.t.command(allow, "none", null, COMMAND_MS);
    } catch (e) {
      // (A device that can't be kept from having it out needn't be let.)
      if (!(e instanceof SenseError && e.key === SENSE_ILLEGAL_REQUEST))
        throw this.failure(e, -1);
    }
    const c = Uint8Array.of(START_STOP_UNIT, 0, 0, 0, 0x02, 0); // LoEj, not Start
    try {
      await this.retried(() => this.t.command(c, "none", null, COMMAND_MS));
    } catch (e) {
      throw this.failure(e, -1);
    }
    this.drop();
  }

  /** Stopped (spun down), as before the power goes: START STOP UNIT without Start. */
  private async spinDown(): Promise<void> {
    try {
      await this.t.command(
        Uint8Array.of(START_STOP_UNIT, 0, 0, 0, 0, 0),
        "none",
        null,
        COMMAND_MS,
      );
    } catch (e) {
      // (It has no motor to stop.)
      if (!(e instanceof SenseError && e.key === SENSE_ILLEGAL_REQUEST))
        throw this.failure(e, -1);
    }
  }

  /** Looks every now and then whether there's a medium, or not any more. */
  private async poll(): Promise<void> {
    while (this.node !== null) {
      await sleep(POLL_MS);
      if (this.node === null) return;
      try {
        if (this.disk !== null && !(await this.ready())) this.drop();
        if (this.disk === null) await this.look();
      } catch (e) {
        // (It's asked again.)
        this.state = message(e);
      }
    }
  }

  private async transfer(
    writing: boolean,
    lba: number,
    count: number,
    buf: Uint8Array,
  ): Promise<void> {
    // (READ(10) reaches the block before 2^32.)
    const big = lba + count > 4294967296;
    const c = new Uint8Array(big ? 16 : 10);
    c[0] = writing ? (big ? WRITE_16 : WRITE_10) : big ? READ_16 : READ_10;
    if (big) {
      put32(c, 2, Math.floor(lba / 4294967296));
      put32(c, 6, lba >>> 0);
      put32(c, 10, count);
    } else {
      put32(c, 2, lba);
      c[7] = count >>> 8;
      c[8] = count;
    }
    const data = buf.subarray(0, count * this.sectorSize);
    try {
      const done = await this.retried(() =>
        this.t.command(c, writing ? "out" : "in", data, COMMAND_MS),
      );
      if (done < data.length)
        throw new Error(`only ${done} of ${data.length} bytes came`);
    } catch (e) {
      throw this.failure(e, lba);
    }
  }

  private async flush(): Promise<void> {
    if (!this.cached) return;
    const c = new Uint8Array(10);
    c[0] = SYNCHRONIZE_CACHE_10;
    try {
      await this.retried(() => this.t.command(c, "none", null, COMMAND_MS));
    } catch (e) {
      // (It has no such command, and so no cache to speak of.)
      if (e instanceof SenseError && e.key === SENSE_ILLEGAL_REQUEST)
        this.cached = false;
      else throw this.failure(e, -1);
    }
    const { lost } = this;
    this.lost = null;
    if (lost !== null) throw this.failure(lost, -1);
  }

  /** A command that failed, as the disk's BlockError: as its sense key says, or "gone" where the unit is, or its medium (the disk goes then). */
  private failure(e: unknown, lba: number): BlockError {
    const name = this.disk?.name ?? "scsi";
    if (this.removable && (mediumChanged(e) || noMedium(e))) {
      this.drop();
      return new BlockError(name, "gone", lba, "the medium was changed");
    }
    if (e instanceof GoneError)
      return new BlockError(name, "gone", lba, e.message);
    if (!(e instanceof SenseError))
      return new BlockError(name, "io", lba, message(e));
    return new BlockError(
      name,
      e.key === SENSE_MEDIUM_ERROR
        ? "media"
        : e.key === SENSE_DATA_PROTECT
          ? "readonly"
          : "io",
      lba,
      e.message,
    );
  }
}
