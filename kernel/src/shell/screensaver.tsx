// The screen saver: 3D Pipes (./pipes) over everything, the pointer hidden,
// until the mouse moves, a button goes down or a key is pressed.
import { wallClock } from "jsos:intrinsics";
import { useEffect, useMemo, useRef } from "react";
import { View, redraw } from "../react-fb";
import type { PointerEvent } from "../react-fb";
import { clearInterval, setInterval } from "../globals";
import { newSurface, setCursor } from "../fb";
import type { Cursor } from "../fb";
import { Pipes } from "./pipes";

/** No pointer at all: one transparent pixel. */
const NO_CURSOR: Cursor = { pixels: new Uint32Array(1), width: 1, height: 1, hotX: 0, hotY: 0 };

/** Steps a second. */
const RATE = 25;
/** How far the mouse may drift (a nudged desk) before it counts. */
const JITTER = 4;

export function Screensaver({ width, height, onExit }: { width: number; height: number; onExit: () => void }) {
  const pipes = useMemo(() => new Pipes(newSurface(width, height), Math.floor(wallClock())), [width, height]);
  const box = useRef<unknown>(null);
  const anchor = useRef<{ x: number; y: number } | null>(null);
  // react-fb sets the pointer's look when the pointer moves, which ends the
  // saver, so it is hidden here (and given back after: the next move sets it
  // for whatever is under it).
  useEffect(() => {
    setCursor(NO_CURSOR);
    return () => setCursor(undefined);
  }, []);
  useEffect(() => {
    const t = setInterval(() => {
      pipes.step();
      const d = pipes.dirty;
      if (box.current !== null && d.x1 > d.x0 && d.y1 > d.y0) redraw(box.current, d.x0, d.y0, d.x1 - d.x0, d.y1 - d.y0);
    }, 1000 / RATE);
    return () => clearInterval(t);
  }, [pipes]);
  const moved = (e: PointerEvent) => {
    const a = anchor.current;
    if (a === null) anchor.current = { x: e.x, y: e.y };
    else if (Math.abs(e.x - a.x) > JITTER || Math.abs(e.y - a.y) > JITTER) onExit();
  };
  const stop = (e: PointerEvent) => {
    e.stopPropagation();
    onExit();
  };
  return (
    <View
      testID="screensaver"
      ref={box}
      image={pipes.surface}
      cursor={NO_CURSOR}
      autoFocus
      style={{ position: "absolute", left: 0, top: 0, width, height, backgroundColor: 0x000000 }}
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
