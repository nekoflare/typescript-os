// The judge's GPU (../judge/device.ts), but that shaders are our compiler's
// code, run on the simulated EU, sixteen lanes to a thread as the hardware
// has them. So what's drawn by it is a whole picture of theirs, each pass
// going by what the ones before came to.
import { compileShader } from "../../../src/gfx/xe2/compile";
import type { CompiledShader } from "../../../src/gfx/xe2/compiled";
import { interfaceOf } from "../judge";
import { JudgeDevice } from "../judge/device";
import type { Module } from "../judge/device";
import type { Given, Result, World } from "../world";
import { runThread } from "./index";

export class EuDevice extends JudgeDevice {
  /** What a thread did that it mustn't: each once. */
  readonly faults = new Set<string>();
  threads = 0;
  /** The most turns a thread did in its loops, by the entry point. */
  readonly turns = new Map<string, number>();
  private readonly shaders = new Map<string, CompiledShader>();

  protected override shade(
    { code, checked }: Module,
    entryPoint: string,
    world: World,
    given: readonly Given[],
    samples: 1 | 4,
  ): Result[] {
    const key = `${entryPoint} ${samples} ${code}`;
    let s = this.shaders.get(key);
    if (s === undefined)
      this.shaders.set(
        key,
        (s = compileShader(checked, entryPoint, { samples })),
      );
    const shader = s;
    const outputs = interfaceOf(checked, entryPoint).outputs.filter(
      (o) => samples > 1 || o.kind !== "sample_mask",
    );
    const results: Result[] = new Array(given.length);
    for (const thread of shader.stage === "vertex"
      ? inTurn(given)
      : inSquares(given)) {
      const lanes = thread.map((n) => (n === null ? null : given[n]));
      const ran = runThread(shader, outputs, world, lanes, {
        samples,
        most: 1e8,
      });
      this.threads++;
      const most = this.turns.get(entryPoint) ?? 0;
      this.turns.set(entryPoint, Math.max(most, ran.turns));
      for (const f of [...ran.faults, ...ran.hazards])
        this.faults.add(`${entryPoint}, instruction ${f.at}: ${f.what}`);
      thread.forEach((n, lane) => {
        if (n !== null) results[n] = ran.results[lane];
      });
    }
    return results;
  }
}

/** Sixteen at a time: which, by their places in the list. */
function inTurn(given: readonly Given[]): (number | null)[][] {
  const threads: number[][] = [];
  given.forEach((_, n) => {
    if (n % 16 === 0) threads.push([]);
    threads[threads.length - 1].push(n);
  });
  return threads;
}
/** Pixels in squares of two by two, four of those to a thread. */
export function inSquares(given: readonly Given[]): (number | null)[][] {
  const floats = new Float32Array(1);
  const words = new Uint32Array(floats.buffer);
  const squares = new Map<string, (number | null)[]>();
  given.forEach((g, n) => {
    const [x, y] = [0, 1].map((comp) => {
      words[0] = g({ kind: "position", comp } as Parameters<Given>[0]);
      return Math.floor(floats[0]);
    });
    const at = `${x >> 1} ${y >> 1}`;
    let four = squares.get(at);
    if (four === undefined) squares.set(at, (four = [null, null, null, null]));
    four[(y & 1) * 2 + (x & 1)] = n;
  });
  const all = [...squares.values()];
  const threads: (number | null)[][] = [];
  for (let i = 0; i < all.length; i += 4)
    threads.push(all.slice(i, i + 4).flat());
  return threads;
}
