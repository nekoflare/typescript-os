// How windows come and go in the aero look: they open growing a little and
// fading in, close the other way, go into their taskbar button when they're
// minimized and come out of it again, and glide to where they're maximized or
// tiled. Only a compositor can do that (react-fb's pose moves what's painted
// already); without one, and in the other looks, everything is where it's
// going at once. Nothing waits for any of it: the window manager has long
// gone on.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { create } from "zustand";
import { findByTestId, pose } from "@/react-fb";
import type { Rect } from "@/react-fb";
import { animate, easeIn, easeOut, hasCompositor, linear } from "@/motion";
import type { Place, Win } from "../wm";
import { pixelsOf } from "./windows";
import type { Painted } from "./windows";

// (Windows 7's take about a quarter of a second.)
const OPEN_MS = 220;
const CLOSE_MS = 180;
const MINIMIZE_MS = 240;
const GLIDE_MS = 200;
const FADE_MS = 200;
const MENU_MS = 120;
/** How big a window is when it begins to open, and when it's closed. */
const SMALL = 0.9;

const middle = (r: Rect): { x: number; y: number } => ({
  x: r.x + r.w / 2,
  y: r.y + r.h / 2,
});
/** Where window `win` goes when it's minimized: its taskbar button. */
function buttonOf(win: Win, at: Place): Rect {
  return (
    findByTestId(`task-${win.app}`) ?? {
      x: at.x + at.w / 2 - 30,
      y: at.y + at.h,
      w: 60,
      h: 40,
    }
  );
}

/**
 * Moves the box of window `win` (`box`) as it's shown, hidden, placed anew and
 * peeked through. Whether it's hidden by now is the answer: a window that's
 * being minimized isn't until it's gone into its button. `dragged`: it's where
 * the pointer has it, so it doesn't glide there.
 */
export function useWindowMotion(
  on: boolean,
  win: Win,
  box: { readonly current: unknown },
  shown: boolean,
  at: Place,
  dragged: () => boolean,
  through: boolean,
): boolean {
  const [gone, setGone] = useState(!shown);
  const stop = useRef<() => void>(() => {});
  const before = useRef<{ shown: boolean; at: Place } | null>(null);
  // (At its end it's as its style says; one that goes away stays gone until
  // it's hidden.)
  const run = (
    ms: number,
    easing: (t: number) => number,
    frame: (t: number) => Parameters<typeof pose>[1],
    away?: () => void,
  ) => {
    stop.current();
    stop.current = animate(
      ms,
      easing,
      (t) => {
        if (box.current === null) return;
        pose(box.current, t === 1 && away === undefined ? null : frame(t));
      },
      away,
    );
  };
  /** From its button (t = 0) to where it is (1). */
  const outOfButton = (t: number) => {
    const from = middle(buttonOf(win, at));
    const to = middle(at);
    const small = Math.max(0.12, Math.min(0.5, 120 / at.w));
    return {
      opacity: Math.min(1, t * 1.4),
      motion: {
        scale: small + (1 - small) * t,
        x: (from.x - to.x) * (1 - t),
        y: (from.y - to.y) * (1 - t),
      },
    };
  };
  useLayoutEffect(() => {
    const was = before.current;
    before.current = { shown, at };
    if (!on || !hasCompositor()) {
      if (gone === shown) setGone(!shown);
      return;
    }
    if (was === null) {
      if (!shown) return;
      if (win.kind === "popup") run(MENU_MS, linear, (t) => ({ opacity: t }));
      else
        run(OPEN_MS, easeOut, (t) => ({
          opacity: t,
          motion: { scale: SMALL + (1 - SMALL) * t },
        }));
    } else if (was.shown && !shown)
      run(
        MINIMIZE_MS,
        easeIn,
        (t) => outOfButton(1 - t),
        () => setGone(true),
      );
    else if (!was.shown && shown) {
      setGone(false);
      run(MINIMIZE_MS, easeOut, outOfButton);
    } else if (
      shown &&
      (was.at.w !== at.w || was.at.h !== at.h) &&
      Math.abs(was.at.w - at.w) + Math.abs(was.at.h - at.h) > 100 &&
      !dragged()
    ) {
      const from = middle(was.at);
      const to = middle(at);
      const scale = Math.sqrt((was.at.w * was.at.h) / (at.w * at.h));
      run(GLIDE_MS, easeOut, (t) => ({
        motion: {
          scale: scale + (1 - scale) * t,
          x: (from.x - to.x) * (1 - t),
          y: (from.y - to.y) * (1 - t),
        },
      }));
    }
  }, [on, shown, at.x, at.y, at.w, at.h]);
  const hidden = !shown && (gone || !on || !hasCompositor());
  useLayoutEffect(() => {
    if (hidden && box.current !== null) pose(box.current, null);
  }, [hidden]);
  // Aero Peek: it fades to its outline, and back.
  const seen = useRef(through);
  useLayoutEffect(() => {
    if (seen.current === through) return;
    seen.current = through;
    // (One that's on its way into its button goes on: that hides it.)
    if (on && shown && hasCompositor())
      run(FADE_MS, linear, (t) => ({ opacity: through ? 1 - t : t }));
  }, [through]);
  useEffect(() => () => stop.current(), []);
  return hidden;
}

// ---- Windows that are closed ----

/** What a closed window looked like last, on its way out. */
export type Ghost = { key: number; painted: Painted };
export const useGhosts = create<{ ghosts: Ghost[] }>(() => ({ ghosts: [] }));

/** Window `id` is about to be closed: it fades, though it's no more. */
export function closing(id: number): void {
  if (!hasCompositor()) return;
  const painted = pixelsOf(id);
  if (painted === null) return;
  // (Its layer's pixels are nobody's once it's gone.)
  const ghost: Ghost = { key: id, painted };
  useGhosts.setState(({ ghosts }) => ({ ghosts: [...ghosts, ghost] }));
}
/** Fades ghost `g`, shown in `box`, and forgets it. */
export function useGhost(g: Ghost, box: { readonly current: unknown }): void {
  useLayoutEffect(
    () =>
      animate(
        CLOSE_MS,
        easeOut,
        (t) => {
          if (box.current !== null)
            pose(box.current, {
              opacity: 1 - t,
              motion: { scale: 1 - (1 - SMALL) * t },
            });
        },
        () =>
          useGhosts.setState(({ ghosts }) => ({
            ghosts: ghosts.filter((x) => x !== g),
          })),
      ),
    [],
  );
}
