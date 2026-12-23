// One thread by whatever runs it (eu/, or a Program: program.ts), against
// the judge, lane by lane.
//
// WGSL says how exact a result has to be, but not how it's rounded, and
// shaders make big differences of small ones: which texel a coordinate is in,
// which of two triangles a ray meets that touch. Where a result isn't the
// judge's, the judge works the lane out again, some times, with floats that
// are off in the last place now and then. If its own results are as far from
// each other as that, the lane hangs on rounding, and says nothing. (A pixel
// of four samples, whose texels are each this one or that, may take many
// tries to come to the same four. Those who count have to see to it that such
// lanes are few.)
import type { Output } from "../../src/gfx/xe2/ir";
import { interfaceOf, judge } from "./judge";
import type { Shader } from "./shaders";
import { differs } from "./world";
import type { Given, Result, World } from "./world";

const words = new Uint32Array(1);
const floats = new Float32Array(words.buffer);
const float = (bits: number): number => ((words[0] = bits), floats[0]);

export type Compared<R> = {
  /** What it ran to. */
  ran: R;
  lanes: number;
  alive: number;
  /** Lanes that hang on rounding. */
  hanging: number;
  /** The most a float is off by, for how big it is (1 at least); of those that don't hang on anything. */
  worst: number;
  /** What's wrong: a line for each lane. */
  wrong: string[];
};

export function compared<R extends { results: Result[] }>(
  shader: Pick<Shader, "module" | "entryPoint" | "samples">,
  world: World,
  given: readonly (Given | null)[],
  run: (outputs: Output[]) => R,
  {
    within = 1e-3,
    tries = 400,
    // Outputs that aren't looked at.
    without = (_: Output): boolean => false,
  } = {},
): Compared<R> {
  const { module, entryPoint, samples } = shader;
  const one = (g: Given, shaky: number): Result =>
    judge(module, entryPoint, world, g, { samples, shaky, exact: true }).result;
  const all = interfaceOf(module, entryPoint).outputs;
  // (With one sample the mask is no output.)
  const outputs =
    samples === 1 ? all.filter((o) => o.kind !== "sample_mask") : all;
  const c: Compared<R> = {
    ran: run(outputs),
    ...{ lanes: 0, alive: 0, hanging: 0, worst: 0, wrong: [] },
  };
  given.forEach((g, lane) => {
    if (g === null) return;
    c.lanes++;
    const right = one(g, 0);
    const got = c.ran.results[lane];
    if (right.alive) c.alive++;
    const seen = (r: Result): Result => ({
      ...r,
      outputs: r.outputs.map((x, i) => (without(outputs[i]) ? 0 : x)),
    });
    const what = differs(outputs, seen(got), seen(right), within);
    if (what === null) {
      if (right.alive)
        outputs.forEach((o, i) => {
          if (o.type !== "f32" || without(o)) return;
          const [a, b] = [float(got.outputs[i]), float(right.outputs[i])];
          const off = Math.abs(a - b) / Math.max(1, Math.abs(b));
          if (off > c.worst) c.worst = off;
        });
      return;
    }
    // Is it one of those that it may be; or at least as far from that as they are?
    let far = false;
    for (let shaky = 1; shaky <= tries; shaky++) {
      const other = seen(one(g, shaky));
      if (differs(outputs, seen(got), other, within) === null) {
        c.hanging++;
        return;
      }
      far ||= differs(outputs, seen(right), other, within) !== null;
    }
    c.wrong.push(
      `lane ${lane}: ${what} (its own, the judge's)${far ? "; it hangs on rounding, but never comes to that" : ""}`,
    );
  });
  return c;
}
