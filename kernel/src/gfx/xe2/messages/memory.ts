// Messages to the load/store unit (LSC): buffers, and scratch memory.
import type { Emitter } from "../emit";
import type { Inst, Operand, Virtual } from "../machine";
import type { Stack } from "../ir";
import type { Start } from "./payload";

/**
 * Values that are one after the other in the buffer in a slot of the binding
 * table, from a lane's own offset on (bytes, ud, read as each lane's): 1 to 4
 * registers of the result, a component each. Beyond the end it's 0.
 */
export function loadLanes(
  e: Emitter,
  slot: number,
  offset: Operand,
  count: number,
): Virtual {
  void [e, slot, offset, count];
  throw new Error("xe2: messages aren't written");
}
/** The same for all lanes: 1, 2, 3, 4, 8, 16, 32 or 64 values, packed. `offset`: uniform, or an immediate. */
export function loadPacked(
  e: Emitter,
  slot: number,
  offset: Operand,
  count: number,
): Virtual {
  void [e, slot, offset, count];
  throw new Error("xe2: messages aren't written");
}

/**
 * Each lane's own value `at` (ud, in values) of a stack that begins at byte
 * `base` of the thread's scratch memory, and those after it: as loadLanes. A
 * lane's stack is in one piece, all lanes' one after the other.
 */
export function peek(
  e: Emitter,
  start: Start,
  stack: Stack,
  base: number,
  at: Operand,
  count: number,
): Virtual {
  void [e, start, stack, base, at, count];
  throw new Error("xe2: messages aren't written");
}
/** Only lanes that run write. */
export function poke(
  e: Emitter,
  start: Start,
  stack: Stack,
  base: number,
  at: Operand,
  values: readonly Operand[],
): void {
  void [e, start, stack, base, at, values];
  throw new Error("xe2: messages aren't written");
}
/** What a stack takes of a thread's scratch memory, in bytes: so that the next begins at a register's. */
export const stackBytes = (s: Stack): number => s.size * 4 * 16;

/** Whole registers that spill() and fill() need for themselves besides: registers/ keeps them free, if it spills at all. */
export const SPILL_NEEDS = 1;
/**
 * Whole registers to scratch memory, whatever lanes run, and back: real ones
 * already, 1, 2 or 4 from `first` on, at byte `at` (divisible by 64) of the
 * thread's. r0 has to be what it was at the start. `spare`: SPILL_NEEDS
 * registers from there on, which nobody else has then.
 */
export function spill(
  first: number,
  count: number,
  at: number,
  spare: number,
): Inst[] {
  void [first, count, at, spare];
  throw new Error("xe2: messages aren't written");
}
export function fill(
  first: number,
  count: number,
  at: number,
  spare: number,
): Inst[] {
  void [first, count, at, spare];
  throw new Error("xe2: messages aren't written");
}
