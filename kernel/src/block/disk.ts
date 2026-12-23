// Block devices, whatever their driver: what file systems and partition
// tables read and write, after Linux's gendisk. A disk driver (ATA, NVMe,
// later virtio) adds a Disk for each disk it finds, with how to read and
// write sectors; partitions (partition.ts) are Disks too, viewing a range
// of theirs. Everything else watches disks come and go with onDisk.
//
//   const disk = addDisk(dev, "sd", {
//     sectorSize: 512, sectors, model: "QEMU HARDDISK",
//     read: (lba, count, into) => port.read(lba, count, into),
//     write: (lba, count, data) => port.write(lba, count, data),
//     flush: () => port.flush(),
//   });
//
// Data is plain bytes: a driver bounces it through DMA memory of its own.
// Requests are checked against the disk's size, split at what the driver
// takes in one go, and queued to the depth it allows. Sector numbers and
// counts are doubles: exact up to 2^53 sectors.
//
// Started with `disks=root`, no disk is written but the one the root is on
// (allowRoot): the others are read-only, and what's written to one all the
// same ends here, in agent 0, before their drivers hear of it.
//
// Drivers run in agents of their own (hw/agent.ts): there, a disk added is
// added in agent 0 (which names it, and reads its partitions), whose reads,
// writes and flushes are calls to the driver's agent, the data copied.
import { deviceAt } from "@/hw/device";
import type { Device } from "@/hw/device";
import { ask, askNow, handle, isDriverAgent, tell } from "@/hw/link";
import { bootOption, print, timeNow } from "jsos:intrinsics";
import { BlockCache } from "./cache";

/** What a disk driver gives for each disk. */
export type DiskOps = {
  /** Bytes per logical sector: 512, 2048 (optical), 4096. */
  sectorSize: number;
  sectors: number;
  readOnly?: boolean;
  removable?: boolean;
  /** Whether a partition table is looked for (default true; not on optical discs, as Linux has it). */
  partitioned?: boolean;
  /** The most sectors one read or write may ask for (default: 128 KiB worth). */
  maxSectors?: number;
  /** How many requests may be in flight at once (default 1). */
  depth?: number;
  model?: string;
  serial?: string;
  /** Reads `count` sectors from `lba` into `into` (exactly count * sectorSize bytes). */
  read(lba: number, count: number, into: Uint8Array): Promise<void>;
  write(lba: number, count: number, data: Uint8Array): Promise<void>;
  /** Puts what the disk's own write cache holds on the media. */
  flush?(): Promise<void>;
  /** Takes the medium out (a CD's tray opens; a stick's card reader lets go): the disk goes. */
  eject?(): Promise<void>;
  /** Stops it (spins it down) before the power goes. */
  stop?(): Promise<void>;
  /** What the disk is, for lsblk -v and the Devices app ("ATA QEMU HARDDISK, AHCI port 0"). */
  describe?(): string;
};

/** What a request failed of. */
export type BlockFault =
  "io" | "range" | "readonly" | "gone" | "timeout" | "media";

export class BlockError extends Error {
  constructor(
    readonly disk: string,
    readonly fault: BlockFault,
    /** The first sector the failed request asked for (-1: none). */
    readonly lba: number,
    message: string,
  ) {
    super(`${disk}: ${message}${lba >= 0 ? ` (sector ${lba})` : ""}`);
    this.name = "BlockError";
  }
}

export type DiskStats = {
  reads: number;
  writes: number;
  flushes: number;
  sectorsRead: number;
  sectorsWritten: number;
  errors: number;
  /** Milliseconds with a request in flight. */
  busy: number;
};

/** Where a partition is in its disk, and what its table says of it. */
export type PartitionInfo = {
  /** 1-based, as in its name: MBR primaries 1-4, logicals from 5; GPT entries in order. */
  number: number;
  /** Its first sector on the parent. */
  start: number;
  scheme: "mbr" | "gpt";
  /** MBR: the type byte ("0c"); GPT: the type GUID. */
  type: string;
  /** What that type usually holds ("FAT32 (LBA)", "EFI System"), or "". */
  typeName: string;
  /** GPT: the partition's name. */
  label: string;
  /**
   * What names it, of its table's kind: GPT, its GUID (UUID=); MBR, the disk's
   * signature and its number ("54534f53-02", MBRID=).
   */
  id: string;
  bootable: boolean;
};

const DEFAULT_MAX_BYTES = 128 * 1024;
let lastNumber = 0;

/** Whether only the root's disk is written: `disks=root`. (Whatever else it says is taken for that, too: a slip mustn't cost anybody a disk.) */
let onlyRoot: boolean | null = null;
const sparing = (): boolean =>
  (onlyRoot ??= !["all", undefined].includes(bootOption("disks")));
/** The disk the root is on, once the filesystem has said so. */
let rootDisk: Disk | null = null;

export class Disk {
  /** Its own, for good: another disk may get its name once it's gone. */
  readonly number = ++lastNumber;
  readonly sectorSize: number;
  readonly sectors: number;
  readonly removable: boolean;
  readonly partitioned: boolean;
  readonly maxSectors: number;
  readonly depth: number;
  readonly model: string;
  readonly serial: string;
  readonly stats: DiskStats = {
    reads: 0,
    writes: 0,
    flushes: 0,
    sectorsRead: 0,
    sectorsWritten: 0,
    errors: 0,
    busy: 0,
  };
  /** Its partitions (a whole disk's), as the table says them. */
  readonly partitions: Disk[] = [];
  /** Which table, once it was read ("mbr", "gpt"; "none": no table or a superfloppy). */
  scheme: "mbr" | "gpt" | "none" | null = null;
  /** Set once it's removed: requests fail. */
  gone = false;
  private inFlight = 0;
  private waiting: (() => void)[] = [];
  private busySince = 0;
  private cacheOf: BlockCache | null = null;

  constructor(
    /** "sda", "sda1". */
    readonly name: string,
    /** The device its driver is bound to (a partition: its disk's; null for a RAM disk). */
    readonly device: Device | null,
    private readonly ops: DiskOps,
    /** For a partition: its disk, and where it is. */
    readonly parent: Disk | null = null,
    readonly partition: PartitionInfo | null = null,
  ) {
    const ss = ops.sectorSize;
    if (!(ss >= 512 && ss <= 65536 && (ss & (ss - 1)) === 0))
      throw new Error(`${name}: a sector of ${ss} bytes`);
    if (!Number.isSafeInteger(ops.sectors) || ops.sectors < 0)
      throw new Error(`${name}: ${ops.sectors} sectors`);
    this.sectorSize = ss;
    this.sectors = ops.sectors;
    this.removable = ops.removable ?? false;
    this.partitioned = ops.partitioned ?? true;
    this.maxSectors = Math.max(
      1,
      ops.maxSectors ?? Math.floor(DEFAULT_MAX_BYTES / ss),
    );
    this.depth = Math.max(1, ops.depth ?? 1);
    this.model = ops.model ?? "";
    this.serial = ops.serial ?? "";
  }

  /** Whether it's left alone because of `disks=root`. (A driver's agent leaves that to agent 0.) */
  get spared(): boolean {
    return !isDriverAgent() && sparing() && (this.parent ?? this) !== rootDisk;
  }
  /** Whether it can't be written, whatever the system was started with. */
  get writeProtected(): boolean {
    return this.ops.readOnly ?? false;
  }
  /** Whether it can't be written: it says so itself, or it's spared. */
  get readOnly(): boolean {
    return this.writeProtected || this.spared;
  }

  /** Its size in bytes. */
  get size(): number {
    return this.sectors * this.sectorSize;
  }

  describe(): string {
    return this.ops.describe ? this.ops.describe() : this.model;
  }

  /** Its buffer cache (cache.ts), made when first asked for: what file systems read and write through. */
  get cache(): BlockCache {
    if (this.cacheOf === null) this.cacheOf = new BlockCache(this);
    return this.cacheOf;
  }
  /** Whether it has one (for sync: one that was never made has nothing to write). */
  get hasCache(): boolean {
    return this.cacheOf !== null;
  }

  /** Reads `count` sectors from `lba` into `into` (at least count * sectorSize bytes). */
  read(lba: number, count: number, into: Uint8Array): Promise<void> {
    return this.transfer(false, lba, count, into);
  }
  write(lba: number, count: number, data: Uint8Array): Promise<void> {
    return this.transfer(true, lba, count, data);
  }

  /** Whether it can eject its medium. */
  get ejectable(): boolean {
    return this.parent === null && this.ops.eject !== undefined;
  }

  /** Ejects its medium (a whole disk's): what's cached of it that's dirty is lost, so it's synced before. */
  async eject(): Promise<void> {
    if (this.gone)
      throw new BlockError(this.name, "gone", -1, "the disk is gone");
    if (this.ops.eject === undefined || this.parent !== null)
      throw new BlockError(this.name, "io", -1, "it can't eject its medium");
    for (const d of [this, ...this.partitions])
      if (d.hasCache) await d.cache.sync();
    await this.flush();
    await this.queued(() => this.ops.eject!(), -1);
  }

  /** Stops it (before the power goes): a whole disk that can. */
  async stop(): Promise<void> {
    if (this.gone || this.parent !== null || this.ops.stop === undefined)
      return;
    await this.queued(() => this.ops.stop!(), -1);
  }

  async flush(): Promise<void> {
    if (this.gone)
      throw new BlockError(this.name, "gone", -1, "the disk is gone");
    if (this.readOnly) return;
    if (this.parent !== null) return this.parent.flush();
    if (this.ops.flush === undefined) return;
    await this.queued(async () => {
      this.stats.flushes++;
      await this.ops.flush!();
    }, -1);
  }

  private async transfer(
    writing: boolean,
    lba: number,
    count: number,
    buf: Uint8Array,
  ): Promise<void> {
    const what = writing ? "write" : "read";
    if (this.gone)
      throw new BlockError(this.name, "gone", lba, "the disk is gone");
    if (writing && this.spared) {
      print(`${this.name}: a write refused (sector ${lba}): disks=root`);
      throw new BlockError(
        this.name,
        "readonly",
        lba,
        "only the root's disk is written (disks=root)",
      );
    }
    if (writing && this.readOnly)
      throw new BlockError(this.name, "readonly", lba, "the disk is read-only");
    if (
      !Number.isSafeInteger(lba) ||
      !Number.isSafeInteger(count) ||
      lba < 0 ||
      count < 0 ||
      lba + count > this.sectors
    )
      throw new BlockError(
        this.name,
        "range",
        lba,
        `a ${what} of ${count} sectors past its end (${this.sectors})`,
      );
    if (buf.length < count * this.sectorSize)
      throw new RangeError(
        `${this.name}: ${buf.length} bytes for ${count} sectors`,
      );
    for (let done = 0; done < count;) {
      const n = Math.min(this.maxSectors, count - done);
      const part = buf.subarray(
        done * this.sectorSize,
        (done + n) * this.sectorSize,
      );
      const at = lba + done;
      await this.queued(
        () =>
          writing ? this.ops.write(at, n, part) : this.ops.read(at, n, part),
        at,
      );
      if (writing) {
        this.stats.writes++;
        this.stats.sectorsWritten += n;
      } else {
        this.stats.reads++;
        this.stats.sectorsRead += n;
      }
      done += n;
    }
  }

  /** Runs `request` when there's room in the queue; a failure is counted and made a BlockError. */
  private async queued(
    request: () => Promise<void>,
    lba: number,
  ): Promise<void> {
    while (this.inFlight >= this.depth)
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    if (this.gone) {
      // (Whoever waits next is to hear of it, too.)
      this.waiting.shift()?.();
      throw new BlockError(this.name, "gone", lba, "the disk is gone");
    }
    if (this.inFlight++ === 0) this.busySince = timeNow();
    try {
      await request();
    } catch (e) {
      this.stats.errors++;
      if (e instanceof BlockError) throw e;
      throw new BlockError(
        this.name,
        "io",
        lba,
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      if (--this.inFlight === 0) this.stats.busy += timeNow() - this.busySince;
      const next = this.waiting.shift();
      if (next !== undefined) next();
    }
  }
}

// ---------------------------------------------------------------- the disks

type Watcher = { added: (disk: Disk) => void; removed: (disk: Disk) => void };

const disks: Disk[] = [];
const watchers: Watcher[] = [];

/** Every disk and partition, in the order they came. */
export function allDisks(): readonly Disk[] {
  return disks;
}

/** A disk or partition by name ("sda1"), or null. */
export function findDisk(name: string): Disk | null {
  return disks.find((d) => d.name === name) ?? null;
}

/**
 * The root is on `disk`, says the filesystem, before it mounts it: with
 * `disks=root` it's written from now on, all of it (/boot is there, too),
 * and no other. Said once: the first counts.
 */
export function allowRoot(disk: Disk): void {
  if (!sparing() || rootDisk !== null) return;
  rootDisk = disk.parent ?? disk;
  print(`disks: only ${rootDisk.name} is written, which the root is on`);
}

/** "a".."z", "aa".."zz", ...: Linux's letters for the nth disk of a kind. */
function letters(n: number): string {
  let s = "";
  for (n++; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(97 + ((n - 1) % 26)) + s;
  return s;
}

/**
 * Adds a disk (from its driver, once it can read): `kind` "sd" names it
 * sda, sdb, ...; a kind ending in a digit's place ("sr", "ram") takes
 * numbers instead: sr0, ram0. `number` is the number the driver says it is
 * (an NVMe namespace's ID: nvme0n1), not the first one free.
 */
export function addDisk(
  device: Device | null,
  kind: string,
  ops: DiskOps,
  number?: number,
): Disk {
  if (isDriverAgent()) return addRemote(device, kind, ops, number);
  const name = (i: number): string =>
    kind === "sd" ? `sd${letters(i)}` : `${kind}${i}`;
  let i = number ?? 0;
  if (number !== undefined && disks.some((d) => d.name === name(i)))
    throw new Error(`there is a disk ${name(i)} already`);
  while (disks.some((d) => d.name === name(i))) i++;
  return add(new Disk(name(i), device, ops));
}

/** Adds partition `info` of `disk` (partition.ts): sda1, or ram0p1 where the disk's name ends in a digit. */
export function addPartition(
  disk: Disk,
  info: PartitionInfo,
  sectors: number,
): Disk {
  const name = /[0-9]$/.test(disk.name)
    ? `${disk.name}p${info.number}`
    : `${disk.name}${info.number}`;
  const start = info.start;
  const part = new Disk(
    name,
    disk.device,
    {
      sectorSize: disk.sectorSize,
      sectors,
      readOnly: disk.writeProtected,
      removable: disk.removable,
      // The disk splits and queues: a partition passes requests on whole.
      maxSectors: Number.MAX_SAFE_INTEGER,
      depth: Number.MAX_SAFE_INTEGER,
      model: disk.model,
      serial: disk.serial,
      read: (lba, count, into) => disk.read(start + lba, count, into),
      write: (lba, count, data) => disk.write(start + lba, count, data),
      flush: () => disk.flush(),
      describe: () =>
        `${info.typeName || info.type}${info.label ? ` "${info.label}"` : ""}, partition ${info.number} of ${disk.name}`,
    },
    disk,
    info,
  );
  disk.partitions.push(part);
  return add(part);
}

function add(disk: Disk): Disk {
  disks.push(disk);
  for (const w of watchers) w.added(disk);
  return disk;
}

/** Takes a disk away (its driver is going, the media went), its partitions first: watchers are told, requests fail from now on. */
export function removeDisk(disk: Disk): void {
  const id = remoteIds.get(disk);
  if (id !== undefined) {
    tell(0, "disk.remove", id);
    remoteOps.delete(id);
    remoteIds.delete(disk);
    disk.gone = true;
    return;
  }
  for (const p of [...disk.partitions].reverse()) removeDisk(p);
  const i = disks.indexOf(disk);
  if (i < 0) return;
  disks.splice(i, 1);
  disk.gone = true;
  if (disk.hasCache) disk.cache.drop();
  for (const w of watchers) w.removed(disk);
  if (disk.parent !== null)
    disk.parent.partitions.splice(disk.parent.partitions.indexOf(disk), 1);
}

/** Calls `added` with every disk there is and every one that comes, `removed` with every one that goes. */
export function onDisk(
  added: (disk: Disk) => void,
  removed: (disk: Disk) => void,
): void {
  watchers.push({ added, removed });
  for (const d of [...disks]) added(d);
}

// ---------------------------------------------------------------- the log

// Disks are found concurrently, so the boot log holds their lines back until
// the boot settles, then prints them a disk at a time (by name): the boot log
// is compared line by line.
let held: { name: string; text: string }[] | null = [];

/** Prints "sda: ..." (held back while the boot settles). */
export function diskLog(name: string, text: string): void {
  if (isDriverAgent()) return void tell(0, "disk.log", name, text);
  if (held !== null) held.push({ name, text });
  else print(`${name}: ${text}`);
}

/** Prints what was held back, a disk at a time, and from now on prints as it comes. */
export function flushDiskLog(): void {
  if (held === null) return;
  const lines = held;
  held = null;
  const names = [...new Set(lines.map((l) => l.name))].sort();
  for (const n of names)
    for (const l of lines) if (l.name === n) print(`${l.name}: ${l.text}`);
}

/** "64 MiB", "1.5 GiB", "512 B". */
export function formatSize(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  let u = 0;
  let v = bytes;
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024;
    u++;
  }
  return `${u === 0 || v >= 100 || v === Math.floor(v) ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

// ---------------------------------------------------------------- drivers' agents

/** What a disk is, for agent 0 (DiskOps without the functions). */
type DiskInfo = Omit<
  DiskOps,
  "read" | "write" | "flush" | "describe" | "eject" | "stop"
> & { describe: string; flush: boolean; eject: boolean; stop: boolean };

let lastRemote = 0;
/** In a driver's agent: its disks' ops, by their numbers, and their numbers. */
const remoteOps = new Map<number, DiskOps>();
const remoteIds = new Map<Disk, number>();

function addRemote(
  device: Device | null,
  kind: string,
  ops: DiskOps,
  number: number | undefined,
): Disk {
  const id = ++lastRemote;
  const info: DiskInfo = {
    sectorSize: ops.sectorSize,
    sectors: ops.sectors,
    readOnly: ops.readOnly,
    removable: ops.removable,
    partitioned: ops.partitioned,
    maxSectors: ops.maxSectors,
    depth: ops.depth,
    model: ops.model,
    serial: ops.serial,
    describe: ops.describe?.() ?? "",
    flush: ops.flush !== undefined,
    eject: ops.eject !== undefined,
    stop: ops.stop !== undefined,
  };
  remoteOps.set(id, ops);
  let name: string;
  try {
    name = askNow(0, "disk.add", [
      id,
      device !== null ? device.path() : null,
      kind,
      info,
      number ?? null,
    ]) as string;
  } catch (e) {
    remoteOps.delete(id);
    throw e;
  }
  const disk = new Disk(name, device, ops);
  remoteIds.set(disk, id);
  return disk;
}

function opsOf(id: number): DiskOps {
  const ops = remoteOps.get(id);
  if (ops === undefined)
    throw Object.assign(new Error("the disk is gone"), { fault: "gone" });
  return ops;
}

handle("disk.read", async (_from, id: number, lba: number, count: number) => {
  const ops = opsOf(id);
  const into = new Uint8Array(count * ops.sectorSize);
  await ops.read(lba, count, into);
  return into;
});
handle(
  "disk.write",
  (_from, id: number, lba: number, count: number, data: Uint8Array) =>
    opsOf(id).write(lba, count, data),
);
handle("disk.flush", (_from, id: number) => opsOf(id).flush?.());
handle("disk.eject", (_from, id: number) => opsOf(id).eject?.());
handle("disk.stop", (_from, id: number) => opsOf(id).stop?.());

/** In a driver's agent: `f` runs before the power goes, once every disk was stopped (for a controller, which may have none). */
export function onDisksStopped(f: () => Promise<unknown>): void {
  handle("disks.stopped", async () => void (await f()));
  tell(0, "disks.controllers");
}

/** Agent 0: the drivers' agents that asked for that. */
const controllers = new Set<number>();
handle("disks.controllers", (from) => void controllers.add(from));

/** Stops every disk, and then what they're on, before the power goes. */
export async function stopDisks(): Promise<void> {
  await Promise.allSettled(disks.map((d) => d.stop()));
  await Promise.allSettled(
    [...controllers].map((agent) => ask(agent, "disks.stopped")),
  );
}

/** Agent 0: the disks drivers' agents have, by agent and number. */
const fromAgents = new Map<string, Disk>();

/** A failure in a driver's agent, as the BlockError it was there. */
function rethrow(name: string, lba: number, e: unknown): never {
  const x = e as Error & { fault?: BlockFault; lba?: number };
  if (x.fault === undefined) throw e;
  const b = new BlockError(name, x.fault, x.lba ?? lba, "");
  b.message = x.message;
  throw b;
}

handle(
  "disk.add",
  (
    from,
    id: number,
    path: string | null,
    kind: string,
    info: DiskInfo,
    number: number | null,
  ) => {
    let disk: Disk | null = null;
    const call = async (
      lba: number,
      f: () => Promise<unknown>,
    ): Promise<unknown> => {
      try {
        return await f();
      } catch (e) {
        return rethrow(disk !== null ? disk.name : kind, lba, e);
      }
    };
    const ops: DiskOps = {
      ...info,
      describe: () => info.describe,
      read: async (lba, count, into) =>
        void into.set(
          (await call(lba, () =>
            ask(from, "disk.read", id, lba, count),
          )) as Uint8Array,
        ),
      write: async (lba, count, data) =>
        void (await call(lba, () =>
          ask(from, "disk.write", id, lba, count, data),
        )),
      flush: info.flush
        ? async () => void (await call(-1, () => ask(from, "disk.flush", id)))
        : undefined,
      eject: info.eject
        ? async () => void (await call(-1, () => ask(from, "disk.eject", id)))
        : undefined,
      stop: info.stop
        ? async () => void (await call(-1, () => ask(from, "disk.stop", id)))
        : undefined,
    };
    disk = addDisk(
      path !== null ? deviceAt(path) : null,
      kind,
      ops,
      number ?? undefined,
    );
    fromAgents.set(`${from}:${id}`, disk);
    return disk.name;
  },
);
handle("disk.remove", (from, id: number) => {
  const disk = fromAgents.get(`${from}:${id}`);
  fromAgents.delete(`${from}:${id}`);
  if (disk !== undefined) removeDisk(disk);
});
handle("disk.log", (_from, name: string, text: string) => diskLog(name, text));
