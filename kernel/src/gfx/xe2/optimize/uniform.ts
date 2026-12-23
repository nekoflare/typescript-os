// What's the same for all lanes that run: `uniform` of temps, cells, ifs and
// loops. Such values take a sixteenth of the room and one instruction for one
// lane, and are what offsets of big loads have to be.
import type { Program } from "../ir";

/**
 * Says of everything whether it's uniform. At first all is, and what isn't is
 * found until nothing changes:
 *
 * - A temp isn't if one of its node's operands isn't; if it's an input
 *   (all of them are each lane's); a `get` of a cell that isn't; a `peek`, a
 *   `sample` or a `fetch` (always).
 * - An `if` isn't if its test isn't.
 * - A `loop` isn't if there's a break or a continue of it that's in an `if`
 *   (or in an inner loop's) that isn't: lanes leave it at different turns.
 * - A cell isn't if a value it's set to isn't; or if it's set where not all of
 *   the lanes are that may get it. That's so if between that `set` and the
 *   innermost block that has all of the cell's gets and sets there's an `if`
 *   or a `loop` that isn't uniform. And in a loop, what comes after an `if`
 *   that isn't uniform with a `break` or a `continue` in it is run by fewer
 *   lanes than came into the loop's body: a set there counts as one inside of
 *   that `if`, for gets that are after the loop, or, with a `continue`, at the
 *   beginning of the next turn.
 */
export function uniformity(program: Program): void {
  void program;
  throw new Error("xe2: uniform isn't written");
}
