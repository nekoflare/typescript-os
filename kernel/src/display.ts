// The display: the modes the display adapter's driver can set (a driver
// that can registers itself: hw/bochs.ts), and the one it is in, in a
// zustand store the desktop follows (its size) and Display Properties
// changes (setDisplayMode). Without such a driver the screen stays as the
// bootloader or a fixed driver (ramfb) left it, and there is one mode.
import { create } from "zustand";
import { refreshScreen, screen } from "./fb";
import { clampPointer } from "./input";

/** A mode: so many pixels across and down, `bpp` bits a pixel (32, 24 or 16). */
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
};

const fallback = (): Mode => {
  const s = screen();
  return { width: s ? s.width : 0, height: s ? s.height : 0, bpp: 32 };
};

export const useDisplay = create<DisplayState>()(() => ({ mode: fallback(), adapter: null }));

/** There's a screen now, where there was none when this started: a driver without modes attached it. */
export function screenAttached(): void {
  refreshScreen();
  useDisplay.setState({ mode: fallback() });
}

/** A driver that can set modes, in mode `now`. */
export function registerDisplayAdapter(a: DisplayAdapter, now: Mode): void {
  useDisplay.setState({ adapter: a, mode: now });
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
  useDisplay.setState({ mode: { ...m } });
  return true;
}
