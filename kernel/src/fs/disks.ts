// The disks, as the filesystem's agent has them: their drivers are another agent's (the
// one that started this, block/serve.ts), which says which there are and reads and writes
// their sectors when asked. A filesystem on one reads and writes it as a BlockDevice.
import { postPeer } from "@/globals";
import { diskNumber } from "./devices";
import { BLOCK } from "./protocol";
import type { BlockAnswer, BlockRequest, Device, DiskInfo } from "./protocol";
import { identify } from "./driver";
import type { BlockDevice, Contents } from "./driver";

/** The agent that has them. */
const OWNER = 0;

const disks = new Map<string, DiskInfo>();
/** The device made for each (the same each time: a driver may know it again). */
const devices = new Map<string, BlockDevice>();
let nextId = 1;
const asked = new Map<
  number,
  { resolve(v: Uint8Array | null): void; reject(e: unknown): void }
>();

export class DiskError extends Error {}

/** What's on each, as far as it was looked for. */
const found = new Map<string, Promise<Contents | null>>();
/** Who's told when there's another disk, or one less, or other things on one. */
const listeners = new Set<() => void>();
const onNews = (): void => {
  for (const f of [...listeners]) f();
};
/** Called when one is written. */
let onWrite: (name: string, disk: string) => void = () => {};
/** `f` is told when there's another disk, or one less, or other things on one, until what this returns is called. */
export function whenDisks(f: () => void): () => void {
  listeners.add(f);
  return () => void listeners.delete(f);
}
export function whenWritten(f: (name: string, disk: string) => void): void {
  onWrite = f;
}
export const allDisks = (): DiskInfo[] => [...disks.values()];

/** What that agent said of a disk. */
export function diskNews(d: DiskInfo): void {
  devices.delete(d.name);
  found.delete(d.name);
  if (d.gone) disks.delete(d.name);
  else disks.set(d.name, d);
  onNews();
  // (What was read of it may be what was there.)
  if (!d.gone) onWrite(d.name, d.disk);
}
/** Something else may be on a disk, which nobody writes any more: its table is read again, and what's on it looked for. */
export function rewritten(d: DiskInfo): void {
  for (const o of disks.values()) if (o.disk === d.disk) found.delete(o.name);
  if (d.name === d.disk)
    ask([nextId++, d.number, "rescan"]).then(onNews, onNews);
  else onNews();
}
/** What's on a disk (which is looked at once; again if it couldn't be read). */
function contents(d: DiskInfo): Promise<Contents | null> {
  const had = found.get(d.name);
  if (had !== undefined) return had;
  const device = diskDevice(d.name);
  const f =
    device === null || d.parted
      ? Promise.resolve(null)
      : identify(device).catch(() => {
          if (found.get(d.name) === f) found.delete(d.name);
          return null;
        });
  found.set(d.name, f);
  return f;
}
/** All disks and partitions (but for disks that are in partitions), and what's on them. */
export async function listDevices(): Promise<Omit<Device, "mounted">[]> {
  const all = [...disks.values()].filter((d) => !d.parted);
  return Promise.all(
    all.map(async (d) => {
      const c = await contents(d);
      return {
        name: d.name,
        size: d.sectors * d.sectorSize,
        readOnly: d.readOnly,
        removable: d.removable,
        disk: d.disk,
        description: d.description,
        type: c?.type ?? null,
        ownerless: c?.ownerless ?? false,
        label: c?.label ?? "",
        id: c?.id ?? "",
        idKind: c?.idKind ?? "",
      };
    }),
  );
}
/**
 * The disk that `root=` names: /dev/sda2, UUID= (a GPT partition's GUID or a
 * filesystem's UUID: unique either way), MBRID=54534f53-02 (an MBR's
 * partition), FATID=5453-4F53 (a FAT volume) or LABEL=; its name, and what's
 * on it.
 */
export async function findDisk(
  spec: string,
): Promise<{ name: string; type: string } | null> {
  const [, kind, value] = /^(UUID|MBRID|FATID|LABEL)=(.*)$/.exec(spec) ?? [
    "",
    "name",
    spec.replace(/^\/dev\//, ""),
  ];
  const same = (a: string): boolean => a.toLowerCase() === value.toLowerCase();
  for (const d of disks.values()) {
    if (
      d.parted ||
      (kind === "name" && d.name !== value) ||
      (kind === "MBRID" && (d.partScheme !== "mbr" || !same(d.partId)))
    )
      continue;
    const c = await contents(d);
    // (A GPT partition by its GUID, whatever's on it.)
    const partition =
      kind === "UUID" && d.partScheme === "gpt" && same(d.partId);
    if (
      c === null ||
      (kind === "UUID" && !partition && !(c.idKind === "UUID" && same(c.id))) ||
      (kind === "FATID" && !(c.idKind === "FATID" && same(c.id))) ||
      (kind === "LABEL" && c.label !== value)
    )
      continue;
    return { name: d.name, type: c.type };
  }
  return null;
}
/** The root is on that disk, which is about to be mounted: whoever has the disks may keep the others from being written (`disks=root`). */
export async function rootIsOn(name: string): Promise<void> {
  const d = disks.get(name);
  if (d !== undefined) await ask([nextId++, d.number, "root"]);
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
      reject(new DiskError("nobody has the disk"));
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
    number: diskNumber(name),
    blockSize: d.sectorSize,
    blocks: d.sectors,
    readOnly: d.readOnly,
    get gone() {
      return disks.get(name)?.number !== d.number;
    },
    read: async (block, count) =>
      (await ask([nextId++, d.number, "read", block, count]))!,
    write: (block, data) => {
      onWrite(name, d.disk);
      return ask([nextId++, d.number, "write", block, data]).then(() => {});
    },
    flush: async () => void (await ask([nextId++, d.number, "flush"])),
  };
  devices.set(name, dev);
  return dev;
}
