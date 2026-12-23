// What each instruction has to wait for: on Xe2 that's said by software, in
// the instruction (SWSB). What's forgotten here shows as a wrong pixel now
// and then, on the card only.
import type { Code } from "../machine";

/**
 * Sets `wait` of every instruction, and puts `sync`s in between where one
 * can't say it all. Registers are real by now.
 *
 * Instructions of one in-order pipe (F, I, L, M: ../machine.ts) begin and end
 * in order, but a read doesn't wait for the write before it by itself, not
 * even in the same pipe; and pipes know nothing of each other. Messages end
 * whenever they do. So one has to wait
 *
 * - to read what another writes: always, whichever pipes they're of;
 * - to write what another writes or reads: if that's of another pipe;
 * - to read or write what a message gives: for its token, "dst";
 * - to write what a message has as its payload: for its token, "src";
 * - the same for flags, the accumulator and a0, across pipes. (Within one the
 *   hardware sees to flags and the accumulator.)
 *
 * A distance says how many instructions of a pipe back, 7 at most. As a pipe
 * is in order, all before that one are done then, too: so 7 does for what's
 * further back, and nothing's needed for what's so far back that it's done for
 * certain (jay_lower_scoreboard.c has how far that is for each pipe).
 * Taking a branch waits for all in-order pipes, so distances only matter from
 * one block to the next one in memory; tokens stay from block to block, around
 * loops, too, until nothing changes.
 *
 * "all": each instruction waits for the one before it in every pipe (A@1),
 * and after each message comes a sync for its token.
 */
export function addWaits(code: Code, how: "needed" | "all"): void {
  void [code, how];
  throw new Error("xe2: waits aren't written");
}
