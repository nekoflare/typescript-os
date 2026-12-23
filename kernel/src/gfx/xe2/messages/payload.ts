// What a thread begins with: which registers have what, and how inputs are
// got from them (interpolation included).
import type { CompiledShader } from "../compiled";
import type { Emitter } from "../emit";
import type { Program } from "../ir";
import type { Operand, Payload, Virtual } from "../machine";

/** What messages/ keeps of a shader while it's made. */
export type Start = {
  readonly payload: Payload;
  /** r0: 64 bytes, of which messages need some until the end. */
  readonly header: Virtual;
  /** A vertex shader's: where in the URB its vertices go. */
  readonly handles: Virtual | null;
  /** Each lane's number times what its stacks take, if there are stacks: made once. */
  stackBase: Virtual | null;
};

/** Which registers have what, as "fixed" virtuals of the emitter: before anything else is made with it. */
export function begin(e: Emitter, program: Program): Start {
  void e;
  throw new Error(`xe2: messages aren't written (${program.entryPoint})`);
}

/**
 * The program's input of that number, as a source: where it is, if it's
 * there as it's needed (attributes); or what was made of it in a register.
 * They're asked for at the program's beginning only, when all lanes run.
 */
export function readInput(
  e: Emitter,
  start: Start,
  program: Program,
  input: number,
): Operand {
  void [e, start, program, input];
  throw new Error("xe2: messages aren't written");
}

/** What the state has to know, by what the program has of inputs and outputs. begin() goes by the same. */
export function factsOf(
  program: Program,
): Pick<CompiledShader, "vertex" | "fragment"> {
  throw new Error(`xe2: messages aren't written (${program.entryPoint})`);
}
