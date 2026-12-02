// Partition tables: MBR (four primaries, and logical partitions in an
// extended one's chain of EBRs) and GPT (its header and entries checked by
// CRC32, the backup at the disk's end used when the primary is bad). A
// whole disk that's added is scanned, and each partition becomes a Disk of
// its own (disk.ts's addPartition): sda1, sda5, ... A disk with no table,
// or with an MBR that lists nothing (a "superfloppy": a FAT file system on
// the whole disk), has no partitions: file systems look at the disk itself.
//
// Tables are read straight from the disk, never through its cache (cache.ts).
import { addPartition, diskLog, formatSize, onDisk, removeDisk } from "./disk";
import type { Disk, PartitionInfo } from "./disk";

/** A partition as its table says it: where it is (in sectors) and what it is. */
export type Found = Omit<PartitionInfo, "start"> & {
  start: number;
  sectors: number;
};

export type Table = {
  scheme: "mbr" | "gpt" | "none";
  partitions: Found[];
  /** What was wrong but could be lived with. */ warnings: string[];
};

const MBR_TYPES: Record<number, string> = {
  0x01: "FAT12",
  0x04: "FAT16 <32M",
  0x05: "Extended",
  0x06: "FAT16",
  0x07: "HPFS/NTFS/exFAT",
  0x0b: "FAT32",
  0x0c: "FAT32 (LBA)",
  0x0e: "FAT16 (LBA)",
  0x0f: "Extended (LBA)",
  0x11: "Hidden FAT12",
  0x14: "Hidden FAT16 <32M",
  0x16: "Hidden FAT16",
  0x1b: "Hidden FAT32",
  0x1c: "Hidden FAT32 (LBA)",
  0x1e: "Hidden FAT16 (LBA)",
  0x27: "Windows recovery",
  0x82: "Linux swap",
  0x83: "Linux",
  0x85: "Linux extended",
  0x8e: "Linux LVM",
  0xa5: "FreeBSD",
  0xa6: "OpenBSD",
  0xa9: "NetBSD",
  0xaf: "HFS / HFS+",
  0xee: "GPT",
  0xef: "EFI (FAT-12/16/32)",
  0xfd: "Linux raid autodetect",
};

const GPT_TYPES: Record<string, string> = {
  "C12A7328-F81F-11D2-BA4B-00A0C93EC93B": "EFI System",
  "21686148-6449-6E6F-744E-656564454649": "BIOS boot",
  "EBD0A0A2-B9E5-4433-87C0-68B6B72699C7": "Microsoft basic data",
  "E3C9E316-0B5C-4DB8-817D-F92DF00215AE": "Microsoft reserved",
  "DE94BBA4-06D1-4D40-A16A-BFD50179D6AC": "Windows recovery",
  "0FC63DAF-8483-4772-8E79-3D69D8477DE4": "Linux filesystem",
  "0657FD6D-A4AB-43C4-84E5-0933C84B4F4F": "Linux swap",
  "E6D6D379-F507-44C2-A23C-238F2A3DF928": "Linux LVM",
  "A19D880F-05FC-4D3B-A006-743F0F84911E": "Linux RAID",
  "4F68BCE3-E8CD-4DB1-96E7-FBCAF984B709": "Linux root (x86-64)",
  "B921B045-1DF0-41C3-AF44-4C6F280D3FAE": "Linux root (ARM64)",
  "72EC70A6-CF74-40E6-BD49-4BDA08E8F224": "Linux root (RISC-V 64)",
  "933AC7E1-2EB4-4F13-B844-0E14E2AEF915": "Linux home",
  "48465300-0000-11AA-AA11-00306543ECAC": "Apple HFS+",
  "7C3457EF-0000-11AA-AA11-00306543ECAC": "Apple APFS",
};

const EXTENDED = new Set([0x05, 0x0f, 0x85]);
/** Logical partitions followed at most, against loops in a broken chain. */
const MAX_LOGICAL = 128;

// ---------------------------------------------------------------- CRC32

let crcTable: Uint32Array | null = null;

/** CRC-32 (IEEE 802.3, as GPT and zip use). */
export function crc32(b: Uint8Array, crc = 0): number {
  if (crcTable === null) {
    crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
  }
  const t = crcTable;
  crc = ~crc >>> 0;
  for (let i = 0; i < b.length; i++) crc = t[(crc ^ b[i]) & 0xff] ^ (crc >>> 8);
  return ~crc >>> 0;
}

// ---------------------------------------------------------------- reading

const u16 = (b: Uint8Array, at: number): number => b[at] | (b[at + 1] << 8);
const u32 = (b: Uint8Array, at: number): number =>
  (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
const u64 = (b: Uint8Array, at: number): number =>
  u32(b, at) + u32(b, at + 4) * 4294967296;

const hex = (v: number, n: number): string =>
  v.toString(16).toUpperCase().padStart(n, "0");

/** A GUID as text: its first three fields are little-endian, the rest as stored. */
export function guid(b: Uint8Array, at: number): string {
  let s = `${hex(u32(b, at), 8)}-${hex(u16(b, at + 4), 4)}-${hex(u16(b, at + 6), 4)}-`;
  for (let i = 8; i < 16; i++) s += (i === 10 ? "-" : "") + hex(b[at + i], 2);
  return s;
}

async function sectors(
  disk: Disk,
  lba: number,
  count: number,
): Promise<Uint8Array> {
  const b = new Uint8Array(count * disk.sectorSize);
  await disk.read(lba, count, b);
  return b;
}

/** Reads `disk`'s partition table. Throws only what reading the disk throws. */
export async function readTable(disk: Disk): Promise<Table> {
  const warnings: string[] = [];
  if (disk.sectors < 2) return { scheme: "none", partitions: [], warnings };
  const mbr = await sectors(disk, 0, 1);
  if (mbr[510] !== 0x55 || mbr[511] !== 0xaa)
    return { scheme: "none", partitions: [], warnings };
  // Boot indicators other than 0 and 0x80 mean it's no table: a file
  // system's boot sector (a superfloppy), say. (Linux does the same.)
  for (let i = 0; i < 4; i++) {
    const s = mbr[446 + i * 16];
    if (s !== 0 && s !== 0x80)
      return { scheme: "none", partitions: [], warnings };
  }
  for (let i = 0; i < 4; i++)
    if (mbr[446 + i * 16 + 4] === 0xee) {
      const gpt = await readGpt(disk, warnings);
      if (gpt !== null) return { scheme: "gpt", partitions: gpt, warnings };
      warnings.push("a protective MBR, but no GPT: the MBR is used");
      break;
    }
  return {
    scheme: "mbr",
    partitions: await readMbr(disk, mbr, warnings),
    warnings,
  };
}

function entry(
  b: Uint8Array,
  i: number,
): { boot: boolean; type: number; start: number; sectors: number } {
  const at = 446 + i * 16;
  return {
    boot: b[at] === 0x80,
    type: b[at + 4],
    start: u32(b, at + 8),
    sectors: u32(b, at + 12),
  };
}

async function readMbr(
  disk: Disk,
  mbr: Uint8Array,
  warnings: string[],
): Promise<Found[]> {
  const found: Found[] = [];
  const add = (
    number: number,
    e: { boot: boolean; type: number; sectors: number },
    start: number,
  ): void => {
    let n = e.sectors;
    if (start >= disk.sectors) {
      warnings.push(`partition ${number} starts past the end of the disk`);
      return;
    }
    if (start + n > disk.sectors) {
      warnings.push(
        `partition ${number} goes past the end of the disk: cut short`,
      );
      n = disk.sectors - start;
    }
    found.push({
      number,
      start,
      sectors: n,
      scheme: "mbr",
      type: hex(e.type, 2).toLowerCase(),
      typeName: MBR_TYPES[e.type] ?? "",
      label: "",
      uuid: `${hex(u32(mbr, 440), 8).toLowerCase()}-${hex(number, 2).toLowerCase()}`,
      bootable: e.boot,
    });
  };
  let extended: { start: number; sectors: number } | null = null;
  for (let i = 0; i < 4; i++) {
    const e = entry(mbr, i);
    if (e.type === 0 || e.sectors === 0) continue;
    if (EXTENDED.has(e.type)) {
      if (extended === null) extended = { start: e.start, sectors: e.sectors };
      else
        warnings.push(
          "more than one extended partition: only the first is read",
        );
      // Linux lists the extended partition itself, but not as something to mount.
      continue;
    }
    add(i + 1, e, e.start);
  }
  if (extended === null) return found;
  // Logical partitions: each EBR's first entry is one (from the EBR), its
  // second the next EBR (from the extended partition's start).
  let ebr = extended.start;
  const seen = new Set<number>();
  for (let n = 5; n < 5 + MAX_LOGICAL;) {
    if (seen.has(ebr) || ebr >= disk.sectors) {
      warnings.push("a loop or a bad link in the logical partitions' chain");
      break;
    }
    seen.add(ebr);
    const b = await sectors(disk, ebr, 1);
    if (b[510] !== 0x55 || b[511] !== 0xaa) {
      warnings.push(`no EBR signature at sector ${ebr}`);
      break;
    }
    const e = entry(b, 0);
    if (e.type !== 0 && e.sectors !== 0) add(n++, e, ebr + e.start);
    const next = entry(b, 1);
    if (next.type === 0 || next.sectors === 0) break;
    ebr = extended.start + next.start;
  }
  return found;
}

type GptHeader = {
  entries: number;
  count: number;
  size: number;
  crc: number;
  first: number;
  last: number;
  disk: string;
};

async function gptHeader(disk: Disk, lba: number): Promise<GptHeader | null> {
  if (lba <= 0 || lba >= disk.sectors) return null;
  const b = await sectors(disk, lba, 1);
  const sig = "EFI PART";
  for (let i = 0; i < 8; i++) if (b[i] !== sig.charCodeAt(i)) return null;
  const size = u32(b, 12);
  if (size < 92 || size > disk.sectorSize) return null;
  const h = b.slice(0, size);
  h.fill(0, 16, 20);
  if (crc32(h) !== u32(b, 16)) return null;
  if (u64(b, 24) !== lba) return null;
  const count = u32(b, 80);
  const esize = u32(b, 84);
  if (esize < 128 || esize % 8 !== 0 || count > 65536) return null;
  return {
    entries: u64(b, 72),
    count,
    size: esize,
    crc: u32(b, 88),
    first: u64(b, 40),
    last: u64(b, 48),
    disk: guid(b, 56),
  };
}

async function readGpt(
  disk: Disk,
  warnings: string[],
): Promise<Found[] | null> {
  const last = disk.sectors - 1;
  const tries: [string, number][] = [
    ["primary", 1],
    ["backup", last],
  ];
  for (const [which, lba] of tries) {
    const h = await gptHeader(disk, lba);
    if (h === null) {
      warnings.push(`the ${which} GPT header is bad`);
      continue;
    }
    const bytes = h.count * h.size;
    const n = Math.ceil(bytes / disk.sectorSize);
    if (h.entries + n > disk.sectors) {
      warnings.push(`the ${which} GPT's entries are past the end of the disk`);
      continue;
    }
    const e = (await sectors(disk, h.entries, n)).subarray(0, bytes);
    if (crc32(e) !== h.crc) {
      warnings.push(`the ${which} GPT's entries are bad`);
      continue;
    }
    if (which === "backup")
      warnings.splice(
        0,
        warnings.length,
        "the primary GPT is bad: the backup is used",
      );
    const found: Found[] = [];
    for (let i = 0; i < h.count; i++) {
      const at = i * h.size;
      const type = guid(e, at);
      if (type === "00000000-0000-0000-0000-000000000000") continue;
      const start = u64(e, at + 32);
      const end = u64(e, at + 40);
      if (start > end || end >= disk.sectors) {
        warnings.push(`GPT entry ${i + 1} is outside the disk`);
        continue;
      }
      let label = "";
      for (let k = 0; k < 72; k += 2) {
        const c = u16(e, at + 56 + k);
        if (c === 0) break;
        label += String.fromCharCode(c);
      }
      found.push({
        number: i + 1,
        start,
        sectors: end - start + 1,
        scheme: "gpt",
        type,
        typeName: GPT_TYPES[type] ?? "",
        label,
        uuid: guid(e, at + 16),
        // Legacy BIOS bootable (attribute bit 2).
        bootable: (e[at + 48] & 4) !== 0,
      });
    }
    return found;
  }
  return null;
}

// ---------------------------------------------------------------- scanning

const scans = new Set<Promise<void>>();

/** Reads a whole disk's table and adds its partitions; logs what it found. */
export async function scan(disk: Disk): Promise<void> {
  let t: Table;
  try {
    t = await readTable(disk);
  } catch (e) {
    diskLog(
      disk.name,
      `can't read its partition table: ${e instanceof Error ? e.message : e}`,
    );
    return;
  }
  if (disk.gone) return;
  disk.scheme = t.scheme;
  for (const w of t.warnings) diskLog(disk.name, w);
  if (t.scheme === "none") return;
  const parts: string[] = [];
  for (const f of t.partitions) {
    const p = addPartition(
      disk,
      {
        number: f.number,
        start: f.start,
        scheme: f.scheme,
        type: f.type,
        typeName: f.typeName,
        label: f.label,
        uuid: f.uuid,
        bootable: f.bootable,
      },
      f.sectors,
    );
    parts.push(
      `${p.name} (${formatSize(p.size)}${f.typeName ? `, ${f.typeName}` : ""})`,
    );
  }
  diskLog(
    disk.name,
    `${t.scheme === "mbr" ? "MBR" : "GPT"}: ${parts.length ? parts.join(", ") : "no partitions"}`,
  );
}

/** A whole disk's table may be another: if it is, its partitions are. */
export async function rescan(disk: Disk): Promise<void> {
  if (disk.parent !== null || !disk.partitioned) return;
  const t = await readTable(disk);
  if (disk.gone) return;
  const same = (p: Disk, f: Found): boolean =>
    p.partition!.number === f.number &&
    p.partition!.start === f.start &&
    p.sectors === f.sectors &&
    p.partition!.type === f.type &&
    p.partition!.uuid === f.uuid;
  if (
    t.partitions.length === disk.partitions.length &&
    t.partitions.every((f, i) => same(disk.partitions[i], f))
  )
    return;
  for (const p of [...disk.partitions].reverse()) removeDisk(p);
  await scan(disk);
}

/** Every whole disk that's added is scanned for partitions. */
export function startPartitions(): void {
  onDisk(
    (disk) => {
      if (disk.parent !== null || !disk.partitioned) return;
      const s = scan(disk);
      scans.add(s);
      void s.finally(() => scans.delete(s));
    },
    () => {},
  );
}

/** Settles once every scan begun so far is done (the boot waits for it). */
export async function partitionsSettled(): Promise<void> {
  while (scans.size) await Promise.all([...scans]);
}
