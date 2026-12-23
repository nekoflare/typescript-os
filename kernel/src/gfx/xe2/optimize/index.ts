// Makes a program better, in place: it does the same, with less.
import type { Program } from "../ir";

/**
 * Until nothing changes any more, or a few times over:
 *
 * - constants are folded (evaluate() of ../ir.ts says what they come to), and
 *   what's x whatever the other operand is becomes x. Not x + 0.0 for -0.0,
 *   nor x * 0.0, unless WGSL lets it (NaN and infinities it does).
 * - copies: `mov`s, and `get`s of cells whose value is known there. A cell
 *   that's set once, before all its gets, isn't needed.
 * - what's worked out again in the same block, or in one inside of it, is
 *   worked out once; loads of the same place, too (nothing writes to buffers).
 * - what's needed by nobody goes: ops, sets of cells nobody gets, results of
 *   loads (null), stacks nobody reads, ifs and loops that do nothing.
 * - ifs whose test is constant; ifs with little in them become selects.
 * - what doesn't change in a loop goes before it, but nothing that may cost
 *   more than it saves: registers are few (see registers/).
 * - fmad of an fmul and an fadd, if the product isn't needed otherwise.
 * - parts of uniform buffers that are read at known offsets are read once, at
 *   the program's beginning, in one `load` of 8, 16, 32 or 64 values.
 *
 * Inputs, outputs, and bindings that aren't used any more go from the
 * program's lists, with everything that counts by them: but not an attribute's
 * or a color's single components.
 */
export function optimize(program: Program): void {
  void program;
  throw new Error("xe2: optimize isn't written");
}
