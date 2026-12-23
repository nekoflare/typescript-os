// What the aero look's chrome shows of windows that isn't theirs to draw:
// small pictures of them (the taskbar's previews, Alt+Tab), and Aero Peek,
// which turns all windows, or all but one, into outlines for a while. The
// pictures are of what react-fb painted for a window anyway (its layer), made
// smaller; a minimized window has no layer, so its picture is the last one
// there was.
import { useLayoutEffect } from "react";
import { create } from "zustand";
import type { Rect, Style } from "@/react-fb";
import type { Surface } from "@/fb";
import { app } from "../app-list";
import { useAero } from "../theme";
import { rootOf, useWM } from "../wm";
import type { WM, Win, WinLook, WMState } from "../wm";
import { BORDER, MAX_TITLE_H, TITLE_H } from "./glass";

/** What this needs of a react-fb box: where it is, how it looks, and its layer. */
type Layered = {
  rect: Rect;
  style: Style;
  layer: { surface: Surface; bounds: Rect } | null;
};
const boxes = new Map<number, Layered>();
/** Window `id`'s box, as React has it (null: it's gone). */
export function windowBox(id: number, box: unknown): void {
  if (box === null) {
    boxes.delete(id);
    last.delete(id);
  } else boxes.set(id, box as Layered);
}

/** What a window was painted as, and all that's needed to show it elsewhere as it is. */
export type Painted = {
  surface: Surface;
  /** Where in that the window is: its shadow is around it, and beyond there may be anything. */
  at: Rect;
  /** Where it is on the screen. */
  rect: Rect;
  /** What the compositor adds to the pixels, or is around them. */
  look: Pick<Style, "glass" | "borderRadius" | "shadow" | "shadowLook">;
};
/** The pixels of window `id`. */
export function pixelsOf(id: number): Painted | null {
  const b = boxes.get(id);
  if (b === undefined || b.layer === null) return null;
  const { surface, bounds } = b.layer;
  const { glass, borderRadius, shadow, shadowLook } = b.style;
  return {
    surface,
    rect: b.rect,
    look: { glass, borderRadius, shadow, shadowLook },
    at: {
      x: b.rect.x - bounds.x,
      y: b.rect.y - bounds.y,
      w: b.rect.w,
      h: b.rect.h,
    },
  };
}

/** How many of the pixels under one of a small picture's count, at most, across and down. */
const SAMPLES = 4;
/** The part of `s` at `at`, `w` x `h` big. */
function shrink(s: Surface, at: Rect, w: number, h: number): Surface {
  const out = new Uint32Array(w * h);
  const sx = at.w / w;
  const sy = at.h / h;
  const nx = Math.max(1, Math.min(SAMPLES, Math.round(sx)));
  const ny = Math.max(1, Math.min(SAMPLES, Math.round(sy)));
  const n = nx * ny;
  const src = s.pixels;
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let [a, r, g, b] = [0, 0, 0, 0];
      for (let j = 0; j < ny; j++) {
        const py = at.y + Math.floor((y + (j + 0.5) / ny) * sy);
        if (py < 0 || py >= s.height) continue;
        for (let i = 0; i < nx; i++) {
          const px = at.x + Math.floor((x + (i + 0.5) / nx) * sx);
          if (px < 0 || px >= s.width) continue;
          const v = src[py * s.width + px];
          a += v >>> 24;
          r += (v >> 16) & 0xff;
          g += (v >> 8) & 0xff;
          b += v & 0xff;
        }
      }
      out[y * w + x] =
        ((Math.round(a / n) << 24) |
          (Math.round(r / n) << 16) |
          (Math.round(g / n) << 8) |
          Math.round(b / n)) >>>
        0;
    }
  return { pixels: out, width: w, height: h };
}

/** The last pictures of windows, by window: of all of one, and of what's in it. */
const last = new Map<number, { whole: Surface; inside: Surface }>();
/** How big those are kept, at most. */
const KEPT_W = 200;
const KEPT_H = 150;

/** How big a `w` x `h` thing is in a `maxW` x `maxH` place: smaller if need be, never bigger. */
export function fitted(
  w: number,
  h: number,
  maxW: number,
  maxH: number,
): { w: number; h: number } {
  const k = Math.min(1, maxW / w, maxH / h);
  return {
    w: Math.max(1, Math.round(w * k)),
    h: Math.max(1, Math.round(h * k)),
  };
}

/** A picture of `win` that fits in maxW x maxH: all of it, or (inside) without its frame. Null: there's none yet. */
export function thumbnail(
  win: Win,
  maxW: number,
  maxH: number,
  inside: boolean,
): Surface | null {
  const p = pixelsOf(win.id);
  if (p === null) {
    const kept = last.get(win.id);
    if (kept === undefined) return null;
    const s = inside ? kept.inside : kept.whole;
    const f = fitted(s.width, s.height, maxW, maxH);
    return f.w === s.width
      ? s
      : shrink(s, { x: 0, y: 0, w: s.width, h: s.height }, f.w, f.h);
  }
  const at = inside ? insideOf(win, p.at) : p.at;
  const f = fitted(at.w, at.h, maxW, maxH);
  return shrink(p.surface, at, f.w, f.h);
}
function insideOf(win: Win, at: Rect): Rect {
  if (win.frameless === true || win.fullscreen === true) return at;
  const b = win.maximized ? 0 : BORDER;
  const top = win.maximized ? MAX_TITLE_H : TITLE_H;
  return {
    x: at.x + b,
    y: at.y + top,
    w: Math.max(1, at.w - 2 * b),
    h: Math.max(1, at.h - top - b),
  };
}
/** Window `win` is about to be minimized: what it looks like is kept. */
export function keepPicture(win: Win): void {
  const whole = thumbnail(win, KEPT_W, KEPT_H, false);
  const inside = thumbnail(win, KEPT_W, KEPT_H, true);
  if (whole !== null && inside !== null && pixelsOf(win.id) !== null)
    last.set(win.id, { whole, inside });
}

// ---- The title bar, and glass in the content ----

/** What an app may say of its title bar in the aero look (what each is: ../wm.ts's WinLook). */
type TitleBarLook = Required<
  Pick<WinLook, "glassTop" | "glassTitled" | "closeOnly" | "untitled">
>;
const PLAIN: TitleBarLook = {
  glassTop: 0,
  glassTitled: false,
  closeOnly: false,
  untitled: false,
};
/**
 * For an app in the desktop's agent: what the title bar of its window `id` is
 * like in the aero look, in what's said of it here (the same things each
 * time). In the other looks it's as every window's.
 */
export function useTitleBar(id: number, look: Partial<TitleBarLook>): void {
  const wm = useWM();
  const aero = useAero();
  const names = Object.keys(look) as (keyof TitleBarLook)[];
  const wanted = Object.fromEntries(
    names.map((n) => [n, (aero ? look[n] : undefined) ?? PLAIN[n]]),
  ) as Partial<TitleBarLook>;
  useLayoutEffect(() => {
    const now = wm.state().wins.find((w) => w.id === id);
    if (names.some((n) => (now?.[n] ?? PLAIN[n]) !== wanted[n]))
      wm.setLook(id, wanted);
  }, [id, ...names.map((n) => wanted[n])]);
}

/**
 * For an app in the desktop's agent, about its window `id`: the top `height`
 * pixels of its content are the frame's glass, one with the title bar over
 * them, which then has no title or icon (as Explorer's windows have it). It
 * draws nothing opaque there but its fields and buttons; a press there that
 * nobody stops (stopPropagation) drags the window, and a double click
 * maximizes it. In the other looks, or with 0, nothing happens. `titled`: the
 * title and the icon stay, as Internet Explorer has them.
 */
export function useGlassTop(
  id: number,
  height: number,
  { titled = false }: { titled?: boolean } = {},
): void {
  useTitleBar(id, { glassTop: height, glassTitled: titled });
}

// ---- Aero Peek ----

/** What's peeked at: the desktop, a window (by id: the others are outlines), nothing (null); or Flip 3D has all windows, and there aren't even outlines. */
export type Peeked = "desktop" | "flip" | number | null;
export const usePeek = create<{ at: Peeked }>(() => ({ at: null }));
export const peek = (at: Peeked): void => {
  if (usePeek.getState().at !== at) usePeek.setState({ at });
};
/** Whether window `win` is looked through now. */
export function peekedThrough(at: Peeked, wins: Win[], win: Win): boolean {
  return at !== null && at !== rootOf(wins, win.id)?.id;
}

/** The windows Show Desktop put away, for it to bring back. */
let away: number[] = [];
/** Shows the desktop, or what was over it when it was shown last. */
export function toggleDesktop(wm: WM): void {
  peek(null);
  const { wins } = wm.state();
  const shown = wins.filter((w) => w.owner === null && !w.minimized);
  if (shown.length > 0) {
    away = shown.map((w) => w.id);
    for (const id of away) wm.minimize(id);
  } else {
    for (const id of away) if (wins.some((w) => w.id === id)) wm.focus(id);
    away = [];
  }
}

// ---- Groups ----

/** What a taskbar button is of: an app's windows (a Wayland client's window is one of its own). */
export type Group = { key: string; app: string; wins: Win[] };
const groupKey = (w: Win): string =>
  app(w.app).wayland === true ? `${w.app}:${w.id}` : w.app;
/** The taskbar's buttons: the pinned apps, then the others, in the order they were opened. */
export function groupsOf(s: WMState, pinned: readonly string[]): Group[] {
  const groups: Group[] = pinned.map((id) => ({ key: id, app: id, wins: [] }));
  for (const w of s.wins
    .filter((x) => x.owner === null)
    .sort((a, b) => a.id - b.id)) {
    const key = groupKey(w);
    let g = groups.find((x) => x.key === key);
    if (g === undefined) groups.push((g = { key, app: w.app, wins: [] }));
    g.wins.push(w);
  }
  return groups;
}
