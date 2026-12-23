// The filesystems there are: a driver says how it's called, and makes a FileSystem
// when one is mounted. vnode.ts says what that is made of. To add one: write its file,
// and import it in drivers.ts. (One in a DLL, which isn't there yet as the filesystem's
// agent starts, is import()ed once it's wanted: registerLater.)
import { fail } from "./errors";
import type { Frames } from "./frames";
import { Wait } from "./vnode";
import type { FileSystem } from "./vnode";

/** What a filesystem that isn't just in memory is kept on. */
export interface BlockDevice {
  /** Its number in /dev, which is the filesystem's, too (none: it isn't there). */
  readonly number?: number;
  readonly blockSize: number;
  /** How many blocks it has. */
  readonly blocks: number;
  /** It can't be written. */
  readonly readOnly?: boolean;
  /** It isn't there any more, and never will be again (what comes in its place is another one). */
  readonly gone?: boolean;
  read(block: number, count: number): Promise<Uint8Array>;
  write(block: number, data: Uint8Array): Promise<void>;
  /** Settles once all that was written would survive the power going. */
  flush(): Promise<void>;
}

/** What mount was told besides (mode=755). */
export type Options = Readonly<Record<string, string>>;

export interface Driver {
  readonly name: string;
  /** Files have no owners there: they're all whose the options uid and gid say, with permissions without what umask (or dmask and fmask) says. */
  readonly ownerless?: boolean;
  /**
   * Makes a filesystem of what's on `device` (null: it's on nothing). It may throw a
   * Wait, as the filesystem's methods may, or an FsError: EINVAL where that isn't its
   * kind, ENODEV where it needs a device and there's none.
   */
  mount(
    device: BlockDevice | null,
    options: Options,
    frames: Frames,
  ): FileSystem;
  /** Whether what begins like that (IDENTIFY_BYTES, at the most), on a device of so many bytes, is its kind: what it calls itself then. `read` gives what else of it that takes. */
  identify?(
    head: Uint8Array,
    bytes: number,
    read: (at: number, length: number) => Promise<Uint8Array>,
  ): Identity | null | Promise<Identity | null>;
}
/**
 * What a filesystem calls itself: its label, and its ID, of its kind: UUID, a
 * real one (ext2's); FATID, a FAT volume's ("5453-4F53"); "" for none. Each is
 * named so in root= and /etc/fstab, never one as another.
 */
export type IdKind = "UUID" | "FATID" | "";
export type Identity = { label: string; id: string; idKind: IdKind };
/** What's on a device: its driver's name, whether that's ownerless, and what it calls itself. */
export type Contents = Identity & { type: string; ownerless: boolean };
export const IDENTIFY_BYTES = 4096;

const drivers = new Map<string, Driver>();

export function registerDriver(d: Driver): void {
  drivers.set(d.name, d);
}

/** Those that aren't there until they're wanted. */
type Later = {
  load: () => Promise<unknown>;
  loading: Promise<void> | null;
  /** Why it couldn't be had, until somebody hears of it. */
  why: Error | null;
};
const later = new Map<string, Later>();

/**
 * A driver that `load` import()s, and which registers itself then, when a
 * filesystem of its kind is first mounted. (It isn't asked what's on a disk.)
 */
export function registerLater(name: string, load: Later["load"]): void {
  later.set(name, { load, loading: null, why: null });
}
/** The driver of that name; throws a Wait while it's being had. */
function driverOf(name: string): Driver {
  const d = drivers.get(name);
  if (d !== undefined) return d;
  const l = later.get(name) ?? fail("ENODEV");
  if (l.why !== null) {
    // (It's tried again the next time.)
    const { why } = l;
    l.why = null;
    throw why;
  }
  l.loading ??= l
    .load()
    .then(
      () => {
        if (!drivers.has(name)) l.why = new Error(`no driver for ${name}`);
      },
      (e: unknown) => {
        l.why = e instanceof Error ? e : new Error(String(e));
      },
    )
    .then(() => {
      l.loading = null;
    });
  throw new Wait(l.loading);
}

/** What's on a device (null: nothing that's known). */
export async function identify(device: BlockDevice): Promise<Contents | null> {
  const bs = device.blockSize;
  const bytes = device.blocks * bs;
  const read = async (at: number, length: number): Promise<Uint8Array> => {
    const first = Math.floor(at / bs);
    const b = await device.read(first, Math.ceil((at + length) / bs) - first);
    return b.slice(at - first * bs, at - first * bs + length);
  };
  const head = await device.read(
    0,
    Math.ceil(Math.min(IDENTIFY_BYTES, bytes) / bs),
  );
  for (const d of drivers.values()) {
    const found = (await d.identify?.(head, bytes, read)) ?? null;
    if (found !== null)
      return { type: d.name, ownerless: d.ownerless === true, ...found };
  }
  return null;
}

/** What's being read of devices, for drivers to mount them, and by what. */
const loading = new WeakMap<
  BlockDevice,
  {
    load: unknown;
    ready: Promise<void>;
    done?: { of: unknown };
    failed?: { why: unknown };
  }
>();

/** What `load` reads of a device, which a driver needs before it can mount it: a Wait until it's there. */
export function loaded<T>(
  device: BlockDevice,
  load: (device: BlockDevice) => Promise<T>,
): T {
  let l = loading.get(device);
  if (l?.load !== load) {
    const state: NonNullable<typeof l> = { load, ready: Promise.resolve() };
    state.ready = load(device).then(
      (of) => void (state.done = { of }),
      (why: unknown) => void (state.failed = { why }),
    );
    loading.set(device, (l = state));
  }
  if (l.done === undefined && l.failed === undefined) throw new Wait(l.ready);
  loading.delete(device);
  if (l.failed !== undefined) throw l.failed.why;
  return l.done!.of as T;
}
/** A device is written: what was read of it, for a mount that didn't come to be, isn't what's there. */
export function unloaded(device: BlockDevice): void {
  loading.delete(device);
}

export function makeFileSystem(
  type: string,
  device: BlockDevice | null,
  options: Options,
  frames: Frames,
): FileSystem {
  const fs = driverOf(type).mount(device, options, frames);
  fs.dev = device?.number ?? fs.dev;
  return fs;
}
