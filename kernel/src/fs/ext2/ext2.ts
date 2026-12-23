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
// - A file that's cut short or deleted is so at once; its blocks are let go of after
//   that, piece by piece (`work`), as that may mean reading a great deal. Whoever needs
//   to know of them, or the room, waits for it.
//
// The power may go at any time, and there's no journal. So flush() writes in rounds, and
// each round in steps, a step being on the disk for good before the next is written:
//
// - what's written into files, bitmaps, and blocks that nothing on the disk leads to yet;
// - inodes, and blocks that say where others are;
// - directories' entries.
//
// What a round leads to is there before what leads to it, then. What takes something
// away waits for a round (Staged): a name that was moved goes once the new one is there;
// an inode has one link less, and goes, once the name is gone; and its blocks and number
// are free, and can be somebody else's, once nothing leads to them. After a power cut
// there may be room that nobody has, or a link too many, but no name of what isn't there,
// and nobody's bytes in another's file.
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
  hasSuper,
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

/** What's to be let go of: an inode's blocks from `keep` on, and then the inode itself, if it's to go. */
type Owed = {
  keep: number;
  inode: boolean;
  /** That being done (null: it isn't, as it failed). */
  job: Promise<void> | null;
  error: unknown;
  /** Somebody waits for it who had it tried again. */
  asked: boolean;
};

/** What a round of flush() is to be on the disk for, and what the disk has to be given in which order. */
type Staged = {
  /** Vnodes of which a name was taken away: they have a link less then. */
  taken: Ext2Vnode[];
  /** Entries whose vnodes have names in other blocks: they can go then. */
  moved: { dir: Ext2Directory; slot: Slot; node: Vnode }[];
  /** Something that was there has another name: entries that go wait for that one, like `moved`. */
  linked: boolean;
  /** What nothing leads to then: it's free. */
  blocks: number[];
  inodes: { ino: number; directory: boolean }[];
  /** Blocks that nothing on the disk leads to before; and those with entries that changed. */
  fresh: Set<number>;
  entries: Set<number>;
};
const nothing = (): Staged => ({
  taken: [],
  moved: [],
  linked: false,
  blocks: [],
  inodes: [],
  fresh: new Set(),
  entries: new Set(),
});
/** Rounds it takes, at the most, until there's nothing left of what was there at first: a name moved, the old one gone, its links and blocks, and bitmaps. */
const ROUNDS = 4;
/** Vnodes that were only read, whose times are written along with something else, or once there are so many. */
const READ_MAX = 1024;
/** Blocks freed in one go. */
const FREE_STEP = 1 << 15;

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
  /** Those that were only read. */
  private readonly read = new Set<Ext2Vnode>();
  /** What waits for the next round, and what the round that's under way is for. */
  staged = nothing();
  private writing: Staged | null = null;
  /** Names the disk still has of vnodes, or may have, besides their links. */
  private readonly late = new Map<Ext2Vnode, number>();
  /** Vnodes that go once it hasn't. */
  private readonly dying = new Set<Ext2Vnode>();
  private readonly owed = new Map<Ext2Vnode, Owed>();
  /** Numbers of inodes that aren't in use, but have names. */
  readonly lost = new Set<number>();
  /** Files are given no blocks until this settles. */
  private closed: Promise<void> | null = null;
  /** The last flush failed. */
  private stuck = false;
  private free: number;
  private freeInodes: number;
  /** Where to look for a directory's group next. */
  private nextGroup = 0;
  /** Set once it's marked as in use (as it's written to): when the disk says so. */
  private marked: Promise<void> | null = null;
  override readonly unclean: boolean;
  /** The longest a file can be. */
  readonly most: number;
  /** Blocks of the superblock and the descriptors, and the groups that begin with a copy of those. */
  private readonly heads: number;
  private readonly headed: readonly boolean[];
  /** Blocks of a group's inodes. */
  private readonly tableBlocks: number;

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
    this.most = Math.min(
      SIZE_MAX,
      (DIRECT + this.per + this.per ** 2 + this.per ** 3) * this.bs,
    );
    this.heads = 1 + Math.ceil((g.groups * GROUP_BYTES) / this.bs);
    this.headed = Array.from(
      { length: g.groups },
      (_, k) => !g.sparse || hasSuper(k),
    );
    this.tableBlocks = Math.ceil((g.inodesPerGroup * g.inodeSize) / this.bs);
    // (The superblock's counts may be old: Linux doesn't go by them, either.)
    this.free = this.freeInodes = 0;
    for (let at = 0; at < g.groups * GROUP_BYTES; at += GROUP_BYTES) {
      this.free += u16(l.groups, at + G.freeBlocks);
      this.freeInodes += u16(l.groups, at + G.freeInodes);
    }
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
    // (With what's about to be free.)
    let free = this.free;
    let files = this.freeInodes;
    for (const s of [this.staged, this.writing]) {
      free += s?.blocks.length ?? 0;
      files += s?.inodes.length ?? 0;
    }
    for (const v of new Set([...this.dying, ...this.owed.keys()])) {
      if (v.nlink > 0) continue;
      free += Math.floor((v.inode.blocks * 512) / this.bs);
      files++;
    }
    free = Math.min(free, this.g.blocks);
    return {
      total: pages(this.g.blocks),
      free: pages(free),
      available: pages(Math.max(0, free - reserved)),
      files: this.g.inodes,
      filesFree: files,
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
  /** The vnode of an inode that a name leads to. */
  vnode(ino: number): Vnode {
    return this.vnodes.get(ino, () => this.load(ino));
  }
  private load(ino: number): Vnode {
    if (
      ino >= 1 &&
      ino <= this.g.inodes &&
      (ino >= this.g.firstInode || ino === ROOT_INO)
    ) {
      const [block, at] = this.place(ino);
      const i = new Inode(
        ino,
        this.cache.get(block).slice(at, at + this.g.inodeSize),
      );
      if (i.links > 0 && TYPES[(i.mode & S_IFMT) >> 12] !== 0)
        return this.make(i);
    }
    this.damaged();
    this.lost.add(ino);
    return new Ext2Lost(this, ino);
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
    this.cache.room(blocks.length);
    all(
      runsOf(blocks).map(
        ([first, count]) =>
          () =>
            this.cache.need(first, count),
      ),
    );
  }
  /** Whether a vnode has to stay in memory. */
  needs(v: Ext2Vnode): boolean {
    return (
      this.changedInodes.has(v) ||
      this.read.has(v) ||
      this.late.has(v) ||
      this.owed.has(v)
    );
  }
  /** A vnode was read, which only its atime tells of. */
  wasRead(v: Ext2Vnode): void {
    if (this.unwritable || this.changedInodes.has(v)) return;
    this.read.add(v);
    if (this.read.size > READ_MAX) this.noteRead();
  }
  private noteRead(): void {
    for (const v of this.read) this.changedInodes.add(v);
    this.read.clear();
  }
  /** Writes a vnode's inode into its block (unless it's gone). */
  private save(v: Ext2Vnode): void {
    const i = v.inode;
    if (this.vnodes.peek(i.ino) === v) {
      const [block, at] = this.place(i.ino);
      const b = this.cache.get(block);
      v.describe();
      i.links = v.nlink + (this.late.get(v) ?? 0);
      i.saveWords();
      b.set(i.raw, at);
      this.cache.changed(block);
    }
    this.changedInodes.delete(v);
  }
  /** A free inode's number, for something in a directory (its group's, or one with room); the bitmap it's in is there. */
  pickInode(parent: number, directory: boolean): number {
    const g = this.g;
    if (this.freeInodes === 0) this.full();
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
        else if (
          (bits[n >> 3] & (1 << (n & 7))) === 0 &&
          !this.lost.has(group * g.inodesPerGroup + n + 1)
        )
          return group * g.inodesPerGroup + n + 1;
      }
    }
    return this.full();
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
    const mask = 1 << (bit & 7);
    if (((bits[bit >> 3] & mask) !== 0) === used) return;
    bits[bit >> 3] ^= mask;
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
  /** Whether a block can be a file's: it's there, and none of the filesystem's own. */
  private valid(block: number): boolean {
    const { firstData, blocks, blocksPerGroup } = this.g;
    if (block <= firstData || block >= blocks) return false;
    const group = this.groupOf(block);
    if (
      this.headed[group] &&
      block - firstData - group * blocksPerGroup < this.heads
    )
      return false;
    const table = u32(this.groups, group * GROUP_BYTES + G.inodeTable);
    return (
      !this.isBitmap(block, group) &&
      (block < table || block >= table + this.tableBlocks)
    );
  }
  private isBitmap(block: number, group: number): boolean {
    const at = group * GROUP_BYTES;
    return (
      block === u32(this.groups, at + G.blockBitmap) ||
      block === u32(this.groups, at + G.inodeBitmap)
    );
  }
  /** Something of it is wrong: it's to be checked, however it's unmounted. */
  private damaged(): void {
    const b = this.superblock;
    if (this.unwritable || u16(b, S.state) & ERRORS) return;
    put16(b, S.state, u16(b, S.state) | ERRORS);
    this.superChanged = true;
  }
  /** There's no room, but there may be once what's to be free is, which a flush does. */
  private full(): never {
    const { staged } = this;
    if (
      !this.stuck &&
      !this.over &&
      (this.writing !== null ||
        this.owed.size > 0 ||
        this.dying.size > 0 ||
        staged.blocks.length > 0 ||
        staged.inodes.length > 0)
    )
      throw new Wait(this.sync(true));
    return fail("ENOSPC");
  }
  /** A block that's something's from now on, which is zeros so far. */
  blank(block: number): Uint8Array {
    this.staged.fresh.add(block);
    return this.cache.blank(block);
  }
  /** `count` free blocks, from `goal` on if they're there; their bitmaps are. */
  private pick(count: number, goal: number, root: boolean): number[] {
    const g = this.g;
    if (this.free - count < (root ? 0 : u32(this.superblock, S.reserved)))
      this.full();
    const out: number[] = [];
    const start =
      goal > g.firstData && goal < g.blocks ? goal : g.firstData + 1;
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
        else if ((bits[n >> 3] & (1 << (n & 7))) === 0 && this.valid(base + n))
          out.push(base + n);
      }
    }
    // (Or the groups' counts are wrong.)
    if (out.length < count) this.full();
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
    }
    this.superChanged = true;
  }
  /** Their bitmaps are there (of those that can be somebody's). */
  private needBitmaps(blocks: readonly number[]): void {
    const groups = new Set<number>();
    for (const b of blocks) if (this.valid(b)) groups.add(this.groupOf(b));
    all(
      [...groups].map(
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
  /** Files may be given blocks now. */
  mayGive(): void {
    if (this.closed !== null) throw new Wait(this.closed);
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
          if (!leaf) this.blank(block);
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

  /** A vnode has a name less, which the disk has until it's `taken`. */
  lose(v: Vnode): void {
    if (v instanceof Ext2Lost) return;
    const x = v as Ext2Vnode;
    this.late.set(x, (this.late.get(x) ?? 0) + 1);
  }
  /** Its entry isn't in its block any more. */
  taken(v: Vnode): void {
    if (!(v instanceof Ext2Lost)) this.staged.taken.push(v as Ext2Vnode);
  }
  /** It has no names, and nobody keeps it: it goes, as soon as the disk has no name of it either. */
  die(v: Ext2Vnode): void {
    if (this.vnodes.peek(v.ino) !== v) return;
    if (this.late.has(v)) this.dying.add(v);
    else this.owe(v, 0, true);
  }
  /** An inode's blocks from `keep` on are to go, and then it itself, if `inode`. */
  owe(v: Ext2Vnode, keep: number, inode: boolean): void {
    let o = this.owed.get(v);
    if (o === undefined) {
      o = { keep, inode, job: null, error: null, asked: false };
      this.owed.set(v, o);
    } else {
      o.keep = Math.min(o.keep, keep);
      o.inode ||= inode;
    }
    if (o.job === null) this.work(v, o);
  }
  /** Those have gone, so that it can be given others: it's tried again where that failed. */
  settled(v: Ext2Vnode): void {
    const o = this.owed.get(v);
    if (o === undefined) return;
    if (o.job === null) {
      const { asked, error } = o;
      o.asked = !asked;
      if (asked) throw error;
      this.work(v, o);
    }
    throw new Wait(o.job!);
  }
  /** Does what's owed, in pieces. */
  private work(v: Ext2Vnode, o: Owed): void {
    o.error = null;
    o.job = (async () => {
      await null;
      // (What's being written of it is, where it was.)
      if (v instanceof Ext2File) await v.written();
      let done = false;
      for (let tries = 0; !done && tries < 2;)
        try {
          done = await settle(() => this.piece(v, o));
        } catch (e) {
          o.error = e;
          tries++;
        }
      if (done) o.error = null;
      o.job = null;
    })();
  }
  /** Does some of it: whether that was all. */
  private piece(v: Ext2Vnode, o: Owed): boolean {
    const more = !v.bare && this.trim(v.inode, o.keep);
    v.saveAttributes();
    if (more) return false;
    if (o.inode) this.remove(v);
    this.owed.delete(v);
    return true;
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
        if (!this.valid(b)) {
          this.damaged();
          i.block[slot] = 0;
          return true;
        }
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
      if (!this.valid(b)) this.damaged();
      else if (this.trimUnder(i, b, depth - 1, lo, keep)) return true;
      // (A block that can't be one has nothing under it.)
      else if (lo < keep) continue;
      else this.needBitmaps([b]);
      put32(words, 4 * n, 0);
      this.cache.changed(block);
      this.release(i, [b]);
      return true;
    }
    return false;
  }
  /** Blocks aren't an inode's any more (their bitmaps are there): they're free once the disk has that. */
  private release(i: Inode, blocks: readonly number[]): void {
    i.blocks = Math.max(0, i.blocks - blocks.length * (this.bs / 512));
    for (const b of blocks) {
      // (One that can't be, or is free already, is left as it is.)
      if (!this.valid(b) || !this.isUsed(b)) {
        this.damaged();
        continue;
      }
      // (What was written into it as something else's is nobody's.)
      this.cache.forget(b);
      this.staged.fresh.delete(b);
      this.staged.entries.delete(b);
      this.staged.blocks.push(b);
    }
  }
  private isUsed(block: number): boolean {
    const group = this.groupOf(block);
    const n = block - this.g.firstData - group * this.g.blocksPerGroup;
    const bits = this.cache.get(this.bitmapOf(group));
    return (bits[n >> 3] & (1 << (n & 7))) !== 0;
  }
  /** An inode nothing names any more goes, its blocks having gone. */
  private remove(v: Ext2Vnode): void {
    const i = v.inode;
    const [block, at] = this.place(i.ino);
    const b = this.cache.get(block);
    if (i.acl !== 0 && this.valid(i.acl)) {
      // Its attributes may be others', too.
      this.needBitmaps([i.acl]);
      const a = this.cache.get(i.acl);
      const others = u32(a, 4) - 1;
      if (others > 0) {
        put32(a, 4, others);
        this.cache.changed(i.acl);
      } else this.release(i, [i.acl]);
    }
    i.acl = 0;
    i.links = 0;
    i.dtime = now();
    i.size = 0;
    i.blocks = 0;
    i.block.fill(0);
    i.saveWords();
    b.set(i.raw, at);
    this.cache.changed(block);
    this.changedInodes.delete(v);
    this.read.delete(v);
    this.vnodes.delete(i.ino);
    this.staged.inodes.push({ ino: i.ino, directory: v instanceof Directory });
  }

  // ---- writing

  override get unsynced(): boolean {
    return super.unsynced || this.owed.size > 0 || this.unwritten;
  }
  /** There's something for a round to write, or that waits for one. */
  private get unwritten(): boolean {
    const { staged } = this;
    return (
      this.changedInodes.size > 0 ||
      this.superChanged ||
      this.changedGroups.size > 0 ||
      this.cache.dirty ||
      this.writing !== null ||
      staged.taken.length > 0 ||
      staged.moved.length > 0 ||
      staged.blocks.length > 0 ||
      staged.inodes.length > 0
    );
  }
  protected override async flush(): Promise<void> {
    if (this.unwritable) return;
    this.noteRead();
    for (const [v, o] of this.owed) if (o.job === null) this.work(v, o);
    // (Files' pages that can't be written are tried again by the next, but whoever syncs hears of it.)
    let fault: unknown = null;
    try {
      for (let n = 0; n < ROUNDS; n++) {
        await this.worked();
        if (!this.unwritten) break;
        await this.round((e) => void (fault ??= e));
      }
      await this.worked();
      for (const o of this.owed.values()) if (o.error !== null) throw o.error;
      this.stuck = false;
    } catch (e) {
      this.stuck = true;
      throw e;
    }
    if (fault !== null) throw fault;
  }
  private async worked(): Promise<void> {
    await Promise.all([...this.owed.values()].map((o) => o.job));
  }
  /** Writes what's changed, as it is at one time, step by step; and then does what waited for that. What can't be written doesn't keep the rest from it, but what waits. */
  private async round(lost: (e: unknown) => void): Promise<void> {
    await this.begin();
    let failure: unknown = null;
    const failed = (e: unknown): void => void (failure ??= e);
    // Files' blocks have what was written into them before an inode leads there: so
    // nobody gets any from here on until what's to be written is copied.
    let open = (): void => {};
    this.closed = new Promise<void>((resolve) => (open = resolve));
    let written: Promise<void>;
    const unsaved = new Set<Ext2Vnode>();
    try {
      await Promise.all(
        [...this.changedFiles].map((f) => f.writeBack().catch(lost)),
      );
      ({ written } = await settle(() => this.copy(unsaved, failed)));
      written.catch(() => {});
    } finally {
      this.closed = null;
      open();
    }
    const staged = this.writing!;
    await written.catch(failed);
    if (failure !== null) {
      this.putBack(staged, true);
      throw failure;
    }
    // What waited for that. (What fails waits on, for the next.)
    for (const v of staged.taken) {
      const n = this.late.get(v)! - 1;
      if (n > 0) this.late.set(v, n);
      else this.late.delete(v);
      v.saveAttributes();
      if (n === 0 && this.dying.delete(v)) this.owe(v, 0, true);
    }
    staged.taken = [];
    try {
      for (let m = staged.moved[0]; m !== undefined; m = staged.moved[0]) {
        await settle(() => m.dir.erase(m.slot, true));
        this.taken(m.node);
        staged.moved.shift();
      }
      const { blocks } = staged;
      for (let n = 0; n < blocks.length; n += FREE_STEP) {
        const some = blocks.slice(n, n + FREE_STEP);
        staged.blocks = blocks.slice(n);
        await settle(() => {
          this.needBitmaps(some);
          this.use(some, false);
        });
      }
      staged.blocks = [];
      await settle(() => {
        all(
          staged.inodes.map(
            ({ ino }) =>
              () =>
                void this.cache.get(this.inodeBitmap(ino)),
          ),
        );
        for (const { ino, directory } of staged.inodes)
          this.useInode(ino, false, directory);
      });
      staged.inodes = [];
    } finally {
      this.putBack(staged, false);
    }
  }
  /** Puts all that's changed where it goes in the cache, and gives that to the disk: what it settles with is what's there then. */
  private copy(
    unsaved: Set<Ext2Vnode>,
    failed: (e: unknown) => void,
  ): { written: Promise<void> } {
    // (An inode that can't be written doesn't keep the others from it.)
    all(
      [...this.changedInodes].map((v) => () => {
        if (unsaved.has(v)) return;
        try {
          this.save(v);
        } catch (e) {
          if (e instanceof Wait) throw e;
          unsaved.add(v);
          failed(e);
        }
      }),
    );
    this.gather();
    const { fresh, entries } = (this.writing = this.staged);
    this.staged = nothing();
    const written = this.cache.write((block) =>
      block < this.g.firstData + this.heads ||
      this.isBitmap(block, this.groupOf(block)) ||
      fresh.has(block)
        ? 0
        : entries.has(block)
          ? 2
          : 1,
    );
    return { written };
  }
  /** A round is over: what's left of what it was for waits for the next, which is to write it all again if this one `failed`. */
  private putBack(s: Staged, failed: boolean): void {
    const t = this.staged;
    if (failed)
      for (const which of ["fresh", "entries"] as const)
        for (const b of s[which]) if (this.cache.isChanged(b)) t[which].add(b);
    this.staged = {
      taken: s.taken.concat(t.taken),
      moved: s.moved.concat(t.moved),
      linked: t.linked || (failed && s.linked) || s.moved.length > 0,
      blocks: s.blocks.concat(t.blocks),
      inodes: s.inodes.concat(t.inodes),
      fresh: t.fresh,
      entries: t.entries,
    };
    this.writing = null;
  }
  override async finish(): Promise<void> {
    if (this.unwritable) return;
    // (What has no names, but is open, goes now or never.)
    for (const v of this.vnodes.all()) if (v.nlink <= 0) v.letGo();
    while (this.unsynced) await this.sync();
    if (this.marked === null) return;
    this.marked = null;
    this.mark(false);
    await settle(() => this.gather());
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
    put16(b, S.state, inUse || this.unclean ? state & ~VALID : state | VALID);
    if (inUse) put32(b, S.mtime, Math.floor(now() / 1000));
    this.superChanged = true;
  }
  /** Puts the superblock and the groups' descriptors into the cache. */
  private gather(): void {
    const at = Math.floor(SUPER_AT / this.bs);
    const own = this.cache.get(at);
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
    own.set(b, SUPER_AT % this.bs);
    this.cache.changed(at);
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
  /** It's gone: what there was of it is in its inode, for as long as the disk has its name. */
  private over = false;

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
  /** (It has blocks, and they're where i_block says.) */
  readonly bare = false;
  override get pinned(): boolean {
    return this.ext.needs(this);
  }
  describe(): void {
    give(this, this.inode);
    if (!this.over) this.inode.size = this.length;
  }
  override wasRead(): void {
    super.wasRead();
    this.ext.wasRead(this);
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
    if (size > this.ext.most || (size >= 2 ** 31 && !this.ext.large()))
      fail("EFBIG");
  }
  protected allocate(
    first: number,
    count: number,
    size: number,
    root: boolean,
  ): void {
    this.checkSize(size);
    this.ext.settled(this);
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
    this.ext.mayGive();
    this.ext.plan(this.inode, missing, 0, root).commit();
    this.saveAttributes();
  }
  protected resize(length: number): void {
    this.checkSize(length);
    // (What it grows by must be nowhere.)
    if (length > this.length) this.ext.settled(this);
    else if (length < this.length)
      this.ext.owe(this, Math.ceil(length / this.ext.bs), false);
    this.length = length;
    this.saveAttributes();
  }
  override written(): Promise<void> {
    return super.written();
  }
  protected override destroy(): void {
    super.destroy();
    if (!this.over) this.inode.size = this.length;
    this.over = true;
    this.length = 0;
    this.ext.die(this);
  }
}

// ------------------------------------------------------------ links and the rest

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
    return this.ext.needs(this);
  }
  /** Whether the target is in the inode itself (and isn't block numbers). */
  get bare(): boolean {
    return (
      this.inode.blocks - (this.inode.acl !== 0 ? this.ext.bs / 512 : 0) === 0
    );
  }
  get target(): string {
    const n = Math.min(this.inode.size, this.bare ? FAST_LINK : this.ext.bs);
    const b = this.bare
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
    this.ext.die(this);
  }
}

export class Ext2Special extends Special {
  /** (Its inode says no blocks.) */
  readonly bare = true;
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
    return this.ext.needs(this);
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
    this.ext.die(this);
  }
}

/** What a name leads to whose inode isn't in use, or is nonsense: it can be seen, and taken away, and that's all. */
class Ext2Lost extends Special {
  constructor(
    private readonly ext: Ext2Fs,
    private readonly number: number,
  ) {
    super(ext, S_IFREG, 0, 0);
  }
  override get ino(): number {
    return this.number;
  }
  protected override destroy(): void {
    this.ext.lost.delete(this.number);
    this.ext.vnodes.delete(this.number);
  }
}

// ------------------------------------------------------------ directories

/** An entry: where it is (a block of the disk's, and from where on there), and what it says. */
type Slot = { ino: number; type: number; block: number; at: number };

export class Ext2Directory extends Directory {
  readonly bare = false;
  /** (It has no entry of those that are to be erased, though their blocks do.) */
  private entries: Map<string, Slot> | null = null;
  private leaving = 0;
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
    return this.leaving > 0 || this.ext.needs(this);
  }
  describe(): void {
    give(this, this.inode);
  }
  override saveAttributes(): void {
    this.ext.changedInodes.add(this);
  }
  override wasRead(): void {
    super.wasRead();
    this.ext.wasRead(this);
  }

  // ---- its blocks

  /** The disk's blocks it's in, all of them there. */
  private own(): number[] {
    const { ext } = this;
    const count = Math.ceil(this.inode.size / ext.bs);
    // (With those that say where they are.)
    ext.cache.room(count + Math.ceil(count / ext.per) + 2);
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
        ext.blank(block);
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
      this.changedAt(block);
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
  /** Entries in a block of it changed. */
  private changedAt(block: number): void {
    this.ext.cache.changed(block);
    this.ext.staged.entries.add(block);
  }
  /** Takes a name of `node`'s away, which is there with the block it's in: on the disk, not before what has another name has it there. */
  private drop(name: string, node: Vnode): void {
    const { ext } = this;
    const slot = this.entries!.get(name)!;
    this.entries!.delete(name);
    ext.lose(node);
    if (ext.staged.linked) {
      this.leaving++;
      ext.staged.moved.push({ dir: this, slot, node });
    } else {
      this.erase(slot, false);
      ext.taken(node);
    }
    this.touch();
  }
  /** Takes an entry out of its block (`late`, as was put off by drop()). */
  erase(e: Slot, late: boolean): void {
    // (One that's gone has none, and its blocks may be others' already.)
    if (late && this.nlink === 0) return;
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
    this.changedAt(e.block);
    if (late) this.leaving--;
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
      const b = ext.blank(spare[0]);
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
      const b = block ? ext.blank(spare[0]) : i.words;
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
    if (node instanceof Ext2Lost)
      throw new FsError("EIO", `inode ${node.ino} isn't in use`);
    this.prepare(name, 0, who.uid === 0).add(node.ino, TYPES[node.type >> 12]);
    this.ext.staged.linked = true;
    node.nlink++;
    node.ctime = now();
    node.saveAttributes();
  }
  unlink(name: string, node: Vnode): void {
    this.at(name);
    this.drop(name, node);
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
      there.changedAt(e!.block);
      there.entries!.set(toName, {
        ...e!,
        ino: node.ino,
        type: TYPES[node.type >> 12],
      });
      there.touch();
    }
    // (In the same block, both are done at once.)
    const slot = this.entries!.get(name)!;
    if (slot.block === there.entries!.get(toName)!.block) {
      this.erase(slot, false);
      this.entries!.delete(name);
      this.touch();
    } else {
      ext.staged.linked = true;
      this.drop(name, node);
    }
    if (old !== undefined) {
      ext.lose(old);
      ext.taken(old);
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
      (node as Ext2Directory).changedAt(up.block);
      (node as Ext2Directory).entries!.set("..", { ...up, ino: there.ino });
      this.nlink--;
      there.nlink++;
    }
    node.ctime = now();
  }
  protected override destroy(): void {
    this.entries = new Map();
    this.ext.die(this);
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
