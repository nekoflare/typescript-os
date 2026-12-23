// Virtual registers to real ones.
import type { Code } from "../machine";

/**
 * Gives every virtual register its place (`at`) and every operand its real
 * one (file "grf"), of the first `registers` there are (128, or fewer to try
 * spilling), but for `high` ones, which are from HIGH on whatever that is.
 *
 * From when to when a register is taken, in the order instructions are in
 * memory: from the first that names it to the last. That one stretch covers
 * what's special here: with an `if` both of its sides are run, one after the
 * other, so what's needed on the other side, or after it, has to stay; lanes
 * that don't run keep what they have, but packed registers, messages' results
 * and whatever is noMask are written over all of it. Then loops:
 *
 * - named in a loop and outside of it (before or after): it's taken in all of
 *   the loop. Lanes that have left it still need what they had, and the next
 *   turn needs what was there before.
 * - named only in the loop: only if a lane may read what another turn left,
 *   that is, if on some way from the loop's beginning to a read there's no
 *   write (one in an `if` that the read isn't in, or with a predicate, doesn't
 *   count as one). Then it's in all of that loop, too.
 *
 * Fixed ones are taken from the beginning. What's dead after an instruction
 * may have its register taken by that one's result if both are of the same
 * shape and region; never by a message's.
 *
 * What doesn't fit goes to scratch memory (spill() and fill() of
 * messages/memory.ts), after the stacks (code.scratch grows): whole registers.
 * A register that's written under the mask, or in part, is fetched before
 * that, as all of it is stored after. r0 stays, then.
 *
 * mov's that move something to where it is go. `check`: goes over it once
 * more, by other means, and throws a CompilerError if two have the same place
 * at the same time.
 */
export function allocate(
  code: Code,
  registers: number,
  check: boolean,
): { registers: number; spilled: number } {
  void [code, registers, check];
  throw new Error("xe2: registers aren't written");
}
