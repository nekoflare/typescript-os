// The devices every system has, by their numbers. Memory's are the same for whoever opens
// them, natively or not (here); what's behind the others is the POSIX kernel's
// (posix/devices.ts). Disks are devfs.ts's.

/** A device's number, of its major and minor ones. */
export const device = (major: number, minor: number): number =>
  (major << 8) | (minor & 0xff) | ((minor & ~0xff) << 12);
export const major = (rdev: number): number => (rdev >>> 8) & 0xfff;
export const minor = (rdev: number): number =>
  (rdev & 0xff) | ((rdev >>> 12) & ~0xff);

/** Memory's, the terminals', disks' (block devices), sound's, pseudo-terminals' (a minor number for each), serial ports' (CDC ACM's, converters'), and GPUs' (posix/drm.ts). */
export const MEMORY = 1;
export const TERMINAL = 2;
export const DISK = 3;
export const SOUND = 4;
export const PTS = 136;
export const SERIAL_ACM = 166;
export const SERIAL_USB = 188;
export const DRM = 226;

/** A serial port's number, by its name ("ttyUSB0"), or null if that isn't one's. */
export function serialNumber(name: string): number | null {
  const m = /^tty(USB|ACM)(\d{1,3})$/.exec(name);
  if (m === null) return null;
  return device(m[1] === "USB" ? SERIAL_USB : SERIAL_ACM, Number(m[2]));
}
/** The name of the serial port of a number, or null if it isn't one's. */
export function serialName(rdev: number): string | null {
  const m = major(rdev);
  if (m !== SERIAL_USB && m !== SERIAL_ACM) return null;
  return `tty${m === SERIAL_USB ? "USB" : "ACM"}${minor(rdev)}`;
}

export const NULL = device(MEMORY, 1);
export const ZERO = device(MEMORY, 2);
export const RANDOM = device(MEMORY, 3);
export const URANDOM = device(MEMORY, 4);
export const FULL = device(MEMORY, 5);
export const CONSOLE = device(TERMINAL, 1);
export const TTY = device(TERMINAL, 2);
/** posix_openpt's: whoever opens it has a new pseudo-terminal. */
export const MASTER = device(5, 2);

const disks = new Map<string, number>();
/** A disk's number, by its name: one that's there again has the same again. */
export function diskNumber(name: string): number {
  let n = disks.get(name);
  if (n === undefined) disks.set(name, (n = disks.size));
  return device(DISK, n);
}

/** The group terminals are for writing to. */
export const TTY_GROUP = 5;

/** What's in /dev: name, permissions, number, group. */
export const DEVICES: readonly (readonly [string, number, number, number])[] = [
  ["null", 0o666, NULL, 0],
  ["zero", 0o666, ZERO, 0],
  ["random", 0o666, RANDOM, 0],
  ["urandom", 0o666, URANDOM, 0],
  ["full", 0o666, FULL, 0],
  ["console", 0o600, CONSOLE, 0],
  ["tty", 0o666, TTY, TTY_GROUP],
  ["ptmx", 0o666, MASTER, TTY_GROUP],
];

/** Reads one of memory's devices: how much (undefined: it isn't one). */
export function readMemory(
  rdev: number,
  out: Uint8Array,
  random: (out: Uint8Array) => void,
): number | undefined {
  switch (rdev) {
    case NULL:
      return 0;
    case ZERO:
    case FULL:
      out.fill(0);
      return out.length;
    case RANDOM:
    case URANDOM:
      random(out);
      return out.length;
  }
  return undefined;
}
/** Writes to one: how much (-1: there's no room in it; undefined: it isn't one). */
export function writeMemory(
  rdev: number,
  data: Uint8Array,
): number | undefined {
  if (rdev === FULL) return data.length === 0 ? 0 : -1;
  return major(rdev) === MEMORY && minor(rdev) <= minor(URANDOM)
    ? data.length
    : undefined;
}
