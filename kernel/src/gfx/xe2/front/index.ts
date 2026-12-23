// The checked tree of a shader (../../virgl/wgsl-check.ts) to a Program
// (../ir.ts), for one entry point.
import type { Checked } from "../../virgl/wgsl-check";
import type { Program } from "../ir";

/** An array indexed as the shader runs that has at most so many values in all is in cells, one of which is chosen by select; a bigger one is a Stack. */
export const IN_CELLS = 16;

/**
 * An entry point as a program.
 *
 * - Vectors, matrices, arrays and structures are taken apart: a value (32
 *   bits) for each of their components, in the order of their leaves.
 * - Functions are put where they're called, each time. What's returned is in
 *   cells. A return, or a discard, that isn't at the end leaves by `break`s
 *   from a loop of one turn around the function's body, with a cell that says
 *   so to the loops in between. What follows a discard isn't run: alive is
 *   false then, and the outputs are anything.
 * - A loop's `next` and `until` are put before each `continue`, and at the
 *   body's end.
 * - Expressions are worked out in WGSL's order, && and || and what's costly in
 *   a select by `if`s, unless there's nothing to it (`effects` and `cost` of
 *   an Expr).
 * - `let`s, and variables that are never written after they're made, are
 *   temps; others are cells, or a Stack (IN_CELLS). A variable has its value
 *   at its declaration each time that's come to; a stack's zeros are only
 *   written if the checker doesn't say they needn't be (`Variable.stack`).
 * - Pointers are followed at compile time: they're to a function's variables.
 * - An index as the shader runs that's beyond an array's end gives any of its
 *   elements, or writes to any of them, but nothing else's: it's clamped,
 *   unless it can be seen that it needn't be. (Buffers see to that themselves.)
 * - What a buffer's value is read by is one `load` for each vector, or for as
 *   much of it as is asked for. An array's length (count 0) isn't known.
 * - textureSample is textureSampleLevel of 0: no texture has more than one
 *   level, and samplers do the same whether a picture gets bigger or smaller.
 *   Derivatives aren't taken.
 * - Functions the hardware hasn't are made of what it has (tan, atan2, sign,
 *   length, unpack4x8unorm and so on); x / 0 of integers is x, and x % 0 is 0.
 *
 * - With one sample there's no output "sample_mask": a pixel whose mask hasn't
 *   the lowest bit isn't alive. The hardware can't have a mask then.
 *
 * What of WGSL isn't taken is a WgslError with its line.
 */
export function lower(
  module: Checked,
  entryPoint: string,
  samples: 1 | 4,
): Program {
  void [module, samples];
  throw new Error(`xe2: front isn't written (${entryPoint})`);
}
