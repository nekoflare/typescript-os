// The disk the browser keeps (on the web only: platform/web/disk.ts), as sda: an ext2 over
// all of it, made the first time, that the root is on.
import { print, wallClock } from "jsos:intrinsics";
import { formatExt2 } from "@/fs/ext2/mkfs";
import { SUPER_AT, SUPER_BYTES, identity } from "@/fs/ext2/layout";
import { addDisk } from "./disk";

type Kept = {
  readonly blockSize: number;
  readonly blocks: number;
  read(block: number, count: number, into: Uint8Array): void;
  write(block: number, count: number, data: Uint8Array): void;
  flush(): void;
};

/** Adds it; how root= names what's on it, or null if there's none. */
export async function startKeptDisk(): Promise<string | null> {
  // (Or why there's none.)
  const kept = (globalThis as { keptDisk?: Kept | string }).keptDisk;
  if (kept === undefined) return null;
  if (typeof kept === "string") {
    print(`disk: the browser doesn't keep one: ${kept}`);
    return null;
  }
  const disk = addDisk(null, "sd", {
    sectorSize: kept.blockSize,
    sectors: kept.blocks,
    // An ext2 is on all of it.
    partitioned: false,
    model: "Browser storage",
    read: async (lba, count, into) => kept.read(lba, count, into),
    write: async (lba, count, data) => kept.write(lba, count, data),
    flush: async () => kept.flush(),
    describe: () => "The disk the browser keeps",
  });
  const head = new Uint8Array(
    Math.ceil((SUPER_AT + SUPER_BYTES) / disk.sectorSize) * disk.sectorSize,
  );
  await disk.read(0, head.length / disk.sectorSize, head);
  // Only one that never had anything on it is formatted.
  if (head.every((b) => b === 0)) {
    const uuid = crypto.getRandomValues(new Uint8Array(16));
    uuid[6] = (uuid[6] & 0x0f) | 0x40;
    uuid[8] = (uuid[8] & 0x3f) | 0x80;
    await formatExt2(disk, { uuid, label: "TSOS", at: wallClock() });
    await disk.read(0, head.length / disk.sectorSize, head);
  }
  return `UUID=${identity(head.subarray(SUPER_AT)).id}`;
}
