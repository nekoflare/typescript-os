// The filesystems there are: a driver says how it's called, and makes a FileSystem
// when one is mounted. vnode.ts says what that is made of. To add one: write its file,
// and import it in drivers.ts.
import { fail } from "./errors";
import type { Frames } from "./frames";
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
  read(block: number, count: number): Promise<Uint8Array>;
  write(block: number, data: Uint8Array): Promise<void>;
  /** Settles once all that was written would survive the power going. */
  flush(): Promise<void>;
  /** Something was written to it since flush() last worked. */
  readonly unkept?: boolean;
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
  /** Whether what begins like that (IDENTIFY_BYTES, at the most), on a device of so many bytes, is its kind: what it calls itself then. */
  identify?(head: Uint8Array, bytes: number): Identity | null;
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

/** What's on a device (null: nothing that's known). */
export async function identify(device: BlockDevice): Promise<Contents | null> {
  const bytes = device.blocks * device.blockSize;
  const head = await device.read(
    0,
    Math.ceil(Math.min(IDENTIFY_BYTES, bytes) / device.blockSize),
  );
  for (const d of drivers.values()) {
    const found = d.identify?.(head, bytes) ?? null;
    if (found !== null)
      return { type: d.name, ownerless: d.ownerless === true, ...found };
  }
  return null;
}

export function makeFileSystem(
  type: string,
  device: BlockDevice | null,
  options: Options,
  frames: Frames,
): FileSystem {
  const fs = (drivers.get(type) ?? fail("ENODEV")).mount(
    device,
    options,
    frames,
  );
  fs.dev = device?.number ?? fs.dev;
  return fs;
}
