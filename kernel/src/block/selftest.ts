// A self-test of the block layer at boot, on disks in memory that aren't
// registered (so nothing else sees them): partition tables (an MBR with
// logical partitions, a GPT whose primary header is broken) and the buffer
// cache (reads that share a request, writes that stay in it until sync);
// then what the drivers found, when they found a disk to try (real()).
import { Disk, allDisks, removeDisk } from "./disk";
import { addRamDisk } from "./ramdisk";
import type { DiskOps } from "./disk";
import { crc32, partitionsSettled, readTable } from "./partition";
import type { Table } from "./partition";

const MIB = 1 << 20;

/** A disk over `bytes` that counts its requests. */
function memoryDisk(
  name: string,
  bytes: Uint8Array,
  counts: { reads: number; writes: number },
): Disk {
  const ops: DiskOps = {
    sectorSize: 512,
    sectors: bytes.length / 512,
    maxSectors: 1024,
    read: async (lba, count, into) => {
      counts.reads++;
      into.set(bytes.subarray(lba * 512, (lba + count) * 512));
    },
    write: async (lba, count, data) => {
      counts.writes++;
      bytes.set(data.subarray(0, count * 512), lba * 512);
    },
  };
  return new Disk(name, null, ops);
}

const put32 = (b: Uint8Array, at: number, v: number): void => {
  b[at] = v & 0xff;
  b[at + 1] = (v >>> 8) & 0xff;
  b[at + 2] = (v >>> 16) & 0xff;
  b[at + 3] = (v >>> 24) & 0xff;
};
const put64 = (b: Uint8Array, at: number, v: number): void => {
  put32(b, at, v % 4294967296);
  put32(b, at + 4, Math.floor(v / 4294967296));
};
function putGuid(b: Uint8Array, at: number, g: string): void {
  const h = g.replace(/-/g, "");
  const byte = (i: number): number => parseInt(h.slice(i * 2, i * 2 + 2), 16);
  const order = [3, 2, 1, 0, 5, 4, 7, 6, 8, 9, 10, 11, 12, 13, 14, 15];
  for (let i = 0; i < 16; i++) b[at + i] = byte(order[i]);
}
function mbrEntry(
  b: Uint8Array,
  at: number,
  i: number,
  boot: boolean,
  type: number,
  start: number,
  sectors: number,
): void {
  const e = at + 446 + i * 16;
  b[e] = boot ? 0x80 : 0;
  b[e + 4] = type;
  put32(b, e + 8, start);
  put32(b, e + 12, sectors);
  b[at + 510] = 0x55;
  b[at + 511] = 0xaa;
}

/** 4 MiB: a bootable FAT32 primary, and an extended partition with two logical ones. */
function mbrImage(): Uint8Array {
  const b = new Uint8Array(4 * MIB);
  mbrEntry(b, 0, 0, true, 0x0c, 2048, 2048);
  mbrEntry(b, 0, 1, false, 0x0f, 4096, 4096);
  // First EBR at the extended partition's start: a logical partition 63
  // sectors in, then a link to the next EBR (from the extended start).
  mbrEntry(b, 4096 * 512, 0, false, 0x83, 63, 1985);
  mbrEntry(b, 4096 * 512, 1, false, 0x05, 2048, 2048);
  mbrEntry(b, 6144 * 512, 0, false, 0x07, 63, 1985);
  return b;
}

/** 4 MiB of GPT with two entries; the primary header's CRC is then broken, so the backup must be used. */
function gptImage(): Uint8Array {
  const b = new Uint8Array(4 * MIB);
  const last = b.length / 512 - 1;
  mbrEntry(b, 0, 0, false, 0xee, 1, last);
  const entries = new Uint8Array(128 * 128);
  const parts: [string, number, number, string][] = [
    ["C12A7328-F81F-11D2-BA4B-00A0C93EC93B", 2048, 4095, "EFI"],
    ["EBD0A0A2-B9E5-4433-87C0-68B6B72699C7", 4096, 8100, "JSOS data"],
  ];
  parts.forEach(([type, start, end, name], i) => {
    const at = i * 128;
    putGuid(entries, at, type);
    putGuid(entries, at + 16, `00000000-0000-4000-8000-00000000000${i + 1}`);
    put64(entries, at + 32, start);
    put64(entries, at + 40, end);
    for (let k = 0; k < name.length; k++)
      entries[at + 56 + k * 2] = name.charCodeAt(k);
  });
  const header = (mine: number, other: number, at: number): void => {
    const h = new Uint8Array(92);
    for (let i = 0; i < 8; i++) h[i] = "EFI PART".charCodeAt(i);
    put32(h, 8, 0x10000);
    put32(h, 12, 92);
    put64(h, 24, mine);
    put64(h, 32, other);
    put64(h, 40, 34);
    put64(h, 48, last - 33);
    putGuid(h, 56, "11111111-2222-4333-8444-555555555555");
    put64(h, 72, at);
    put32(h, 80, 128);
    put32(h, 84, 128);
    put32(h, 88, crc32(entries));
    put32(h, 16, crc32(h));
    b.set(h, mine * 512);
    b.set(entries, at * 512);
  };
  header(1, last, 2);
  header(last, 1, last - 32);
  b[512 + 16] ^= 1;
  return b;
}

function describe(t: Table): string {
  return `${t.scheme} ${t.partitions.map((p) => `${p.number}:${p.start}+${p.sectors}:${p.type}${p.label ? `:${p.label}` : ""}${p.bootable ? ":boot" : ""}`).join(" ")}`;
}

async function tables(): Promise<string> {
  const counts = { reads: 0, writes: 0 };
  const mbr = describe(
    await readTable(memoryDisk("test0", mbrImage(), counts)),
  );
  const wantMbr = "mbr 1:2048+2048:0c:boot 5:4159+1985:83 6:6207+1985:07";
  if (mbr !== wantMbr) return `block: MBR read WRONG: ${mbr}`;
  const t = await readTable(memoryDisk("test1", gptImage(), counts));
  const gpt = describe(t);
  const wantGpt =
    "gpt 1:2048+2048:C12A7328-F81F-11D2-BA4B-00A0C93EC93B:EFI 2:4096+4005:EBD0A0A2-B9E5-4433-87C0-68B6B72699C7:JSOS data";
  if (gpt !== wantGpt) return `block: GPT read WRONG: ${gpt}`;
  if (t.warnings.join() !== "the primary GPT is bad: the backup is used")
    return `block: GPT warnings WRONG: ${t.warnings.join("; ")}`;
  return "block: partition tables read (MBR with logical partitions; GPT from its backup)";
}

async function cache(): Promise<string> {
  const bytes = new Uint8Array(MIB);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7 + (i >> 9)) & 0xff;
  const original = bytes.slice();
  const counts = { reads: 0, writes: 0 };
  const disk = memoryDisk("test2", bytes, counts);
  const c = disk.cache;
  try {
    // Two readers of the same pages share one request.
    const a = new Uint8Array(10000);
    const b = new Uint8Array(10000);
    await Promise.all([c.read(5000, a), c.read(5000, b)]);
    for (let i = 0; i < a.length; i++)
      if (a[i] !== original[5000 + i] || b[i] !== original[5000 + i])
        return `block: cache read WRONG at byte ${5000 + i}`;
    if (counts.reads !== 1)
      return `block: cache: two readers of the same pages made ${counts.reads} requests`;
    // A write across pages (whole ones and parts of others) stays in the cache.
    const data = new Uint8Array(3 * 4096 + 100).fill(0xa5);
    await c.write(4096 * 10 - 50, data);
    if (counts.writes !== 0 || bytes[4096 * 10] !== original[4096 * 10])
      return "block: cache: a write went to the disk before sync";
    const back = new Uint8Array(data.length + 2);
    await c.read(4096 * 10 - 51, back);
    if (
      back[0] !== original[4096 * 10 - 51] ||
      back[back.length - 1] !== original[4096 * 10 - 50 + data.length] ||
      back[1] !== 0xa5 ||
      back[back.length - 2] !== 0xa5
    )
      return "block: cache: reading back a write WRONG";
    await c.sync();
    for (let i = 0; i < bytes.length; i++) {
      const want =
        i >= 4096 * 10 - 50 && i < 4096 * 10 - 50 + data.length
          ? 0xa5
          : original[i];
      if (bytes[i] !== want)
        return `block: cache: after sync, byte ${i} is ${bytes[i]}, not ${want}`;
    }
    // Pages 9..13 are dirty runs written as one request.
    if ((counts.writes as number) !== 1)
      return `block: cache: sync made ${counts.writes} requests, not 1`;
    // Reading on from where the last read ended reads ahead.
    const before = counts.reads;
    const s = new Uint8Array(4096);
    await c.read(4096 * 100, s);
    await c.read(4096 * 101, s);
    for (let p = 102; p < 110; p++) await c.read(4096 * p, s);
    if (counts.reads - before !== 2)
      return `block: cache: sequential reads made ${counts.reads - before} requests, not 2 (read-ahead)`;
    return "block: cache: shared reads, write-back and read-ahead intact";
  } finally {
    c.drop();
  }
}

/** A RAM disk added like a driver adds a disk: scanned, its partitions disks of their own, all gone when it goes. */
async function registry(): Promise<string> {
  const disk = addRamDisk(mbrImage());
  await partitionsSettled();
  const ours = (): string[] =>
    allDisks()
      .filter((d) => d.name.startsWith("ram"))
      .map((d) => d.name);
  const names = ours().join(" ");
  const parts = disk.partitions.map((p) => `${p.name}:${p.sectors}`).join(" ");
  // A partition reads its own sectors: ram0p5's first is the disk's 4159.
  const first = new Uint8Array(512);
  await disk.partitions[1].read(0, 1, first);
  const raw = new Uint8Array(512);
  await disk.read(4159, 1, raw);
  removeDisk(disk);
  if (parts !== "ram0p1:2048 ram0p5:1985 ram0p6:1985")
    return `block: partitions of a RAM disk WRONG: ${parts}`;
  if (names !== "ram0 ram0p1 ram0p5 ram0p6")
    return `block: disks WRONG: ${names}`;
  if (first.join() !== raw.join())
    return "block: a partition read the wrong sectors";
  if (ours().length !== 0)
    return `block: disks left after removing: ${ours().join(" ")}`;
  return "block: a disk added is scanned, its partitions added (ram0p1, ram0p5, ram0p6) and removed with it";
}

/**
 * What the drivers found: on a disk whose serial is JSOS-SCRATCH (make
 * test's), a write, flush and read back of 300 sectors in its last,
 * unpartitioned MiB, which the driver takes as more than one request; on a
 * CD with a medium, the ISO 9660 volume descriptor (make's ISO).
 */
async function real(): Promise<string[]> {
  const out: string[] = [];
  for (const d of allDisks()) {
    if (d.parent !== null) continue;
    if (
      d.serial === "JSOS-SCRATCH" &&
      d.sectorSize === 512 &&
      d.sectors >= 4096
    ) {
      const n = 300,
        lba = d.sectors - 2048;
      const data = new Uint8Array(n * 512);
      for (let i = 0; i < data.length; i++)
        data[i] = (i * 13 + (i >> 9) * 7 + 1) & 0xff;
      const before = { ...d.stats };
      await d.write(lba, n, data);
      await d.flush();
      const back = new Uint8Array(n * 512);
      await d.read(lba, n, back);
      const mbr = new Uint8Array(512);
      await d.read(0, 1, mbr);
      let same = true;
      for (let i = 0; i < data.length && same; i++) same = data[i] === back[i];
      const requests = d.stats.reads - before.reads - 1;
      if (!same) out.push(`${d.name}: what was written read back WRONG`);
      else if (mbr[510] !== 0x55 || mbr[511] !== 0xaa)
        out.push(`${d.name}: sector 0 has no MBR signature`);
      else
        out.push(
          `${d.name}: wrote, flushed and read back ${n} sectors (${requests} requests of at most ${d.maxSectors})`,
        );
    } else if (d.name.startsWith("sr") && d.sectors > 16) {
      const pvd = new Uint8Array(d.sectorSize);
      await d.read(16, 1, pvd);
      const id = String.fromCharCode(pvd[1], pvd[2], pvd[3], pvd[4], pvd[5]);
      out.push(
        id === "CD001"
          ? `${d.name}: read the ISO 9660 volume descriptor`
          : `${d.name}: sector 16 isn't an ISO 9660 volume descriptor`,
      );
    }
  }
  return out;
}

/** Lines for the boot log. */
export async function blockSelfTest(): Promise<string[]> {
  const out: string[] = [];
  try {
    out.push(...(await real()));
  } catch (e) {
    out.push(`block: a disk failed: ${e instanceof Error ? e.message : e}`);
  }
  for (const test of [tables, cache, registry])
    try {
      out.push(await test());
    } catch (e) {
      out.push(`block: self-test threw ${e instanceof Error ? e.message : e}`);
    }
  return out;
}
