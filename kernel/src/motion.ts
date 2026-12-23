// Movement for React components: a number that takes its time to get from
// one value to another, eased or on a spring, a step each frame. Only where
// a compositor shows the screen (./react-fb's hasCompositor), as only it can
// move, fade and turn windows without drawing them again: anywhere else
// everything is where it's going at once, and nobody waits. The time is the
// system's (performance.now and setTimeout of ./globals), so that a virtual
// clock drives it as it drives all else.
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { clearTimeout, performance, setTimeout } from "./globals";
import { hasCompositor, onCompositor } from "./react-fb";

export { hasCompositor } from "./react-fb";

/** How far something is (0 to 1, or past it and back) when `t` (0 to 1) of its time is over. */
export type Easing = (t: number) => number;

export const linear: Easing = (t) => t;
/** Fast at first, then slower: for what appears. */
export const easeOut: Easing = (t) => 1 - (1 - t) ** 3;
/** Slow at first, then faster: for what goes away. */
export const easeIn: Easing = (t) => t ** 3;
export const easeInOut: Easing = (t) =>
  t < 0.5 ? 4 * t ** 3 : 1 - 4 * (1 - t) ** 3;
/** A spring let go: `bounce` 0 to 1 is how much of the way it goes too far, the first time. */
export const spring =
  (bounce = 0.1): Easing =>
  (t) => {
    if (t >= 1) return 1;
    // Damped so that half a swing leaves `bounce` of it; three halves fit in the time.
    const w = Math.PI * 3 * t;
    const damping = Math.log(1 / Math.min(0.9, Math.max(0.001, bounce)));
    return 1 - Math.exp(-damping * 3 * t) * (1 - t) * Math.cos(w);
  };

/** How often it moves on: as often as react-fb's frames come. */
const STEP_MS = 1000 / 60;

/**
 * Calls `onFrame` with how far it is (easing's answer), about once a frame
 * for `ms` milliseconds, and last with exactly 1; then `onDone`. The first
 * call is made at once. Without a compositor (or when it goes) the last call
 * is the only one. What it returns stops it where it is: neither is called
 * any more.
 */
export function animate(
  ms: number,
  easing: Easing,
  onFrame: (at: number) => void,
  onDone?: () => void,
): () => void {
  let timer: number | undefined;
  let stopped = false;
  const start = performance.now();
  const step = (): void => {
    if (stopped) return;
    timer = undefined;
    const t = ms > 0 ? (performance.now() - start) / ms : 1;
    if (t >= 1 || !hasCompositor()) {
      stopped = true;
      onFrame(1);
      onDone?.();
      return;
    }
    onFrame(easing(Math.max(0, t)));
    if (!stopped) timer = setTimeout(step, STEP_MS);
  };
  step();
  return () => {
    stopped = true;
    if (timer !== undefined) clearTimeout(timer);
  };
}

/** Whether there's a compositor, for a component: it renders again when that changes. */
export function useCompositor(): boolean {
  return useSyncExternalStore(onCompositor, hasCompositor, hasCompositor);
}

/**
 * `target`, but when it changes, on its way there from where it was: in `ms`
 * milliseconds, by `easing`. `from` is where it comes from when the component
 * appears (without one it's there already). The component renders each frame
 * until it's there; to move a window of many boxes, give pose() of
 * ./react-fb what animate() says instead.
 */
export function useMotion(
  target: number,
  ms: number,
  easing: Easing = easeOut,
  from: number = target,
): number {
  const [, render] = useState(0);
  const now = useRef(hasCompositor() ? from : target);
  useEffect(() => {
    const start = now.current;
    if (start === target) return;
    if (!hasCompositor()) {
      // It's shown there already.
      now.current = target;
      return;
    }
    return animate(ms, easing, (t) => {
      now.current = t === 1 ? target : start + (target - start) * t;
      render((n) => n + 1);
    });
    // (Where it's going starts it anew; another easing or time doesn't.)
  }, [target]);
  return hasCompositor() ? now.current : target;
}
