// What a window that's dragged does at the desktop's edges: taken to the left
// or the right one it'll be that half, near a corner that quarter, at the top
// all of the desktop (it goes there when it's let go; until then its outline
// shows where). Dragged from there again it's as it was. Near an edge, but not
// taken to it, it's drawn to it.
import { create } from "zustand";
import { clampPosition, placeFor } from "./wm";
import type { Arrangement, Place } from "./wm";

/** How near an edge the pointer is to be at it. */
const EDGE = 3;
/** Which part of the side edges is a corner's. */
const CORNER = 1 / 5;
/** How near a window is drawn to an edge. */
const DRAWN = 8;
/** How far a window that's arranged is dragged until it's loose. */
export const LOOSE = 6;

/** What a window dragged there is to be, on a w x h desktop (null: just there). */
export function snapAt(
  x: number,
  y: number,
  w: number,
  h: number,
): Arrangement {
  const left = x < EDGE;
  if (left || x >= w - EDGE) {
    const side = left ? "left" : "right";
    if (y < h * CORNER) return `top-${side}`;
    return y >= h * (1 - CORNER) ? `bottom-${side}` : side;
  }
  return y < EDGE ? "maximized" : null;
}

/** Where a w x h window dragged to (x, y) goes on the desktop. */
export function dragTo(
  areaW: number,
  areaH: number,
  x: number,
  y: number,
  w: number,
  h: number,
): { x: number; y: number } {
  const draw = (at: number, size: number, room: number): number =>
    Math.abs(at) <= DRAWN
      ? 0
      : Math.abs(at + size - room) <= DRAWN
        ? room - size
        : at;
  return clampPosition(areaW, areaH, draw(x, w, areaW), draw(y, h, areaH));
}

/** Where the window being dragged will be when it's let go (null: where it is). */
export const useSnap = create<{ at: Place | null }>(() => ({ at: null }));

let shown: Arrangement = null;
/** The outline shows what `to` is, on a w x h desktop. */
export function showSnap(to: Arrangement, w: number, h: number): void {
  if (to === shown) return;
  shown = to;
  useSnap.setState({ at: to === null ? null : placeFor(to, w, h) });
}

/** What the active window is to be, as Meta and an arrow key say (undefined: to be minimized). */
export function arrowed(
  key: string,
  now: Arrangement,
): Arrangement | undefined {
  switch (key) {
    case "ArrowLeft":
      return now === "left" ? "right" : now === "right" ? null : "left";
    case "ArrowRight":
      return now === "right" ? "left" : now === "left" ? null : "right";
    case "ArrowUp":
      return "maximized";
    default:
      return now === null ? undefined : null;
  }
}
