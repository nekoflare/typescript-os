// FAT12, 16 and 32, with VFAT's long names: a driver (driver.ts) for a filesystem on a
// disk, after Microsoft's specification and what Linux's vfat does where the two differ
// (layout.ts has the formats). Mounted as "vfat" (or "fat"); options uid, gid, and umask,
// fmask, dmask (octal): FAT has no owners or permissions, so every file is the mount's.
//
// As vnode.ts has it, a method reads all it needs first (a Wait until it's there), and
// only then changes anything; what it changes is written by sync(). So:
//
// - The FAT (its active copy) is kept in memory whole, read at mount: following a chain
//   or allocating clusters is never waited for. Changed sectors of it go to every copy.
// - A directory's bytes are read whole when it's first used, and kept with its vnode.
//   Entries are changed there and the disk's blocks that hold them written whole, which
//   needs nothing read.
// - A file's clusters are kept as runs. FAT has no holes: what a file grew by, unwritten,
//   reads as zeros until those are written, before what's written after them or by
//   sync() (`valid` is how much of it is the disk's to say).
//
// FAT has no inode numbers: a file is its directory entry. A directory's vnode keeps its
// entries' vnodes by the slot of their 8.3 entry, as long as it's there; move() moves one.
import { loaded, registerDriver } from "@/fs/driver";
import type { BlockDevice, Options } from "@/fs/driver";
import { BlockCache, BlockFile, NotedDevice } from "@/fs/block";
import type { Extent } from "@/fs/block";
import { FsError, fail } from "@/fs/errors";
import { PAGE } from "@/fs/frames";
import type { Frames } from "@/fs/frames";
import { toBytes, toText } from "@/fs/names";
import {
  Directory,
  FileSystem,
  S_IFDIR,
  S_IFREG,
  Wait,
  now,
  settle,
} from "@/fs/vnode";
import type { Credentials, Entry as VEntry, New, Vnode } from "@/fs/vnode";
import {
  ATTR_ARCHIVE,
  ATTR_DIR,
  ATTR_READONLY,
  DELETED,
  ENTRY,
  MAX_CLUSTERS,
  checkName,
  exact83,
  fold,
  fromFat,
  makeShort,
  nameSlots,
  parseBoot,
  parseDir,
  put16,
  put32,
  toFat,
  u16,
  u32,
} from "./layout";
import type { Entry, Geometry } from "./layout";

/** A stretch of consecutive clusters of a chain. */
type Run = { cluster: number; count: number };

const MAX_SIZE = 0xffffffff;
/** A directory may have 65536 entries (2 MiB) at most. */
const MAX_DIR = 65536 * ENTRY;
/** Bytes of zeros written in one go. */
const ZEROS_STEP = 1 << 20;
/** Bytes read in one request at mount (the FAT). */
const READ_STEP = 1 << 20;

const FSINFO_LEAD = 0x41615252;
const FSINFO_SIG = 0x61417272;

/** An 8.3 name's 11 bytes ("README  TXT") as it's typed ("README.TXT"). */
function shortText(short: string): string {
  const base = short.slice(0, 8).trimEnd();
  const ext = short.slice(8).trimEnd();
  return ext ? `${base}.${ext}` : base;
}

function setCluster(b: Uint8Array, at: number, c: number): void {
  put16(b, at + 20, c >>> 16);
  put16(b, at + 26, c & 0xffff);
}

/** A new 8.3 entry's 32 bytes: attributes, cluster, and `t` as its times. */
function newEntry(attr: number, cluster: number, t: number): Uint8Array {
  const e = new Uint8Array(ENTRY);
  const f = toFat(t);
  e[11] = attr;
  e[13] = f.tenth;
  put16(e, 14, f.time);
  put16(e, 16, f.date);
  put16(e, 18, f.date);
  put16(e, 22, f.time);
  put16(e, 24, f.date);
  setCluster(e, 0, cluster);
  return e;
}

/** Throws one Wait for all that `steps` wait for, if any does. */
function all(steps: (() => void)[]): void {
  const waits: Promise<unknown>[] = [];
  for (const s of steps)
    try {
      s();
    } catch (e) {
      if (!(e instanceof Wait)) throw e;
      waits.push(e.ready);
    }
  if (waits.length > 0) throw new Wait(Promise.all(waits));
}

// ------------------------------------------------------------ mounting

/** What's read before a volume can be had. */
type Loaded = {
  g: Geometry;
  boot: Uint8Array;
  fat: Uint8Array;
  fsInfo: Uint8Array | null;
  root: Uint8Array;
};

async function load(dev: BlockDevice): Promise<Loaded> {
  const bs = dev.blockSize;
  const boot = await dev.read(0, Math.ceil(512 / bs));
  const g = parseBoot(boot, dev.blocks * bs);
  if (typeof g === "string")
    throw new FsError("EINVAL", `not a FAT volume: ${g}`);
  if (boot[510] !== 0x55 || boot[511] !== 0xaa)
    throw new FsError("EINVAL", "not a FAT volume: no boot signature");
  if (g.bytesPerSector % bs !== 0)
    throw new FsError(
      "EINVAL",
      `${g.bytesPerSector}-byte sectors on a disk of ${bs}`,
    );
  if (g.clusters > MAX_CLUSTERS)
    throw new FsError(
      "EINVAL",
      `${g.clusters} clusters: more than the FAT kept in memory may have`,
    );
  // (In whole sectors: they're written whole.)
  const used =
    Math.ceil(Math.ceil(((g.clusters + 2) * g.kind) / 8) / g.bytesPerSector) *
    g.bytesPerSector;
  const fat = new Uint8Array(Math.min(g.fatBytes, used));
  const from = (g.fatStart + g.activeFat * g.fatBytes) / bs;
  for (let at = 0; at < fat.length; at += READ_STEP) {
    const n = Math.min(READ_STEP, fat.length - at);
    fat.set((await dev.read(from + at / bs, n / bs)).subarray(0, n), at);
  }
  let fsInfo: Uint8Array | null = null;
  if (g.fsInfoSector !== 0) {
    const info = await dev.read(
      (g.fsInfoSector * g.bytesPerSector) / bs,
      g.bytesPerSector / bs,
    );
    if (u32(info, 0) === FSINFO_LEAD && u32(info, 484) === FSINFO_SIG)
      fsInfo = info;
  }
  // The root directory too, which is wanted first.
  const pieces: [number, number][] = [];
  if (g.kind !== 32)
    pieces.push([g.rootStart, Math.ceil(g.rootBytes / bs) * bs]);
  else
    for (
      let c = g.rootCluster, n = 0;
      c >= 2 && c < g.clusters + 2 && n < MAX_DIR / g.clusterSize;
      n++
    ) {
      const pos = g.dataStart + (c - 2) * g.clusterSize;
      const last = pieces[pieces.length - 1];
      if (last !== undefined && last[0] + last[1] === pos)
        last[1] += g.clusterSize;
      else pieces.push([pos, g.clusterSize]);
      c = u32(fat, 4 * c) & 0x0fffffff;
    }
  const root = new Uint8Array(pieces.reduce((t, [, n]) => t + n, 0));
  let at = 0;
  for (const [pos, n] of pieces) {
    root.set((await dev.read(pos / bs, n / bs)).subarray(0, n), at);
    at += n;
  }
  return {
    g,
    boot: boot.slice(0, bs * Math.ceil(512 / bs)),
    fat,
    fsInfo,
    root,
  };
}

function mount(
  dev: BlockDevice | null,
  options: Options,
  frames: Frames,
): FatFs {
  if (dev === null) fail("ENODEV");
  const l = loaded(dev, load);
  const mask = (name: string, or: number): number => {
    const v = options[name] ?? options.umask;
    return v === undefined ? or : parseInt(v, 8) & 0o777;
  };
  return new FatFs(new NotedDevice(dev), l, frames, {
    uid: Number(options.uid ?? 0),
    gid: Number(options.gid ?? 0),
    fmask: mask("fmask", 0o022),
    dmask: mask("dmask", 0o022),
  });
}

// ------------------------------------------------------------ the volume

export class FatFs extends FileSystem {
  readonly root: FatDir;
  readonly cache: BlockCache;
  /** The device's block size, which divides the volume's sectors. */
  readonly bs: number;
  readonly g: Geometry;
  readonly uid: number;
  readonly gid: number;
  readonly fmask: number;
  readonly dmask: number;
  private readonly fat: Uint8Array;
  /** Sectors of the FAT that changed. */
  private readonly dirtyFat = new Set<number>();
  private readonly boot: Uint8Array;
  private readonly fsInfo: Uint8Array | null;
  private fsInfoStale = false;
  /** Free clusters, and where to look for the next. */
  free = 0;
  private nextFree = 2;
  /** (It stays marked so, for a check to find.) */
  override readonly unclean: boolean;
  /** Set once it's marked as in use (as it's written to): when the disk says so. */
  private marked: Promise<void> | null = null;
  /** Something was written into the cache since the last sync. */
  private wrote = false;
  /** Vnodes whose entries are to be written. */
  readonly dirtyEntries = new Set<FatDir | FatFile>();
  /** Files with bytes on the disk that are to be zeros. */
  readonly unzeroed = new Set<FatFile>();
  /** Chains that are free once nothing's being written to them any more. */
  private readonly freeing = new Set<Promise<void>>();

  constructor(
    override readonly device: NotedDevice,
    l: Loaded,
    frames: Frames,
    o: { uid: number; gid: number; fmask: number; dmask: number },
  ) {
    super("vfat", frames, device.readOnly);
    this.bs = device.blockSize;
    this.cache = new BlockCache(device);
    this.g = l.g;
    this.fat = l.fat;
    this.boot = l.boot;
    this.fsInfo = l.fsInfo;
    this.uid = o.uid;
    this.gid = o.gid;
    this.fmask = o.fmask;
    this.dmask = o.dmask;
    const g = l.g;
    for (let c = 2; c < g.clusters + 2; c++) if (this.get(c) === 0) this.free++;
    const clean =
      g.kind === 16
        ? this.get(1) & 0x8000
        : g.kind === 32
          ? this.get(1) & 0x08000000
          : 1;
    const state = g.stateByte >= 0 ? this.boot[g.stateByte] & 1 : 0;
    this.unclean = !clean || state !== 0;
    if (this.fsInfo !== null) {
      const hint = u32(this.fsInfo, 492);
      if (hint >= 2 && hint < g.clusters + 2) this.nextFree = hint;
      // (Its count is worked out anew: written back if it was wrong.)
      this.fsInfoStale = u32(this.fsInfo, 488) !== this.free;
    }
    this.root = new FatDir(
      this,
      null,
      -1,
      -1,
      ATTR_DIR,
      g.kind === 32 ? g.rootCluster : 0,
      0,
    );
    this.root.has(l.root);
  }

  override space(): ReturnType<FileSystem["space"]> {
    const cs = this.g.clusterSize;
    const total = Math.floor((this.g.clusters * cs) / PAGE);
    const free = Math.floor((this.free * cs) / PAGE);
    return { total, free, available: free, files: 0, filesFree: 0 };
  }
  override get unsynced(): boolean {
    return (
      super.unsynced ||
      this.dirtyEntries.size > 0 ||
      this.dirtyFat.size > 0 ||
      this.unzeroed.size > 0 ||
      this.freeing.size > 0 ||
      this.fsInfoStale ||
      this.cache.dirty
    );
  }

  // ---- bytes, by where they are on the volume

  /** The blocks of bytes `pos` to `pos + length` are there (or a Wait). */
  need(pos: number, length: number): void {
    if (length <= 0) return;
    const first = Math.floor(pos / this.bs);
    this.cache.need(first, Math.ceil((pos + length) / this.bs) - first);
  }
  read(pos: number, out: Uint8Array): void {
    for (let i = 0; i < out.length;) {
      const b = Math.floor((pos + i) / this.bs);
      const off = (pos + i) % this.bs;
      const k = Math.min(this.bs - off, out.length - i);
      out.set(this.cache.get(b).subarray(off, off + k), i);
      i += k;
    }
  }
  /** Writes whole blocks (`pos` and the length are of them), which needs nothing read. */
  writeBlocks(pos: number, data: Uint8Array): void {
    this.wrote = true;
    for (let i = 0; i < data.length; i += this.bs) {
      const block = this.cache.blank((pos + i) / this.bs);
      block.set(data.subarray(i, Math.min(data.length, i + this.bs)));
    }
  }
  /** Writes bytes anywhere; the blocks where they don't cover all must be there (need()). */
  write(pos: number, data: Uint8Array): void {
    this.wrote = true;
    for (let i = 0; i < data.length;) {
      const b = Math.floor((pos + i) / this.bs);
      const off = (pos + i) % this.bs;
      const k = Math.min(this.bs - off, data.length - i);
      if (k === this.bs) this.cache.blank(b).set(data.subarray(i, i + k));
      else {
        this.cache.get(b).set(data.subarray(i, i + k), off);
        this.cache.changed(b);
      }
      i += k;
    }
  }
  /** Blocks aren't a directory's any more. */
  forget(pos: number, length: number): void {
    for (let b = pos / this.bs; b < (pos + length) / this.bs; b++)
      this.cache.forget(b);
  }
  /** Cluster c's first byte. */
  clusterPos(c: number): number {
    return this.g.dataStart + (c - 2) * this.g.clusterSize;
  }
  /** Fills clusters with zeros (a directory's new ones). */
  zero(runs: Run[]): void {
    const cs = this.g.clusterSize;
    for (const r of runs)
      this.writeBlocks(
        this.clusterPos(r.cluster),
        new Uint8Array(r.count * cs),
      );
  }

  // ---- the FAT

  get(n: number): number {
    const f = this.fat;
    switch (this.g.kind) {
      case 12: {
        const at = n + (n >> 1);
        const v = f[at] | (f[at + 1] << 8);
        return n & 1 ? v >> 4 : v & 0xfff;
      }
      case 16:
        return f[2 * n] | (f[2 * n + 1] << 8);
      default:
        return u32(f, 4 * n) & 0x0fffffff;
    }
  }
  private set(n: number, v: number): void {
    const f = this.fat;
    const bps = this.g.bytesPerSector;
    let at: number;
    switch (this.g.kind) {
      case 12:
        at = n + (n >> 1);
        if (n & 1) {
          f[at] = (f[at] & 0x0f) | ((v << 4) & 0xf0);
          f[at + 1] = (v >> 4) & 0xff;
        } else {
          f[at] = v & 0xff;
          f[at + 1] = (f[at + 1] & 0xf0) | ((v >> 8) & 0x0f);
        }
        this.dirtyFat.add(Math.floor((at + 1) / bps));
        break;
      case 16:
        at = 2 * n;
        f[at] = v & 0xff;
        f[at + 1] = (v >> 8) & 0xff;
        break;
      default:
        at = 4 * n;
        put32(f, at, ((u32(f, at) & 0xf0000000) | (v & 0x0fffffff)) >>> 0);
    }
    this.dirtyFat.add(Math.floor(at / bps));
  }
  /** The end-of-chain mark. */
  private get eoc(): number {
    return this.g.kind === 12
      ? 0xfff
      : this.g.kind === 16
        ? 0xffff
        : 0x0fffffff;
  }
  private isEnd(v: number): boolean {
    return (
      v >=
      (this.g.kind === 12 ? 0xff8 : this.g.kind === 16 ? 0xfff8 : 0x0ffffff8)
    );
  }
  private valid(c: number): boolean {
    return c >= 2 && c < this.g.clusters + 2;
  }
  /** The chain from `first` as runs; one that leaves the volume, loops or comes to a free cluster is EIO. */
  runsOf(first: number): Run[] {
    const runs: Run[] = [];
    if (first === 0) return runs;
    for (let c = first, n = 0; ; n++) {
      if (!this.valid(c) || n > this.g.clusters)
        throw new FsError("EIO", `a broken cluster chain (from ${first})`);
      const last = runs[runs.length - 1];
      if (last !== undefined && last.cluster + last.count === c) last.count++;
      else runs.push({ cluster: c, count: 1 });
      const next = this.get(c);
      if (this.isEnd(next)) return runs;
      if (next === 0)
        throw new FsError("EIO", `a broken cluster chain (from ${first})`);
      c = next;
    }
  }
  /** There are so many free clusters, or ENOSPC. */
  needFree(count: number): void {
    if (count <= this.free) return;
    // (There may be more once what's being freed is.)
    if (this.freeing.size > 0) throw new Wait(Promise.all(this.freeing));
    fail("ENOSPC");
  }
  /** Allocates `count` clusters as a chain after cluster `after` (0: a new chain), looking on from there so files stay in one piece. ENOSPC takes nothing. */
  allocate(count: number, after: number): Run[] {
    this.needFree(count);
    const runs: Run[] = [];
    const total = this.g.clusters;
    let c = after !== 0 && after + 1 < total + 2 ? after + 1 : this.nextFree;
    let prev = after;
    for (let got = 0, seen = 0; got < count; seen++) {
      if (seen > total) throw new FsError("EIO", "the free count is wrong");
      if (c >= total + 2) c = 2;
      if (this.get(c) === 0) {
        this.set(c, this.eoc);
        if (prev !== 0) this.set(prev, c);
        const last = runs[runs.length - 1];
        if (last !== undefined && last.cluster + last.count === c) last.count++;
        else runs.push({ cluster: c, count: 1 });
        prev = c;
        got++;
      }
      c++;
    }
    this.free -= count;
    this.nextFree = c >= total + 2 ? 2 : c;
    this.fsInfoStale = true;
    return runs;
  }
  freeChain(first: number): void {
    for (let c = first, n = 0; this.valid(c) && n <= this.g.clusters; n++) {
      const next = this.get(c);
      if (next === 0) break;
      this.set(c, 0);
      this.free++;
      if (this.isEnd(next)) break;
      c = next;
    }
    this.fsInfoStale = true;
  }
  /** Frees a chain once `written` settles: what's still being written to it could be over what it's given to next. */
  freeAfter(written: Promise<unknown> | null, first: number): void {
    if (written === null) return this.freeChain(first);
    const free = (): void => {
      this.freeChain(first);
      this.freeing.delete(p);
    };
    const p: Promise<void> = written.then(free, free);
    this.freeing.add(p);
  }
  /** Ends the chain at `last` (which stays), freeing what came after. */
  cut(last: number): void {
    const next = this.get(last);
    this.set(last, this.eoc);
    if (!this.isEnd(next)) this.freeChain(next);
  }

  // ---- writing

  /** The volume's "in use" marks (FAT[1]'s clean bit, the boot sector's state byte), set or cleared; one found set stays set. */
  private mark(inUse: boolean): void {
    const g = this.g;
    if (!inUse && this.unclean) return;
    if (g.kind !== 12) {
      const bit = g.kind === 16 ? 0x8000 : 0x08000000;
      const v = this.get(1);
      this.set(1, inUse ? v & ~bit : v | bit);
    }
    if (g.stateByte >= 0) {
      this.boot[g.stateByte] = inUse
        ? this.boot[g.stateByte] | 1
        : this.boot[g.stateByte] & ~1;
      this.writeBlocks(0, this.boot);
    }
  }
  /** The disk says it's in use before anything else on it changes: then whoever finds it so, the power having gone, knows. (FAT[1]'s mark comes with the rest of the FAT.) */
  override begin(): Promise<void> {
    if (this.marked !== null) return this.marked;
    this.mark(true);
    this.marked =
      this.g.stateByte < 0
        ? Promise.resolve()
        : this.cache.writeNow(0, this.boot.slice()).catch((e: unknown) => {
            this.marked = null;
            throw e;
          });
    return this.marked;
  }
  /** Puts what's only in memory (entries, the FAT, FSInfo) into the cache. */
  private gather(): void {
    for (const n of [...this.dirtyEntries]) {
      n.saveEntry();
      this.dirtyEntries.delete(n);
    }
    const g = this.g;
    const bps = g.bytesPerSector;
    const copies = g.mirrored ? [...Array(g.fats).keys()] : [g.activeFat];
    for (const k of [...this.dirtyFat].sort((a, b) => a - b))
      for (const copy of copies)
        this.writeBlocks(
          g.fatStart + copy * g.fatBytes + k * bps,
          this.fat.subarray(k * bps, (k + 1) * bps),
        );
    this.dirtyFat.clear();
    if (this.fsInfoStale && this.fsInfo !== null) {
      put32(this.fsInfo, 488, this.free);
      put32(this.fsInfo, 492, this.nextFree);
      this.writeBlocks(g.fsInfoSector * bps, this.fsInfo);
    }
    this.fsInfoStale = false;
  }
  protected override async flush(): Promise<void> {
    if (this.unwritable) return;
    while (this.freeing.size > 0) await Promise.all(this.freeing);
    if (this.unzeroed.size > 0) await this.begin();
    for (const f of [...this.unzeroed]) await f.writeBack();
    if (
      this.wrote ||
      this.dirtyEntries.size > 0 ||
      this.dirtyFat.size > 0 ||
      this.fsInfoStale
    ) {
      await this.begin();
      await settle(() => this.gather());
      this.wrote = false;
    }
    if (this.cache.dirty) await this.cache.write();
  }
  override async finish(): Promise<void> {
    // (sync() wrote the rest: the marks go last.)
    if (this.unwritable || this.marked === null) return;
    this.marked = null;
    this.mark(false);
    await settle(() => this.gather());
    this.wrote = false;
    await this.cache.write();
  }
}

// ------------------------------------------------------------ what's common to files and directories

type Home = { home: FatDir | null; slot: number; first: number };

/** The mode FAT's attributes give a file or directory of a volume. */
function modeOf(fs: FatFs, attr: number): number {
  const dir = (attr & ATTR_DIR) !== 0;
  let mode = 0o777 & ~(dir ? fs.dmask : fs.fmask);
  if (attr & ATTR_READONLY) mode &= ~0o222;
  return (dir ? S_IFDIR : S_IFREG) | mode;
}

/** A node's 8.3 entry, from what it says: written into its directory's bytes, and the block they're in. */
function writeEntry(n: FatDir | FatFile, size: number): void {
  const d = n.home;
  if (d === null || n.gone) return;
  const raw = d.raw();
  const at = n.slot * ENTRY;
  const e = raw.subarray(at, at + ENTRY);
  // (chmod: only whether it can be written lasts.)
  n.attr = n.mode & 0o200 ? n.attr & ~ATTR_READONLY : n.attr | ATTR_READONLY;
  e[11] = n.attr;
  const m = toFat(n.mtime);
  put16(e, 22, m.time);
  put16(e, 24, m.date);
  put16(e, 18, toFat(n.atime).date);
  setCluster(e, 0, n.cluster);
  put32(e, 28, size);
  d.writeSlots(n.slot, 1);
}

// ------------------------------------------------------------ directories

export class FatDir extends Directory implements Home {
  /** Its entries' vnodes, by the slot of their 8.3 entry. */
  readonly children = new Map<number, FatDir | FatFile>();
  gone = false;
  private bytes: Uint8Array | null = null;
  private entries: Entry[] | null = null;
  private runs: Run[] | null = null;

  constructor(
    readonly fat: FatFs,
    public home: FatDir | null,
    public slot: number,
    public first: number,
    public attr: number,
    public cluster: number,
    mtime: number,
  ) {
    super(fat, modeOf(fat, attr), fat.uid, fat.gid);
    this.nlink = 2;
    if (mtime !== 0) this.atime = this.mtime = this.ctime = mtime;
  }

  /** FAT12/16's root: a fixed area, not clusters. */
  private get fixed(): boolean {
    return this.home === null && this.fat.g.kind !== 32;
  }
  override get size(): number {
    return this.fixed
      ? this.fat.g.rootBytes
      : (this.bytes?.length ??
          this.chain().reduce((n, r) => n + r.count, 0) *
            this.fat.g.clusterSize);
  }
  override get blocks(): number {
    return Math.ceil(this.size / 512);
  }
  private chain(): Run[] {
    return (this.runs ??= this.fat.runsOf(this.cluster));
  }
  /** Where its bytes are on the volume: [position, length] for each run. */
  private pieces(): [number, number][] {
    const v = this.fat;
    if (this.fixed)
      return [[v.g.rootStart, Math.ceil(v.g.rootBytes / v.bs) * v.bs]];
    const cs = v.g.clusterSize;
    const out: [number, number][] = [];
    let left = MAX_DIR;
    for (const r of this.chain()) {
      if (left <= 0) break;
      const n = Math.min(left, r.count * cs);
      out.push([v.clusterPos(r.cluster), n]);
      left -= n;
    }
    return out;
  }
  /** Its bytes are these (read, or made). */
  has(bytes: Uint8Array): void {
    if (bytes.length === this.pieces().reduce((t, [, n]) => t + n, 0))
      this.bytes = bytes;
  }
  /** Its bytes, all of its clusters (read once). */
  raw(): Uint8Array {
    if (this.bytes === null) {
      const pieces = this.pieces();
      this.fat.cache.room(pieces.reduce((s, [, n]) => s + n, 0) / this.fat.bs);
      all(
        pieces.map(
          ([pos, n]) =>
            () =>
              this.fat.need(pos, n),
        ),
      );
      const raw = new Uint8Array(pieces.reduce((s, [, n]) => s + n, 0));
      let at = 0;
      for (const [pos, n] of pieces) {
        this.fat.read(pos, raw.subarray(at, at + n));
        at += n;
      }
      this.bytes = raw;
    }
    return this.bytes;
  }
  /** How many slots it has: those of FAT12/16's root are counted. */
  private get slots(): number {
    return this.fixed
      ? this.fat.g.rootBytes / ENTRY
      : this.raw().length / ENTRY;
  }
  private list_(): Entry[] {
    return (this.entries ??= parseDir(
      this.raw().subarray(0, this.slots * ENTRY),
    ));
  }
  /** Writes the blocks that hold slots `slot` to `slot + count` from its bytes. */
  writeSlots(slot: number, count: number): void {
    const v = this.fat;
    const raw = this.raw();
    this.entries = null;
    const from = Math.floor((slot * ENTRY) / v.bs) * v.bs;
    const to = Math.ceil(((slot + count) * ENTRY) / v.bs) * v.bs;
    // (Each piece is whole blocks; `base` is where it begins in the bytes.)
    let base = 0;
    for (const [pos, n] of this.pieces()) {
      const lo = Math.max(from, base);
      const hi = Math.min(to, base + n);
      if (lo < hi) v.writeBlocks(pos + (lo - base), raw.subarray(lo, hi));
      base += n;
      if (base >= to) break;
    }
  }

  /** The entry for a name (or that 8.3 name), case not mattering. */
  private entry(text: string): Entry | undefined {
    const f = fold(text);
    return this.list_().find(
      (e) => fold(e.name) === f || shortText(e.short) === f,
    );
  }
  /** The vnode of entry `e`: the one there is, or a new one. */
  private nodeFor(e: Entry): FatDir | FatFile {
    let n = this.children.get(e.slot);
    if (n === undefined) {
      const raw = this.raw();
      const at = e.slot * ENTRY;
      const mtime = fromFat(u16(raw, at + 24), u16(raw, at + 22));
      n =
        e.attr & ATTR_DIR
          ? new FatDir(
              this.fat,
              this,
              e.slot,
              e.first,
              e.attr,
              e.cluster,
              mtime,
            )
          : new FatFile(
              this.fat,
              this,
              e.slot,
              e.first,
              e.attr,
              e.cluster,
              e.size,
              mtime,
              fromFat(u16(raw, at + 18), 0),
            );
      this.children.set(e.slot, n);
    }
    return n;
  }

  find(name: string): Vnode | undefined {
    const e = this.entry(toText(name));
    return e === undefined ? undefined : this.nodeFor(e);
  }
  list(): VEntry[] {
    return this.list_().map((e) => ({
      name: toBytes(e.name),
      node: this.nodeFor(e),
    }));
  }
  isEmpty(): boolean {
    return this.list_().length === 0;
  }

  /** A name as FAT keeps it, or why it can't be one. */
  private static named(name: string): string {
    const n = checkName(toText(name));
    if (typeof n !== "string") fail(n.code);
    return n;
  }
  /** The 8.3 name for `name` here, and whether a long name is needed too (`except`: an entry that doesn't count, being renamed). */
  private shortFor(
    name: string,
    except: number,
    also = -1,
  ): { short: string; nt: number; lfn: boolean } {
    const list = this.list_();
    const taken = (s: string): boolean =>
      list.some((e) => e.slot !== except && e.slot !== also && e.short === s);
    const exact = exact83(name);
    if (exact !== null && !taken(exact.short)) return { ...exact, lfn: false };
    return { short: makeShort(name, taken), nt: 0, lfn: true };
  }
  /** The first of `count` free slots in a row, counting slots `from` to `to` (an entry that's to go) as free; -1 if there aren't. */
  private freeRun(count: number, from = -1, to = -1): number {
    const raw = this.raw();
    const slots = this.slots;
    let end = slots;
    let run = 0;
    for (let i = 0; i < slots; i++) {
      const b0 = raw[i * ENTRY];
      if (b0 === 0 && end === slots) end = i;
      if (b0 === 0 || b0 === DELETED || i >= end || (i >= from && i <= to))
        run++;
      else run = 0;
      if (run === count) return i - count + 1;
    }
    return -1;
  }
  /** More clusters, for `count` slots at least (FAT12/16's root can't grow). ENOSPC changes nothing. */
  private grow(count: number): void {
    const v = this.fat;
    const raw = this.raw();
    if (this.fixed || raw.length + count * ENTRY > MAX_DIR) fail("ENOSPC");
    const more = Math.ceil((count * ENTRY) / v.g.clusterSize);
    const runs = this.chain();
    const last = runs[runs.length - 1];
    const added = v.allocate(more, last.cluster + last.count - 1);
    v.zero(added);
    for (const r of added) {
      const tail = runs[runs.length - 1];
      if (tail.cluster + tail.count === r.cluster) tail.count += r.count;
      else runs.push({ ...r });
    }
    const bigger = new Uint8Array(raw.length + more * v.g.clusterSize);
    bigger.set(raw);
    this.bytes = bigger;
    this.entries = null;
  }
  /** There are `count` free slots in a row once slots `from` to `to` are deleted (the directory grown if it must be), or ENOSPC. */
  private makeRoom(count: number, from: number, to: number): void {
    while (this.freeRun(count, from, to) < 0) this.grow(count);
  }
  /** `count` free slots in a row (the directory grown if it must be): the first. */
  private findSlots(count: number): number {
    for (;;) {
      const first = this.freeRun(count);
      if (first < 0) {
        this.grow(count);
        continue;
      }
      // What's after the end marker needn't be zeros: the slot after these is the new end.
      const raw = this.raw();
      const after = first + count;
      let end = 0;
      while (end < after && raw[end * ENTRY] !== 0) end++;
      if (after > end && after < this.slots && raw[after * ENTRY] !== 0) {
        raw.fill(0, after * ENTRY, (after + 1) * ENTRY);
        this.writeSlots(after, 1);
      }
      return first;
    }
  }
  /** Marks an entry's slots deleted. */
  private deleteSlots(first: number, slot: number): void {
    const raw = this.raw();
    for (let i = first; i <= slot; i++) raw[i * ENTRY] = DELETED;
    this.writeSlots(first, slot - first + 1);
  }
  private touch(): void {
    this.mtime = this.ctime = now();
    this.saveAttributes();
  }
  /** Puts a name's slots in: its 8.3 entry's slot, and its first. */
  private put(
    name: string,
    entry: Uint8Array,
    except: number,
  ): { slot: number; first: number } {
    const s = this.shortFor(name, except);
    const slots = nameSlots(name, s.short, s.nt, s.lfn, entry);
    const count = slots.length / ENTRY;
    const first = this.findSlots(count);
    this.raw().set(slots, first * ENTRY);
    this.writeSlots(first, count);
    return { slot: first + count - 1, first };
  }

  create(name: string, what: New, _who: Credentials): Vnode {
    const v = this.fat;
    const n = FatDir.named(name);
    if (what.type !== S_IFREG && what.type !== S_IFDIR) fail("EPERM");
    this.raw();
    if (this.entry(n) !== undefined) fail("EEXIST");
    const t = now();
    const dir = what.type === S_IFDIR;
    let attr = dir ? ATTR_DIR : ATTR_ARCHIVE;
    if (!(what.mode & 0o200)) attr |= ATTR_READONLY;
    let cluster = 0;
    let first: Uint8Array | undefined;
    if (dir) {
      // Its cluster, zeroed, with "." and "..".
      const [run] = v.allocate(1, 0);
      cluster = run.cluster;
      first = new Uint8Array(v.g.clusterSize);
      first.set(newEntry(ATTR_DIR, cluster, t), 0);
      first.set(
        newEntry(ATTR_DIR, this.home === null ? 0 : this.cluster, t),
        ENTRY,
      );
      first.fill(0x20, 0, 11);
      first.fill(0x20, ENTRY, ENTRY + 11);
      first[0] = first[ENTRY] = first[ENTRY + 1] = 0x2e;
      v.writeBlocks(v.clusterPos(cluster), first);
    }
    let at: { slot: number; first: number };
    try {
      at = this.put(n, newEntry(attr, cluster, t), -1);
    } catch (e) {
      if (cluster !== 0) {
        v.forget(v.clusterPos(cluster), v.g.clusterSize);
        v.freeChain(cluster);
      }
      throw e;
    }
    const node = dir
      ? new FatDir(v, this, at.slot, at.first, attr, cluster, t)
      : new FatFile(v, this, at.slot, at.first, attr, 0, 0, t, t);
    if (node instanceof FatDir) node.has(first!);
    this.children.set(at.slot, node);
    this.touch();
    return node;
  }
  link(): void {
    fail("EPERM");
  }
  unlink(_name: string, node: Vnode): void {
    const n = node as FatDir | FatFile;
    this.raw();
    this.deleteSlots(n.first, n.slot);
    this.children.delete(n.slot);
    n.gone = true;
    n.nlink = 0;
    n.ctime = now();
    this.touch();
  }
  move(
    _name: string,
    node: Vnode,
    to: Directory,
    toName: string,
    old: Vnode | undefined,
  ): void {
    const n = node as FatDir | FatFile;
    const dst = to as FatDir;
    const name = FatDir.named(toName);
    // All that's read first.
    all([
      () => this.raw(),
      () => dst.raw(),
      () => (n instanceof FatDir ? n.raw() : undefined),
    ]);
    if (old !== undefined) {
      // Room for the new name is made before the old file goes (it may need more slots than
      // the old one had, in a directory that's full): ENOSPC leaves both.
      const o = old as FatDir | FatFile;
      const s = dst.shortFor(name, dst === this ? n.slot : -1, o.slot);
      dst.makeRoom(
        s.lfn ? Math.ceil(name.length / 13) + 1 : 1,
        o.first,
        o.slot,
      );
      dst.unlink(toName, old);
    }
    // The new entry first, then the old one goes: a crash leaves two names, not none.
    const entry = this.raw().slice(n.slot * ENTRY, (n.slot + 1) * ENTRY);
    const at = dst.put(name, entry, dst === this ? n.slot : -1);
    this.deleteSlots(n.first, n.slot);
    this.children.delete(n.slot);
    if (n instanceof FatDir && dst !== this) {
      // A moved directory's ".." names its new parent.
      const raw = n.raw();
      if (raw[ENTRY] === 0x2e && raw[ENTRY + 1] === 0x2e) {
        setCluster(raw, ENTRY, dst.home === null ? 0 : dst.cluster);
        n.writeSlots(1, 1);
      }
    }
    n.home = dst;
    n.slot = at.slot;
    n.first = at.first;
    dst.children.set(at.slot, n);
    n.ctime = now();
    this.touch();
    if (dst !== this) dst.touch();
  }

  override saveAttributes(): void {
    if (this.home !== null) this.fat.dirtyEntries.add(this);
  }
  saveEntry(): void {
    writeEntry(this, 0);
  }
  protected override destroy(): void {
    // (What was written into them is nobody's: they may be a file's next.)
    const { fat } = this;
    let written: Promise<void> | null = null;
    for (const [pos, n] of this.pieces()) {
      fat.forget(pos, n);
      written ??= fat.cache.beingWritten(pos / fat.bs, n / fat.bs);
    }
    if (this.cluster !== 0) fat.freeAfter(written, this.cluster);
    this.cluster = 0;
    this.runs = [];
  }
}

// ------------------------------------------------------------ files

export class FatFile extends BlockFile implements Home {
  gone = false;
  private runs: Run[] | null = null;
  /** The index (in the file) of each run's first cluster. */
  private starts: number[] = [];
  /** How much of it the disk has (past that, it's zeros, whatever the clusters hold). */
  private valid: number;

  constructor(
    readonly fat: FatFs,
    public home: FatDir | null,
    public slot: number,
    public first: number,
    public attr: number,
    public cluster: number,
    private length: number,
    mtime: number,
    atime: number,
  ) {
    super(fat, fat.device, modeOf(fat, attr), fat.uid, fat.gid);
    this.valid = length;
    if (mtime !== 0) this.mtime = this.ctime = mtime;
    if (atime !== 0) this.atime = atime;
  }

  override get size(): number {
    return this.length;
  }
  override get blocks(): number {
    try {
      return (this.clusterCount() * this.fat.g.clusterSize) / 512;
    } catch {
      return 0;
    }
  }

  // ---- clusters

  private chain(): Run[] {
    if (this.runs === null) {
      this.runs = this.fat.runsOf(this.cluster);
      this.starts = [];
      let n = 0;
      for (const r of this.runs) {
        this.starts.push(n);
        n += r.count;
      }
    }
    return this.runs;
  }
  private clusterCount(): number {
    const runs = this.chain();
    return runs.length > 0
      ? this.starts[runs.length - 1] + runs[runs.length - 1].count
      : 0;
  }
  /** The run holding cluster `idx` of the file. */
  private runAt(idx: number): number {
    let lo = 0;
    let hi = this.chain().length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid] <= idx) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
  /** Where bytes `pos` to `pos + length` of it are on the volume: [position, length] for each run. */
  private pieces(pos: number, length: number): [number, number][] {
    const v = this.fat;
    const cs = v.g.clusterSize;
    const runs = this.chain();
    const out: [number, number][] = [];
    for (let done = 0; done < length;) {
      const at = pos + done;
      const idx = Math.floor(at / cs);
      if (runs.length === 0 || idx >= this.clusterCount())
        throw new FsError("EIO", "past the file's clusters");
      const r = this.runAt(idx);
      const end = (this.starts[r] + runs[r].count) * cs;
      const n = Math.min(length - done, end - at);
      out.push([
        v.clusterPos(runs[r].cluster + idx - this.starts[r]) + (at - idx * cs),
        n,
      ]);
      done += n;
    }
    return out;
  }
  private grow(count: number): void {
    const have = this.clusterCount();
    if (count <= have) return;
    const runs = this.chain();
    const last =
      runs.length > 0
        ? runs[runs.length - 1].cluster + runs[runs.length - 1].count - 1
        : 0;
    const added = this.fat.allocate(count - have, last);
    if (this.cluster === 0) this.cluster = added[0].cluster;
    let n = have;
    for (const r of added) {
      const tail = runs[runs.length - 1];
      if (tail !== undefined && tail.cluster + tail.count === r.cluster)
        tail.count += r.count;
      else {
        runs.push({ ...r });
        this.starts.push(n);
      }
      n += r.count;
    }
  }
  private shrink(count: number): void {
    if (count >= this.clusterCount()) return;
    if (count === 0) {
      this.fat.freeChain(this.cluster);
      this.cluster = 0;
      this.runs = [];
      this.starts = [];
      return;
    }
    const k = this.runAt(count - 1);
    this.fat.cut(this.runs![k].cluster + (count - 1 - this.starts[k]));
    this.runs = null;
  }

  // ---- its pages

  protected extents(pos: number, length: number): Extent[] {
    return this.pieces(pos, length).map(([at, n]) => ({ at, length: n }));
  }
  protected override get known(): number {
    return this.valid;
  }
  /** (There are no holes: what it grows by has its clusters.) */
  override extend(length: number): void {
    this.truncate(length);
  }
  protected allocate(_first: number, _count: number, size: number): void {
    if (size > MAX_SIZE) fail("EFBIG");
    // (resize() takes the clusters.)
    this.fat.needFree(
      Math.ceil(size / this.fat.g.clusterSize) - this.clusterCount(),
    );
  }
  protected resize(length: number): void {
    if (length > MAX_SIZE) fail("EFBIG");
    const cs = this.fat.g.clusterSize;
    if (length > this.length) this.grow(Math.ceil(length / cs));
    else {
      this.shrink(Math.ceil(length / cs));
      this.valid = Math.min(this.valid, length);
    }
    this.length = length;
    if (this.valid < length) this.fat.unzeroed.add(this);
    else this.fat.unzeroed.delete(this);
    this.attr |= ATTR_ARCHIVE;
    this.saveAttributes();
  }
  /** Writes zeros where the disk has more of it than it says (from `valid` to `to`). */
  private async zeros(to: number): Promise<void> {
    const { bs, device } = this.fat;
    for (;;) {
      const from = this.valid;
      const end = Math.min(to, this.length);
      if (from >= end) break;
      const head = from % bs;
      const n = Math.min(end - from, head !== 0 ? bs - head : ZEROS_STEP);
      if (head !== 0) {
        // The block it ends in has what's before it.
        const at = this.pieces(from - head, 1)[0][0];
        const block = await device.read(at / bs, 1);
        block.fill(0, head);
        await device.write(at / bs, block);
      } else
        for (const [at, k] of this.pieces(from, Math.ceil(n / bs) * bs))
          await device.write(at / bs, new Uint8Array(k));
      this.valid = Math.max(this.valid, Math.min(from + n, this.length));
    }
    if (this.valid >= this.length) this.fat.unzeroed.delete(this);
  }
  protected override before(pos: number): Promise<void> {
    return this.zeros(pos);
  }
  protected override wrote(end: number): void {
    this.valid = Math.max(this.valid, end);
    if (this.valid >= this.length) this.fat.unzeroed.delete(this);
  }
  protected override after(): Promise<void> {
    return this.zeros(this.length);
  }

  override saveAttributes(): void {
    this.fat.dirtyEntries.add(this);
  }
  saveEntry(): void {
    writeEntry(this, this.length);
  }
  protected override destroy(): void {
    super.destroy();
    this.fat.unzeroed.delete(this);
    this.length = this.valid = 0;
    const { cluster } = this;
    this.cluster = 0;
    this.runs = [];
    this.starts = [];
    if (cluster !== 0)
      this.fat.freeAfter(
        this.underway === null ? null : this.written(),
        cluster,
      );
  }
}

registerDriver({
  name: "vfat",
  ownerless: true,
  mount,
  identify: (head, bytes) => {
    const g =
      head[510] === 0x55 && head[511] === 0xaa ? parseBoot(head, bytes) : "";
    if (typeof g === "string") return null;
    // The extended boot record: an ID and a label.
    const at = g.kind === 32 ? 66 : 38;
    if (head[at] !== 0x29) return { label: "", id: "", idKind: "" };
    const id = u32(head, at + 1)
      .toString(16)
      .toUpperCase()
      .padStart(8, "0");
    const label = String.fromCharCode(
      ...head.subarray(at + 5, at + 16),
    ).trimEnd();
    return {
      label: label === "NO NAME" ? "" : label,
      id: `${id.slice(0, 4)}-${id.slice(4)}`,
      idKind: "FATID",
    };
  },
});
registerDriver({ name: "fat", ownerless: true, mount });
