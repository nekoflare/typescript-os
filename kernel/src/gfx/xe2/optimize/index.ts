// Makes a program better, in place: it does the same, with less.
import type { Program } from "../ir";
import { atOnce } from "../steps";
import type { Steps } from "../steps";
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

// The passes of a round are gone through up to a few dozen times for a big
// shader, in the kernel, before an app's first frame. So a pass takes as long
// as the program is, and no longer:
//
// - Nothing's copied at each `if` or loop, nor asked of all that's inside of
//   it: with ifs in ifs that's quadratic. Cells are in sets that are bits
//   (sets.ts), or noted as they change and put back (simplify.ts); what's in
//   a block is found once, from the innermost on (needed.ts, uniform.ts).
// - What's known of temps is in arrays, by their ids (all are below
//   Program.next). A Map takes several times as long.
// - A pass says false only if it has changed nothing, and true only if it
//   has: rounds go on as long as one says true.
// - In what's done for every node there are no closures, and no lists that
//   are only made to be gone over: no `const [a, b] = args`, map(), slice() or
//   `{ ...node }`. In our compiled code each costs as much as all the rest.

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
export function optimize(program: Program, how: Partial<How> = {}): void {
  atOnce(optimizing(program, how));
}

/** The same, a pass at a time. */
export function* optimizing(
  program: Program,
  { exact = false, watch = null }: Partial<How> = {},
): Steps<void> {
  const pass = (name: string, did: boolean | void): boolean => {
    watch?.(name);
    return did === true;
  };
  // (A pass that would find the program as it left it isn't run: the last two
  // of a round if those before them did nothing. dropUnneeded() has left
  // nothing to do for itself then; straighten() may have, unless it was none.)
  function* settle(): Steps<void> {
    let straight = false;
    for (let i = 0, more = true; more && i < ROUNDS; i++) {
      more = pass("simplify", simplify(program, exact));
      yield;
      if (more || !straight) {
        straight = !pass("straighten", straighten(program));
        more ||= !straight;
      }
      if (!more && i > 0) break;
      const dropped = pass("needed", dropUnneeded(program));
      straight &&= !dropped;
      more ||= dropped;
      yield;
    }
  }
  yield* settle();
  if (pass("divide", divide(program))) yield* settle();
  uniformity(program);
  yield;
  if (pass("hoist", hoist(program))) yield* settle();
  if (!exact && pass("fuse", fuse(program))) yield* settle();
  pass("gather", gather(program));
  tidy(program);
  pass("tidy");
}
