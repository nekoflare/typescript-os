// The disks, for the filesystem's agent (fs/disks.ts), which are this agent's block layer's:
// which there are, as they come and go, and their sectors when it asks.
import { postPeer, setDeviceSettler } from "@/globals";
import { waitFor } from "@/hw/wait";
import { filesAgent, serveBlocks } from "@/fs/client";
import { BLOCK_DONE, DISK } from "@/fs/protocol";
import type { BlockAnswer, BlockRequest, DiskInfo } from "@/fs/protocol";
import { allDisks, allowRoot, onDisk } from "./disk";
import type { Disk } from "./disk";
import { rescan } from "./partition";

const info = (d: Disk, gone = false): DiskInfo => ({
  name: d.name,
  number: d.number,
  sectorSize: d.sectorSize,
  sectors: d.sectors,
  readOnly: d.readOnly,
  partId: d.partition?.id ?? "",
  partScheme: d.partition?.scheme ?? "",
  parted: d.partitions.length > 0,
  description: d.describe(),
  removable: d.removable,
  disk: d.parent?.name ?? d.name,
  gone,
});
/** Tells it what a disk is: there's another one, or other things on it. */
export function tellDisk(d: Disk): void {
  if (filesAgent() >= 0) postPeer(filesAgent(), DISK, info(d));
}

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
  const [id, disk, op] = r;
  let a: BlockAnswer;
  try {
    const d = allDisks().find((x) => x.number === disk);
    if (d === undefined) throw new Error("the disk is gone");
    if (r[2] === "read") {
      const into = new Uint8Array(r[4] * d.sectorSize);
      await d.read(r[3], r[4], into);
      a = [id, "ok", into];
    } else if (r[2] === "write") {
      await d.write(r[3], r[4].length / d.sectorSize, r[4]);
      a = [id, "ok", null];
    } else if (op === "root") {
      const before = d.readOnly;
      allowRoot(d);
      // (It hears of it before the answer.)
      if (d.readOnly !== before) {
        const whole = d.parent ?? d;
        for (const x of [whole, ...whole.partitions]) tellDisk(x);
      }
      a = [id, "ok", null];
    } else {
      if (op === "flush") await d.flush();
      else await rescan(d);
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
    (d) => {
      tellDisk(d);
      // (It's in partitions, then.)
      if (d.parent !== null) tellDisk(d.parent);
    },
    (d) => void postPeer(filesAgent(), DISK, info(d, true)),
  );
}
