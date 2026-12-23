// The display, a driver's side: what a display adapter's driver tells of
// itself, from the agent it runs in, and is asked there. Agent 0's side,
// which has the screen, is display.ts.
import { bootScreen } from "./hw/driver-agent";
import { handle, tell } from "./hw/link";
import type { Monitor } from "./hw/display/edid";

/** A mode: so many pixels across and down, `bpp` bits a pixel (32, 24, 16, 15, or indexed: 8 or 4). */
export type Mode = {
  width: number;
  height: number;
  bpp: number;
  /** Pictures a second, to a thousandth: where the driver knows, which has a mode for each rate of a size then. */
  rate?: number;
};

/** Where a mode's pixels are: a framebuffer at `address`, `pitch` bytes a row. */
export type Framebuffer = { address: number; pitch: number };

export type DisplayAdapter = {
  /** What Windows would call it ("Standard VGA (Bochs display)"). */
  name: string;
  /** Its driver's source, for Display Properties ("drivers/bochs-display/bochs.ts"). */
  file: string;
  /** The modes it can set, smallest first (and the slowest of a size). */
  modes: Mode[];
  /** The mode it would rather be in (its monitor's, a VM's window's), if it says. */
  preferred?: Mode;
  /** The monitor on it, as its EDID says, if it does. */
  monitor?: Monitor;
  /** Puts the device in one: where its pixels are, or null if it didn't take (in a driver's agent, maybe later). */
  set(m: Mode): Framebuffer | null | Promise<Framebuffer | null>;
  /** Screen pixels [x0, x1) x [y0, y1) were written: for a device that has to be told. */
  flush?(x0: number, y0: number, x1: number, y1: number): void;
  /** A pointer it draws itself. */
  cursor?: HardwareCursor;
};

/** A pointer a display adapter draws (a cursor plane), in screen pixels. */
export type HardwareCursor = {
  /** The biggest image it takes, pixels a side. */
  size: number;
  /** The pointer looks like this: w x h straight-alpha 0xAARRGGBB pixels, the hot spot at (hx, hy). */
  image(
    pixels: Uint32Array,
    w: number,
    h: number,
    hx: number,
    hy: number,
  ): void;
  /** The hot spot is at (x, y), shown; with no arguments, hidden. */
  move(x?: number, y?: number): void;
};

/** The screen the bootloader left (where a display adapter takes over), and whose memory it's in (a PCI function's path; null: RAM's), or null. */
export const bootFramebuffer = bootScreen;

/** The desktop areas display adapters offer (Windows 95's steps, and a few wide ones), where they fit. */
export const STANDARD_SIZES: [number, number][] = [
  [640, 480],
  [800, 600],
  [1024, 768],
  [1152, 864],
  [1280, 720],
  [1280, 800],
  [1280, 960],
  [1280, 1024],
  [1440, 900],
  [1600, 900],
  [1600, 1200],
  [1680, 1050],
  [1920, 1080],
  [1920, 1200],
];

/** An adapter as a driver's agent describes it to agent 0. */
export type RemoteAdapter = {
  name: string;
  file: string;
  modes: Mode[];
  preferred: Mode | undefined;
  monitor: Monitor | undefined;
  /** Whether it's told what was written. */
  flush: boolean;
  /** Its cursor plane's size, 0 without one. */
  cursor: number;
  now: Mode;
  fb: Framebuffer | null;
};

let last = 0;
/** This agent's adapters, by their numbers. */
const adapters = new Map<number, DisplayAdapter>();

/**
 * A driver that can set modes, in mode `now`: `fb` if it just set it (the
 * screen is that from now on), null if it's the bootloader's.
 */
export function registerDisplayAdapter(
  a: DisplayAdapter,
  now: Mode,
  fb: Framebuffer | null,
): void {
  adapters.set(++last, a);
  tell(0, "display.adapter", last, {
    name: a.name,
    file: a.file,
    modes: a.modes,
    preferred: a.preferred,
    monitor: a.monitor,
    flush: a.flush !== undefined,
    cursor: a.cursor?.size ?? 0,
    now,
    fb,
  } satisfies RemoteAdapter);
}

/** An adapter's modes are these now, it would rather be in `preferred`, and its monitor is `monitor`: the display follows, unless another mode was chosen. */
export function displayModesChanged(
  a: DisplayAdapter,
  modes: Mode[],
  preferred: Mode | undefined,
  monitor: Monitor | undefined,
): void {
  for (const [id, x] of adapters)
    if (x === a) tell(0, "display.modes", id, modes, preferred, monitor);
}

handle("display.set", (_from, id: number, m: Mode) => {
  const a = adapters.get(id);
  if (a === undefined) throw new Error(`no display adapter ${id} here`);
  return a.set(m);
});
handle("display.flush", (_from, id: number, r: number[]) => {
  adapters.get(id)?.flush?.(r[0], r[1], r[2], r[3]);
});
handle(
  "display.cursor",
  (
    _from,
    id: number,
    px: Uint32Array,
    w: number,
    h: number,
    hx: number,
    hy: number,
  ) => {
    adapters.get(id)?.cursor?.image(px, w, h, hx, hy);
  },
);
handle("display.move", (_from, id: number, x?: number, y?: number) => {
  const c = adapters.get(id)?.cursor;
  if (c === undefined) return;
  if (x === undefined) c.move();
  else c.move(x, y);
});
