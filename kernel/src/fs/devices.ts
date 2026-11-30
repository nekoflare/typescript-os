// The device nodes a system has, by their numbers: what's behind each is whoever's that
// opens it (the POSIX kernel's, posix/devices.ts).

/** A device's number, of its major and minor ones. */
export const device = (major: number, minor: number): number => (major << 8) | (minor & 0xff) | ((minor & ~0xff) << 12);
export const major = (rdev: number): number => (rdev >>> 8) & 0xfff;
export const minor = (rdev: number): number => (rdev & 0xff) | ((rdev >>> 12) & ~0xff);

/** Memory's, the terminals', and pseudo-terminals' (a minor number for each). */
export const MEMORY = 1;
export const TERMINAL = 2;
export const PTS = 136;

export const NULL = device(MEMORY, 1);
export const ZERO = device(MEMORY, 2);
export const RANDOM = device(MEMORY, 3);
export const URANDOM = device(MEMORY, 4);
export const CONSOLE = device(TERMINAL, 1);
export const TTY = device(TERMINAL, 2);
/** posix_openpt's. */
export const MASTER = device(5, 2);

/** The group terminals are for writing to. */
export const TTY_GROUP = 5;

/** What's in /dev: name, permissions, number, group. */
export const DEVICES: readonly (readonly [string, number, number, number])[] = [
  ["null", 0o666, NULL, 0],
  ["zero", 0o666, ZERO, 0],
  ["random", 0o666, RANDOM, 0],
  ["urandom", 0o666, URANDOM, 0],
  ["console", 0o600, CONSOLE, 0],
  ["tty", 0o666, TTY, TTY_GROUP],
];
