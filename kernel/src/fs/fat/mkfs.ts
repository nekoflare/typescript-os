// Making a FAT file system (mkfs.fat): FAT12, 16 or 32 over a whole disk
// or partition, laid out as Microsoft's specification works it out (two
// FATs; FAT32 with FSInfo at sector 1 and the boot sector's backup at 6).
import type { Disk } from "@/block/disk";
import { ATTR_VOLUME, ENTRY, newSerial, put16, put32, toFat } from "./layout";
import type { FatKind } from "./layout";
import { wallClock } from "jsos:intrinsics";

export type FormatOptions = {
  /** 12, 16 or 32 (default: by size, as mkfs.fat picks). */
  kind?: FatKind;
  /** Up to 11 characters (default: none). */
  label?: string;
  /** Bytes per cluster (default: the smallest that fits the kind). */
  clusterSize?: number;
  serial?: number;
};

const MAX_CLUSTERS: Record<FatKind, number> = {
  12: 4084,
  16: 65524,
  32: 0x0ffffff5,
};
const MIN_CLUSTERS: Record<FatKind, number> = { 12: 1, 16: 4085, 32: 65525 };

/** Formats `disk` (nothing may be mounted from it); the kind it got. */
export async function formatFat(
  disk: Disk,
  opts: FormatOptions = {},
): Promise<FatKind> {
  const bps = Math.max(512, disk.sectorSize);
  const total = Math.min(0xffffffff, Math.floor(disk.size / bps));
  const kind: FatKind =
    opts.kind ?? (disk.size < 4 << 20 ? 12 : disk.size < 512 << 20 ? 16 : 32);
  const reserved = kind === 32 ? 32 : 1;
  const fats = 2;
  const rootEntries = kind === 32 ? 0 : total <= 2880 ? 224 : 512;
  const rootSectors = Math.ceil((rootEntries * ENTRY) / bps);

  // The FAT's size and the cluster count depend on each other: settle them.
  const layout = (spc: number): { fatSectors: number; clusters: number } => {
    let fatSectors = 1;
    for (;;) {
      const clusters = Math.floor(
        (total - reserved - fats * fatSectors - rootSectors) / spc,
      );
      const need = Math.ceil(Math.ceil(((clusters + 2) * kind) / 8) / bps);
      if (need <= fatSectors) return { fatSectors, clusters };
      fatSectors = need;
    }
  };
  let spc = opts.clusterSize !== undefined ? opts.clusterSize / bps : 1;
  let l = layout(spc);
  if (opts.clusterSize === undefined)
    while (l.clusters > MAX_CLUSTERS[kind] && spc * bps < 32768)
      l = layout((spc *= 2));
  if (!(spc >= 1 && spc <= 128 && (spc & (spc - 1)) === 0))
    throw new Error(`a cluster of ${opts.clusterSize} bytes`);
  if (l.clusters > MAX_CLUSTERS[kind] || l.clusters < MIN_CLUSTERS[kind])
    throw new Error(
      `FAT${kind} can't have ${l.clusters} clusters: the disk is too ${l.clusters < MIN_CLUSTERS[kind] ? "small" : "big"}`,
    );
  const { fatSectors, clusters } = l;
  const serial = opts.serial ?? newSerial();
  const label = (opts.label ?? "").toUpperCase().slice(0, 11);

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
      boot[at + i] = i < s.length ? s.charCodeAt(i) & 0x7f : 0x20;
  };
  text(label || "NO NAME", ext + 7, 11);
  text(`FAT${kind}`, ext + 18, 8);
  boot[510] = 0x55;
  boot[511] = 0xaa;

  const cache = disk.cache;
  // Everything before the data, zeroed (FAT32's root is cluster 2: zeroed too).
  const dataStart = (reserved + fats * fatSectors + rootSectors) * bps;
  const zeroEnd = dataStart + (kind === 32 ? spc * bps : 0);
  const z = new Uint8Array(1 << 20);
  for (let at = 0; at < zeroEnd; at += z.length)
    await cache.write(at, z.subarray(0, Math.min(z.length, zeroEnd - at)));
  await cache.write(0, boot);
  if (kind === 32) {
    await cache.write(6 * bps, boot);
    const info = new Uint8Array(bps);
    put32(info, 0, 0x41615252);
    put32(info, 484, 0x61417272);
    put32(info, 488, clusters - 1);
    put32(info, 492, 3);
    put32(info, 508, 0xaa550000);
    await cache.write(bps, info);
    await cache.write(7 * bps, info);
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
    await cache.write((reserved + f * fatSectors) * bps, new Uint8Array(head));
  if (label) {
    const e = new Uint8Array(ENTRY);
    for (let i = 0; i < 11; i++)
      e[i] = i < label.length ? label.charCodeAt(i) & 0x7f : 0x20;
    e[11] = ATTR_VOLUME;
    const t = toFat(wallClock());
    put16(e, 22, t.time);
    put16(e, 24, t.date);
    await cache.write(
      kind === 32 ? dataStart : (reserved + fats * fatSectors) * bps,
      e,
    );
  }
  await cache.sync();
  return kind;
}
