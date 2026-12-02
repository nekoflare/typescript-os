// Partition tables, as the installer writes them on a disk it has whole: GPT's (for
// UEFI) and MBR's (for BIOS), as block/partition.ts reads them.
import { crc32 } from "@/block/partition";

/** GPT's partition types. */
export const ESP_TYPE = "C12A7328-F81F-11D2-BA4B-00A0C93EC93B";
export const LINUX_FS_TYPE = "0FC63DAF-8483-4772-8E79-3D69D8477DE4";
/** MBR's. */
export const MBR_FAT32_LBA = 0x0c;
export const MBR_LINUX = 0x83;

/** A partition: where it starts and how long it is (sectors), and what it is. */
export type NewPartition = {
  start: number;
  sectors: number;
  type: string | number;
  uuid?: string;
  name?: string;
  bootable?: boolean;
};
/** What to write where (sector numbers). */
export type Write = { lba: number; data: Uint8Array };

const put32 = (b: Uint8Array, at: number, v: number): void => {
  for (let i = 0; i < 4; i++) b[at + i] = (v >>> (8 * i)) & 0xff;
};
const put64 = (b: Uint8Array, at: number, v: number): void => {
  put32(b, at, v % 4294967296);
  put32(b, at + 4, Math.floor(v / 4294967296));
};

/** A GUID's 16 bytes: its first three fields little-endian, the rest as written. */
export function guidBytes(g: string): Uint8Array {
  const h = g.replace(/-/g, "");
  if (!/^[0-9a-fA-F]{32}$/.test(h)) throw new Error(`not a GUID: ${g}`);
  const b = new Uint8Array(16);
  for (let i = 0; i < 16; i++) b[i] = parseInt(h.slice(2 * i, 2 * i + 2), 16);
  b.subarray(0, 4).reverse();
  b.subarray(4, 6).reverse();
  b.subarray(6, 8).reverse();
  return b;
}
/** A random GUID (version 4). */
export function newGuid(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b]
    .map((x) => x.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** An MBR's entry for `p` (LBA only: its CHS fields say so). */
function entry(
  b: Uint8Array,
  at: number,
  p: { start: number; sectors: number; type: number; bootable?: boolean },
): void {
  b[at] = p.bootable === true ? 0x80 : 0;
  b.set([0xfe, 0xff, 0xff], at + 1);
  b[at + 4] = p.type;
  b.set([0xfe, 0xff, 0xff], at + 5);
  put32(b, at + 8, Math.min(p.start, 0xffffffff));
  put32(b, at + 12, Math.min(p.sectors, 0xffffffff));
}
function mbrSector(
  sectorSize: number,
  signature: number,
  parts: { start: number; sectors: number; type: number; bootable?: boolean }[],
): Uint8Array {
  const b = new Uint8Array(sectorSize);
  put32(b, 440, signature);
  parts.forEach((p, i) => entry(b, 446 + 16 * i, p));
  b[510] = 0x55;
  b[511] = 0xaa;
  return b;
}

/** Sectors at either end that a new table clears of an old one's (GPT's backup is at the end). */
export function clearing(sectors: number, sectorSize: number): Write[] {
  const n = 2 + Math.ceil((128 * 128) / sectorSize);
  return [
    { lba: 0, data: new Uint8Array(n * sectorSize) },
    { lba: sectors - (n - 1), data: new Uint8Array((n - 1) * sectorSize) },
  ];
}

/** An MBR with up to four primary partitions; `signature` is what PARTUUID=SSSSSSSS-NN names. */
export function mbr(
  sectorSize: number,
  signature: number,
  parts: NewPartition[],
): Write[] {
  if (parts.length > 4) throw new Error("an MBR has four partitions at most");
  return [
    {
      lba: 0,
      data: mbrSector(
        sectorSize,
        signature,
        parts.map((p) => ({ ...p, type: p.type as number })),
      ),
    },
  ];
}

/** The first and last sectors partitions may have on a disk of so many with a GPT. */
export function gptUsable(
  sectors: number,
  sectorSize: number,
): { first: number; last: number } {
  const entries = Math.ceil((128 * 128) / sectorSize);
  return { first: 2 + entries, last: sectors - 2 - entries };
}

/** A GPT (with its protective MBR, and the backup at the end) of `sectors` sectors. */
export function gpt(
  sectors: number,
  sectorSize: number,
  disk: string,
  parts: NewPartition[],
): Write[] {
  if (parts.length > 128)
    throw new Error("a GPT here has 128 partitions at most");
  const entrySectors = Math.ceil((128 * 128) / sectorSize);
  const { first, last } = gptUsable(sectors, sectorSize);
  const entries = new Uint8Array(entrySectors * sectorSize);
  parts.forEach((p, i) => {
    if (p.start < first || p.start + p.sectors - 1 > last)
      throw new Error(`partition ${i + 1} isn't where partitions may be`);
    const at = 128 * i;
    entries.set(guidBytes(p.type as string), at);
    entries.set(guidBytes(p.uuid ?? newGuid()), at + 16);
    put64(entries, at + 32, p.start);
    put64(entries, at + 40, p.start + p.sectors - 1);
    const name = p.name ?? "";
    for (let c = 0; c < name.length && c < 36; c++) {
      entries[at + 56 + 2 * c] = name.charCodeAt(c) & 0xff;
      entries[at + 57 + 2 * c] = name.charCodeAt(c) >> 8;
    }
  });
  const entriesCrc = crc32(entries.subarray(0, 128 * 128));
  const header = (self: number, other: number, table: number): Uint8Array => {
    const h = new Uint8Array(sectorSize);
    h.set([0x45, 0x46, 0x49, 0x20, 0x50, 0x41, 0x52, 0x54], 0); // "EFI PART"
    put32(h, 8, 0x00010000);
    put32(h, 12, 92);
    put64(h, 24, self);
    put64(h, 32, other);
    put64(h, 40, first);
    put64(h, 48, last);
    h.set(guidBytes(disk), 56);
    put64(h, 72, table);
    put32(h, 80, 128);
    put32(h, 84, 128);
    put32(h, 88, entriesCrc);
    put32(h, 16, crc32(h.subarray(0, 92)));
    return h;
  };
  const protective = mbrSector(sectorSize, 0, [
    { start: 1, sectors: Math.min(sectors - 1, 0xffffffff), type: 0xee },
  ]);
  // (Its CHS fields as UEFI's specification has them.)
  protective.set([0x00, 0x02, 0x00], 447);
  protective.set([0xff, 0xff, 0xff], 451);
  return [
    { lba: 0, data: protective },
    { lba: 1, data: header(1, sectors - 1, 2) },
    { lba: 2, data: entries },
    { lba: sectors - 1 - entrySectors, data: entries },
    {
      lba: sectors - 1,
      data: header(sectors - 1, 1, sectors - 1 - entrySectors),
    },
  ];
}
