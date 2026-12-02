// The display: the modes the display adapter's driver can set (a driver
// that can registers itself: hw/display/bochs.ts), and the one it is in, in a
// zustand store the desktop follows (its size) and Display Properties
// changes (setDisplayMode). Without such a driver the screen stays as the
// bootloader or a fixed driver (ramfb) left it, and there is one mode.
// The UI scale is here too: screen pixels a logical pixel (fb.c enlarges
// what is drawn), so the desktop is the mode's size divided by it.
//
// The driver programs the device and says where the framebuffer is; what
// draws to it (fb.c's mode) is agent 0's, set here. Drivers run in agents
// of their own (hw/agent.ts): there, an adapter registered is registered
// in agent 0, whose modes are set by calls to the driver's agent.
import {
  fbAddress,
  fbScale,
  fbScreenHeight,
  fbScreenWidth,
  fbSetMode,
} from "jsos:intrinsics";
import { create } from "zustand";
import { refreshScreen, screen } from "./fb";
import { bootScreen } from "./hw/driver-agent";
import { askNow, handle, isDriverAgent, tell } from "./hw/link";
import { clampPointer } from "./input";

/** A mode: so many pixels across and down, `bpp` bits a pixel (32, 24, 16, 15, or indexed: 8 or 4). */
export type Mode = { width: number; height: number; bpp: number };

/** Where a mode's pixels are: a framebuffer at `address`, `pitch` bytes a row. */
export type Framebuffer = { address: number; pitch: number };

export type DisplayAdapter = {
  /** What Windows would call it ("Standard VGA (Bochs display)"). */
  name: string;
  /** The modes it can set, smallest first. */
  modes: Mode[];
  /** Puts the device in one: where its pixels are, or null if it didn't take. */
  set(m: Mode): Framebuffer | null;
};

/** The screen the bootloader left (where a display adapter takes over), or null. */
export function bootFramebuffer(): {
  address: number;
  width: number;
  height: number;
} | null {
  if (isDriverAgent()) return bootScreen();
  return screen() !== null
    ? { address: fbAddress(), width: fbScreenWidth(), height: fbScreenHeight() }
    : null;
}

export type DisplayState = {
  /** The screen's size and depth now. */
  mode: Mode;
  /** The driver that can change it, or null. */
  adapter: DisplayAdapter | null;
  /** The UI scale, in percent: 200 draws each logical pixel as 2x2 of the screen's. */
  scale: number;
  /** The desktop's size in logical pixels: the mode's divided by the scale. */
  size: { width: number; height: number };
};

const fallback = (): Mode => ({
  width: fbScreenWidth(),
  height: fbScreenHeight(),
  bpp: 32,
});

const logical = (): { width: number; height: number } => {
  const s = screen();
  return { width: s ? s.width : 0, height: s ? s.height : 0 };
};

export const useDisplay = create<DisplayState>()(() => ({
  mode: fallback(),
  adapter: null,
  scale: fbScale(),
  size: logical(),
}));

/** The scales Display Properties offers, in percent. */
export const SCALES = [100, 125, 150, 200, 250, 300, 400];

/**
 * Whether `percent` leaves a desktop big enough to use on a screen in mode
 * `m`: on a landscape screen (a monitor's) at least 640x480, where Display
 * Properties fits to undo it; on a portrait one (a phone's) at least 360
 * logical pixels a side.
 */
export function usableScale(
  m: { width: number; height: number },
  percent: number,
): boolean {
  if (percent === 100) return true;
  const w = (m.width * 100) / percent;
  const h = (m.height * 100) / percent;
  return m.height > m.width ? Math.min(w, h) >= 360 : w >= 640 && h >= 480;
}

/**
 * The scale a screen this size gets when nothing says otherwise: a
 * portrait one is taken for a phone's (a 1080x2400 one at about 400 dpi,
 * where 100% is a quarter of a monitor's size), scaled to about 360
 * logical pixels across; a landscape one is left at 100% (a monitor's,
 * or a VM's window, whose size says nothing about its dpi).
 */
export function autoScale(width: number, height: number): number {
  if (width <= 0 || height <= width) return 100;
  return Math.max(100, Math.min(400, Math.round(width / 360) * 100));
}

/**
 * The UI scale from now on (100 to 400 percent): fb.c's back buffer
 * becomes the new logical screen, fb.ts takes it, the pointer stays on it
 * and the store says so (the desktop lays itself out again at the new
 * size, repainted whole).
 */
export function setDisplayScale(percent: number): void {
  const before = fbScale();
  const now = fbScale(Math.round(percent));
  if (now === before) return;
  refreshScreen();
  clampPointer();
  useDisplay.setState({ scale: now, size: logical() });
}

/** There's a screen now, where there was none when this started: a driver without modes attached it. */
export function screenAttached(): void {
  refreshScreen();
  useDisplay.setState({ mode: fallback(), size: logical() });
}

/**
 * A driver that can set modes, in mode `now`: `fb` if it just set it (the
 * screen is that from now on), null if it's the bootloader's.
 */
export function registerDisplayAdapter(
  a: DisplayAdapter,
  now: Mode,
  fb: Framebuffer | null,
): void {
  if (isDriverAgent()) {
    adapters.set(++lastRemote, a);
    tell(0, "display.adapter", lastRemote, a.name, a.modes, now, fb);
    return;
  }
  if (fb !== null && !show(now, fb))
    throw new Error(
      `fb.c won't take ${now.width}x${now.height} at ${now.bpp} bits`,
    );
  useDisplay.setState({ adapter: a, mode: now, size: logical() });
}

/** Draws to `fb`, in mode `m`, from now on. */
function show(m: Mode, fb: Framebuffer): boolean {
  if (!fbSetMode(fb.address, m.width, m.height, fb.pitch, m.bpp)) return false;
  refreshScreen();
  return true;
}

let lastRemote = 0;
/** In a driver's agent: its adapters, by their numbers. */
const adapters = new Map<number, DisplayAdapter>();
const SET_MS = 2000;

handle("display.set", (_from, id: number, m: Mode) => {
  const a = adapters.get(id);
  if (a === undefined) throw new Error(`no display adapter ${id} here`);
  return a.set(m);
});

handle(
  "display.adapter",
  (
    from,
    id: number,
    name: string,
    modes: Mode[],
    now: Mode,
    fb: Framebuffer | null,
  ) => {
    registerDisplayAdapter(
      {
        name,
        modes,
        set: (m) =>
          askNow(from, "display.set", [id, m], SET_MS) as Framebuffer | null,
      },
      now,
      fb,
    );
  },
);

export const sameMode = (a: Mode, b: Mode): boolean =>
  a.width === b.width && a.height === b.height && a.bpp === b.bpp;

/**
 * Puts the display in mode `m`: the driver sets it, fb.ts takes the new
 * screen, the pointer stays on it, and the store says so (the desktop lays
 * itself out again at the new size). False if there is no driver or it
 * couldn't.
 */
export function setDisplayMode(m: Mode): boolean {
  const { adapter, mode } = useDisplay.getState();
  if (adapter === null) return false;
  if (sameMode(m, mode)) return true;
  let fb: Framebuffer | null = null;
  try {
    fb = adapter.set(m);
  } catch {
    // (Its agent didn't answer.)
  }
  if (fb === null || !show(m, fb)) return false;
  clampPointer();
  useDisplay.setState({ mode: { ...m }, size: logical() });
  return true;
}
