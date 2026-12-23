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
//   Entries are changed there, and the blocks that hold them written whole.
// - A file's clusters are kept as runs. FAT has no holes: what a file grew by, unwritten,
//   reads as zeros until those are written, before what's written after them or by
//   sync() (`valid` is how much of it is the disk's to say).
// - sync() writes what changed in an order in which nothing is lost wherever it ends:
//   what clusters have in them, the FAT that links them, the entries that lead there,
//   and only then what names are gone and what clusters are free. Until then those
//   aren't used again: what needs them waits for a sync.
//
// FAT has no inode numbers: a file is its directory entry. A directory's vnode keeps its
// entries' vnodes by the slot of their 8.3 entry, as long as it's there; move() moves one.
import { loaded, registerDriver } from "@/fs/driver";
import type { BlockDevice, Options } from "@/fs/driver";
import { BlockFile, NotedDevice } from "@/fs/block";
import type { Extent } from "@/fs/block";
import { FsError, fail } from "@/fs/errors";
import { PAGE } from "@/fs/frames";
import type { Frames } from "@/fs/frames";
import { toBytes, toText } from "@/fs/names";
import { Directory, FileSystem, S_IFDIR, S_IFREG, Wait, now } from "@/fs/vnode";
import type { Credentials, Entry as VEntry, New, Vnode } from "@/fs/vnode";
import {
  ATTR_ARCHIVE,
  ATTR_DIR,
  ATTR_READONLY,
  DELETED,
  ENTRY,
  MAX_CLUSTERS,
  checkName,
  decodeShort,
  exact83,
  fold,
  fromFat,
  kept,
  makeShort,
  nameSlots,
  parseBoot,
  parseDir,
  put16,
  put32,
  setCluster,
  toFat,
  u16,
  u32,
  ATTR_VOLUME,
} from "./layout";
import type { Entry, FatKind, Geometry } from "./layout";
import { print } from "jsos:intrinsics";

/** A stretch of consecutive clusters of a chain. */
type Run = { cluster: number; count: number };
/** Clusters that were given up, and the one the first was linked from (0: an entry). */
type Given = { runs: Run[]; last: number };
/** What's written together: blocks of the device's, by their numbers. */
type Blocks = Map<number, Uint8Array>;

const MAX_SIZE = 0xffffffff;
/** A directory may have 65536 entries (2 MiB) at most. */
const MAX_DIR = 65536 * ENTRY;
/** Bytes of zeros written in one go. */
const ZEROS_STEP = 1 << 20;
/** Bytes read in one request at mount (the FAT). */
const READ_STEP = 1 << 20;
/** The most that's written in one request, in bytes. */
const WRITE_MAX = 1 << 20;
/** Slots of a directory that wait to be free, before it's rather waited for than made bigger. */
const DELETED_MAX = 256;
/** Files' vnodes that are kept though nobody uses them. */
const FILES_KEPT = 4096;
/** Clusters of FAT32's root that are looked through for a label. */
const LABEL_CLUSTERS = 16;

const FSINFO_LEAD = 0x41615252;
const FSINFO_SIG = 0x61417272;

const count = (runs: readonly Run[]): number =>
  runs.reduce((n, r) => n + r.count, 0);

/** A new 8.3 entry's 32 bytes: attributes, cluster, and `t` as its times. */
function newEntry(
  kind: FatKind,
  attr: number,
  cluster: number,
  t: number,
): Uint8Array {
  const e = new Uint8Array(ENTRY);
  const f = toFat(t);
  e[11] = attr;
  e[13] = f.tenth;
  put16(e, 14, f.time);
  put16(e, 16, f.date);
  put16(e, 18, f.date);
  put16(e, 22, f.time);
  put16(e, 24, f.date);
  setCluster(e, 0, kind, cluster);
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
  /** Some of the FAT is only in another copy than the first: nothing is to be written. */
  damaged: boolean;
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
  let damaged = false;
  /** Reads a piece of the FAT: from another copy, where the one that's used can't be read. */
  const piece = async (at: number, n: number): Promise<Uint8Array> => {
    for (let copy = g.activeFat; ; copy++)
      try {
        return await dev.read(
          (g.fatStart + copy * g.fatBytes + at) / bs,
          n / bs,
        );
      } catch (e) {
        if (!g.mirrored || copy + 1 >= g.fats) throw e;
        damaged = true;
      }
  };
  for (let at = 0; at < fat.length; at += READ_STEP) {
    const n = Math.min(READ_STEP, fat.length - at);
    fat.set((await piece(at, n)).subarray(0, n), at);
  }
  if (damaged)
    print(
      "vfat: the first FAT can't be read: it's mounted read-only, by another",
    );
  // (FSInfo is but a hint.)
  let fsInfo: Uint8Array | null = null;
  if (g.fsInfoSector !== 0 && g.fsInfoSector * g.bytesPerSector < g.fatStart) {
    const info = await dev
      .read((g.fsInfoSector * g.bytesPerSector) / bs, g.bytesPerSector / bs)
      .catch(() => null);
    if (
      info !== null &&
      u32(info, 0) === FSINFO_LEAD &&
      u32(info, 484) === FSINFO_SIG
    )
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
    damaged,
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
  /** The device's block size, which divides the volume's sectors. */
  readonly bs: number;
  readonly g: Geometry;
  readonly uid: number;
  readonly gid: number;
  readonly fmask: number;
  readonly dmask: number;
  /** (255 UTF-16 units.) */
  override readonly nameMax = 255 * 3;
  /** It wasn't unmounted cleanly last time: it stays marked so, for a check to find. */
  override readonly unclean: boolean;
  private readonly fat: Uint8Array;
  /** Sectors of the FAT that changed. */
  private readonly dirtyFat = new Set<number>();
  private readonly boot: Uint8Array;
  private readonly fsInfo: Uint8Array | null;
  private fsInfoStale = false;
  /** Free clusters, and where to look for the next. */
  free = 0;
  private nextFree = 2;
  /** Clusters that are free once the disk doesn't lead to them any more (the FAT here has them as they were), and how many. */
  private given: Given[] = [];
  private givenUp = 0;
  /** Files that are gone, whose clusters are to be given up once nothing of them is being written. */
  private readonly ending = new Set<Promise<void>>();
  /** Set once it's marked as in use (as it's written to): when the disk says so. */
  private marked: Promise<void> | null = null;
  /** Why it couldn't be, the last time that was tried: nothing is written then. */
  private unmarkable: unknown = null;
  private flushing = false;
  /** Vnodes whose entries are to be written. */
  readonly dirtyEntries = new Set<FatDir | FatFile>();
  /** Directories with blocks to be written. */
  readonly dirtyDirs = new Set<FatDir>();
  /** What has names the disk never had. */
  readonly newNames = new Set<FatDir | FatFile>();
  /** What has no name any more, but is still used. */
  readonly nameless = new Set<FatDir | FatFile>();
  /** Files with bytes on the disk that are to be zeros. */
  readonly unzeroed = new Set<FatFile>();
  /** Files' vnodes, the one that was asked for longest ago first; more than so many are too many. */
  private readonly files = new Set<FatFile>();
  private filesMax = FILES_KEPT;

  constructor(
    override readonly device: NotedDevice,
    l: Loaded,
    frames: Frames,
    o: { uid: number; gid: number; fmask: number; dmask: number },
  ) {
    super("vfat", frames, device.readOnly || l.damaged);
    this.bs = device.blockSize;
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
      // (Its count is worked out anew: written if something else is.)
      this.fsInfoStale = u32(this.fsInfo, 488) !== this.free;
    }
    this.root = new FatDir(
      this,
      null,
      -1,
      -1,
      ATTR_DIR,
      g.kind === 32 ? g.rootCluster : 0,
      now(),
    );
    this.root.has(l.root);
  }

  override space(): ReturnType<FileSystem["space"]> {
    const cs = this.g.clusterSize;
    const total = Math.floor((this.g.clusters * cs) / PAGE);
    const free = Math.floor(((this.free + this.givenUp) * cs) / PAGE);
    return { total, free, available: free, files: 0, filesFree: 0 };
  }
  /** Something of the volume's own is to be written. */
  private get changed(): boolean {
    return (
      this.dirtyEntries.size > 0 ||
      this.dirtyDirs.size > 0 ||
      this.dirtyFat.size > 0 ||
      this.given.length > 0
    );
  }
  override get unsynced(): boolean {
    return (
      super.unsynced ||
      this.changed ||
      this.ending.size > 0 ||
      this.unzeroed.size > 0
    );
  }

  /** A file's vnode is used: it's the last to go of those that nobody uses. */
  used(file: FatFile): void {
    this.files.delete(file);
    this.files.add(file);
    // (What was cut from a file is in its chain until it's written.)
    if (this.files.size <= this.filesMax || this.flushing) return;
    let left = this.files.size - Math.floor(FILES_KEPT * 0.9);
    for (const f of this.files) {
      if (left <= 0) break;
      if (f === file || !f.forgettable) continue;
      f.home.children.delete(f.slot);
      f.evict(Infinity);
      this.files.delete(f);
      left--;
    }
    this.filesMax = Math.max(FILES_KEPT, this.files.size * 1.1);
  }
  gone(file: FatFile): void {
    this.files.delete(file);
  }

  // ---- bytes, by where they are on the volume

  /** Whole blocks from byte `pos` on are to be written with others. */
  private lay(blocks: Blocks, pos: number, data: Uint8Array): void {
    for (let i = 0; i < data.length; i += this.bs)
      blocks.set((pos + i) / this.bs, data.slice(i, i + this.bs));
  }
  /** Writes blocks (those in a row together), and settles once the device has them for good, with all that was written before; or, if some can't be written, once none is on its way any more. */
  private async put(blocks: Blocks): Promise<void> {
    const { bs } = this;
    const todo = [...blocks.keys()].sort((a, b) => a - b);
    const problems: unknown[] = [];
    const writes: Promise<void>[] = [];
    for (let i = 0; i < todo.length;) {
      let n = 1;
      while (
        i + n < todo.length &&
        todo[i + n] === todo[i] + n &&
        (n + 1) * bs <= WRITE_MAX
      )
        n++;
      const data = new Uint8Array(n * bs);
      for (let k = 0; k < n; k++) data.set(blocks.get(todo[i + k])!, k * bs);
      writes.push(
        this.device
          .write(todo[i], data)
          .catch((e: unknown) => void problems.push(e)),
      );
      i += n;
    }
    await Promise.all(writes);
    if (problems.length > 0) throw problems[0];
    await this.device.flush();
  }
  /** Cluster c's first byte. */
  clusterPos(c: number): number {
    return this.g.dataStart + (c - 2) * this.g.clusterSize;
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
  /** The sectors of the FAT that clusters `first` to `last` are in. */
  private *sectorsOf(first: number, last = first): IterableIterator<number> {
    const { kind, bytesPerSector } = this.g;
    const at = (c: number): number => Math.floor((c * kind) / 8);
    const to = Math.floor(
      (at(last) + Math.ceil(kind / 8) - 1) / bytesPerSector,
    );
    const end = Math.min(to, this.fat.length / bytesPerSector - 1);
    for (let k = Math.floor(at(first) / bytesPerSector); k <= end; k++) yield k;
  }
  private sector(k: number): Uint8Array {
    const bps = this.g.bytesPerSector;
    return this.fat.slice(k * bps, (k + 1) * bps);
  }
  private set(n: number, v: number): void {
    this.poke(n, v);
    for (const k of this.sectorsOf(n)) this.dirtyFat.add(k);
  }
  /** Changes it here only. */
  private poke(n: number, v: number): void {
    const f = this.fat;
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
  /** The chain from `first` as runs, up to where it leaves the volume, goes round or comes to a free cluster: it's broken then. */
  runsOf(first: number): { runs: Run[]; broken: boolean } {
    let steps = Infinity;
    const runs: Run[] = [];
    if (first === 0) return { runs, broken: false };
    // (Brent's: a cluster further and further on is remembered, which a loop comes back to.)
    let seen = first;
    let turn = 1;
    for (let c = first, n = 0; ;) {
      if (!this.valid(c) || n >= steps) return { runs, broken: true };
      const next = this.get(c);
      if (next === 0) return { runs, broken: true };
      const last = runs[runs.length - 1];
      if (last !== undefined && last.cluster + last.count === c) last.count++;
      else runs.push({ cluster: c, count: 1 });
      n++;
      if (this.isEnd(next)) return { runs, broken: false };
      c = next;
      if (c === seen && steps === Infinity) {
        // It goes round: once more, as far as each of them is there once.
        steps = this.stepsOf(first, c);
        runs.length = 0;
        c = first;
        n = 0;
      } else if (n === turn) {
        seen = c;
        turn *= 2;
      }
    }
  }
  /** How many clusters a chain that goes round has: `within` is one it comes back to. */
  private stepsOf(first: number, within: number): number {
    let round = 1;
    for (let c = this.get(within); c !== within; c = this.get(c)) round++;
    let ahead = first;
    for (let i = 0; i < round; i++) ahead = this.get(ahead);
    let before = 0;
    for (let c = first; c !== ahead; c = this.get(c)) {
      ahead = this.get(ahead);
      before++;
    }
    return before + round;
  }
  /** Throws a Wait for what's given up to be free. (What fails is for whoever asks for a sync to hear; but where nothing can be written at all, it never will be.) */
  settled(): never {
    if (this.unmarkable !== null) throw this.unmarkable;
    throw new Wait(this.sync(true).catch(() => {}));
  }
  /** There are `count` free clusters, before anything is changed: a Wait for those that were given up, ENOSPC without them. */
  reserve(count: number): void {
    if (count <= this.free) return;
    if (count > this.free + this.givenUp && this.ending.size === 0)
      fail("ENOSPC");
    this.settled();
  }
  /** Whether that wouldn't be ENOSPC. */
  hasRoom(count: number): boolean {
    return count <= this.free + this.givenUp;
  }
  /** Allocates `count` clusters as a chain after cluster `after` (0: a new chain), looking on from there so files stay in one piece. ENOSPC takes nothing. */
  allocate(count: number, after: number): Run[] {
    if (count > this.free) fail("ENOSPC");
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
  /** Clusters aren't used any more, linked from `last` (0: from an entry), whose chain ends there now. */
  give(runs: Run[], last: number): void {
    if (runs.length === 0) return;
    this.given.push({ runs, last });
    this.givenUp += count(runs);
    this.fsInfoStale = true;
  }
  /** The same once `written` settles: what's still being written there could be over what's there next. */
  giveAfter(runs: Run[], written: Promise<unknown> | null): void {
    if (written === null) return this.give(runs, 0);
    const give = (): void => {
      this.give(runs, 0);
      this.ending.delete(p);
    };
    const p: Promise<void> = written.then(give, give);
    this.ending.add(p);
  }
  /** They're free, in the FAT here: how many that were not. */
  private bury({ runs, last }: Given): number {
    let n = 0;
    if (last !== 0 && this.get(last) === runs[0].cluster)
      this.poke(last, this.eoc);
    for (const r of runs)
      for (let c = r.cluster; c < r.cluster + r.count; c++) {
        if (this.get(c) === 0) continue;
        this.poke(c, 0);
        n++;
      }
    return n;
  }
  private *sectorsGiven(given: Given[]): IterableIterator<number> {
    for (const { runs, last } of given) {
      if (last !== 0) yield* this.sectorsOf(last);
      for (const r of runs)
        yield* this.sectorsOf(r.cluster, r.cluster + r.count - 1);
    }
  }

  // ---- writing

  /** The volume's "in use" marks (FAT[1]'s clean bit, the boot sector's state byte), set or cleared. */
  private mark(inUse: boolean): void {
    const g = this.g;
    if (g.kind !== 12) {
      const bit = g.kind === 16 ? 0x8000 : 0x08000000;
      const v = this.get(1);
      this.set(1, inUse ? v & ~bit : v | bit);
    }
    if (g.stateByte >= 0)
      this.boot[g.stateByte] = inUse
        ? this.boot[g.stateByte] | 1
        : this.boot[g.stateByte] & ~1;
  }
  /** The disk says it's in use before anything else on it changes: then whoever finds it so, the power having gone, knows. (FAT[1]'s mark comes with the rest of the FAT.) */
  override begin(): Promise<void> {
    if (this.marked !== null) return this.marked;
    this.mark(true);
    const boot: Blocks = new Map();
    if (this.g.stateByte >= 0) this.lay(boot, 0, this.boot);
    return (this.marked = this.put(boot).then(
      () => void (this.unmarkable = null),
      (e: unknown) => {
        this.marked = null;
        this.unmarkable = e;
        throw e;
      },
    ));
  }
  /** Every copy of a sector of the FAT. */
  private layFat(blocks: Blocks, k: number, data: Uint8Array): void {
    const g = this.g;
    for (let copy = 0; copy < g.fats; copy++)
      if (g.mirrored || copy === g.activeFat)
        this.lay(
          blocks,
          g.fatStart + copy * g.fatBytes + k * g.bytesPerSector,
          data,
        );
  }
  private layInfo(blocks: Blocks): void {
    if (!this.fsInfoStale || this.fsInfo === null) return;
    put32(this.fsInfo, 488, this.free + this.givenUp);
    put32(this.fsInfo, 492, this.nextFree);
    this.lay(blocks, this.g.fsInfoSector * this.g.bytesPerSector, this.fsInfo);
    this.fsInfoStale = false;
  }
  /** Writes what changed, as it is now, each step once the one before is there for good. */
  private async writeChanges(): Promise<void> {
    await this.begin();
    for (const n of this.dirtyEntries) n.saveEntry();
    this.dirtyEntries.clear();
    this.newNames.clear();
    // What new clusters of directories have in them;
    const contents: Blocks = new Map();
    // what's linked in the FAT;
    const links: Blocks = new Map();
    const fat = [...this.dirtyFat];
    for (const k of fat) this.layFat(links, k, this.sector(k));
    this.dirtyFat.clear();
    // entries, with those that are gone still there;
    const names: Blocks = new Map();
    // those as they are;
    const goners: Blocks = new Map();
    const dirs = [...this.dirtyDirs].map(
      (d) => [d, d.gather(contents, names, goners)] as const,
    );
    this.dirtyDirs.clear();
    // and what's free. (In the FAT here it isn't, until that's written: nobody takes it.)
    const freed: Blocks = new Map();
    const { given } = this;
    this.given = [];
    const were = new Map<number, Uint8Array>();
    for (const k of this.sectorsGiven(given))
      if (!were.has(k)) were.set(k, this.sector(k));
    for (const g of given) this.bury(g);
    for (const [k, was] of were) {
      this.layFat(freed, k, this.sector(k));
      this.fat.set(was, k * this.g.bytesPerSector);
    }
    const steps = [contents, links, names, goners, freed];
    this.layInfo(steps.filter((s) => s.size > 0).pop() ?? links);
    this.flushing = true;
    try {
      // (What files have in them comes before what leads there, too.)
      await this.device.flush();
      for (const s of steps) if (s.size > 0) await this.put(s);
    } catch (e) {
      // All of it once more, the next time (and nothing waits for that to be used again).
      this.fsInfoStale = true;
      for (const k of [...fat, ...were.keys()]) this.dirtyFat.add(k);
      for (const [d, was] of dirs) d.again(was);
      throw e;
    } finally {
      this.flushing = false;
      for (const g of given) {
        this.free += this.bury(g);
        this.givenUp -= count(g.runs);
      }
    }
  }
  protected override async flush(): Promise<void> {
    if (this.unwritable) return;
    if (this.unzeroed.size > 0) await this.begin();
    const problems: unknown[] = [];
    for (const f of [...this.unzeroed])
      await f.writeBack().catch((e: unknown) => void problems.push(e));
    await Promise.all(this.ending);
    if (this.changed) await this.writeChanges();
    if (problems.length > 0) throw problems[0];
  }
  override async finish(): Promise<void> {
    if (this.unwritable) return;
    // (The system ends: what's used without a name goes, too.)
    if (this.nameless.size > 0) {
      for (const n of this.nameless) n.letGo();
      this.nameless.clear();
      await this.flush();
    }
    // (sync() wrote the rest: the marks go last.)
    if (this.marked === null || this.unclean) return;
    const last: Blocks = new Map();
    this.marked = null;
    this.mark(false);
    if (this.g.stateByte >= 0) this.lay(last, 0, this.boot);
    const fat = [...this.dirtyFat];
    for (const k of fat) this.layFat(last, k, this.sector(k));
    this.dirtyFat.clear();
    this.layInfo(last);
    try {
      await this.put(last);
    } catch (e) {
      for (const k of fat) this.dirtyFat.add(k);
      throw e;
    }
  }
}

// ------------------------------------------------------------ what's common to files and directories

/** The mode FAT's attributes give a file or directory of a volume. */
function modeOf(fs: FatFs, attr: number): number {
  const dir = (attr & ATTR_DIR) !== 0;
  let mode = 0o777 & ~(dir ? fs.dmask : fs.fmask);
  // (On a directory it isn't about what's in it: Windows sets it on those that look special.)
  if (attr & ATTR_READONLY && !dir) mode &= ~0o222;
  return (dir ? S_IFDIR : S_IFREG) | mode;
}

/** A node's 8.3 entry, from what it says: written into its directory's bytes, and the block they're in. */
function writeEntry(n: FatDir | FatFile, size: number): void {
  const d = n.home;
  if (d === null || n.gone) return;
  const raw = d.raw();
  const at = n.slot * ENTRY;
  const e = raw.subarray(at, at + ENTRY);
  // (chmod: only whether a file can be written lasts, where that isn't as the attribute has it.)
  if (n instanceof FatFile && (n.mode ^ modeOf(n.fat, n.attr)) & 0o200)
    n.attr = n.mode & 0o200 ? n.attr & ~ATTR_READONLY : n.attr | ATTR_READONLY;
  e[11] = n.attr;
  // (A time that didn't change stays as it's written there: none, maybe.)
  if (n.mtime !== fromFat(u16(e, 24), u16(e, 22))) {
    const m = toFat(n.mtime);
    put16(e, 22, m.time);
    put16(e, 24, m.date);
  }
  const { date } = toFat(n.atime);
  if (date !== toFat(fromFat(u16(e, 18), 0)).date) put16(e, 18, date);
  setCluster(e, 0, n.fat.g.kind, n.cluster);
  put32(e, 28, size);
  d.writeSlots(n.slot, 1);
}

// ------------------------------------------------------------ directories

/** Blocks of a directory's bytes that a sync took to write, and new clusters of its. */
type Taken = { blocks: Set<number>; fresh: Map<number, Uint8Array> };
/** Where an entry's slots are: its first, and its 8.3 entry's. */
type Slots = { first: number; slot: number };

export class FatDir extends Directory {
  /** Its entries' vnodes, by the slot of their 8.3 entry. */
  readonly children = new Map<number, FatDir | FatFile>();
  gone = false;
  private bytes: Uint8Array | null = null;
  /** They're being read; that failed (whoever asked hears of it). */
  private coming: Promise<void> | null = null;
  private failed: { why: unknown } | null = null;
  private entries: Entry[] | null = null;
  private runs: Run[] | null = null;
  /** Its chain breaks off: what's before that is all there is of it. */
  private broken = false;
  private ended = false;
  /** Blocks of its bytes to be written; those that only end what's before them, which come first. */
  private readonly dirty = new Set<number>();
  private readonly ends = new Set<number>();
  /** Slots that were deleted, and still have names on the disk: their first bytes there. */
  private readonly deleted = new Map<number, number>();
  /** New clusters, and what's to be in them before anything leads there. */
  private readonly fresh = new Map<number, Uint8Array>();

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
    this.atime = this.mtime = this.ctime = mtime;
  }

  /** FAT12/16's root: a fixed area, not clusters. */
  private get fixed(): boolean {
    return this.home === null && this.fat.g.kind !== 32;
  }
  override get size(): number {
    return this.fixed
      ? this.fat.g.rootBytes
      : (this.bytes?.length ?? count(this.chain()) * this.fat.g.clusterSize);
  }
  override get blocks(): number {
    return Math.ceil(this.size / 512);
  }
  private chain(): Run[] {
    if (this.runs === null) {
      const { runs, broken } = this.fat.runsOf(this.cluster);
      this.runs = runs;
      this.broken = broken || runs.length === 0;
    }
    return this.runs;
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
    if (this.bytes !== null) return this.bytes;
    if (this.failed !== null) {
      const { why } = this.failed;
      this.failed = null;
      throw why;
    }
    this.coming ??= this.readAll().then(
      (raw) => {
        this.bytes = raw;
        this.coming = null;
      },
      (why: unknown) => {
        this.failed = { why };
        this.coming = null;
      },
    );
    throw new Wait(this.coming);
  }
  private async readAll(): Promise<Uint8Array> {
    const { device, bs } = this.fat;
    const pieces = this.pieces();
    const raw = new Uint8Array(pieces.reduce((s, [, n]) => s + n, 0));
    const reads: Promise<void>[] = [];
    let at = 0;
    for (const [pos, length] of pieces)
      for (let i = 0; i < length; i += READ_STEP) {
        const to = at;
        const n = Math.min(READ_STEP, length - i);
        reads.push(
          device.read((pos + i) / bs, n / bs).then((b) => raw.set(b, to)),
        );
        at += n;
      }
    await Promise.all(reads);
    return raw;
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
      this.fat.g.kind,
    ));
  }
  /** The blocks that hold slots `slot` to `slot + count` are to be written. */
  writeSlots(slot: number, count: number): void {
    const { bs } = this.fat;
    this.entries = null;
    const end = (slot + count) * ENTRY;
    for (let b = Math.floor((slot * ENTRY) / bs); b * bs < end; b++)
      this.dirty.add(b);
    this.fat.dirtyDirs.add(this);
  }
  /** Puts what's to be written of it with others: what's in new clusters, its entries (those that were deleted still there), and those blocks without them. */
  gather(contents: Blocks, names: Blocks, goners: Blocks): Taken {
    const { bs } = this.fat;
    const raw = this.raw();
    const copy = (b: number): Uint8Array => raw.slice(b * bs, (b + 1) * bs);
    /** Where a block of its bytes is on the device. */
    const place = (b: number): number => {
      let at = b * bs;
      for (const [pos, n] of this.pieces()) {
        if (at < n) return (pos + at) / bs;
        at -= n;
      }
      throw new Error("past the directory's end");
    };
    const taken: Taken = { blocks: new Set(this.dirty), fresh: new Map() };
    for (const [c, bytes] of this.fresh) {
      taken.fresh.set(c, bytes);
      for (let i = 0; i < bytes.length; i += bs)
        contents.set(
          (this.fat.clusterPos(c) + i) / bs,
          bytes.subarray(i, i + bs),
        );
    }
    for (const b of this.ends) {
      taken.blocks.add(b);
      contents.set(place(b), copy(b));
    }
    for (const b of this.dirty) names.set(place(b), copy(b));
    for (const [slot, was] of this.deleted) {
      const b = Math.floor((slot * ENTRY) / bs);
      const at = place(b);
      taken.blocks.add(b);
      if (!goners.has(at)) goners.set(at, copy(b));
      const there = names.get(at);
      if (there !== undefined) there[slot * ENTRY - b * bs] = was;
    }
    this.dirty.clear();
    this.ends.clear();
    this.deleted.clear();
    this.fresh.clear();
    return taken;
  }
  /** That couldn't be written: it's to be once more. */
  again({ blocks, fresh }: Taken): void {
    if (this.ended) return;
    for (const b of blocks) this.dirty.add(b);
    for (const [c, bytes] of fresh) this.fresh.set(c, bytes);
    this.fat.dirtyDirs.add(this);
  }

  /** The entry for a name, case not mattering, or whose 8.3 name that is. */
  private entry(text: string): Entry | undefined {
    const f = fold(text);
    const list = this.list_();
    return (
      list.find((e) => fold(e.name) === f) ?? list.find((e) => e.alias === f)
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
    if (n instanceof FatFile) this.fat.used(n);
    return n;
  }

  find(name: string): Vnode | undefined {
    // (Not all that's in a name there can be said in text: it's what's listed, then.)
    const e =
      this.entry(toText(name)) ??
      this.list_().find((x) => toBytes(x.name) === name);
    return e === undefined ? undefined : this.nodeFor(e);
  }
  private listed(entries: Entry[]): VEntry[] {
    if (this.broken && this.runs!.length === 0)
      throw new FsError("EIO", "a directory without clusters");
    return entries.map((e) => ({
      name: toBytes(e.name),
      node: this.nodeFor(e),
    }));
  }
  list(): VEntry[] {
    return this.listed(this.list_());
  }
  override known(): VEntry[] {
    return this.listed(this.list_().filter((e) => this.children.has(e.slot)));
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
    // (Nor may it be what another is called by its long name.)
    const taken = (s: string): boolean => {
      const typed = `${s.slice(0, 8).trimEnd()}.${s.slice(8).trimEnd()}`;
      const f = fold(typed);
      return list.some(
        (e) =>
          e.slot !== except &&
          e.slot !== also &&
          (e.short === s || (e.name.length <= 12 && fold(e.name) === f)),
      );
    };
    const exact = exact83(name);
    if (exact !== null && !taken(exact.short)) return exact;
    return { short: makeShort(name, taken), nt: 0, lfn: true };
  }
  /** Which slots are free: with those of an entry that's to go, or (`all`) those that are once it's written that they were deleted. */
  private freeSlots(but?: Slots, all = false): (i: number) => boolean {
    const raw = this.raw();
    let end = 0;
    while (end < this.slots && raw[end * ENTRY] !== 0) end++;
    return (i) =>
      i >= end ||
      (raw[i * ENTRY] === DELETED && (all || !this.deleted.has(i))) ||
      (but !== undefined && i >= but.first && i <= but.slot);
  }
  /** The first of `count` of those in a row, or -1. */
  private freeRun(count: number, but?: Slots, all = false): number {
    const free = this.freeSlots(but, all);
    const { slots } = this;
    for (let i = 0, run = 0; i < slots; i++) {
      run = free(i) ? run + 1 : 0;
      if (run === count) return i - count + 1;
    }
    return -1;
  }
  /**
   * Where `count` slots in a row are for a new entry, and how many clusters more it
   * takes for that, before anything's changed: a Wait or ENOSPC if there's no room.
   * `but`, an entry that goes as this one comes, gives its slots only if it must: as
   * long as the disk has it, nothing's lost.
   */
  private room(count: number, but?: Slots): { first: number; more: number } {
    const v = this.fat;
    let first = this.freeRun(count);
    if (first >= 0) return { first, more: 0 };
    const raw = this.raw();
    const free = this.freeSlots();
    let tail = this.slots;
    while (tail > 0 && free(tail - 1)) tail--;
    const more = Math.ceil(
      ((count - (this.slots - tail)) * ENTRY) / v.g.clusterSize,
    );
    const canGrow =
      !this.fixed &&
      !this.broken &&
      raw.length + more * v.g.clusterSize <= MAX_DIR &&
      v.hasRoom(more);
    if (
      (!canGrow || this.deleted.size >= DELETED_MAX) &&
      this.freeRun(count, undefined, true) >= 0
    )
      v.settled();
    if (canGrow) return { first: tail, more };
    if (but !== undefined && (first = this.freeRun(count, but)) >= 0)
      return { first, more: 0 };
    if (this.broken) throw new FsError("EIO", "a broken directory");
    return fail("ENOSPC");
  }
  /** That many clusters more, zeros. */
  private grow(more: number): void {
    const v = this.fat;
    const raw = this.raw();
    const runs = this.chain();
    const last = runs[runs.length - 1];
    for (const r of v.allocate(more, last.cluster + last.count - 1)) {
      for (let c = r.cluster; c < r.cluster + r.count; c++)
        this.fresh.set(c, new Uint8Array(v.g.clusterSize));
      const tail = runs[runs.length - 1];
      if (tail.cluster + tail.count === r.cluster) tail.count += r.count;
      else runs.push({ ...r });
    }
    const bigger = new Uint8Array(raw.length + more * v.g.clusterSize);
    bigger.set(raw);
    this.bytes = bigger;
    this.entries = null;
    v.dirtyDirs.add(this);
  }
  /** An entry's slots are deleted: on the disk not before what's new is there, if it has them. */
  private strike(n: FatDir | FatFile): void {
    const v = this.fat;
    const raw = this.raw();
    const there = !v.newNames.delete(n);
    for (let i = n.first; i <= n.slot; i++) {
      if (there) this.deleted.set(i, raw[i * ENTRY]);
      raw[i * ENTRY] = DELETED;
    }
    if (!there) this.writeSlots(n.first, n.slot - n.first + 1);
    this.entries = null;
    v.dirtyDirs.add(this);
    this.children.delete(n.slot);
  }
  private touch(): void {
    this.mtime = this.ctime = now();
    this.saveAttributes();
  }
  /** A name's slots, with `entry`'s 8.3 entry's fields. */
  private slotsFor(
    name: string,
    entry: Uint8Array,
    except: number,
    also = -1,
  ): Uint8Array {
    const s = this.shortFor(name, except, also);
    return nameSlots(name, s.short, s.nt, s.lfn, entry);
  }
  /** Puts a name's slots where there's room() for them. */
  private put(slots: Uint8Array, first: number): Slots {
    const { bs } = this.fat;
    const raw = this.raw();
    const n = slots.length / ENTRY;
    const after = first + n;
    let end = 0;
    while (end < after && raw[end * ENTRY] !== 0) end++;
    raw.set(slots, first * ENTRY);
    for (let i = first; i < after; i++) this.deleted.delete(i);
    this.writeSlots(first, n);
    // What's after the end marker needn't be zeros: the slot after these is the new end (in the next block, before these come).
    if (after > end && after < this.slots && raw[after * ENTRY] !== 0) {
      raw.fill(0, after * ENTRY, (after + 1) * ENTRY);
      if ((after * ENTRY) % bs === 0) this.ends.add((after * ENTRY) / bs);
      else this.writeSlots(after, 1);
    }
    return { slot: after - 1, first };
  }

  create(name: string, what: New, _who: Credentials): Vnode {
    const v = this.fat;
    const { kind } = v.g;
    const n = FatDir.named(name);
    if (what.type !== S_IFREG && what.type !== S_IFDIR) fail("EPERM");
    this.raw();
    if (this.entry(n) !== undefined) fail("EEXIST");
    const t = kept(now());
    const dir = what.type === S_IFDIR;
    let attr = dir ? ATTR_DIR : ATTR_ARCHIVE;
    if (!dir && !(what.mode & 0o200)) attr |= ATTR_READONLY;
    const slots = this.slotsFor(n, newEntry(kind, attr, 0, t), -1);
    const { first, more } = this.room(slots.length / ENTRY);
    v.reserve(more + (dir ? 1 : 0));
    // (There's room for all of it: nothing fails from here on.)
    if (more > 0) this.grow(more);
    const cluster = dir ? v.allocate(1, 0)[0].cluster : 0;
    setCluster(slots, slots.length - ENTRY, kind, cluster);
    const at = this.put(slots, first);
    const node = dir
      ? new FatDir(v, this, at.slot, at.first, attr, cluster, t)
      : new FatFile(v, this, at.slot, at.first, attr, 0, 0, t, t);
    if (node instanceof FatDir) {
      // Its cluster, zeroed, with "." and "..".
      const b = new Uint8Array(v.g.clusterSize);
      b.set(newEntry(kind, ATTR_DIR, cluster, t), 0);
      b.set(
        newEntry(kind, ATTR_DIR, this.home === null ? 0 : this.cluster, t),
        ENTRY,
      );
      b.fill(0x20, 0, 11);
      b.fill(0x20, ENTRY, ENTRY + 11);
      b[0] = b[ENTRY] = b[ENTRY + 1] = 0x2e;
      node.fresh.set(cluster, b.slice());
      node.has(b);
      v.dirtyDirs.add(node);
    } else v.used(node);
    this.children.set(at.slot, node);
    v.newNames.add(node);
    this.touch();
    return node;
  }
  link(): void {
    fail("EPERM");
  }
  unlink(_name: string, node: Vnode): void {
    const n = node as FatDir | FatFile;
    this.raw();
    this.strike(n);
    this.fat.nameless.add(n);
    n.gone = true;
    n.nlink = 0;
    n.ctime = now();
    this.touch();
  }
  /** How an entry is written. */
  private nameAt(slot: number): string | undefined {
    return this.list_().find((e) => e.slot === slot)?.name;
  }
  override respells(node: Vnode, name: string): boolean {
    return this.nameAt((node as FatFile).slot) !== FatDir.named(name);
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
    const v = this.fat;
    const name = FatDir.named(toName);
    // All that's read first.
    all([
      () => void this.raw(),
      () => void dst.raw(),
      () => (n instanceof FatDir ? void n.raw() : undefined),
    ]);
    const entry = this.raw().slice(n.slot * ENTRY, (n.slot + 1) * ENTRY);
    const o = old as FatDir | FatFile | undefined;
    let at: Slots;
    if (o !== undefined && dst.nameAt(o.slot) === name) {
      // The entry that has the name is this one's from one write to the next.
      at = { slot: o.slot, first: o.first };
      const there = !v.newNames.has(o);
      dst.children.delete(o.slot);
      v.newNames.delete(o);
      this.strike(n);
      if (!there) v.newNames.add(n);
      const e = dst.raw().subarray(o.slot * ENTRY, (o.slot + 1) * ENTRY);
      e[11] = entry[11];
      e.set(entry.subarray(13), 13);
      dst.writeSlots(o.slot, 1);
    } else {
      // Room for the new name is made before the old file goes (it may need more slots than
      // the old one had, in a directory that's full): ENOSPC leaves both.
      const same = dst === this;
      const slots = dst.slotsFor(name, entry, same ? n.slot : -1, o?.slot);
      const { first, more } = dst.room(
        slots.length / ENTRY,
        o ?? (same ? n : undefined),
      );
      v.reserve(more);
      if (more > 0) dst.grow(more);
      // (What's deleted is so on the disk after the new entry is there: a crash leaves two names, not none.)
      this.strike(n);
      if (o !== undefined) dst.strike(o);
      at = dst.put(slots, first);
      v.newNames.add(n);
    }
    if (o !== undefined) {
      v.nameless.add(o);
      o.gone = true;
      o.nlink = 0;
      o.ctime = now();
    }
    if (n instanceof FatDir && dst !== this) {
      // A moved directory's ".." names its new parent.
      const raw = n.raw();
      if (raw[ENTRY] === 0x2e && raw[ENTRY + 1] === 0x2e) {
        setCluster(raw, ENTRY, v.g.kind, dst.home === null ? 0 : dst.cluster);
        n.writeSlots(1, 1);
      }
    }
    n.home = dst;
    n.slot = at.slot;
    n.first = at.first;
    dst.children.set(at.slot, n);
    n.ctime = now();
    n.saveAttributes();
    this.touch();
    if (dst !== this) dst.touch();
  }

  override saveAttributes(): void {
    this.mtime = kept(this.mtime);
    this.atime = kept(this.atime, true);
    if (this.home !== null) this.fat.dirtyEntries.add(this);
  }
  saveEntry(): void {
    writeEntry(this, 0);
  }
  /** Its clusters are nobody's. */
  letGo(): void {
    this.fat.give(this.chain(), 0);
    this.runs = [];
    this.cluster = 0;
    this.ended = true;
    this.fat.dirtyDirs.delete(this);
  }
  protected override destroy(): void {
    this.fat.nameless.delete(this);
    this.letGo();
  }
}

// ------------------------------------------------------------ files

export class FatFile extends BlockFile {
  gone = false;
  private runs: Run[] | null = null;
  /** The index (in the file) of each run's first cluster. */
  private starts: number[] = [];
  /** How much of it the disk has (past that, it's zeros, whatever the clusters hold). */
  private valid: number;

  constructor(
    readonly fat: FatFs,
    public home: FatDir,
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
    this.mtime = this.ctime = mtime;
    this.atime = atime;
  }

  override get size(): number {
    return this.length;
  }
  override get blocks(): number {
    return (this.clusterCount() * this.fat.g.clusterSize) / 512;
  }
  /** Nobody would notice if it were let go of, and made again from its entry. */
  get forgettable(): boolean {
    return (
      this.idle &&
      this.holds === 0 &&
      this.watchers === null &&
      !this.gone &&
      this.mode === modeOf(this.fat, this.attr) &&
      this.uid === this.fat.uid &&
      this.gid === this.fat.gid &&
      !this.fat.dirtyEntries.has(this) &&
      !this.fat.unzeroed.has(this)
    );
  }

  // ---- clusters

  private chain(): Run[] {
    if (this.runs === null) this.has(this.fat.runsOf(this.cluster).runs);
    return this.runs!;
  }
  /** Its clusters are these. */
  private has(runs: Run[]): void {
    this.runs = runs;
    this.starts = [];
    let n = 0;
    for (const r of runs) {
      this.starts.push(n);
      n += r.count;
    }
  }
  private clusterCount(): number {
    const runs = this.chain();
    return runs.length > 0
      ? this.starts[runs.length - 1] + runs[runs.length - 1].count
      : 0;
  }
  /** Its chain ends before it does: the volume is damaged. What's before that can be read and written. */
  private get short(): boolean {
    return this.clusterCount() * this.fat.g.clusterSize < this.length;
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
    if (last === 0) this.cluster = added[0].cluster;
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
  private shrink(to: number): void {
    // (One that leads nowhere goes, too.)
    if (to === 0 && this.chain().length === 0) this.cluster = 0;
    if (to >= this.clusterCount()) return;
    const stay: Run[] = [];
    const go: Run[] = [];
    this.chain().forEach(({ cluster, count }, i) => {
      const k = Math.min(Math.max(to - this.starts[i], 0), count);
      if (k > 0) stay.push({ cluster, count: k });
      if (k < count) go.push({ cluster: cluster + k, count: count - k });
    });
    const last = stay[stay.length - 1];
    this.fat.give(go, last === undefined ? 0 : last.cluster + last.count - 1);
    if (last === undefined) this.cluster = 0;
    this.has(stay);
  }

  // ---- its pages

  protected extents(pos: number, length: number): Extent[] {
    return this.pieces(pos, length).map(([at, n]) => ({ at, length: n }));
  }
  protected override get known(): number {
    return this.valid;
  }
  protected override bring(first: number, count: number, need: number): number {
    if (!this.short) return super.bring(first, count, need);
    const here =
      Math.floor((this.clusterCount() * this.fat.g.clusterSize) / PAGE) - first;
    if (here <= 0) throw new FsError("EIO", "past the file's clusters");
    return super.bring(first, Math.min(count, here), Math.min(need, here));
  }
  /** (There are no holes: what it grows by has its clusters.) */
  override extend(length: number): void {
    this.truncate(length);
  }
  protected allocate(first: number, count: number, size: number): void {
    const cs = this.fat.g.clusterSize;
    const have = this.clusterCount();
    if (
      this.short &&
      (size > this.length || Math.min((first + count) * PAGE, size) > have * cs)
    )
      throw new FsError("EIO", "past the file's clusters");
    // (resize() takes the clusters.)
    if (size > this.length) this.fat.reserve(Math.ceil(size / cs) - have);
  }
  protected resize(length: number): void {
    if (length > MAX_SIZE) fail("EFBIG");
    const cs = this.fat.g.clusterSize;
    if (length > this.length) {
      if (this.short) throw new FsError("EIO", "past the file's clusters");
      this.fat.reserve(Math.ceil(length / cs) - this.clusterCount());
      this.grow(Math.ceil(length / cs));
    } else {
      this.shrink(Math.ceil(length / cs));
      this.valid = Math.min(this.valid, length);
    }
    this.length = length;
    if (this.valid < length) this.fat.unzeroed.add(this);
    else this.fat.unzeroed.delete(this);
    this.saveAttributes();
  }
  override write(data: Uint8Array, pos: number, root: boolean): number {
    if (data.length > 0 && pos >= MAX_SIZE) fail("EFBIG");
    return super.write(
      pos + data.length > MAX_SIZE ? data.subarray(0, MAX_SIZE - pos) : data,
      pos,
      root,
    );
  }
  override changed(): void {
    this.attr |= ATTR_ARCHIVE;
    super.changed();
  }
  /** The disk has it up to `end`, which its entry says then. */
  private reached(end: number): void {
    if (end > this.valid) {
      this.valid = end;
      this.fat.dirtyEntries.add(this);
    }
    if (this.valid >= this.length) this.fat.unzeroed.delete(this);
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
      this.reached(Math.min(from + n, this.length));
    }
    this.reached(0);
  }
  protected override before(pos: number): Promise<void> {
    return this.zeros(pos);
  }
  protected override wrote(end: number): void {
    this.reached(end);
  }
  protected override after(): Promise<void> {
    return this.zeros(this.length);
  }

  override saveAttributes(): void {
    this.mtime = kept(this.mtime);
    this.atime = kept(this.atime, true);
    this.fat.dirtyEntries.add(this);
  }
  saveEntry(): void {
    writeEntry(this, Math.min(this.valid, this.length));
  }
  /** Its clusters are nobody's (and nobody's else yet: it can be read as long as it's there). */
  letGo(): void {
    if (this.cluster !== 0) this.fat.give(this.chain(), 0);
    this.cluster = 0;
  }
  protected override destroy(): void {
    super.destroy();
    this.fat.gone(this);
    this.fat.nameless.delete(this);
    this.fat.unzeroed.delete(this);
    const runs = this.cluster === 0 ? [] : this.chain();
    this.length = this.valid = 0;
    this.cluster = 0;
    this.has([]);
    if (runs.length > 0)
      this.fat.giveAfter(runs, this.underway === null ? null : this.written());
  }
}

/** The label the root directory has (null: none), which is where tools change it. */
async function rootLabel(
  g: Geometry,
  read: (at: number, length: number) => Promise<Uint8Array>,
): Promise<string | null> {
  const at = (c: number): number => g.dataStart + (c - 2) * g.clusterSize;
  let c = g.rootCluster;
  for (let n = 0; n < LABEL_CLUSTERS; n++) {
    const b =
      g.kind === 32
        ? await read(at(c), g.clusterSize)
        : await read(g.rootStart, g.rootBytes);
    for (let i = 0; i < b.length; i += ENTRY) {
      if (b[i] === 0) return null;
      if (
        b[i] !== DELETED &&
        (b[i + 11] & 0x3f & ~ATTR_ARCHIVE) === ATTR_VOLUME
      )
        return decodeShort(b.subarray(i, i + 11), 0, true);
    }
    if (g.kind !== 32) break;
    c = u32(await read(g.fatStart + g.activeFat * g.fatBytes + 4 * c, 4), 0);
    c &= 0x0fffffff;
    if (c < 2 || c >= g.clusters + 2) break;
  }
  return null;
}

registerDriver({
  name: "vfat",
  ownerless: true,
  mount,
  identify: async (head, bytes, read) => {
    const g =
      head[510] === 0x55 && head[511] === 0xaa ? parseBoot(head, bytes) : "";
    if (typeof g === "string") return null;
    const label = (await rootLabel(g, read).catch(() => null)) ?? g.label;
    const named = { label: label === "NO NAME" ? "" : label };
    // The extended boot record: an ID.
    const at = g.kind === 32 ? 66 : 38;
    if (head[at] !== 0x29) return { ...named, id: "", idKind: "" };
    const id = u32(head, at + 1)
      .toString(16)
      .toUpperCase()
      .padStart(8, "0");
    return {
      ...named,
      id: `${id.slice(0, 4)}-${id.slice(4)}`,
      idKind: "FATID",
    };
  },
});
registerDriver({ name: "fat", ownerless: true, mount });
