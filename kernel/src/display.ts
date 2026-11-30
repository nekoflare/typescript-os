// The display: the modes the display adapter's driver can set (a driver
// that can registers itself: hw/bochs.ts), and the one it is in, in a
// zustand store the desktop follows (its size) and Display Properties
// changes (setDisplayMode). Without such a driver the screen stays as the
// bootloader or a fixed driver (ramfb) left it, and there is one mode.
// The UI scale is here too: screen pixels a logical pixel (fb.c enlarges
// what is drawn), so the desktop is the mode's size divided by it.
import { fbScale, fbScreenHeight, fbScreenWidth } from "jsos:intrinsics";
import { create } from "zustand";
import { refreshScreen, screen } from "./fb";
import { clampPointer } from "./input";

/** A mode: so many pixels across and down, `bpp` bits a pixel (32, 24, 16, 15, or indexed: 8 or 4). */
export type Mode = { width: number; height: number; bpp: number };

export type DisplayAdapter = {
  /** What Windows would call it ("Standard VGA (Bochs display)"). */
  name: string;
  /** The modes it can set, smallest first. */
  modes: Mode[];
  /** Sets one (on the screen at once: fbSetMode); false if it didn't take. */
  set(m: Mode): boolean;
};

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

const fallback = (): Mode => ({ width: fbScreenWidth(), height: fbScreenHeight(), bpp: 32 });

const logical = (): { width: number; height: number } => {
  const s = screen();
  return { width: s ? s.width : 0, height: s ? s.height : 0 };
};

export const useDisplay = create<DisplayState>()(() => ({ mode: fallback(), adapter: null, scale: fbScale(), size: logical() }));

/** The scales Display Properties offers, in percent. */
export const SCALES = [100, 125, 150, 200, 250, 300, 400];

/**
 * Whether `percent` leaves a desktop big enough to use on a screen in mode
 * `m`: on a landscape screen (a monitor's) at least 640x480, where Display
 * Properties fits to undo it; on a portrait one (a phone's) at least 360
 * logical pixels a side.
 */
export function usableScale(m: { width: number; height: number }, percent: number): boolean {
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

/** A driver that can set modes, in mode `now`. */
export function registerDisplayAdapter(a: DisplayAdapter, now: Mode): void {
  useDisplay.setState({ adapter: a, mode: now, size: logical() });
}

export const sameMode = (a: Mode, b: Mode): boolean => a.width === b.width && a.height === b.height && a.bpp === b.bpp;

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
  if (!adapter.set(m)) return false;
  refreshScreen();
  clampPointer();
  useDisplay.setState({ mode: { ...m }, size: logical() });
  return true;
}
