// A self-test at boot of drawing in a worker: React, laid out and drawn there
// into a surface in shared memory. (The other workers' is agents.ts's, before
// there's anything to draw with.)
import { waitFor } from "./hw/wait";

/** What came of it, a line for the boot log. */
export function drawingSelfTest(): string {
  const worker = new Worker(new URL("./workers/drawtest.ts", import.meta.url));
  const W = 200;
  const H = 30;
  const surface = new Uint32Array(new SharedArrayBuffer(W * H * 4));
  let frame: number[] | null = null;
  const drew = new Promise<void>((resolve) => {
    worker.onmessage = (e) => {
      frame = e.data.frame;
      resolve();
    };
  });
  worker.postMessage({ pixels: surface, width: W, height: H });
  waitFor(drew, 5000);
  let light = 0;
  for (let i = 0; i < W * H; i++) if ((surface[i] & 0xff) > 0xc0) light++;
  const f = frame as number[] | null;
  worker.terminate();
  return f !== null && surface[0] === 0xff204080 && light > 50
    ? `agents: a worker rendered React into shared memory (frame ${f.join(",")})`
    : `agents: a worker's React frame is wrong (${f}, ${(surface[0] >>> 0).toString(16)}, ${light} light pixels)`;
}
