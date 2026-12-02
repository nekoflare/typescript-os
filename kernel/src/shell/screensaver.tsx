// The screen saver: 3D Pipes (./pipes), or Blank Screen, over everything, the pointer hidden,
// until the mouse moves, a button goes down or a key is pressed.
import { wallClock } from "jsos:intrinsics";
import { useEffect, useMemo, useRef } from "react";
import { View, redraw } from "@/react-fb";
import type { PointerEvent } from "@/react-fb";
import { clearInterval, setInterval } from "@/globals";
import { newSurface } from "@/fb";
import { useSystem } from "@/store";
import { Pipes } from "./pipes";

/** Steps a second. */
const RATE = 25;
/** How far the mouse may drift (a nudged desk) before it counts. */
const JITTER = 4;

/** `blank`: Blank Screen, black and nothing else; otherwise 3D Pipes. */
export function Screensaver({
  width,
  height,
  onExit,
  blank,
}: {
  width: number;
  height: number;
  onExit: () => void;
  blank?: boolean;
}) {
  const pipes = useMemo(
    () => new Pipes(newSurface(width, height), Math.floor(wallClock())),
    [width, height],
  );
  const box = useRef<unknown>(null);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  // No pointer while it runs.
  const setPointerVisible = useSystem((s) => s.setPointerVisible);
  useEffect(() => {
    setPointerVisible(false);
    return () => setPointerVisible(true);
  }, [setPointerVisible]);
  useEffect(() => {
    if (blank) return;
    const t = setInterval(() => {
      pipes.step();
      const d = pipes.dirty;
      if (box.current !== null && d.x1 > d.x0 && d.y1 > d.y0)
        redraw(box.current, d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0);
    }, 1000 / RATE);
    return () => clearInterval(t);
  }, [pipes, blank]);
  const moved = (e: PointerEvent) => {
    const a = anchor.current;
    if (a === null) anchor.current = { x: e.x, y: e.y };
    else if (Math.abs(e.x - a.x) > JITTER || Math.abs(e.y - a.y) > JITTER)
      onExit();
  };
  const stop = (e: PointerEvent) => {
    e.stopPropagation();
    onExit();
  };
  return (
    <View
      testID="screensaver"
      ref={box}
      image={blank ? undefined : pipes.surface}
      autoFocus
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width,
        height,
        backgroundColor: 0x000000,
      }}
      onMouseMove={moved}
      onMouseDown={stop}
      onWheel={stop}
      onKeyDown={(e) => {
        e.stopPropagation();
        onExit();
      }}
    />
  );
}
