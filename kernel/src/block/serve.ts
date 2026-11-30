// The disks, for the filesystem's agent (fs/disks.ts), which are this agent's block layer's:
// which there are, as they come and go, and their sectors when it asks. And what's on
// them that it can mount, mounted under /mnt as they're found.
import { print } from "jsos:intrinsics";
import { postPeer, setDeviceSettler } from "../globals";
import { waitFor } from "../hw/wait";
import { Files, filesAgent, serveBlocks } from "../fs/client";
import { BLOCK_DONE, DISK } from "../fs/protocol";
import type { BlockAnswer, BlockRequest, DiskInfo } from "../fs/protocol";
import { parseBoot } from "../fs/fat/layout";
import { allDisks, diskLog, findDisk, onDisk } from "./disk";
import type { Disk } from "./disk";

const info = (d: Disk, gone = false): DiskInfo => ({ name: d.name, sectorSize: d.sectorSize, sectors: d.sectors, readOnly: d.readOnly, gone });

/** The answers being worked out. */
const working = new Set<Promise<void>>();
/** How long the scripted session waits for a disk (ms). */
const SETTLE_MS = 10000;

/** Answers a request, as one of `working` until it's done. */
function serve(r: BlockRequest): void {
  const p = answer(r);
  working.add(p);
  void p.finally(() => working.delete(p));
}

async function answer(r: BlockRequest): Promise<void> {
  const [id, name, op] = r;
  let a: BlockAnswer;
  try {
    const d = findDisk(name);
    if (d === null) throw new Error(`${name}: no such disk`);
    if (r[2] === "read") {
      const into = new Uint8Array(r[4] * d.sectorSize);
      await d.read(r[3], r[4], into);
      a = [id, "ok", into];
    } else if (r[2] === "write") {
      await d.write(r[3], r[4].length / d.sectorSize, r[4]);
      a = [id, "ok", null];
    } else {
      await d.flush();
      a = [id, "ok", null];
    }
  } catch (e) {
    a = [id, "error", `${op}: ${e instanceof Error ? e.message : String(e)}`];
  }
  postPeer(filesAgent(), BLOCK_DONE, a);
}

/** Tells the filesystem's agent of the disks, and answers it. */
export function serveDisks(): void {
  serveBlocks((r) => serve(r as BlockRequest));
  // The scripted session's loop runs no interrupts: it waits here for what the disks were asked.
  setDeviceSettler(() => {
    if (working.size === 0) return false;
    waitFor(Promise.all(working), SETTLE_MS);
    return true;
  });
  onDisk(
    (d) => void postPeer(filesAgent(), DISK, info(d)),
    (d) => void postPeer(filesAgent(), DISK, info(d, true)),
  );
}

/** Whether a disk (a partition, or one without any) has a FAT filesystem. */
async function isFat(d: Disk): Promise<boolean> {
  if (d.partitions.length > 0 || d.size < 512 * 8 || d.sectorSize > 4096) return false;
  const b = new Uint8Array(d.sectorSize);
  await d.read(0, 1, b);
  return b[510] === 0x55 && b[511] === 0xaa && typeof parseBoot(b, d.size) !== "string";
}

/**
 * Mounts what can be of the disks there are, each on /mnt/NAME: FAT, which has no owners,
 * as everybody's to read and write (but not to run). Once the partition tables are read.
 */
export async function automount(): Promise<void> {
  const files = new Files({ uid: 0, gid: 0, groups: [] });
  const mounted = new Set((await files.mounts()).map((m) => m.source));
  for (const d of [...allDisks()].sort((x, y) => (x.name < y.name ? -1 : 1))) {
    if (mounted.has(`/dev/${d.name}`)) continue;
    try {
      if (!(await isFat(d))) continue;
      const path = `/mnt/${d.name}`;
      await files.mkdirs(path);
      await files.mount("vfat", `/dev/${d.name}`, path, { uid: "0", gid: "0", dmask: "000", fmask: "111" });
    } catch (e) {
      diskLog(d.name, `not mounted: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
}

/** Unmounts what's mounted from disks (what's in use is only synced): before the power goes, or the scripted session ends. */
export async function unmountDisks(): Promise<void> {
  const files = new Files({ uid: 0, gid: 0, groups: [] });
  for (const m of await files.mounts()) {
    if (!m.source.startsWith("/dev/")) continue;
    try {
      await files.umount(m.path);
    } catch (e) {
      print(`${m.source}: not unmounted (${e instanceof Error ? e.message : String(e)}): only synced`);
      await files.sync().catch(() => {});
    }
  }
}
