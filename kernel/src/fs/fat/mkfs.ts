// Making a FAT file system (mkfs.fat): FAT12, 16 or 32 over a whole disk
// or partition, laid out as Microsoft's specification works it out (two
// FATs; FAT32 with FSInfo at sector 1 and the boot sector's backup at 6).
import type { Disk } from "@/block/disk";
import {
  ATTR_VOLUME,
  ENTRY,
  MAX_CLUSTERS,
  newSerial,
  put16,
  put32,
  toFat,
} from "./layout";
import type { FatKind } from "./layout";
import { wallClock } from "jsos:intrinsics";

export type FormatOptions = {
  /** 12, 16 or 32 (default: by size, as mkfs.fat picks). */
  kind?: FatKind;
  /** Up to 11 characters (default: none). */
  label?: string;
  /** Bytes per cluster (default: the smallest that fits the kind; FAT32's by size, as mkfs.fat's). */
  clusterSize?: number;
  serial?: number;
};
/** What it's made on: a disk, or whatever writes one's sectors. */
export type Target = Pick<
  Disk,
  "size" | "sectorSize" | "partition" | "write" | "flush"
>;

/** (FAT32's: as many as can be mounted here.) */
const MOST: Record<FatKind, number> = {
  12: 4084,
  16: 65524,
  32: MAX_CLUSTERS,
};
const LEAST: Record<FatKind, number> = { 12: 1, 16: 4085, 32: 65525 };
const CLUSTER_MAX: Record<FatKind, number> = {
  12: 32768,
  16: 32768,
  32: 65536,
};
const MIB = 1 << 20;
/** FAT32's clusters, on what's up to so many MiB; and on what's bigger. */
const CLUSTERS_32: readonly (readonly [number, number])[] = [
  [260, 512],
  [8192, 4096],
  [16384, 8192],
  [32768, 16384],
  [Infinity, 32768],
];

type Layout = {
  /** Sectors before the FATs, how many FATs there are, and sectors of the root directory's (FAT12's and 16's). */
  reserved: number;
  fats: number;
  rootSectors: number;
  /** Sectors of a cluster, and of a FAT. */
  spc: number;
  fatSectors: number;
  clusters: number;
};
/** How FAT of a kind is laid out on so many sectors: clusters of `clusterSize` bytes, or as fits. */
function layOut(
  kind: FatKind,
  total: number,
  bps: number,
  clusterSize: number | undefined,
): Layout {
  const reserved = kind === 32 ? 32 : 1;
  const fats = 2;
  // (The root directory of FAT12 and 16 is whole sectors.)
  const rootSectors =
    kind === 32 ? 0 : Math.ceil(((total <= 2880 ? 224 : 512) * ENTRY) / bps);
  // The FAT's size and the cluster count depend on each other: settle them.
  const withClusters = (spc: number): Layout => {
    let fatSectors = 1;
    for (;;) {
      const clusters = Math.floor(
        (total - reserved - fats * fatSectors - rootSectors) / spc,
      );
      const need = Math.ceil(Math.ceil(((clusters + 2) * kind) / 8) / bps);
      if (need <= fatSectors)
        return { reserved, fats, rootSectors, spc, fatSectors, clusters };
      fatSectors = need;
    }
  };
  if (clusterSize !== undefined) return withClusters(clusterSize / bps);
  const mib = (total * bps) / MIB;
  const usual =
    kind === 32 ? CLUSTERS_32.find(([most]) => mib <= most)![1] : bps;
  let l = withClusters(Math.max(1, usual / bps));
  while (l.clusters < LEAST[kind] && l.spc > 1) l = withClusters(l.spc / 2);
  while (l.clusters > MOST[kind] && l.spc * bps < CLUSTER_MAX[kind])
    l = withClusters(l.spc * 2);
  return l;
}

/** Formats `disk` (nothing may be mounted from it); the kind it got. */
export async function formatFat(
  disk: Target,
  opts: FormatOptions = {},
): Promise<FatKind> {
  const bps = disk.sectorSize;
  const total = Math.min(0xffffffff, Math.floor(disk.size / bps));
  let kind: FatKind =
    opts.kind ?? (disk.size < 4 * MIB ? 12 : disk.size < 512 * MIB ? 16 : 32);
  let l = layOut(kind, total, bps, opts.clusterSize);
  // (Few clusters, of big sectors, are FAT12's.)
  if (opts.kind === undefined && kind === 16 && l.clusters < LEAST[16])
    l = layOut((kind = 12), total, bps, opts.clusterSize);
  const { reserved, fats, rootSectors, spc, fatSectors, clusters } = l;
  if (!(spc >= 1 && spc <= 128 && (spc & (spc - 1)) === 0))
    throw new Error(`a cluster of ${opts.clusterSize} bytes`);
  if (clusters > MOST[kind] || clusters < LEAST[kind])
    throw new Error(
      `FAT${kind} can't have ${clusters} clusters: the disk is too ${clusters < LEAST[kind] ? "small" : "big"}`,
    );
  const rootEntries = (rootSectors * bps) / ENTRY;
  const serial = opts.serial ?? newSerial();
  const label = (opts.label ?? "").toUpperCase();
  if (label.length > 11 || /[^ -~]|["*+,./:;<=>?[\\\]|]/.test(opts.label ?? ""))
    throw new Error(
      `${JSON.stringify(opts.label)} can't be a label: it has up to 11 characters of ASCII, without punctuation`,
    );

  // The boot sector.
  const boot = new Uint8Array(bps);
  boot.set([0xeb, kind === 32 ? 0x58 : 0x3c, 0x90]);
  boot.set(new TextEncoder().encode("MSWIN4.1"), 3);
  put16(boot, 11, bps);
  boot[13] = spc;
  put16(boot, 14, reserved);
  boot[16] = fats;
  put16(boot, 17, rootEntries);
  if (total < 65536) put16(boot, 19, total);
  else put32(boot, 32, total);
  boot[21] = 0xf8;
  if (kind !== 32) put16(boot, 22, fatSectors);
  put16(boot, 24, 63);
  put16(boot, 26, 255);
  put32(boot, 28, disk.partition?.start ?? 0);
  let ext = 36;
  if (kind === 32) {
    put32(boot, 36, fatSectors);
    put32(boot, 44, 2);
    put16(boot, 48, 1);
    put16(boot, 50, 6);
    ext = 64;
  }
  boot[ext] = 0x80;
  boot[ext + 2] = 0x29;
  put32(boot, ext + 3, serial);
  const text = (s: string, at: number, n: number): void => {
    for (let i = 0; i < n; i++)
      boot[at + i] = i < s.length ? s.charCodeAt(i) : 0x20;
  };
  text(label || "NO NAME", ext + 7, 11);
  text(`FAT${kind}`, ext + 18, 8);
  boot[510] = 0x55;
  boot[511] = 0xaa;

  /** Writes something at a sector, and zeros up to that one's end. */
  const write = (sector: number, data: Uint8Array): Promise<void> => {
    const count = Math.ceil(data.length / bps);
    const b = new Uint8Array(count * bps);
    b.set(data);
    return disk.write(sector, count, b);
  };
  // Until all of it is there it's no filesystem, nor what it was: the boot sector is written last.
  const root = reserved + fats * fatSectors;
  const dataStart = root + rootSectors;
  await write(0, new Uint8Array(bps));
  await disk.flush();
  // Everything before the data, zeroed (FAT32's root is cluster 2: zeroed too).
  const zeroEnd = dataStart + (kind === 32 ? spc : 0);
  const zeros = new Uint8Array(MIB);
  for (let at = 1; at < zeroEnd; at += MIB / bps)
    await disk.write(at, Math.min(MIB / bps, zeroEnd - at), zeros);
  if (kind === 32) {
    await write(6, boot);
    const info = new Uint8Array(bps);
    put32(info, 0, 0x41615252);
    put32(info, 484, 0x61417272);
    put32(info, 488, clusters - 1);
    put32(info, 492, 3);
    put32(info, 508, 0xaa550000);
    await write(1, info);
    await write(7, info);
  }
  // FAT[0] is the media byte, FAT[1] end-of-chain with the clean bits set; FAT32's root takes cluster 2.
  const head =
    kind === 12
      ? [0xf8, 0xff, 0xff]
      : kind === 16
        ? [0xf8, 0xff, 0xff, 0xff]
        : [
            0xf8, 0xff, 0xff, 0x0f, 0xff, 0xff, 0xff, 0x0f, 0xff, 0xff, 0xff,
            0x0f,
          ];
  for (let f = 0; f < fats; f++)
    await write(reserved + f * fatSectors, new Uint8Array(head));
  if (label) {
    const e = new Uint8Array(ENTRY);
    for (let i = 0; i < 11; i++)
      e[i] = i < label.length ? label.charCodeAt(i) : 0x20;
    e[11] = ATTR_VOLUME;
    const t = toFat(wallClock());
    put16(e, 22, t.time);
    put16(e, 24, t.date);
    await write(root, e);
  }
  await disk.flush();
  await write(0, boot);
  await disk.flush();
  return kind;
}
