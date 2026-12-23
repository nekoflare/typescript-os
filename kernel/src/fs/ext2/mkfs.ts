// Making an ext2 (mke2fs), over a whole disk or partition: revision 1, blocks of 4 KiB,
// inodes of 256 bytes, copies of the superblock in the groups that sparse_super has them
// in, a root and its lost+found.
import type { Disk } from "@/block/disk";
import {
  E,
  G,
  GROUP_BYTES,
  Inode,
  ROOT_INO,
  S,
  SUPER_AT,
  SUPER_BYTES,
  VALID,
  put16,
  put32,
} from "./layout";

const BLOCK = 4096;
const INODE = 256;
const PER_GROUP = 8 * BLOCK;
/** Bytes of the disk for each inode. */
const BYTES_PER_INODE = 16384;
/** The first inode that isn't reserved: lost+found's. */
const FIRST_INODE = 11;
/** One block in so many is kept for root. */
const ROOTS_PART = 100;
const DIRECTORY = 2;
/** What the superblock has besides what's read of it (layout.ts's S). */
const MORE = {
  logFragment: 28,
  fragmentsPerGroup: 36,
  maxMounts: 54,
  errors: 60,
  checked: 64,
  group: 90,
} as const;
const MAGIC = 0xef53;
const INCOMPAT_FILETYPE = 2;
const RO_SPARSE = 1;

export type FormatOptions = {
  /** 16 bytes. */
  uuid: Uint8Array;
  /** Up to 16 characters (default: none). */
  label?: string;
  /** When it's made (ms). */
  at: number;
};

/** Whether a group has a copy of the superblock: 0, 1, and powers of 3, 5 and 7. */
function hasSuper(group: number): boolean {
  if (group < 2) return true;
  return [3, 5, 7].some((n) => {
    let p = n;
    while (p < group) p *= n;
    return p === group;
  });
}
const setBits = (b: Uint8Array, from: number, to: number): void => {
  for (let i = from; i < to; i++) b[i >> 3] |= 1 << (i & 7);
};

/** Formats `disk` (nothing may be mounted from it). */
export async function formatExt2(
  disk: Disk,
  { uuid, label = "", at }: FormatOptions,
): Promise<void> {
  if (BLOCK % disk.sectorSize !== 0)
    throw new Error(`${disk.name}: sectors of ${disk.sectorSize} bytes`);
  let blocks = Math.min(0xffffffff, Math.floor(disk.size / BLOCK));
  let groups = Math.ceil(blocks / PER_GROUP);
  // (An inode table is whole blocks.)
  const inBlock = BLOCK / INODE;
  const share = (): number =>
    Math.min(
      8 * BLOCK,
      Math.ceil(
        Math.max(16, (blocks * BLOCK) / BYTES_PER_INODE / groups) / inBlock,
      ) * inBlock,
    );
  let inodesPerGroup = share();
  let table = inodesPerGroup / inBlock;
  /** Blocks of a group that are its own: the copies, the bitmaps, the inodes. */
  const own = (g: number): number =>
    (hasSuper(g) ? 1 + Math.ceil((groups * GROUP_BYTES) / BLOCK) : 0) +
    2 +
    table;
  // A last group without room for more than that isn't made.
  const last = blocks - (groups - 1) * PER_GROUP;
  if (groups > 1 && last < own(groups - 1) + 50) {
    groups--;
    blocks = groups * PER_GROUP;
    inodesPerGroup = share();
    table = inodesPerGroup / inBlock;
  }
  if (blocks < own(0) + 2) throw new Error(`${disk.name}: it's too small`);

  const write = (block: number, data: Uint8Array): Promise<void> => {
    const per = BLOCK / disk.sectorSize;
    return disk.write(block * per, (data.length / BLOCK) * per, data);
  };
  // Until all of it is there it's no filesystem, nor what it was: the first superblock is written last.
  await write(0, new Uint8Array(BLOCK));
  await disk.flush();
  const s = Math.floor(at / 1000);
  const descriptors = new Uint8Array(
    Math.ceil((groups * GROUP_BYTES) / BLOCK) * BLOCK,
  );
  let free = 0;
  // The root's block and lost+found's come after what's group 0's own.
  const rootBlock = own(0);
  for (let g = 0; g < groups; g++) {
    const start = g * PER_GROUP;
    const length = Math.min(PER_GROUP, blocks - start);
    const bitmap = start + own(g) - table - 2;
    const used = own(g) + (g === 0 ? 2 : 0);
    const inodes = g === 0 ? FIRST_INODE : 0;
    const d = g * GROUP_BYTES;
    put32(descriptors, d + G.blockBitmap, bitmap);
    put32(descriptors, d + G.inodeBitmap, bitmap + 1);
    put32(descriptors, d + G.inodeTable, bitmap + 2);
    put16(descriptors, d + G.freeBlocks, length - used);
    put16(descriptors, d + G.freeInodes, inodesPerGroup - inodes);
    put16(descriptors, d + G.directories, g === 0 ? 2 : 0);
    free += length - used;
    // (What a bitmap has beyond its group's end is in use.)
    const b = new Uint8Array((2 + table) * BLOCK);
    setBits(b, 0, used);
    setBits(b, length, PER_GROUP);
    const i = b.subarray(BLOCK);
    setBits(i, 0, inodes);
    setBits(i, inodesPerGroup, 8 * BLOCK);
    if (g === 0)
      for (const [ino, mode, links, block] of [
        [ROOT_INO, 0o40755, 3, rootBlock],
        [FIRST_INODE, 0o40700, 2, rootBlock + 1],
      ]) {
        const n = Inode.make(ino, INODE, 0, at);
        n.mode = mode;
        n.links = links;
        n.size = BLOCK;
        n.blocks = BLOCK / 512;
        n.atime = n.mtime = n.ctime = at;
        n.block[0] = block;
        n.saveWords();
        b.set(n.raw, 2 * BLOCK + (ino - 1) * INODE);
      }
    await write(bitmap, b);
  }

  /** A directory's block: names and what they're of, the last one's entry to its end. */
  const directory = (entries: [string, number][]): Uint8Array => {
    const b = new Uint8Array(BLOCK);
    let p = 0;
    for (const [k, [name, ino]] of entries.entries()) {
      const length =
        k === entries.length - 1 ? BLOCK - p : (E.name + name.length + 3) & ~3;
      put32(b, p + E.ino, ino);
      put16(b, p + E.length, length);
      b[p + E.nameLength] = name.length;
      b[p + E.type] = DIRECTORY;
      for (let i = 0; i < name.length; i++)
        b[p + E.name + i] = name.charCodeAt(i);
      p += length;
    }
    return b;
  };
  await write(
    rootBlock,
    directory([
      [".", ROOT_INO],
      ["..", ROOT_INO],
      ["lost+found", FIRST_INODE],
    ]),
  );
  await write(
    rootBlock + 1,
    directory([
      [".", FIRST_INODE],
      ["..", ROOT_INO],
    ]),
  );

  const b = new Uint8Array(SUPER_BYTES);
  put32(b, S.inodes, groups * inodesPerGroup);
  put32(b, S.blocks, blocks);
  put32(b, S.reserved, Math.floor(blocks / ROOTS_PART));
  put32(b, S.freeBlocks, free);
  put32(b, S.freeInodes, groups * inodesPerGroup - FIRST_INODE);
  put32(b, S.logBlock, 2);
  put32(b, MORE.logFragment, 2);
  put32(b, S.blocksPerGroup, PER_GROUP);
  put32(b, MORE.fragmentsPerGroup, PER_GROUP);
  put32(b, S.inodesPerGroup, inodesPerGroup);
  put32(b, S.wtime, s);
  put16(b, MORE.maxMounts, 0xffff);
  put16(b, S.magic, MAGIC);
  put16(b, S.state, VALID);
  put16(b, MORE.errors, 1);
  put32(b, MORE.checked, s);
  put32(b, S.revision, 1);
  put32(b, S.firstInode, FIRST_INODE);
  put16(b, S.inodeSize, INODE);
  put32(b, S.incompat, INCOMPAT_FILETYPE);
  put32(b, S.roCompat, RO_SPARSE);
  b.set(uuid.subarray(0, 16), S.uuid);
  for (let i = 0; i < Math.min(16, label.length); i++)
    b[S.label + i] = label.charCodeAt(i);
  for (let g = groups - 1; g >= 0; g--) {
    if (!hasSuper(g)) continue;
    const head = new Uint8Array(BLOCK + descriptors.length);
    put16(b, MORE.group, g);
    head.set(b, g === 0 ? SUPER_AT : 0);
    head.set(descriptors, BLOCK);
    if (g === 0) await disk.flush();
    await write(g * PER_GROUP, head);
  }
  await disk.flush();
}
