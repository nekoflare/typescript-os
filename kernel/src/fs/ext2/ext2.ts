// ext2: a driver (driver.ts) for a filesystem on a disk, with all POSIX has: owners,
// permissions, links of both kinds, FIFOs, sockets and devices (layout.ts has the
// formats). What ext3 and ext4 add is refused, or (what can be read all the same) only
// read; a directory's index is dropped when it's changed, as Linux's ext2 does.
//
// As vnode.ts has it, a method reads all it needs first (a Wait until it's there), and
// only then changes anything; what it changes is written by flush(). So:
//
// - Blocks of bitmaps, inodes, directories and those that say where files' are go
//   through the block cache; files' pages don't (block.ts's BlockFile).
// - What takes blocks finds them all first (Plan), and then takes them in one go.
// - A file that's cut short or deleted is so at once; its blocks are freed after that,
//   piece by piece (`work`), as that may mean reading a great deal. Whoever needs to
//   know of them, or the room, waits for it.
import { BlockCache, BlockFile, NotedDevice, VnodeCache } from "@/fs/block";
import type { Extent } from "@/fs/block";
import { loaded, registerDriver } from "@/fs/driver";
import type { BlockDevice, Options } from "@/fs/driver";
import { FsError, fail } from "@/fs/errors";
import { PAGE } from "@/fs/frames";
import type { Frames } from "@/fs/frames";
import {
  Directory,
  FileSystem,
  S_IFBLK,
  S_IFCHR,
  S_IFDIR,
  S_IFIFO,
  S_IFLNK,
  S_IFMT,
  S_IFREG,
  S_IFSOCK,
  Special,
  Symlink,
  Wait,
  now,
  settle,
} from "@/fs/vnode";
import type { Credentials, Entry as VEntry, New, Vnode } from "@/fs/vnode";
import {
  DIRECT,
  E,
  ERRORS,
  FAST_LINK,
  FLAG_INDEX,
  G,
  GROUP_BYTES,
  Inode,
  LINK_MAX,
  MODES,
  NAME_MAX,
  ROOT_INO,
  RO_LARGE,
  S,
  SUPER_AT,
  SUPER_BYTES,
  TYPES,
  VALID,
  entryLength,
  identity,
  parseSuper,
  put16,
  put32,
  u16,
  u32,
} from "./layout";
import type { Geometry } from "./layout";

/** Bytes a file can have: so many 512-byte blocks can be counted. */
const SIZE_MAX = 2 ** 41;
/** How often freeing something is tried. */
const FREE_TRIES = 3;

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

/** What's read before it can be had. */
type Loaded = {
  g: Geometry;
  superblock: Uint8Array;
  groups: Uint8Array;
  root: Uint8Array;
};

async function load(dev: BlockDevice): Promise<Loaded> {
  const ds = dev.blockSize;
  /** Bytes from anywhere. */
  const read = async (at: number, length: number): Promise<Uint8Array> => {
    const first = Math.floor(at / ds);
    const b = await dev.read(first, Math.ceil((at + length) / ds) - first);
    return b.slice(at - first * ds, at - first * ds + length);
  };
  const invalid = (why: string): never => {
    throw new FsError("EINVAL", `not an ext2 filesystem: ${why}`);
  };
  if (dev.blocks * ds < SUPER_AT + SUPER_BYTES) invalid("it's too short");
  const superblock = await read(SUPER_AT, SUPER_BYTES);
  const g = parseSuper(superblock, dev.blocks * ds);
  if (typeof g === "string") return invalid(g);
  if (g.blockSize % ds !== 0)
    return invalid(`${g.blockSize}-byte blocks on a disk of ${ds}`);
  const groups = await read(
    (g.firstData + 1) * g.blockSize,
    Math.ceil((g.groups * GROUP_BYTES) / g.blockSize) * g.blockSize,
  );
  for (let i = 0; i < g.groups; i++) {
    const at = i * GROUP_BYTES;
    const inodes = Math.ceil((g.inodesPerGroup * g.inodeSize) / g.blockSize);
    for (const [block, count] of [
      [u32(groups, at + G.blockBitmap), 1],
      [u32(groups, at + G.inodeBitmap), 1],
      [u32(groups, at + G.inodeTable), inodes],
    ])
      if (block <= g.firstData || block + count > g.blocks)
        return invalid(`group ${i} isn't in it`);
  }
  const root = await read(
    u32(groups, G.inodeTable) * g.blockSize + (ROOT_INO - 1) * g.inodeSize,
    g.inodeSize,
  );
  if ((new Inode(ROOT_INO, root).mode & S_IFMT) !== S_IFDIR)
    return invalid("its root isn't a directory");
  return { g, superblock, groups, root };
}

function mount(
  dev: BlockDevice | null,
  _options: Options,
  frames: Frames,
): Ext2Fs {
  if (dev === null) fail("ENODEV");
  return new Ext2Fs(new NotedDevice(dev), loaded(dev, load), frames);
}

// ------------------------------------------------------------ the filesystem

type Ext2Vnode = Ext2File | Ext2Directory | Ext2Symlink | Ext2Special;

/** Blocks found for something, which commit() takes. */
type Plan = {
  /** Those for an inode's, by their numbers there; and those that weren't for any. */
  blocks: Map<number, number>;
  spare: number[];
  commit(): void;
};

export class Ext2Fs extends FileSystem {
  readonly root: Ext2Directory;
  readonly cache: BlockCache;
  readonly vnodes = new VnodeCache();
  readonly g: Geometry;
  readonly bs: number;
  /** Words in a block of block numbers. */
  readonly per: number;
  private readonly superblock: Uint8Array;
  private superChanged = false;
  /** The groups' descriptors, and which blocks of them changed. */
  private readonly groups: Uint8Array;
  private readonly changedGroups = new Set<number>();
  /** Vnodes whose inodes are to be written. */
  readonly changedInodes = new Set<Ext2Vnode>();
  /** What's being freed. */
  private readonly jobs = new Set<Promise<void>>();
  private free: number;
  private freeInodes: number;
  /** Where to look for a directory's group next. */
  private nextGroup = 0;
  /** Set once it's marked as in use (as it's written to): when the disk says so. */
  private marked: Promise<void> | null = null;
  /** What couldn't be freed, to be tried again: how, how often it was, and why. */
  readonly unfreed = new Map<
    Ext2Vnode,
    { again: () => void; tries: number; why: unknown }
  >();
  override readonly unclean: boolean;

  constructor(
    override readonly device: NotedDevice,
    l: Loaded,
    frames: Frames,
  ) {
    super("ext2", frames, device.readOnly || l.g.readOnly);
    const g = l.g;
    this.g = g;
    this.bs = g.blockSize;
    this.per = this.bs / 4;
    this.superblock = l.superblock;
    this.groups = l.groups;
    this.cache = new BlockCache(
      device,
      this.bs,
      Math.max(1024, Math.floor((16 << 20) / this.bs)),
    );
    this.free = u32(l.superblock, S.freeBlocks);
    this.freeInodes = u32(l.superblock, S.freeInodes);
    const state = u16(l.superblock, S.state);
    this.unclean = (state & VALID) === 0 || (state & ERRORS) !== 0;
    this.root = this.vnodes.get(
      ROOT_INO,
      () => new Ext2Directory(this, new Inode(ROOT_INO, l.root)),
    ) as Ext2Directory;
  }
  override space(): ReturnType<FileSystem["space"]> {
    const pages = (blocks: number): number =>
      Math.floor((blocks * this.bs) / PAGE);
    const reserved = u32(this.superblock, S.reserved);
    return {
      total: pages(this.g.blocks),
      free: pages(this.free),
      available: pages(Math.max(0, this.free - reserved)),
      files: this.g.inodes,
      filesFree: this.freeInodes,
    };
  }
  override get label(): string {
    return identity(this.superblock).label;
  }

  // ---- inodes

  /** Where an inode is: a block, and where it begins there. */
  private place(ino: number): [number, number] {
    const n = ino - 1;
    const group = Math.floor(n / this.g.inodesPerGroup);
    const at = (n % this.g.inodesPerGroup) * this.g.inodeSize;
    return [
      u32(this.groups, group * GROUP_BYTES + G.inodeTable) +
        Math.floor(at / this.bs),
      at % this.bs,
    ];
  }
  /** The vnode of an inode that's in use. */
  vnode(ino: number): Ext2Vnode {
    return this.vnodes.get(ino, () => this.read(ino)) as Ext2Vnode;
  }
  private read(ino: number): Vnode {
    if (
      ino < 1 ||
      ino > this.g.inodes ||
      (ino < this.g.firstInode && ino !== ROOT_INO)
    )
      throw new FsError("EIO", `there's no inode ${ino}`);
    const [block, at] = this.place(ino);
    const i = new Inode(
      ino,
      this.cache.get(block).slice(at, at + this.g.inodeSize),
    );
    if (i.links === 0) throw new FsError("EIO", `inode ${ino} isn't in use`);
    return this.make(i);
  }
  /** The vnode of an inode. */
  make(i: Inode): Ext2Vnode {
    switch (i.mode & S_IFMT) {
      case S_IFREG:
        return new Ext2File(this, i);
      case S_IFDIR:
        return new Ext2Directory(this, i);
      case S_IFLNK:
        return new Ext2Symlink(this, i);
      case S_IFCHR:
      case S_IFBLK:
      case S_IFIFO:
      case S_IFSOCK:
        return new Ext2Special(this, i);
    }
    throw new FsError("EIO", `inode ${i.ino} is of no known type`);
  }
  /** Blocks of the inodes of those numbers are there. */
  needInodes(inos: number[]): void {
    const blocks = [
      ...new Set(
        inos
          .filter((n) => n >= 1 && n <= this.g.inodes && !this.vnodes.has(n))
          .map((n) => this.place(n)[0]),
      ),
    ].sort((a, b) => a - b);
    all(
      runsOf(blocks).map(
        ([first, count]) =>
          () =>
            this.cache.need(first, count),
      ),
    );
  }
  /** Writes a vnode's inode into its block. */
  private save(v: Ext2Vnode): void {
    const i = v.inode;
    const [block, at] = this.place(i.ino);
    const b = this.cache.get(block);
    v.describe();
    i.saveWords();
    b.set(i.raw, at);
    this.cache.changed(block);
    this.changedInodes.delete(v);
  }
  /** A free inode's number, for something in a directory (its group's, or one with room); the bitmap it's in is there. */
  pickInode(parent: number, directory: boolean): number {
    const g = this.g;
    if (this.freeInodes === 0) fail("ENOSPC");
    const home = Math.floor((parent - 1) / g.inodesPerGroup);
    const order = directory ? this.roomiest() : home;
    for (let k = 0; k < g.groups; k++) {
      const group = (order + k) % g.groups;
      const at = group * GROUP_BYTES;
      if (u16(this.groups, at + G.freeInodes) === 0) continue;
      const bits = this.cache.get(u32(this.groups, at + G.inodeBitmap));
      for (
        let n = group === 0 ? g.firstInode - 1 : 0;
        n < g.inodesPerGroup;
        n++
      ) {
        if (bits[n >> 3] === 0xff) n |= 7;
        else if ((bits[n >> 3] & (1 << (n & 7))) === 0)
          return group * g.inodesPerGroup + n + 1;
      }
    }
    return fail("ENOSPC");
  }
  /** The group for a new directory: of those with more free inodes than most, the one with the most free blocks. */
  private roomiest(): number {
    const g = this.g;
    const average = this.freeInodes / g.groups;
    let best = -1;
    let most = -1;
    for (let k = 0; k < g.groups; k++) {
      const group = (this.nextGroup + k) % g.groups;
      const at = group * GROUP_BYTES;
      if (u16(this.groups, at + G.freeInodes) < average) continue;
      const free = u16(this.groups, at + G.freeBlocks);
      if (free > most) {
        most = free;
        best = group;
      }
    }
    return Math.max(0, best);
  }
  /** An inode is in use, or isn't any more: its bitmap is there. */
  useInode(ino: number, used: boolean, directory: boolean): void {
    const n = ino - 1;
    const group = Math.floor(n / this.g.inodesPerGroup);
    const bit = n % this.g.inodesPerGroup;
    const at = group * GROUP_BYTES;
    const block = u32(this.groups, at + G.inodeBitmap);
    const bits = this.cache.get(block);
    if (used) bits[bit >> 3] |= 1 << (bit & 7);
    else bits[bit >> 3] &= ~(1 << (bit & 7));
    this.cache.changed(block);
    const d = used ? -1 : 1;
    this.freeInodes += d;
    this.count(at + G.freeInodes, d);
    if (directory) this.count(at + G.directories, -d);
    this.superChanged = true;
    if (used && directory) this.nextGroup = (group + 1) % this.g.groups;
  }
  private count(at: number, delta: number): void {
    put16(this.groups, at, Math.max(0, u16(this.groups, at) + delta));
    this.changedGroups.add(Math.floor(at / this.bs));
  }
  inodeBitmap(ino: number): number {
    return u32(
      this.groups,
      Math.floor((ino - 1) / this.g.inodesPerGroup) * GROUP_BYTES +
        G.inodeBitmap,
    );
  }
  inodeBlock(ino: number): number {
    return this.place(ino)[0];
  }

  // ---- blocks

  private groupOf(block: number): number {
    return Math.floor((block - this.g.firstData) / this.g.blocksPerGroup);
  }
  private bitmapOf(group: number): number {
    return u32(this.groups, group * GROUP_BYTES + G.blockBitmap);
  }
  /** Whether a block can be a file's. */
  private valid(block: number): boolean {
    return block > this.g.firstData && block < this.g.blocks;
  }
  /** `count` free blocks, from `goal` on if they're there; their bitmaps are. */
  private pick(count: number, goal: number, root: boolean): number[] {
    const g = this.g;
    if (this.free - count < (root ? 0 : u32(this.superblock, S.reserved))) {
      // (There may be more once what's being freed is.)
      if (this.jobs.size > 0) throw new Wait(Promise.all(this.jobs));
      fail("ENOSPC");
    }
    const out: number[] = [];
    const start = this.valid(goal) ? goal : g.firstData + 1;
    const first = this.groupOf(start);
    // (The first group twice: from the goal on, and at last before it.)
    for (let k = 0; k <= g.groups && out.length < count; k++) {
      const group = (first + k) % g.groups;
      if (u16(this.groups, group * GROUP_BYTES + G.freeBlocks) === 0) continue;
      const bits = this.cache.get(this.bitmapOf(group));
      const base = g.firstData + group * g.blocksPerGroup;
      const end =
        k === g.groups
          ? start - base
          : Math.min(g.blocksPerGroup, g.blocks - base);
      for (
        let n = k === 0 ? start - base : 0;
        n < end && out.length < count;
        n++
      ) {
        if (bits[n >> 3] === 0xff) n |= 7;
        else if ((bits[n >> 3] & (1 << (n & 7))) === 0) out.push(base + n);
      }
    }
    if (out.length < count)
      throw new FsError("EIO", "the count of free blocks is wrong");
    return out;
  }
  private use(blocks: readonly number[], used: boolean): void {
    for (const block of blocks) {
      const group = this.groupOf(block);
      const bitmap = this.bitmapOf(group);
      const bits = this.cache.get(bitmap);
      const n = block - this.g.firstData - group * this.g.blocksPerGroup;
      const mask = 1 << (n & 7);
      if (((bits[n >> 3] & mask) !== 0) === used) continue;
      bits[n >> 3] ^= mask;
      this.cache.changed(bitmap);
      this.count(group * GROUP_BYTES + G.freeBlocks, used ? -1 : 1);
      this.free += used ? -1 : 1;
      // (What was written into it as something else's is nobody's.)
      if (!used) this.cache.forget(block);
    }
    this.superChanged = true;
  }
  /** They can be freed: their bitmaps are there, and none is still being written (which could be over what it's given to next). */
  private needBitmaps(blocks: readonly number[]): void {
    for (const b of blocks) {
      if (!this.valid(b)) throw new FsError("EIO", `there's no block ${b}`);
      const written = this.cache.beingWritten(b);
      if (written !== null) throw new Wait(written);
    }
    all(
      [...new Set(blocks.map((b) => this.groupOf(b)))].map(
        (group) => () => void this.cache.get(this.bitmapOf(group)),
      ),
    );
  }
  /** Where blocks of an inode's group begin. */
  private home(ino: number): number {
    return (
      this.g.firstData +
      Math.floor((ino - 1) / this.g.inodesPerGroup) * this.g.blocksPerGroup
    );
  }

  // ---- where an inode's blocks are

  /** The way to an inode's block n: a word of i_block, and then one of each block on the way. */
  private way(n: number): number[] {
    if (n < DIRECT) return [n];
    n -= DIRECT;
    const p = this.per;
    if (n < p) return [DIRECT, n];
    n -= p;
    if (n < p * p) return [DIRECT + 1, Math.floor(n / p), n % p];
    n -= p * p;
    if (n < p * p * p)
      return [
        DIRECT + 2,
        Math.floor(n / (p * p)),
        Math.floor(n / p) % p,
        n % p,
      ];
    return fail("EFBIG");
  }
  /** An inode's block n (0: it has none). */
  block(i: Inode, n: number): number {
    const [first, ...rest] = this.way(n);
    let b = i.block[first];
    for (const at of rest) {
      if (b === 0) return 0;
      if (!this.valid(b))
        throw new FsError("EIO", `inode ${i.ino} has a block ${b}`);
      b = u32(this.cache.get(b), 4 * at);
    }
    if (b !== 0 && !this.valid(b))
      throw new FsError("EIO", `inode ${i.ino} has a block ${b}`);
    return b;
  }
  /** Finds blocks for those of an inode's that are missing, and `more` besides. */
  plan(
    i: Inode,
    missing: readonly number[],
    more: number,
    root: boolean,
  ): Plan {
    // First what's read, and how many it takes: a block for each, and for each that's on the way and isn't there yet.
    const made = new Set<string>();
    const steps: (() => void)[] = [];
    for (const n of missing) {
      const way = this.way(n);
      steps.push(() => {
        let b = i.block[way[0]];
        for (let k = 1; k < way.length; k++) {
          if (b === 0) made.add(way.slice(0, k).join());
          else if (!this.valid(b))
            throw new FsError("EIO", `inode ${i.ino} has a block ${b}`);
          else b = u32(this.cache.get(b), 4 * way[k]);
        }
      });
    }
    all(steps);
    const count = missing.length + made.size + more;
    if (count === 0) return { blocks: new Map(), spare: [], commit: () => {} };
    let goal = this.home(i.ino);
    if (missing.length > 0 && missing[0] > 0) {
      const before = this.block(i, missing[0] - 1);
      if (before !== 0) goal = before + 1;
    }
    const found = this.pick(count, goal, root);
    const blocks = new Map<number, number>();
    const spare = found.slice(count - more);
    let k = 0;
    const way = new Map<string, number>();
    const all_: { path: number[]; block: number; leaf: boolean }[] = [];
    for (const n of missing) {
      const path = this.way(n);
      for (let d = 1; d < path.length; d++) {
        const key = path.slice(0, d).join();
        if (!made.has(key) || way.has(key)) continue;
        way.set(key, found[k]);
        all_.push({ path: path.slice(0, d), block: found[k++], leaf: false });
      }
      blocks.set(n, found[k]);
      all_.push({ path, block: found[k++], leaf: true });
    }
    return {
      blocks,
      spare,
      commit: () => {
        this.use(found, true);
        for (const { path, block, leaf } of all_) {
          if (!leaf) this.cache.blank(block);
          if (path.length === 1) i.block[path[0]] = block;
          else {
            let b = i.block[path[0]];
            for (let d = 1; d < path.length - 1; d++)
              b = u32(this.cache.get(b), 4 * path[d]);
            put32(this.cache.get(b), 4 * path[path.length - 1], block);
            this.cache.changed(b);
          }
        }
        i.blocks += (missing.length + made.size) * (this.bs / 512);
      },
    };
  }

  // ---- freeing

  /** Frees an inode's blocks from `keep` on, in pieces, and then the inode itself if it's to go. If that can't be done, `again` does it when it's time to try again. */
  work(
    v: Ext2Vnode,
    keep: number,
    inode: boolean,
    again: () => void,
  ): Promise<void> {
    const job = (async () => {
      await null;
      while (await settle(() => this.trim(v.inode, keep))) v.saveAttributes();
      v.saveAttributes();
      if (inode) await settle(() => this.remove(v));
    })();
    job.then(
      () => this.unfreed.delete(v),
      (why: unknown) => {
        const tries = (this.unfreed.get(v)?.tries ?? 0) + 1;
        this.unfreed.set(v, { again, tries, why });
        if (tries === FREE_TRIES) this.failure ??= why;
      },
    );
    this.wait(job);
    return job;
  }
  /** That's being freed, too. */
  wait(job: Promise<void>): void {
    this.jobs.add(job);
    const done = (): void => void this.jobs.delete(job);
    job.then(done, done);
  }
  /** Frees some of an inode's blocks from `keep` on: whether there may be more. */
  private trim(i: Inode, keep: number): boolean {
    const p = this.per;
    let base = DIRECT + p + p * p;
    for (let depth = 3; depth >= 1; depth--) {
      const slot = DIRECT + depth - 1;
      const span = p ** depth;
      if (i.block[slot] !== 0 && base + span > keep) {
        const b = i.block[slot];
        if (this.trimUnder(i, b, depth, base, keep)) return true;
        // (Nothing of it is left.)
        if (base >= keep) {
          this.needBitmaps([b]);
          i.block[slot] = 0;
          this.release(i, [b]);
          return true;
        }
      }
      if (depth > 1) base -= p ** (depth - 1);
    }
    const direct: number[] = [];
    for (let n = keep; n < DIRECT; n++)
      if (i.block[n] !== 0) direct.push(i.block[n]);
    if (direct.length === 0) return false;
    this.needBitmaps(direct);
    for (let n = keep; n < DIRECT; n++) i.block[n] = 0;
    this.release(i, direct);
    return false;
  }
  /** Frees some of what's from `keep` on under a block whose first is `base`: whether there was some. */
  private trimUnder(
    i: Inode,
    block: number,
    depth: number,
    base: number,
    keep: number,
  ): boolean {
    if (!this.valid(block))
      throw new FsError("EIO", `inode ${i.ino} has a block ${block}`);
    const p = this.per;
    const words = this.cache.get(block);
    const span = p ** (depth - 1);
    if (depth === 1) {
      const from = Math.max(0, keep - base);
      const gone: number[] = [];
      for (let n = from; n < p; n++)
        if (u32(words, 4 * n) !== 0) gone.push(u32(words, 4 * n));
      if (gone.length === 0) return false;
      this.needBitmaps(gone);
      words.fill(0, 4 * from);
      this.cache.changed(block);
      this.release(i, gone);
      return true;
    }
    for (let n = p - 1; n >= 0; n--) {
      const lo = base + n * span;
      if (lo + span <= keep) break;
      const b = u32(words, 4 * n);
      if (b === 0) continue;
      if (this.trimUnder(i, b, depth - 1, lo, keep)) return true;
      if (lo < keep) continue;
      this.needBitmaps([b]);
      put32(words, 4 * n, 0);
      this.cache.changed(block);
      this.release(i, [b]);
      return true;
    }
    return false;
  }
  private release(i: Inode, blocks: readonly number[]): void {
    this.use(blocks, false);
    i.blocks = Math.max(0, i.blocks - blocks.length * (this.bs / 512));
  }
  /** An inode nothing names any more goes, its blocks having gone. */
  private remove(v: Ext2Vnode): void {
    const i = v.inode;
    const [block] = this.place(i.ino);
    this.cache.get(block);
    this.cache.get(this.inodeBitmap(i.ino));
    if (i.acl !== 0) {
      // Its attributes may be others', too.
      this.needBitmaps([i.acl]);
      const a = this.cache.get(i.acl);
      const others = u32(a, 4) - 1;
      if (others > 0) {
        put32(a, 4, others);
        this.cache.changed(i.acl);
      } else this.release(i, [i.acl]);
      i.acl = 0;
    }
    i.dtime = now();
    v.nlink = 0;
    this.save(v);
    this.useInode(i.ino, false, v instanceof Directory);
    this.vnodes.delete(i.ino);
  }

  // ---- writing

  override get unsynced(): boolean {
    return (
      super.unsynced ||
      this.changedInodes.size > 0 ||
      this.jobs.size > 0 ||
      [...this.unfreed.values()].some((u) => u.tries < FREE_TRIES) ||
      this.superChanged ||
      this.changedGroups.size > 0 ||
      this.cache.dirty
    );
  }
  protected override async flush(): Promise<void> {
    if (this.unwritable) return;
    for (const u of [...this.unfreed.values()])
      if (u.tries < FREE_TRIES) u.again();
    while (this.jobs.size > 0)
      await Promise.all([...this.jobs].map((j) => j.catch(() => {})));
    if (!this.unsynced) return;
    await this.begin();
    // (What changes meanwhile goes with the rest, so that what's written is as it was at
    // one time.)
    do {
      for (const v of [...this.changedInodes])
        await settle(() =>
          this.changedInodes.has(v) ? this.save(v) : undefined,
        );
      await this.gather();
    } while (
      this.changedInodes.size > 0 ||
      this.superChanged ||
      this.changedGroups.size > 0
    );
    await this.cache.write();
  }
  override async finish(): Promise<void> {
    if (this.unwritable || this.marked === null) return;
    this.marked = null;
    this.mark(false);
    await this.gather();
    await this.cache.write();
  }
  /** The disk says it's in use before anything else on it changes: then whoever finds it so, the power having gone, knows. */
  override begin(): Promise<void> {
    this.marked ??= this.markInUse().catch((e: unknown) => {
      this.marked = null;
      throw e;
    });
    return this.marked;
  }
  private async markInUse(): Promise<void> {
    const at = Math.floor(SUPER_AT / this.bs);
    const block = await settle(() => this.cache.get(at).slice());
    this.mark(true);
    // (Its counts stay as they are on the disk.)
    const old = block.subarray(SUPER_AT % this.bs);
    for (const [from, to] of [
      [S.state, S.state + 2],
      [S.mounts, S.mounts + 2],
      [S.mtime, S.mtime + 4],
    ])
      old.set(this.superblock.subarray(from, to), from);
    await this.cache.writeNow(at, block);
  }
  /** It's in use, or isn't: what it was found as it stays. */
  private mark(inUse: boolean): void {
    const b = this.superblock;
    if (inUse) put16(b, S.mounts, u16(b, S.mounts) + 1);
    const state = u16(b, S.state);
    // (Nor is it clean with what couldn't be freed: a check has to.)
    const valid = !inUse && !this.unclean && this.unfreed.size === 0;
    put16(b, S.state, valid ? state | VALID : state & ~VALID);
    if (inUse) put32(b, S.mtime, Math.floor(now() / 1000));
    this.superChanged = true;
  }
  /** Puts the superblock and the groups' descriptors into the cache. */
  private async gather(): Promise<void> {
    const at = Math.floor(SUPER_AT / this.bs);
    await settle(() => this.cache.get(at));
    for (const k of this.changedGroups)
      this.cache
        .blank(this.g.firstData + 1 + k)
        .set(this.groups.subarray(k * this.bs, (k + 1) * this.bs));
    this.changedGroups.clear();
    if (!this.superChanged) return;
    const b = this.superblock;
    put32(b, S.freeBlocks, this.free);
    put32(b, S.freeInodes, this.freeInodes);
    put32(b, S.wtime, Math.floor(now() / 1000));
    await settle(() => {
      this.cache.get(at).set(b, SUPER_AT % this.bs);
      this.cache.changed(at);
    });
    this.superChanged = false;
  }
  /** Files as long as that are something others have to know of. */
  large(): boolean {
    if (u32(this.superblock, S.roCompat) & RO_LARGE) return true;
    if (this.g.revision < 1) return false;
    put32(
      this.superblock,
      S.roCompat,
      u32(this.superblock, S.roCompat) | RO_LARGE,
    );
    this.superChanged = true;
    return true;
  }
}

/** Numbers in order as stretches: where they begin, and how long they are. */
function runsOf(numbers: readonly number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const n of numbers) {
    const last = out[out.length - 1];
    if (last !== undefined && last[0] + last[1] === n) last[1]++;
    else out.push([n, 1]);
  }
  return out;
}

// ------------------------------------------------------------ what's common to all of them

/** A vnode's attributes are its inode's. */
function take(v: Vnode, i: Inode): void {
  v.nlink = i.links;
  v.atime = i.atime;
  v.mtime = i.mtime;
  v.ctime = i.ctime;
}
function give(v: Vnode, i: Inode): void {
  i.mode = v.mode;
  i.uid = v.uid;
  i.gid = v.gid;
  i.links = v.nlink;
  i.atime = v.atime;
  i.mtime = v.mtime;
  i.ctime = v.ctime;
}

// ------------------------------------------------------------ files

export class Ext2File extends BlockFile {
  /** What's being freed of it (null: nothing). */
  private job: Promise<void> | null = null;

  constructor(
    readonly ext: Ext2Fs,
    readonly inode: Inode,
  ) {
    super(ext, ext.device, inode.mode, inode.uid, inode.gid);
    take(this, inode);
    this.length = inode.size;
  }
  private length: number;
  override get ino(): number {
    return this.inode.ino;
  }
  override get size(): number {
    return this.length;
  }
  override get blocks(): number {
    return this.inode.blocks;
  }
  override get pinned(): boolean {
    return (
      this.ext.changedInodes.has(this) ||
      this.job !== null ||
      this.ext.unfreed.has(this)
    );
  }
  describe(): void {
    give(this, this.inode);
    this.inode.size = this.length;
  }
  override saveAttributes(): void {
    this.ext.changedInodes.add(this);
  }
  protected override get unit(): number {
    return this.ext.bs;
  }
  protected extents(pos: number, length: number): Extent[] {
    const { bs } = this.ext;
    const out: Extent[] = [];
    for (let n = Math.floor(pos / bs); n * bs < pos + length; n++) {
      const b = this.ext.block(this.inode, n);
      const from = Math.max(pos, n * bs);
      const k = Math.min(pos + length, (n + 1) * bs) - from;
      const at = b === 0 ? -1 : b * bs + (from - n * bs);
      const last = out[out.length - 1];
      if (
        last !== undefined &&
        (at < 0 ? last.at < 0 : last.at >= 0 && last.at + last.length === at)
      )
        last.length += k;
      else out.push({ at, length: k });
    }
    return out;
  }
  private checkSize(size: number): void {
    if (size > SIZE_MAX || (size >= 2 ** 31 && !this.ext.large()))
      fail("EFBIG");
  }
  protected allocate(
    first: number,
    count: number,
    size: number,
    root: boolean,
  ): void {
    this.checkSize(size);
    this.freed();
    const { bs } = this.ext;
    const end = Math.ceil(Math.min(size, (first + count) * PAGE) / bs);
    const missing: number[] = [];
    all(
      Array.from(
        { length: Math.max(0, end - (first * PAGE) / bs) },
        (_, k) => () => {
          const n = (first * PAGE) / bs + k;
          if (this.ext.block(this.inode, n) === 0) missing.push(n);
        },
      ),
    );
    if (missing.length === 0) return;
    this.ext.plan(this.inode, missing, 0, root).commit();
    this.saveAttributes();
  }
  protected resize(length: number): void {
    this.checkSize(length);
    if (length > this.length) {
      // (What it grows by must be nowhere.)
      this.freed();
    } else if (length < this.length)
      this.cut(Math.ceil(length / this.ext.bs), false);
    this.length = length;
    this.saveAttributes();
  }
  /** What was past its end is freed, or a Wait. Where it couldn't be, who asks is told, and the next has it tried again. */
  private freed(): void {
    const u = this.ext.unfreed.get(this);
    if (this.job === null && u !== undefined) {
      const { why } = u;
      u.why = null;
      if (why !== null) throw why;
      u.again();
    }
    if (this.job !== null) throw new Wait(this.job);
  }
  /** Its blocks from `keep` on are to be freed. */
  private cut(keep: number, inode: boolean): void {
    const before = this.job;
    const job = (async () => {
      if (before !== null) await before.catch(() => {});
      // (What's still being written to them could be over what they're given to next.)
      if (inode) await this.written();
      await this.ext.work(this, keep, inode, () => this.cut(keep, inode));
    })().finally(() => {
      if (this.job === job) this.job = null;
    });
    job.catch(() => {});
    this.job = job;
    this.ext.wait(job);
  }
  protected override destroy(): void {
    super.destroy();
    this.length = 0;
    this.saveAttributes();
    this.cut(0, true);
  }
}

// ------------------------------------------------------------ links and the rest

/** Frees what has no pages when its last name goes. */
const removed = (v: Ext2Directory | Ext2Symlink | Ext2Special): void => {
  v.saveAttributes();
  void v.ext.work(v, 0, true, () => removed(v)).catch(() => {});
};

export class Ext2Symlink extends Symlink {
  constructor(
    readonly ext: Ext2Fs,
    readonly inode: Inode,
  ) {
    super(ext, inode.mode, inode.uid, inode.gid);
    take(this, inode);
  }
  override get ino(): number {
    return this.inode.ino;
  }
  override get size(): number {
    return this.inode.size;
  }
  override get blocks(): number {
    return this.inode.blocks;
  }
  override get pinned(): boolean {
    return this.ext.changedInodes.has(this);
  }
  /** Whether the target is in the inode itself. */
  private get fast(): boolean {
    return (
      this.inode.blocks - (this.inode.acl !== 0 ? this.ext.bs / 512 : 0) === 0
    );
  }
  get target(): string {
    const n = Math.min(this.inode.size, this.fast ? FAST_LINK : this.ext.bs);
    const b = this.fast
      ? this.inode.words
      : this.ext.cache.get(this.ext.block(this.inode, 0));
    let s = "";
    for (let i = 0; i < n; i++) s += String.fromCharCode(b[i]);
    return s;
  }
  describe(): void {
    give(this, this.inode);
  }
  override saveAttributes(): void {
    this.ext.changedInodes.add(this);
  }
  protected override destroy(): void {
    // (A target isn't block numbers.)
    if (this.fast) this.inode.block.fill(0);
    removed(this);
  }
}

export class Ext2Special extends Special {
  constructor(
    readonly ext: Ext2Fs,
    readonly inode: Inode,
  ) {
    super(ext, inode.mode, inode.uid, inode.gid);
    take(this, inode);
    // (Two ways to say a device's number: an old one of 16 bits, and Linux's, which is ours.)
    if (this.type === S_IFCHR || this.type === S_IFBLK)
      this.rdev =
        inode.block[0] !== 0 ? inode.block[0] & 0xffff : inode.block[1];
  }
  override get ino(): number {
    return this.inode.ino;
  }
  override get pinned(): boolean {
    return this.ext.changedInodes.has(this);
  }
  describe(): void {
    give(this, this.inode);
    if (this.rdev === 0) return;
    const old = this.rdev < 0x10000;
    this.inode.block[0] = old ? this.rdev : 0;
    this.inode.block[1] = old ? 0 : this.rdev;
  }
  override saveAttributes(): void {
    this.ext.changedInodes.add(this);
  }
  protected override destroy(): void {
    this.rdev = 0;
    this.inode.block.fill(0);
    removed(this);
  }
}

// ------------------------------------------------------------ directories

/** An entry: where it is (a block of the disk's, and from where on there), and what it says. */
type Slot = { ino: number; type: number; block: number; at: number };

export class Ext2Directory extends Directory {
  private entries: Map<string, Slot> | null = null;
  constructor(
    readonly ext: Ext2Fs,
    readonly inode: Inode,
  ) {
    super(ext, inode.mode, inode.uid, inode.gid);
    take(this, inode);
  }
  override get ino(): number {
    return this.inode.ino;
  }
  override get size(): number {
    return this.inode.size;
  }
  override get blocks(): number {
    return this.inode.blocks;
  }
  override get pinned(): boolean {
    return this.ext.changedInodes.has(this);
  }
  describe(): void {
    give(this, this.inode);
  }
  override saveAttributes(): void {
    this.ext.changedInodes.add(this);
  }

  // ---- its blocks

  /** The disk's blocks it's in, all of them there. */
  private own(): number[] {
    const { ext } = this;
    const count = Math.ceil(this.inode.size / ext.bs);
    ext.cache.room(count);
    const out: number[] = [];
    all(
      Array.from({ length: count }, (_, n) => () => {
        const b = ext.block(this.inode, n);
        if (b !== 0) out.push(b);
      }),
    );
    all(
      runsOf(out).map(
        ([first, n]) =>
          () =>
            ext.cache.need(first, n),
      ),
    );
    return out;
  }
  /** What entries there are in a block: `f` is given where each begins, how long it is, what it's of, and its name's length; whether it's to go on. */
  private walk(
    block: number,
    b: Uint8Array,
    f: (at: number, length: number, ino: number, name: number) => boolean,
  ): void {
    for (let at = 0; at < b.length;) {
      const length = u16(b, at + E.length);
      const name = this.ext.g.fileType
        ? b[at + E.nameLength]
        : u16(b, at + E.nameLength);
      if (
        length < E.name ||
        length % 4 !== 0 ||
        at + length > b.length ||
        name > length - E.name
      )
        throw new FsError(
          "EIO",
          `directory ${this.ino} has a bad entry in block ${block}`,
        );
      if (!f(at, length, u32(b, at), name)) return;
      at += length;
    }
  }
  /** Its entries, by their names. */
  private all(): Map<string, Slot> {
    if (this.entries !== null) return this.entries;
    const { ext } = this;
    const entries = new Map<string, Slot>();
    for (const block of this.own()) {
      const b = ext.cache.get(block);
      this.walk(block, b, (at, _length, ino, n) => {
        if (ino === 0) return true;
        let name = "";
        for (let i = 0; i < n; i++)
          name += String.fromCharCode(b[at + E.name + i]);
        entries.set(name, {
          ino,
          type: ext.g.fileType ? b[at + E.type] : 0,
          block,
          at,
        });
        return true;
      });
    }
    return (this.entries = entries);
  }
  private *rest(): IterableIterator<[string, Slot]> {
    for (const e of this.all()) if (e[0] !== "." && e[0] !== "..") yield e;
  }

  // ---- what's in it

  find(name: string): Vnode | undefined {
    const e = this.all().get(name);
    return e === undefined ? undefined : this.ext.vnode(e.ino);
  }
  list(): VEntry[] {
    const entries = [...this.rest()];
    this.ext.needInodes(entries.map(([, e]) => e.ino));
    return entries.map(([name, e]) => ({ name, node: this.ext.vnode(e.ino) }));
  }
  override listing(): { name: string; ino: number; type: number }[] {
    const entries = [...this.rest()];
    if (!this.ext.g.fileType) return super.listing();
    return entries.map(([name, e]) => ({
      name,
      ino: e.ino,
      type: MODES[e.type] ?? 0,
    }));
  }
  override known(): VEntry[] {
    const out: VEntry[] = [];
    for (const [name, e] of this.rest()) {
      const node = this.ext.vnodes.peek(e.ino);
      if (node !== undefined) out.push({ name, node });
    }
    return out;
  }
  isEmpty(): boolean {
    for (const _ of this.rest()) return false;
    return true;
  }

  // ---- changing it

  /** Where there's room for an entry of that name: a block, where the entry it comes after begins (-1: it's the first there); null: nowhere. */
  private room(name: string): { block: number; at: number } | null {
    const need = entryLength(name.length);
    for (const block of this.own()) {
      let found = -1;
      this.walk(block, this.ext.cache.get(block), (at, length, ino, n) => {
        if (length - (ino === 0 ? 0 : entryLength(n)) >= need) found = at;
        return found < 0;
      });
      if (found >= 0) return { block, at: found };
    }
    return null;
  }
  /** What it takes to add an entry (and so many blocks for something else): what's read for it is there. */
  private prepare(
    name: string,
    more: number,
    root: boolean,
  ): { add(ino: number, type: number): void; spare: number[] } {
    this.all();
    const { ext, inode } = this;
    const room = this.room(name);
    const n = inode.size / ext.bs;
    const plan = ext.plan(inode, room === null ? [n] : [], more, root);
    const add = (ino: number, type: number): void => {
      let block: number;
      let at = 0;
      let length = ext.bs;
      plan.commit();
      if (room === null) {
        block = plan.blocks.get(n)!;
        ext.cache.blank(block);
        inode.size += ext.bs;
      } else {
        ({ block, at } = room);
        const b = ext.cache.get(block);
        length = u16(b, at + E.length);
        if (u32(b, at) !== 0) {
          // (The one that has the room gives it up.)
          const own = entryLength(
            ext.g.fileType ? b[at + E.nameLength] : u16(b, at + E.nameLength),
          );
          put16(b, at + E.length, own);
          at += own;
          length -= own;
        }
      }
      const b = ext.cache.get(block);
      b.fill(0, at, at + Math.min(length, entryLength(name.length)));
      put32(b, at, ino);
      put16(b, at + E.length, length);
      put16(b, at + E.nameLength, name.length);
      if (ext.g.fileType) b[at + E.type] = type;
      for (let i = 0; i < name.length; i++)
        b[at + E.name + i] = name.charCodeAt(i);
      ext.cache.changed(block);
      this.entries!.set(name, { ino, type, block, at });
      this.touch();
    };
    return { add, spare: plan.spare };
  }
  private touch(): void {
    this.inode.flags &= ~FLAG_INDEX;
    this.mtime = this.ctime = now();
    this.saveAttributes();
  }
  /** Takes an entry out, which is there with the block it's in. */
  private drop(name: string): void {
    const e = this.entries!.get(name)!;
    const b = this.ext.cache.get(e.block);
    let before = -1;
    this.walk(e.block, b, (at) => {
      if (at === e.at) return false;
      before = at;
      return true;
    });
    // (The one before it has its room.)
    if (before >= 0)
      put16(
        b,
        before + E.length,
        u16(b, before + E.length) + u16(b, e.at + E.length),
      );
    put32(b, e.at, 0);
    this.ext.cache.changed(e.block);
    this.entries!.delete(name);
    this.touch();
  }
  /** An entry of it is there, with the block it's in. */
  private at(name: string): Slot {
    const e = this.all().get(name) ?? fail("ENOENT");
    this.ext.cache.get(e.block);
    return e;
  }
  private static check(name: string): void {
    if (name.length > NAME_MAX) fail("ENAMETOOLONG");
  }

  create(name: string, what: New, who: Credentials): Vnode {
    Ext2Directory.check(name);
    const { ext } = this;
    const { type, uid, gid, mode } = what;
    const root = who.uid === 0;
    const directory = type === S_IFDIR;
    const target = what.target ?? "";
    if (TYPES[type >> 12] === 0) fail("EPERM");
    if (directory && this.nlink >= LINK_MAX) fail("EMLINK");
    if (type === S_IFLNK && target.length >= ext.bs) fail("ENAMETOOLONG");
    // All that's read.
    const block = directory || (type === S_IFLNK && target.length >= FAST_LINK);
    const { add, spare } = this.prepare(name, block ? 1 : 0, root);
    const ino = ext.pickInode(this.ino, directory);
    all([
      () => ext.cache.get(ext.inodeBlock(ino)),
      () => ext.cache.get(ext.inodeBitmap(ino)),
    ]);
    const t = now();
    const i = Inode.make(
      ino,
      ext.g.inodeSize,
      Math.floor(Math.random() * 4294967296),
      t,
    );
    i.mode = type | mode;
    i.uid = uid;
    i.gid = gid;
    i.links = directory ? 2 : 1;
    i.atime = i.mtime = i.ctime = t;
    // And all that's changed.
    add(ino, TYPES[type >> 12]);
    ext.useInode(ino, true, directory);
    if (block) {
      i.block[0] = spare[0];
      i.blocks = ext.bs / 512;
    }
    if (directory) {
      const b = ext.cache.blank(spare[0]);
      const put = (
        at: number,
        n: number,
        dots: number,
        length: number,
      ): void => {
        put32(b, at, n);
        put16(b, at + E.length, length);
        put16(b, at + E.nameLength, dots);
        if (ext.g.fileType) b[at + E.type] = TYPES[S_IFDIR >> 12];
        b.fill(0x2e, at + E.name, at + E.name + dots);
      };
      put(0, ino, 1, entryLength(1));
      put(entryLength(1), this.ino, 2, ext.bs - entryLength(1));
      i.size = ext.bs;
      this.nlink++;
    } else if (type === S_IFLNK) {
      const b = block ? ext.cache.blank(spare[0]) : i.words;
      for (let k = 0; k < target.length; k++) b[k] = target.charCodeAt(k);
      if (!block)
        for (let k = 0; k < i.block.length; k++) i.block[k] = u32(b, 4 * k);
      i.size = target.length;
    }
    const node = ext.vnodes.get(ino, () => ext.make(i)) as Ext2Vnode;
    if (what.rdev !== undefined) node.rdev = what.rdev;
    node.saveAttributes();
    return node;
  }
  link(name: string, node: Vnode, who: Credentials): void {
    Ext2Directory.check(name);
    if (node.nlink >= LINK_MAX) fail("EMLINK");
    this.prepare(name, 0, who.uid === 0).add(node.ino, TYPES[node.type >> 12]);
    node.nlink++;
    node.ctime = now();
    node.saveAttributes();
  }
  unlink(name: string, node: Vnode): void {
    this.at(name);
    this.drop(name);
    node.ctime = now();
    if (node instanceof Directory) {
      node.nlink = 0;
      this.nlink--;
    } else node.nlink--;
    node.saveAttributes();
  }
  move(
    name: string,
    node: Vnode,
    to: Directory,
    toName: string,
    old: Vnode | undefined,
  ): void {
    Ext2Directory.check(toName);
    const there = to as Ext2Directory;
    const { ext } = this;
    const directory = node instanceof Ext2Directory;
    if (
      directory &&
      old === undefined &&
      there !== this &&
      there.nlink >= LINK_MAX
    )
      fail("EMLINK");
    // All that's read: both entries, or where the new one goes; a directory's own, of its parent.
    const add = old === undefined ? there.prepare(toName, 0, true).add : null;
    const e = old === undefined ? null : there.at(toName);
    this.at(name);
    const up = directory && there !== this ? node.at("..") : null;
    // The new one first, then the old one goes.
    if (add !== null) add(node.ino, TYPES[node.type >> 12]);
    else {
      const b = ext.cache.get(e!.block);
      put32(b, e!.at, node.ino);
      if (ext.g.fileType) b[e!.at + E.type] = TYPES[node.type >> 12];
      ext.cache.changed(e!.block);
      there.entries!.set(toName, {
        ...e!,
        ino: node.ino,
        type: TYPES[node.type >> 12],
      });
      there.touch();
    }
    this.drop(name);
    if (old !== undefined) {
      old.ctime = now();
      if (old instanceof Directory) {
        old.nlink = 0;
        there.nlink--;
      } else old.nlink--;
      old.saveAttributes();
    }
    if (up !== null) {
      const b = ext.cache.get(up.block);
      put32(b, up.at, there.ino);
      ext.cache.changed(up.block);
      (node as Ext2Directory).entries!.set("..", { ...up, ino: there.ino });
      this.nlink--;
      there.nlink++;
    }
    node.ctime = now();
  }
  protected override destroy(): void {
    this.entries = new Map();
    removed(this);
  }
}

registerDriver({
  name: "ext2",
  mount,
  identify: (head, bytes) => {
    const b = head.subarray(SUPER_AT, SUPER_AT + SUPER_BYTES);
    return b.length < SUPER_BYTES || typeof parseSuper(b, bytes) === "string"
      ? null
      : identity(b);
  },
});
