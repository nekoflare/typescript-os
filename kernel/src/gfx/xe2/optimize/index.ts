// Makes a program better, in place: it does the same, with less.
import type { Program } from "../ir";
import { straighten } from "./branches";
import { gather } from "./buffers";
import { divide } from "./divide";
import { fuse } from "./fuse";
import { hoist } from "./hoist";
import { dropUnneeded, tidy } from "./needed";
import { simplify } from "./simplify";
import { uniformity } from "./uniform";

export type How = {
  /** Only what gives the same to the last bit: for tests. */
  exact: boolean;
  /** Told after each pass. */
  watch: ((pass: string) => void) | null;
};

/** So often at most: it's done long before. */
const ROUNDS = 12;

/**
 * Until nothing changes any more:
 *
 * - constants are folded (evaluate() of ../ir.ts says what they come to), and
 *   what's x whatever the other operand is becomes x (algebra.ts).
 * - copies: `mov`s, and `get`s of cells whose value is known there. A cell
 *   that's set once, before all its gets, isn't needed.
 * - what's worked out again in the same block, or in one inside of it, is
 *   worked out once; loads of the same place, too (nothing writes to buffers)
 *   (simplify.ts).
 * - what's needed by nobody goes: ops, sets of cells nobody gets, results of
 *   loads (null), stacks nobody reads, ifs and loops that do nothing
 *   (needed.ts).
 * - ifs whose test is constant; ifs with little in them become selects; loops
 *   of one turn, and what leaves a turn at its end (branches.ts).
 *
 * And once:
 *
 * - divisions of integers and pow, which the hardware hasn't (divide.ts).
 * - what doesn't change in a loop goes before it, but nothing that may cost
 *   more than it saves: registers are few (hoist.ts).
 * - fmad of an fmul and an fadd, if the product isn't needed otherwise
 *   (fuse.ts).
 * - parts of uniform buffers that are read at known offsets are read once, at
 *   the program's beginning, in loads of up to 64 values (buffers.ts).
 *
 * Inputs and bindings that aren't used any more go from the program's lists,
 * with everything that counts by them: but not an attribute's single
 * components. Outputs stay.
 */
export function optimize(
  program: Program,
  { exact = false, watch = null }: Partial<How> = {},
): void {
  const pass = (name: string, did: boolean | void): boolean => {
    watch?.(name);
    return did === true;
  };
  const settle = (): void => {
    for (let i = 0, more = true; more && i < ROUNDS; i++) {
      more = pass("simplify", simplify(program, exact));
      more = pass("straighten", straighten(program)) || more;
      more = pass("needed", dropUnneeded(program)) || more;
    }
  };
  settle();
  if (pass("divide", divide(program))) settle();
  uniformity(program);
  if (pass("hoist", hoist(program))) settle();
  if (!exact && pass("fuse", fuse(program))) settle();
  pass("gather", gather(program));
  tidy(program);
  pass("tidy");
}
