// Xe2's execution unit, simulated: runs a thread of machine code, ours and
// Mesa's (yardstick/), from its words on. It takes nothing for granted that
// the compiler says of itself: what an instruction reads and writes, and what
// a message or a payload looks like, it knows from Mesa and the hardware's
// documentation, not from src/gfx/xe2/. Only decode() is the compiler's, which
// is checked against gentool.
import type { CompiledShader } from "../../../src/gfx/xe2/compiled";
import type { Output } from "../../../src/gfx/xe2/ir";
import type { Given, Result, World } from "../world";

export type Fault = {
  /** Which instruction, and WGSL's line if that's known. */
  at: number;
  line: number;
  what: string;
};
export type Ran = {
  /** For each of `given`. */
  results: Result[];
  /**
   * What would go wrong on the card, some time or other:
   *
   * - a register, flag, accumulator or a0 read, or written, whose writer (or
   *   reader) in another pipe, or in the same one, or a message, wasn't waited
   *   for: whatever it reads is then wrong here, too;
   * - a token used again, or read by a sync, that isn't out; tokens past 15;
   * - registers read that nothing was ever written to, in lanes that run;
   * - scratch memory of another thread; a payload or a descriptor that isn't
   *   one; the end without a last message; a sample mask for a target with one
   *   sample;
   * - an instruction the hardware doesn't have, or this doesn't know.
   */
  faults: Fault[];
  /** Instructions that ran, and messages. */
  steps: number;
  messages: number;
};

/**
 * One thread, for up to 16 lanes: a fragment shader's are pixels, four by four
 * in squares of two by two, and those that `given` hasn't aren't covered.
 * `outputs`: what's wanted of what it ends with.
 */
export function runThread(
  shader: CompiledShader,
  outputs: readonly Output[],
  world: World,
  given: readonly (Given | null)[],
  options: { most?: number; samples?: 1 | 4 } = {},
): Ran {
  void [outputs, world, given, options];
  throw new Error(`the EU isn't written (${shader.entryPoint})`);
}
