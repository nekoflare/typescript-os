// What a shader's text means, worked out from the checked tree itself
// (src/gfx/virgl/wgsl-check.ts) by nobody's compiler: the judge of all that's
// made of it. It has nothing of src/gfx/xe2/'s but the types of inputs and
// outputs.
import type { Checked } from "../../../src/gfx/virgl/wgsl-check";
import type { Output } from "../../../src/gfx/xe2/ir";
import type { Given, Result, World } from "../world";

/**
 * One lane. Floats are rounded to 32 bits after each operation, as WGSL has
 * it. `outputs` are in the order of a Program's (position first; varyings
 * and colors with all the components they're declared with). With one sample
 * the sample mask is no output, but says whether it's alive.
 */
export function judge(
  module: Checked,
  entryPoint: string,
  world: World,
  given: Given,
  options: { samples?: 1 | 4; most?: number; exact?: boolean } = {},
): { outputs: Output[]; result: Result } {
  void [module, world, given, options];
  throw new Error(`the judge isn't written (${entryPoint})`);
}
