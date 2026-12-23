// A program (../ir.ts) to instructions on virtual registers (../machine.ts).
import type { Program } from "../ir";
import type { Code } from "../machine";

/**
 * - A temp or a cell is a virtual register: 64 bytes of "lanes", or 4 of
 *   "packed" if it's uniform, with instructions for one lane that don't mind
 *   which run (ONE of ../emit.ts). A uniform value is read by any instruction
 *   as <0;1,0>. Several temps may be of one virtual register: what a message
 *   gives, vectors for a message's payload.
 * - What's made for each lane is written under the mask (never noMask), and
 *   with each lane's 32 bits where that lane's are: that's what lets lanes that
 *   don't run keep what they have, and registers/ counts on it.
 * - Bools are 32 bits (0 or ~0) in registers. A flag is made where it's
 *   needed, by the instruction before, or by a cmp that's used at once; flags
 *   live no longer than to the end of a block, and select/ alone gives them
 *   out: f0.0 to f2.1. (f3 is messages/'s, for discard.)
 * - Only forms that refuses() of encode/ lets through are made.
 * - Negations and absolute values go into operands, saturate into what made
 *   the value, constants into immediates where there's a form for that;
 *   others are in packed registers, loaded where they're used, or once.
 * - Everything that isn't arithmetic or control flow is messages/'s
 *   functions' to make, called in the order of the program's nodes.
 */
export function select(program: Program): Code {
  throw new Error(`xe2: select isn't written (${program.entryPoint})`);
}
