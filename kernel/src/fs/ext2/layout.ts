// ext2 as it is on a disk: the superblock, block groups, inodes and directories' entries,
// after Dave Poirier's "The Second Extended File System: Internal Layout", and what
// e2fsprogs and Linux do besides: inodes of more than 128 bytes, with times finer than a
// second (Linux's "ext4 Data Structures and Algorithms").

export const SUPER_AT = 1024;
export const SUPER_BYTES = 1024;
const MAGIC = 0xef53;
export const GROUP_BYTES = 32;
export const ROOT_INO = 2;
/** The bytes of an inode that every one has. */
const GOOD_OLD = 128;

/** s_state. */
export const VALID = 1;
export const ERRORS = 2;
/** s_feature_*: what's known. */
const COMPAT_JOURNAL = 4;
const INCOMPAT_FILETYPE = 2;
const INCOMPAT_RECOVER = 4;
const RO_SPARSE = 1;
export const RO_LARGE = 2;
const RO_BTREE = 4;
/** i_flags. */
export const FLAG_IMMUTABLE = 0x10;
export const FLAG_APPEND = 0x20;
export const FLAG_INDEX = 0x1000;

/** Names one file can have. */
export const LINK_MAX = 32000;
export const NAME_MAX = 255;

export const u16 = (b: Uint8Array, at: number): number =>
  b[at] | (b[at + 1] << 8);
export const u32 = (b: Uint8Array, at: number): number =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
export function put16(b: Uint8Array, at: number, v: number): void {
  b[at] = v;
  b[at + 1] = v >>> 8;
}
export function put32(b: Uint8Array, at: number, v: number): void {
  b[at] = v;
  b[at + 1] = v >>> 8;
  b[at + 2] = v >>> 16;
  b[at + 3] = v >>> 24;
}
/** Byte strings (a label) as text. */
export function string(b: Uint8Array, at: number, max: number): string {
  let s = "";
  for (let i = 0; i < max && b[at + i] !== 0; i++)
    s += String.fromCharCode(b[at + i]);
  return s;
}

// ------------------------------------------------------------ the superblock

export const S = {
  inodes: 0,
  blocks: 4,
  reserved: 8,
  freeBlocks: 12,
  freeInodes: 16,
  firstData: 20,
  logBlock: 24,
  blocksPerGroup: 32,
  inodesPerGroup: 40,
  mtime: 44,
  wtime: 48,
  mounts: 52,
  magic: 56,
  state: 58,
  revision: 76,
  firstInode: 84,
  inodeSize: 88,
  compat: 92,
  incompat: 96,
  roCompat: 100,
  uuid: 104,
  label: 120,
} as const;

export type Geometry = {
  blockSize: number;
  blocks: number;
  /** The first block of group 0 (the one the superblock is in). */
  firstData: number;
  blocksPerGroup: number;
  inodes: number;
  inodesPerGroup: number;
  groups: number;
  inodeSize: number;
  firstInode: number;
  /** Directory entries say what they're of. */
  fileType: boolean;
  /** Only some groups have a copy of the superblock (hasSuper()). */
  sparse: boolean;
  /** Some of what it uses isn't known well enough to write it. */
  readOnly: boolean;
  revision: number;
};

/** A superblock's bytes, on a device of so many: how the filesystem is laid out, or why it can't be had. */
export function parseSuper(b: Uint8Array, bytes: number): Geometry | string {
  if (u16(b, S.magic) !== MAGIC) return "no ext2 magic number";
  const revision = u32(b, S.revision);
  const dynamic = revision >= 1;
  const incompat = dynamic ? u32(b, S.incompat) : 0;
  const ro = dynamic ? u32(b, S.roCompat) : 0;
  if (incompat & INCOMPAT_RECOVER)
    return "its journal has to be replayed first";
  if (incompat & ~INCOMPAT_FILETYPE)
    return `it has features that aren't known (${(incompat & ~INCOMPAT_FILETYPE).toString(16)})`;
  const log = u32(b, S.logBlock);
  if (log > 2) return `blocks of ${log > 16 ? "too many" : 1024 << log} bytes`;
  const blockSize = 1024 << log;
  const g: Geometry = {
    blockSize,
    blocks: u32(b, S.blocks),
    firstData: u32(b, S.firstData),
    blocksPerGroup: u32(b, S.blocksPerGroup),
    inodes: u32(b, S.inodes),
    inodesPerGroup: u32(b, S.inodesPerGroup),
    groups: 0,
    inodeSize: dynamic ? u16(b, S.inodeSize) : GOOD_OLD,
    firstInode: dynamic ? u32(b, S.firstInode) : 11,
    fileType: (incompat & INCOMPAT_FILETYPE) !== 0,
    sparse: (ro & RO_SPARSE) !== 0,
    readOnly: revision > 1 || (ro & ~(RO_SPARSE | RO_LARGE | RO_BTREE)) !== 0,
    revision,
  };
  // (A bitmap is a block.)
  if (
    g.blocksPerGroup === 0 ||
    g.blocksPerGroup > 8 * blockSize ||
    g.inodesPerGroup === 0 ||
    g.inodesPerGroup > 8 * blockSize
  )
    return "groups of no size they could have";
  if (
    g.inodeSize < GOOD_OLD ||
    g.inodeSize > blockSize ||
    (g.inodeSize & (g.inodeSize - 1)) !== 0
  )
    return `inodes of ${g.inodeSize} bytes`;
  if (g.firstData !== (log === 0 ? 1 : 0) || g.blocks <= g.firstData)
    return "no blocks";
  if (g.blocks * blockSize > bytes) return "it's longer than what it's on";
  g.groups = Math.ceil((g.blocks - g.firstData) / g.blocksPerGroup);
  if (g.inodes !== g.groups * g.inodesPerGroup || g.inodes < g.firstInode)
    return "a number of inodes that can't be";
  return g;
}
/** Whether it's an ext3, with a journal (that needn't be replayed, then). */
export const hasJournal = (b: Uint8Array): boolean =>
  (u32(b, S.compat) & COMPAT_JOURNAL) !== 0;

/** What a device with that superblock calls itself. */
export function identity(b: Uint8Array): {
  label: string;
  id: string;
  idKind: "UUID";
} {
  const hex = [...b.subarray(S.uuid, S.uuid + 16)]
    .map((v) => v.toString(16).padStart(2, "0"))
    .join("");
  return {
    label: string(b, S.label, 16),
    id: `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`,
    idKind: "UUID",
  };
}

// ------------------------------------------------------------ groups

/** Whether a group has a copy of the superblock, if not all have: 0, 1, and powers of 3, 5 and 7. */
export function hasSuper(group: number): boolean {
  if (group < 2) return true;
  return [3, 5, 7].some((n) => {
    let p = n;
    while (p < group) p *= n;
    return p === group;
  });
}

/** A group's descriptor. */
export const G = {
  blockBitmap: 0,
  inodeBitmap: 4,
  inodeTable: 8,
  freeBlocks: 12,
  freeInodes: 14,
  directories: 16,
} as const;

// ------------------------------------------------------------ inodes

const I = {
  mode: 0,
  uid: 2,
  size: 4,
  atime: 8,
  ctime: 12,
  mtime: 16,
  dtime: 20,
  gid: 24,
  links: 26,
  blocks: 28,
  flags: 32,
  block: 40,
  generation: 100,
  acl: 104,
  sizeHigh: 108,
  uidHigh: 120,
  gidHigh: 122,
  extra: 128,
  ctimeExtra: 132,
  mtimeExtra: 136,
  atimeExtra: 140,
  crtime: 144,
  crtimeExtra: 148,
} as const;
/** i_block has so many words, the last three of them of blocks that have words of their own. */
export const WORDS = 15;
export const DIRECT = 12;
/** A link whose target is shorter than i_block has it there. */
export const FAST_LINK = 4 * WORDS;
/** What's made here has room for the times' other halves (if there is any). */
const EXTRA_BYTES = 32;

/** An inode as it's on the disk. */
export class Inode {
  /** i_block's words. */
  readonly block = new Uint32Array(WORDS);
  constructor(
    readonly ino: number,
    /** All of its bytes. */
    readonly raw: Uint8Array,
  ) {
    for (let i = 0; i < WORDS; i++) this.block[i] = u32(raw, I.block + 4 * i);
    // (An entry of nonsense leaves none for the extra fields.)
    this.extra =
      raw.length > GOOD_OLD
        ? Math.min(u16(raw, I.extra), raw.length - GOOD_OLD)
        : 0;
  }
  private extra: number;

  /** A new one. */
  static make(
    ino: number,
    size: number,
    generation: number,
    at: number,
  ): Inode {
    const raw = new Uint8Array(size);
    if (size > GOOD_OLD)
      put16(raw, I.extra, Math.min(EXTRA_BYTES, size - GOOD_OLD));
    put32(raw, I.generation, generation);
    const i = new Inode(ino, raw);
    i.setTime(I.crtime, I.crtimeExtra, at);
    return i;
  }
  get mode(): number {
    return u16(this.raw, I.mode);
  }
  set mode(v: number) {
    put16(this.raw, I.mode, v);
  }
  get uid(): number {
    return u16(this.raw, I.uid) + u16(this.raw, I.uidHigh) * 65536;
  }
  set uid(v: number) {
    put16(this.raw, I.uid, v);
    put16(this.raw, I.uidHigh, v >>> 16);
  }
  get gid(): number {
    return u16(this.raw, I.gid) + u16(this.raw, I.gidHigh) * 65536;
  }
  set gid(v: number) {
    put16(this.raw, I.gid, v);
    put16(this.raw, I.gidHigh, v >>> 16);
  }
  /** (Of regular files there's a second half; of directories, that's something else.) */
  get size(): number {
    return (
      u32(this.raw, I.size) +
      ((this.mode & 0o170000) === 0o100000
        ? u32(this.raw, I.sizeHigh) * 4294967296
        : 0)
    );
  }
  set size(v: number) {
    put32(this.raw, I.size, v % 4294967296);
    if ((this.mode & 0o170000) === 0o100000)
      put32(this.raw, I.sizeHigh, Math.floor(v / 4294967296));
  }
  get links(): number {
    return u16(this.raw, I.links);
  }
  set links(v: number) {
    put16(this.raw, I.links, v);
  }
  /** Of 512 bytes, those that say where others are among them. */
  get blocks(): number {
    return u32(this.raw, I.blocks);
  }
  set blocks(v: number) {
    put32(this.raw, I.blocks, v);
  }
  get flags(): number {
    return u32(this.raw, I.flags);
  }
  set flags(v: number) {
    put32(this.raw, I.flags, v);
  }
  /** Its attributes' block (0: none). */
  get acl(): number {
    return u32(this.raw, I.acl);
  }
  set acl(v: number) {
    put32(this.raw, I.acl, v);
  }
  /** i_block's bytes: a short link's target. */
  get words(): Uint8Array {
    return this.raw.subarray(I.block, I.block + 4 * WORDS);
  }
  private fits(at: number): boolean {
    return at + 4 <= GOOD_OLD + this.extra;
  }
  private time(at: number, extraAt: number): number {
    const s = u32(this.raw, at) | 0;
    if (!this.fits(extraAt)) return s * 1000;
    const x = u32(this.raw, extraAt);
    return (s + (x & 3) * 4294967296) * 1000 + (x >>> 2) / 1e6;
  }
  private setTime(at: number, extraAt: number, ms: number): void {
    const s = Math.floor(ms / 1000);
    const extra = this.fits(extraAt);
    // (Without the other half, what can't be said is the nearest that can.)
    const t = extra ? s : Math.max(-2147483648, Math.min(2147483647, s));
    if (at + 4 <= GOOD_OLD || this.fits(at)) put32(this.raw, at, t | 0);
    if (!extra) return;
    const epoch = Math.max(
      0,
      Math.min(3, Math.floor((t - (t | 0)) / 4294967296)),
    );
    // (To the nanosecond, so that it's read as it was given.)
    const ns = Math.min(999999999, Math.round((ms - s * 1000) * 1e6));
    put32(this.raw, extraAt, epoch | (ns << 2));
  }
  get atime(): number {
    return this.time(I.atime, I.atimeExtra);
  }
  set atime(v: number) {
    this.setTime(I.atime, I.atimeExtra, v);
  }
  get mtime(): number {
    return this.time(I.mtime, I.mtimeExtra);
  }
  set mtime(v: number) {
    this.setTime(I.mtime, I.mtimeExtra, v);
  }
  get ctime(): number {
    return this.time(I.ctime, I.ctimeExtra);
  }
  set ctime(v: number) {
    this.setTime(I.ctime, I.ctimeExtra, v);
  }
  /** When it was deleted (0: it wasn't). */
  set dtime(ms: number) {
    put32(this.raw, I.dtime, Math.floor(ms / 1000) % 4294967296);
  }
  /** The words, as they are now, in its bytes. */
  saveWords(): void {
    for (let i = 0; i < WORDS; i++)
      put32(this.raw, I.block + 4 * i, this.block[i]);
  }
}

// ------------------------------------------------------------ directories

/** An entry: i-number, length, name's length, type, name. */
export const E = {
  ino: 0,
  length: 4,
  nameLength: 6,
  type: 7,
  name: 8,
} as const;
/** How long one with such a name is. */
export const entryLength = (name: number): number => (E.name + name + 3) & ~3;
/** What entries say of types (by a mode's four bits). */
export const TYPES: readonly number[] = [
  0, 5, 3, 0, 2, 0, 4, 0, 1, 0, 7, 0, 6, 0, 0, 0,
];
/** And the other way round. */
export const MODES: readonly number[] = [
  0, 0o100000, 0o040000, 0o020000, 0o060000, 0o010000, 0o140000, 0o120000,
];
