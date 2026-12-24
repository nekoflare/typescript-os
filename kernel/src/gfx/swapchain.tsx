// The box an app draws in with @/gfx: it creates a device (device.ts), has
// the app draw a frame on a context whenever one is due, and presents it. A
// GPU that goes away, or never was, is no concern of the app's: the HEL goes
// on in its place.
import { useEffect, useMemo, useRef } from "react";
import type { Surface } from "@/fb";
import { frameRate } from "@/framerate";
import { clearTimeout, performance, setTimeout } from "@/globals";
import { View, redraw } from "@/react-fb";
import { DeviceContext } from "./context";
import { CreateDevice } from "./device";
import type { AdapterDesc, Device } from "./device";
import { HelDevice } from "./hel";
import { messageOf } from "./log";

/** What a frame took. */
export type FrameStatistics = {
  /** From when the app was asked for it to when it was there (ms). */
  FrameTime: number;
  /** The GPU's part, if it says. */
  GpuTime: number | null;
  PrimitiveCount: number;
};

/** Without vsync, the event loop is left with nothing due this often (ms). */
const REST = 50;

export function SwapChain({
  width,
  height,
  onRender,
  adapter,
  refreshRate,
  syncInterval = 1,
  running = true,
  present,
  onDevice,
  onPresent,
  testID,
}: {
  width: number;
  height: number;
  /** Draws a frame, `ms` after the first. */
  onRender: (context: DeviceContext, ms: number) => void;
  /** Which adapter draws (its Id); the best there is, if not given. */
  adapter?: string;
  /** Frames a second, at most: the display's, if not given. */
  refreshRate?: number;
  /** 0: no vsync, a frame follows another at once, however many of them are seen. 1: they keep to refreshRate. */
  syncInterval?: 0 | 1;
  /** Stopped, it shows its last frame. */
  running?: boolean;
  /** For an app that knows when there's something new (a video): it's given what has a frame drawn, and there are no others but at first and when the size changes. */
  present?: { current: (() => void) | null };
  /** What draws, once that's known, and again if it changes: nothing is there of the frames before. */
  onDevice?: (a: AdapterDesc) => void;
  onPresent?: (s: FrameStatistics) => void;
  testID?: string;
}) {
  const box = useRef<unknown>(null);
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const surface = useMemo((): Surface => {
    const pixels = new Uint32Array(w * h).fill(0xff000000);
    return { pixels, width: w, height: h };
  }, [w, h]);
  const latest = useRef({ onRender, onDevice, onPresent, surface });
  latest.current = { onRender, onDevice, onPresent, surface };
  /** How far its clock got before it was stopped (ms). */
  const clock = useRef(0);
  /** Has a frame drawn, or another after the one being drawn. */
  const ask = useRef<(() => void) | null>(null);
  const onDemand = present !== undefined;

  useEffect(() => {
    if (!running) return;
    let live = true;
    let timer: number | undefined;
    let device: Device | null = null;
    let busy = false;
    let again = false;
    // (The system's clock, which the scripted session's timers go by.)
    const began = performance.now() - clock.current;
    let due = performance.now();
    let rested = due;
    const use = (d: Device): void => {
      device = d;
      latest.current.onDevice?.(d.Adapter);
    };
    /** Draws a frame; false if it has to be drawn again, with another device. */
    const draw = async (d: Device): Promise<boolean> => {
      const { surface: target } = latest.current;
      const start = performance.now();
      clock.current = start - began;
      const context = new DeviceContext(target.width, target.height);
      latest.current.onRender(context, clock.current);
      // Nothing new: the last frame stays.
      if (!context.Cleared && context.Commands.length === 0) return true;
      let GpuTime: number | null;
      try {
        const took = performance.now() - start;
        ({ GpuTime } = await d.Present(context, target, took));
      } catch (e) {
        if (!live) return true;
        // (The HEL can't be lost: that's a bug, and shown as one.)
        if (d instanceof HelDevice) throw e;
        d.Release();
        use(new HelDevice(messageOf(e)));
        return false;
      }
      if (!live) return true;
      const r = context.DirtyRect;
      // (What was drawn for a size that's no more isn't shown.)
      if (box.current !== null && target === latest.current.surface)
        redraw(box.current, r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
      latest.current.onPresent?.({
        FrameTime: performance.now() - start,
        GpuTime,
        PrimitiveCount: context.PrimitiveCount,
      });
      return true;
    };
    const frame = async (): Promise<void> => {
      if (!live || device === null) return;
      if (busy) {
        again = true;
        return;
      }
      clearTimeout(timer);
      busy = true;
      try {
        do {
          again = false;
          while (live && !(await draw(device)));
        } while (live && again);
      } finally {
        busy = false;
      }
      if (!live || onDemand) return;
      const now = performance.now();
      // At even times; those that were missed aren't made up for.
      if (syncInterval === 1)
        due = Math.max(due + 1000 / (refreshRate ?? frameRate()), now);
      else {
        // At once, but now and then the event loop has to find nothing due:
        // on the web the browser has its turn only then.
        due = now;
        if (now - rested >= REST) {
          rested = now;
          due = now + 1;
        }
      }
      timer = setTimeout(() => void frame(), due - now);
    };
    ask.current = () => void frame();
    void CreateDevice(adapter).then((d) => {
      if (!live) return d.Release();
      use(d);
      return frame();
    });
    return () => {
      live = false;
      ask.current = null;
      clearTimeout(timer);
      device?.Release();
    };
  }, [adapter, refreshRate, syncInterval, running, onDemand]);

  // Another size: its surface is empty.
  useEffect(() => ask.current?.(), [surface]);
  useEffect(() => {
    if (present === undefined) return;
    present.current = () => ask.current?.();
    return () => {
      present.current = null;
    };
  }, [present]);

  return (
    <View
      ref={box}
      testID={testID}
      image={surface}
      style={{ width: w, height: h, flexShrink: 0 }}
    />
  );
}
