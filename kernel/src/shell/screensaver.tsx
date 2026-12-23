// The screen saver: 3D Pipes (./pipes), ray traced or not (./pipes-rt), or Blank Screen, over everything, the pointer hidden,
// until the mouse moves, a button goes down or a key is pressed.
import { wallClock } from "jsos:intrinsics";
import { useEffect, useMemo, useRef } from "react";
import { SwapChain } from "@/gfx";
import { View } from "@/react-fb";
import type { PointerEvent } from "@/react-fb";
import { useSystem } from "@/store";
import { Pipes } from "./pipes";
import { PipesRT } from "./pipes-rt";
import type { SaverKind } from "@/store";

/** Steps a second. */
const RATE = 25;
/** How far the mouse may drift (a nudged desk) before it counts. */
const JITTER = 4;

/** 3D Pipes, drawn in a box: a step at a time, or ray traced, as many frames as there can be. */
export function PipesView({
  width,
  height,
  rt,
  small,
}: {
  width: number;
  height: number;
  rt: boolean;
  /** So small that a GPU would only make the plain one wait. */
  small?: boolean;
}) {
  const pipes = useMemo(
    () => new Pipes(width, height, Math.floor(wallClock())),
    [width, height],
  );
  const traced = useMemo(() => new PipesRT(Math.floor(wallClock())), []);
  return rt ? (
    <SwapChain
      width={width}
      height={height}
      refreshRate={small ? 10 : undefined}
      onRender={(context, ms) => traced.render(context, ms)}
    />
  ) : (
    <SwapChain
      adapter={small ? "hel" : undefined}
      width={width}
      height={height}
      refreshRate={RATE}
      onRender={(context) => pipes.render(context)}
      onDevice={() => pipes.reset()}
    />
  );
}

export function Screensaver({
  width,
  height,
  onExit,
  kind,
}: {
  width: number;
  height: number;
  onExit: () => void;
  /** Blank Screen is black and nothing else. */
  kind: Exclude<SaverKind, "none">;
}) {
  const anchor = useRef<{ x: number; y: number } | null>(null);
  // No pointer while it runs.
  const setPointerVisible = useSystem((s) => s.setPointerVisible);
  useEffect(() => {
    setPointerVisible(false);
    return () => setPointerVisible(true);
  }, [setPointerVisible]);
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
    >
      {kind === "blank" ? null : (
        <PipesView width={width} height={height} rt={kind === "pipes-rt"} />
      )}
    </View>
  );
}
