// The last message of a thread: vertices to the URB, or pixels to their
// targets.
import type { Emitter } from "../emit";
import type { Program } from "../ir";
import type { Operand } from "../machine";
import type { Start } from "./payload";

/**
 * Ends the thread with what the program's `outputs` are (operands as sources,
 * some uniform or immediates). `alive`: a bool that has to be true for a pixel
 * to be written, or null. The message ends the thread, whether any pixel's
 * written or not; its payload is in registers from HIGH on (`high`).
 */
export function finish(
  e: Emitter,
  start: Start,
  program: Program,
  alive: Operand | null,
  outputs: readonly Operand[],
): void {
  void [e, start, program, alive, outputs];
  throw new Error("xe2: messages aren't written");
}
