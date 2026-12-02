// ATA and ATAPI devices, whatever carries their commands: the command layer
// over a transport (AHCI's ports now, legacy IDE channels later), after
// ATA/ATAPI-8 ACS and MMC (for ATAPI). A transport moves one command at a
// time, with its data, and says how it ended; this layer knows what to send.
//
// - ATA disks: IDENTIFY DEVICE says what the disk is (model, serial,
//   capacity, LBA48, DMA, its sector sizes, write cache, TRIM). Reads and
//   writes are READ/WRITE DMA EXT (LBA48) or READ/WRITE DMA (LBA28-only
//   disks), PIO READ/WRITE SECTORS (EXT) when the disk has no DMA; flushes
//   FLUSH CACHE (EXT). Each becomes a Disk (block/disk.ts): sda, sdb, ...
// - ATAPI drives (CD/DVD): IDENTIFY PACKET DEVICE, then SCSI commands in
//   PACKETs: TEST UNIT READY, READ CAPACITY(10), READ(10) of 2048-byte
//   sectors, REQUEST SENSE when one ends in a check condition. A read-only
//   Disk: sr0, sr1, ... A UNIT ATTENTION (the medium changed) takes the
//   disk away and adds it again with what's in the drive now.
//
// A command that fails is retried (after a reset of the device) up to three
// times, unless the device refused it (ABRT): that won't change. Commands
// time out after 10 s, flushes after 30 s.
import type { Device } from "@/hw/device";
import { sleep } from "@/hw/wait";
import {
  BlockError,
  addDisk,
  diskLog,
  formatSize,
  removeDisk,
} from "@/block/disk";
import type { BlockFault, Disk } from "@/block/disk";
import { SenseError } from "@/block/scsi";

/** An ATA command's registers (48-bit LBA as a double). */
export type TaskFile = {
  command: number;
  features?: number;
  lba?: number;
  count?: number;
  device?: number;
};

/** Which way a command's data goes. */
export type Direction = "none" | "in" | "out";

/** What carries commands to one device (an AHCI port, an IDE master or slave). */
export interface AtaTransport {
  /** "AHCI port 0", for people. */
  readonly where: string;
  /** The most bytes one command may move. */
  readonly maxBytes: number;
  /** Runs an ATA command with `data` (in: filled; out: sent; its length is the transfer's). Throws an AtaError. */
  command(
    tf: TaskFile,
    dir: Direction,
    data: Uint8Array | null,
    ms: number,
  ): Promise<void>;
  /** Runs an ATAPI packet (a SCSI CDB of 12 bytes), by DMA if `dma`. Throws an AtaError. */
  packet(
    cdb: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
    dma: boolean,
    ms: number,
  ): Promise<void>;
  /** Resets the device (and the link to it) after a failure. */
  reset(): Promise<void>;
}

// Status register bits.
export const ST_ERR = 0x01;
export const ST_DRQ = 0x08;
export const ST_DF = 0x20;
export const ST_DRDY = 0x40;
export const ST_BSY = 0x80;
// Error register bits (ATA; an ATAPI device puts the sense key in the top four).
const ER_AMNF = 0x01;
const ER_ABRT = 0x04;
const ER_IDNF = 0x10;
const ER_UNC = 0x40;
const ER_ICRC = 0x80;

/** A command that failed: the status and error registers it ended with, or a timeout. */
export class AtaError extends Error {
  constructor(
    readonly status: number,
    readonly error: number,
    readonly timeout: boolean,
    message?: string,
  ) {
    super(
      message ??
        (timeout ? "the command timed out" : describeAtaError(status, error)),
    );
    this.name = "AtaError";
  }
}

/** The status and error registers in Linux's words: "status DRDY ERR, error UNC". */
export function describeAtaError(status: number, error: number): string {
  const s = [
    [ST_BSY, "BSY"],
    [ST_DRDY, "DRDY"],
    [ST_DF, "DF"],
    [ST_DRQ, "DRQ"],
    [ST_ERR, "ERR"],
  ]
    .filter(([b]) => status & (b as number))
    .map(([, n]) => n);
  const e = [
    [ER_ICRC, "ICRC"],
    [ER_UNC, "UNC"],
    [0x20, "MC"],
    [ER_IDNF, "IDNF"],
    [0x08, "MCR"],
    [ER_ABRT, "ABRT"],
    [0x02, "NM"],
    [ER_AMNF, "AMNF"],
  ]
    .filter(([b]) => error & (b as number))
    .map(([, n]) => n);
  return `status ${s.join(" ") || "0"}${status & ST_ERR ? `, error ${e.join(" ") || "0"}` : ""}`;
}

// Commands.
const IDENTIFY = 0xec;
const IDENTIFY_PACKET = 0xa1;
const READ_SECTORS = 0x20;
const READ_SECTORS_EXT = 0x24;
const READ_DMA_EXT = 0x25;
const WRITE_SECTORS = 0x30;
const WRITE_SECTORS_EXT = 0x34;
const WRITE_DMA_EXT = 0x35;
const READ_DMA = 0xc8;
const WRITE_DMA = 0xca;
const FLUSH_CACHE = 0xe7;
const FLUSH_CACHE_EXT = 0xea;

const DEVICE_LBA = 0x40;
const COMMAND_MS = 10000;
const FLUSH_MS = 30000;
const RETRIES = 3;

/** What IDENTIFY (PACKET) DEVICE says. */
export type Identity = {
  atapi: boolean;
  model: string;
  serial: string;
  firmware: string;
  /** ATA: logical sectors (LBA48's count when it has LBA48). */
  sectors: number;
  sectorSize: number;
  physicalSectorSize: number;
  lba48: boolean;
  dma: boolean;
  /** The fastest Ultra DMA mode it has, or -1. */
  udma: number;
  writeCache: boolean;
  writeCacheOn: boolean;
  flushExt: boolean;
  trim: boolean;
  ssd: boolean;
  removable: boolean;
  /** ATAPI: the SCSI peripheral type (5: CD/DVD). */
  packetType: number;
};

/** A string IDENTIFY keeps in words `from`..`to`: each word's two bytes swapped, trailing spaces dropped. */
function identString(b: Uint8Array, from: number, to: number): string {
  let s = "";
  for (let w = from; w <= to; w++)
    s += String.fromCharCode(b[w * 2 + 1], b[w * 2]);
  return s.replace(/[\0 ]+$/, "").replace(/^ +/, "");
}

export function parseIdentify(b: Uint8Array, atapi: boolean): Identity {
  const w = (i: number): number => b[i * 2] | (b[i * 2 + 1] << 8);
  const lba48 =
    !atapi && (w(83) & (1 << 10)) !== 0 && (w(86) & (1 << 10)) !== 0;
  const lba28 = w(60) + w(61) * 65536;
  const sectors = lba48
    ? w(100) + w(101) * 65536 + w(102) * 4294967296 + w(103) * 281474976710656
    : lba28;
  // Word 106 is valid when bit 14 is set and 15 clear.
  const w106 = w(106);
  const valid106 = (w106 & 0xc000) === 0x4000;
  let sectorSize = atapi ? 2048 : 512;
  if (!atapi && valid106 && w106 & (1 << 12))
    sectorSize = (w(117) + w(118) * 65536) * 2;
  const physicalSectorSize =
    !atapi && valid106 && w106 & (1 << 13)
      ? sectorSize << (w106 & 0xf)
      : sectorSize;
  let udma = -1;
  if (w(53) & (1 << 2))
    for (let m = 0; m < 7; m++) if (w(88) & (1 << m)) udma = m;
  return {
    atapi,
    model: identString(b, 27, 46),
    serial: identString(b, 10, 19),
    firmware: identString(b, 23, 26),
    sectors,
    sectorSize,
    physicalSectorSize,
    lba48,
    dma: (w(49) & (1 << 8)) !== 0,
    udma,
    writeCache: !atapi && (w(82) & (1 << 5)) !== 0,
    writeCacheOn: !atapi && (w(85) & (1 << 5)) !== 0,
    flushExt: !atapi && (w(83) & (1 << 13)) !== 0,
    trim: !atapi && (w(169) & 1) !== 0,
    ssd: !atapi && w(217) === 1,
    removable: (w(0) & (1 << 7)) !== 0,
    packetType: atapi ? (w(0) >> 8) & 0x1f : 0,
  };
}

/** Runs `op`, retrying after a reset when it failed in a way that might not happen again. */
async function retried<T>(t: AtaTransport, op: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await op();
    } catch (e) {
      // What isn't the transport's failure (a sense key: the device's answer) isn't retried.
      const refused =
        !(e instanceof AtaError) ||
        (!e.timeout && e.status & ST_ERR && e.error & ER_ABRT);
      if (refused || attempt === RETRIES) throw e;
      await t.reset().catch(() => {});
    }
  }
}

/** The fault a failed ATA command is. */
function faultOf(e: unknown): BlockFault {
  if (e instanceof AtaError) {
    if (e.timeout) return "timeout";
    if (e.error & (ER_UNC | ER_AMNF | ER_IDNF)) return "media";
  }
  return "io";
}

const message = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/** A device found on a transport, identified, not yet a Disk (they're added in port order). */
export interface AtaDrive {
  readonly identity: Identity;
  /** Adds its Disk, as a child of `node` (its device in the tree). */
  attach(node: Device): Promise<void>;
  /** Its disk went with its controller. */
  detach(): void;
  status(): string;
}

/** IDENTIFY (PACKET) DEVICE on `t`; null when what answers isn't a device this layer drives. */
export async function identifyDrive(
  t: AtaTransport,
  atapi: boolean,
): Promise<AtaDrive | null> {
  const b = new Uint8Array(512);
  await retried(t, () =>
    t.command(
      { command: atapi ? IDENTIFY_PACKET : IDENTIFY },
      "in",
      b,
      COMMAND_MS,
    ),
  );
  const id = parseIdentify(b, atapi);
  if (atapi) return id.packetType === 5 ? new AtapiDrive(t, id) : null;
  // Word 0 bit 15 clear: an ATA device. No LBA (word 49 bit 9): CHS only, from before 1996.
  if ((b[1] & 0x80) !== 0 || (b[99] & 0x02) === 0 || id.sectors === 0)
    return null;
  return new AtaDisk(t, id);
}

class AtaDisk implements AtaDrive {
  disk: Disk | null = null;
  private readonly maxSectors: number;

  constructor(
    private readonly t: AtaTransport,
    readonly identity: Identity,
  ) {
    // A command moves at most 65536 sectors (LBA48) or 256 (LBA28).
    this.maxSectors = Math.min(
      Math.floor(t.maxBytes / identity.sectorSize),
      identity.lba48 ? 65536 : 256,
    );
  }

  async attach(node: Device): Promise<void> {
    const id = this.identity;
    const disk = addDisk(node, "sd", {
      sectorSize: id.sectorSize,
      sectors: id.sectors,
      removable: id.removable,
      maxSectors: this.maxSectors,
      model: id.model,
      serial: id.serial,
      read: (lba, count, into) => this.transfer(false, lba, count, into),
      write: (lba, count, data) => this.transfer(true, lba, count, data),
      flush: () => this.flush(),
      describe: () => `ATA ${id.model}, ${this.t.where}`,
    });
    this.disk = disk;
    const sizes =
      id.physicalSectorSize !== id.sectorSize
        ? `${id.sectorSize}/${id.physicalSectorSize}`
        : `${id.sectorSize}`;
    const features = [
      id.lba48 ? "LBA48" : "LBA28",
      id.dma
        ? id.udma >= 0
          ? `UDMA/${[16, 25, 33, 44, 66, 100, 133][id.udma]}`
          : "DMA"
        : "PIO",
      id.writeCache ? `write cache ${id.writeCacheOn ? "on" : "off"}` : "",
      id.trim ? "TRIM" : "",
      id.ssd ? "SSD" : "",
    ].filter((x) => x);
    diskLog(
      disk.name,
      `ATA ${id.model}, ${formatSize(disk.size)} (${id.sectors} sectors of ${sizes} bytes), ${features.join(", ")}, ${this.t.where}`,
    );
  }

  detach(): void {
    if (this.disk !== null) removeDisk(this.disk);
    this.disk = null;
  }

  status(): string {
    return this.disk !== null
      ? `${this.disk.name}, ${formatSize(this.disk.size)}`
      : "identified";
  }

  private fail(e: unknown, lba: number): never {
    throw new BlockError(
      this.disk !== null ? this.disk.name : "ata",
      faultOf(e),
      lba,
      message(e),
    );
  }

  private async transfer(
    writing: boolean,
    lba: number,
    count: number,
    buf: Uint8Array,
  ): Promise<void> {
    const id = this.identity;
    // LBA28 ends at 2^28; a disk with LBA48 still takes the short commands below it, but EXT is simplest.
    const ext = id.lba48;
    const command = id.dma
      ? ext
        ? writing
          ? WRITE_DMA_EXT
          : READ_DMA_EXT
        : writing
          ? WRITE_DMA
          : READ_DMA
      : ext
        ? writing
          ? WRITE_SECTORS_EXT
          : READ_SECTORS_EXT
        : writing
          ? WRITE_SECTORS
          : READ_SECTORS;
    // A count of 0 means 256 (LBA28) or 65536 (LBA48).
    const tf: TaskFile = {
      command,
      lba: ext ? lba : lba % 0x1000000,
      count: count & (ext ? 0xffff : 0xff),
      device: DEVICE_LBA | (ext ? 0 : Math.floor(lba / 0x1000000) & 0xf),
    };
    const data = buf.subarray(0, count * id.sectorSize);
    try {
      await retried(this.t, () =>
        this.t.command(tf, writing ? "out" : "in", data, COMMAND_MS),
      );
    } catch (e) {
      this.fail(e, lba);
    }
  }

  private async flush(): Promise<void> {
    const id = this.identity;
    if (!id.writeCache) return;
    try {
      await retried(this.t, () =>
        this.t.command(
          {
            command: id.flushExt ? FLUSH_CACHE_EXT : FLUSH_CACHE,
            device: DEVICE_LBA,
          },
          "none",
          null,
          FLUSH_MS,
        ),
      );
    } catch (e) {
      this.fail(e, -1);
    }
  }
}

// ---------------------------------------------------------------- ATAPI

// SCSI (MMC) commands.
const TEST_UNIT_READY = 0x00;
const REQUEST_SENSE = 0x03;
const READ_CAPACITY = 0x25;
const READ_10 = 0x28;

const SENSE_NOT_READY = 2;
const SENSE_MEDIUM_ERROR = 3;
const SENSE_UNIT_ATTENTION = 6;
const ASC_NO_MEDIUM = 0x3a;
const ASC_BECOMING_READY = 0x04;

function cdb(op: number): Uint8Array {
  const c = new Uint8Array(12);
  c[0] = op;
  return c;
}

class AtapiDrive implements AtaDrive {
  disk: Disk | null = null;
  /** Whether a medium was in when it last looked, and its size. */
  private medium = false;
  private blocks = 0;
  private blockSize = 2048;
  private node: Device | null = null;
  private checking = false;

  constructor(
    private readonly t: AtaTransport,
    readonly identity: Identity,
  ) {}

  /** A packet; a check condition becomes a SenseError (from REQUEST SENSE). */
  private async packet(
    c: Uint8Array,
    dir: Direction,
    data: Uint8Array | null,
  ): Promise<void> {
    try {
      await this.t.packet(c, dir, data, this.identity.dma, COMMAND_MS);
    } catch (e) {
      if (!(e instanceof AtaError) || e.timeout || (e.status & ST_ERR) === 0)
        throw e;
      const sense = new Uint8Array(18);
      const rs = cdb(REQUEST_SENSE);
      rs[4] = sense.length;
      try {
        await this.t.packet(rs, "in", sense, this.identity.dma, COMMAND_MS);
      } catch {
        throw new SenseError(e.error >> 4, 0, 0);
      }
      throw new SenseError(sense[2] & 0xf, sense[12], sense[13]);
    }
  }

  /** TEST UNIT READY until it says ready or no medium (a unit attention or two come first), then READ CAPACITY. */
  private async look(): Promise<void> {
    this.medium = false;
    this.blocks = 0;
    for (let i = 0; i < 50; i++) {
      try {
        await this.packet(cdb(TEST_UNIT_READY), "none", null);
        break;
      } catch (e) {
        if (!(e instanceof SenseError)) throw e;
        if (e.key === SENSE_NOT_READY && e.asc === ASC_NO_MEDIUM) return;
        if (e.key === SENSE_NOT_READY && e.asc === ASC_BECOMING_READY)
          await sleep(100);
        else if (e.key !== SENSE_UNIT_ATTENTION) throw e;
        if (i === 49) return;
      }
    }
    const cap = new Uint8Array(8);
    await this.packet(cdb(READ_CAPACITY), "in", cap);
    const be = (at: number): number =>
      ((cap[at] << 24) |
        (cap[at + 1] << 16) |
        (cap[at + 2] << 8) |
        cap[at + 3]) >>>
      0;
    this.blocks = be(0) + 1;
    const size = be(4);
    // Some drives say 2352 or 0 for audio discs: data is read in 2048s.
    this.blockSize = size === 512 || size === 4096 ? size : 2048;
    this.medium = true;
  }

  async attach(node: Device): Promise<void> {
    this.node = node;
    try {
      await this.look();
    } catch (e) {
      diskLog(
        "sr",
        `${this.identity.model}: the drive didn't answer (${message(e)})`,
      );
    }
    this.add();
  }

  private add(): void {
    const id = this.identity;
    const disk = addDisk(this.node, "sr", {
      sectorSize: this.blockSize,
      sectors: this.blocks,
      readOnly: true,
      removable: true,
      partitioned: false,
      maxSectors: Math.min(Math.floor(this.t.maxBytes / this.blockSize), 65535),
      model: id.model,
      serial: id.serial,
      read: (lba, count, into) => this.read(lba, count, into),
      write: async () => {
        throw new BlockError(
          this.disk !== null ? this.disk.name : "sr",
          "readonly",
          -1,
          "the drive is read-only",
        );
      },
      describe: () =>
        `ATAPI ${id.model}${this.medium ? "" : " (no medium)"}, ${this.t.where}`,
    });
    this.disk = disk;
    diskLog(
      disk.name,
      `ATAPI ${id.model}, CD/DVD, ${this.medium ? "a medium is in" : "no medium"}, ${this.t.where}`,
    );
  }

  detach(): void {
    if (this.disk !== null) removeDisk(this.disk);
    this.disk = null;
    this.node = null;
  }

  status(): string {
    if (this.disk === null) return "identified";
    return `${this.disk.name}, ${this.medium ? formatSize(this.disk.size) : "no medium"}`;
  }

  /** The medium changed: the disk goes, and comes again with what's in now. */
  private async changed(): Promise<void> {
    if (this.checking || this.node === null) return;
    this.checking = true;
    try {
      if (this.disk !== null) removeDisk(this.disk);
      this.disk = null;
      await this.look().catch(() => {});
      if (this.node !== null) this.add();
    } finally {
      this.checking = false;
    }
  }

  private async read(
    lba: number,
    count: number,
    into: Uint8Array,
  ): Promise<void> {
    const c = cdb(READ_10);
    c[2] = (lba >>> 24) & 0xff;
    c[3] = (lba >>> 16) & 0xff;
    c[4] = (lba >>> 8) & 0xff;
    c[5] = lba & 0xff;
    c[7] = (count >>> 8) & 0xff;
    c[8] = count & 0xff;
    const name = this.disk !== null ? this.disk.name : "sr";
    try {
      await retried(this.t, () =>
        this.packet(c, "in", into.subarray(0, count * this.blockSize)),
      );
    } catch (e) {
      if (e instanceof SenseError) {
        if (e.key === SENSE_UNIT_ATTENTION) {
          void this.changed();
          throw new BlockError(name, "gone", lba, "the medium changed");
        }
        const media =
          e.key === SENSE_MEDIUM_ERROR ||
          (e.key === SENSE_NOT_READY && e.asc === ASC_NO_MEDIUM);
        throw new BlockError(name, media ? "media" : "io", lba, e.message);
      }
      throw new BlockError(name, faultOf(e), lba, message(e));
    }
  }
}
