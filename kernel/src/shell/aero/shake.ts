// Aero Shake: a window that's shaken by its title bar puts all the others
// away, and brings them back when it's shaken again.
import { performance } from "@/globals";
import type { WM } from "../wm";

/** How often it goes back and forth, how far each time, and how long that may take (ms). */
const TURNS = 3;
const FAR = 14;
const LONG_MS = 700;
/** How long after a shake there can be another. */
const REST_MS = 1000;

let away: number[] = [];

export class Shake {
  /** Where the pointer turned last, which way it goes, and when it turned. */
  private from: number;
  private way = 0;
  private turns: number[] = [];
  private last = -Infinity;

  constructor(x: number) {
    this.from = x;
  }

  /** The pointer is at `x` now: whether that was a shake. */
  moved(x: number): boolean {
    const d = x - this.from;
    const way = Math.sign(d);
    // (Its farthest point that way is what the way back is measured from.)
    if (way === this.way) this.from = x;
    else if (Math.abs(d) >= FAR) {
      const now = performance.now();
      if (this.way !== 0)
        this.turns = [...this.turns.filter((t) => now - t < LONG_MS), now];
      this.way = way;
      this.from = x;
      if (this.turns.length >= TURNS && now - this.last > REST_MS) {
        this.turns = [];
        this.last = now;
        return true;
      }
    }
    return false;
  }
}

/** Window `id` was shaken. */
export function shaken(wm: WM, id: number): void {
  const { wins } = wm.state();
  const others = wins.filter(
    (w) => w.owner === null && w.id !== id && !w.minimized,
  );
  if (others.length > 0) {
    away = others.map((w) => w.id);
    for (const w of away) wm.minimize(w);
  } else {
    for (const w of away) if (wins.some((x) => x.id === w)) wm.focus(w);
    away = [];
    wm.focus(id);
  }
}
