// The browser's sound output (on the web only: platform/web/sound.ts plays
// it), as hw0: a Pcm like a sound card's, whose ring is shared memory that
// the page plays, and whose volume is the page's.
import { handle } from "@/hw/link";
import { root } from "@/hw/device";
import { addPcm } from "./pcm";
import type { PcmFormat } from "./pcm";

/** What the platform gives agent 0, where the browser can play. */
type PageOutput = {
  readonly rate: number;
  start(format: PcmFormat, frames: number, period: number): Int16Array;
  position(): number;
  stop(): void;
  setVolume(volume: number, muted: boolean): void;
};

export function startBrowserSound(): void {
  const { soundOutput } = globalThis as { soundOutput?: PageOutput };
  if (soundOutput === undefined) return;
  const pcm = addPcm(root, {
    describe: () => "The browser's sound",
    rates: [soundOutput.rate],
    channels: 2,
    // (It's the computer's own volume on top of this that keeps it quiet.)
    volume: 0.6,
    start: (format, frames, period) =>
      soundOutput.start(format, frames, period),
    position: () => soundOutput.position(),
    stop: () => soundOutput.stop(),
    setVolume: (volume, muted) => soundOutput.setVolume(volume, muted),
  });
  handle("sound.elapsed", () => pcm.elapsed());
}
