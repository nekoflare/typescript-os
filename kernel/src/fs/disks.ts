// The disks, as the filesystem's agent has them: their drivers are another agent's (the
// one that started this, block/serve.ts), which says which there are and reads and writes
// their sectors when asked. A filesystem on one reads and writes it as a BlockDevice.
import { postPeer } from "../globals";
import { BLOCK } from "./protocol";
import type { BlockAnswer, BlockRequest, DiskInfo } from "./protocol";
import type { BlockDevice } from "./driver";

/** The agent that has them. */
const OWNER = 0;

const disks = new Map<string, DiskInfo>();
/** The device made for each (the same each time: a driver may know it again). */
const devices = new Map<string, BlockDevice>();
let nextId = 1;
const asked = new Map<number, { resolve(v: Uint8Array | null): void; reject(e: unknown): void }>();

export class DiskError extends Error {}

/** What that agent said of a disk. */
export function diskNews(d: DiskInfo): void {
  devices.delete(d.name);
  if (d.gone) disks.delete(d.name);
  else disks.set(d.name, d);
}
/** Its answer to a request. */
export function diskAnswer([id, how, what]: BlockAnswer): void {
  const p = asked.get(id);
  asked.delete(id);
  if (how === "ok") p?.resolve(what);
  else p?.reject(new DiskError(what));
}

function ask(r: BlockRequest): Promise<Uint8Array | null> {
  return new Promise((resolve, reject) => {
    asked.set(r[0], { resolve, reject });
    if (!postPeer(OWNER, BLOCK, r)) {
      asked.delete(r[0]);
      reject(new DiskError(`${r[1]}: nobody has it`));
    }
  });
}

/** A disk by its name ("sda1", or "/dev/sda1"), as a BlockDevice of its sectors; null if there's none. */
export function diskDevice(source: string): BlockDevice | null {
  const name = source.startsWith("/dev/") ? source.slice(5) : source;
  const d = disks.get(name);
  if (d === undefined) return null;
  const had = devices.get(name);
  if (had !== undefined) return had;
  const dev: BlockDevice = {
    blockSize: d.sectorSize,
    blocks: d.sectors,
    readOnly: d.readOnly,
    read: async (block, count) => (await ask([nextId++, name, "read", block, count]))!,
    write: async (block, data) => void (await ask([nextId++, name, "write", block, data])),
    flush: async () => void (await ask([nextId++, name, "flush"])),
  };
  devices.set(name, dev);
  return dev;
}
