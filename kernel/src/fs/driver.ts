// The filesystems there are: a driver says how it's called, and makes a FileSystem
// when one is mounted. vnode.ts says what that is made of. To add one: write its file,
// and import it in drivers.ts.
import { fail } from "./errors";
import type { Frames } from "./frames";
import type { FileSystem } from "./vnode";

/** What a filesystem that isn't just in memory is kept on. */
export interface BlockDevice {
  readonly blockSize: number;
  /** How many blocks it has. */
  readonly blocks: number;
  /** It can't be written. */
  readonly readOnly?: boolean;
  read(block: number, count: number): Promise<Uint8Array>;
  write(block: number, data: Uint8Array): Promise<void>;
  /** Settles once all that was written would survive the power going. */
  flush(): Promise<void>;
}

/** What mount was told besides (mode=755). */
export type Options = Readonly<Record<string, string>>;

export interface Driver {
  readonly name: string;
  /**
   * Makes a filesystem of what's on `device` (null: it's on nothing). It may throw a
   * Wait, as the filesystem's methods may, or an FsError: EINVAL where that isn't its
   * kind, ENODEV where it needs a device and there's none.
   */
  mount(device: BlockDevice | null, options: Options, frames: Frames): FileSystem;
}

const drivers = new Map<string, Driver>();

export function registerDriver(d: Driver): void {
  drivers.set(d.name, d);
}

export function makeFileSystem(type: string, device: BlockDevice | null, options: Options, frames: Frames): FileSystem {
  return (drivers.get(type) ?? fail("ENODEV")).mount(device, options, frames);
}
