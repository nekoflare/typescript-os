// What the renderer reports after each frame (the System Monitor shows it).
import type { FrameStats } from "../react-fb";

export const renderStats = {
  frames: 0,
  /** Milliseconds the last few frames took to lay out and paint, newest last. */
  times: [] as number[],
  /** Share of the screen the last frame repainted, 0..1. */
  repainted: 0,
};

export function recordFrame(s: FrameStats, screenArea: number): void {
  renderStats.frames = s.frame;
  renderStats.times.push(s.ms);
  if (renderStats.times.length > 60) renderStats.times.shift();
  renderStats.repainted = s.pixels / screenArea;
}
