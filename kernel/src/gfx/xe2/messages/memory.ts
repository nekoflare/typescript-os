// Messages to the load/store unit (LSC): buffers, and scratch memory.
import { ONE, instruction } from "../emit";
import type { Emitter } from "../emit";
import type { Inst, Operand, Virtual } from "../machine";
import {
  GRF,
  LANES,
  SFID,
  address,
  grf,
  imm,
  lanes,
  nothing,
  packed,
  scalar,
  to,
} from "../machine";
import type { Stack } from "../ir";
import type { Start } from "./payload";
import {
  SLOT_OFFSETS,
  SPACE,
  STATE_OFFSETS,
  describe,
  gather,
  memory,
  send,
  slotAt,
  stateAt,
  wrong,
} from "./send";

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
  if (count < 1 || count > 4) wrong(e, `${count} values for each lane`);
  const what = `load ${slot} x${count}`;
  const at = gather(e, "offset", [offset]);
  const made = e.lanes(what, count);
  send(
    e,
    {
      sfid: SFID.UGM,
      desc: memory(false, SPACE.SLOT, count, false),
      ex: slotAt(slot),
      lengths: [1, 0, count],
      pure: true,
      what,
    },
    made,
    at,
  );
  return made;
}
/** The same for all lanes: 1, 2, 3, 4, 8, 16, 32 or 64 values, packed. `offset`: uniform, or an immediate. */
export function loadPacked(
  e: Emitter,
  slot: number,
  offset: Operand,
  count: number,
): Virtual {
  const what = `load ${slot} x${count}, one for all`;
  if (offset.file !== "imm" && offset.vstride !== 0)
    wrong(e, `${what}: its offset isn't`);
  // A message can say a small offset itself.
  const small = offset.file === "imm" && offset.bits <= SLOT_OFFSETS;
  const at = e.packed("offset", LANES, GRF);
  e.emit("mov", to(packed(at, "ud")), [small ? imm("ud", 0) : offset], ONE);
  const registers = Math.ceil(count / LANES);
  const made = e.packed(what, registers * LANES, GRF);
  send(
    e,
    {
      sfid: SFID.UGM,
      desc: memory(false, SPACE.SLOT, count, true),
      ex: slotAt(slot, small ? offset.bits : 0),
      lengths: [1, 0, registers],
      pure: true,
      what,
    },
    made,
    packed(at, "ud"),
    null,
    ONE,
  );
  return made;
}

// ---------------------------------------------------------------- scratch memory
//
// Each thread has its own, which is a surface: r0.5 has where its state is
// (from bit 10 on), and messages want that from a0, shifted right by 4. An
// address is from the beginning of the thread's.

/** The bits of r0.5 that are the surface state's. */
const STATE = 0xfffffc00;
/** a0's words that have the surface state: for the program's stacks, from its beginning to its end; and for spill() and fill(), which set it each time. (Those of one don't get in the way of the other.) */
const STACKS = 0;
const SPILLS = 4;

/** Has a0 and the lanes' places in stacks ready: begin() does it, if there are stacks. */
export function beginStacks(
  e: Emitter,
  header: Virtual,
  stacks: readonly Stack[],
): Map<number, Virtual> {
  const made = new Map<number, Virtual>();
  if (stacks.length === 0) return made;
  const state = address(STACKS);
  e.emit("and", to(state), [packed(header, "ud", 5), imm("ud", STATE)], ONE);
  e.emit("shr", to(state), [state, imm("ud", 4)], ONE);
  const eight = { exec: 8, noMask: true };
  const all = { exec: LANES, noMask: true };
  const numbers = e.packed("lanes' numbers", LANES / 2, GRF);
  const low = lanes(numbers, "uw");
  e.emit("mov", to(low), [imm("uv", 0x76543210)], eight);
  e.emit("add", to({ ...low, byte: 16 }), [low, imm("uw", 8)], eight);
  for (const { size } of stacks) {
    if (made.has(size)) continue;
    const bytes = size * 4;
    if (bytes > 0xffff) wrong(e, `a stack of ${size} values`);
    // (Whatever lanes run: it's the same for good.)
    const places = lanes(e.lanes(`places in stacks of ${size}`), "ud");
    e.emit("mov", to(places), [low], all);
    e.emit("mul", to(places), [places, imm("uw", bytes)], all);
    made.set(size, places.virtual!);
  }
  return made;
}

/** Where a lane's values are: an address of each, and what the message adds to it. */
function place(
  e: Emitter,
  start: Start,
  stack: Stack,
  base: number,
  at: Operand,
): { address: Operand; more: number } {
  const own = start.stacks.get(stack.size);
  if (own === undefined) wrong(e, `${stack.name} isn't one of the program's`);
  const places = lanes(own, "ud");
  if (at.file === "imm") {
    const more = base + at.bits * 4;
    if (more <= STATE_OFFSETS) return { address: places, more };
  }
  const made = lanes(e.lanes(`place in ${stack.name}`), "ud");
  const small = base <= STATE_OFFSETS;
  if (at.file === "imm")
    e.emit("mov", to(made), [imm("ud", at.bits * 4 + (small ? 0 : base))]);
  else {
    e.emit("shl", to(made), [at, imm("ud", 2)]);
    if (!small) e.emit("add", to(made), [made, imm("ud", base)]);
  }
  e.emit("add", to(made), [made, places]);
  return { address: made, more: small ? base : 0 };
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
  if (count < 1 || count > 4) wrong(e, `${count} values for each lane`);
  const what = `peek ${stack.name} x${count}`;
  const from = place(e, start, stack, base, at);
  const made = e.lanes(what, count);
  send(
    e,
    {
      sfid: SFID.UGM,
      desc: memory(false, SPACE.SURFACE_STATE, count, false),
      exFrom: address(STACKS),
      exExtra: stateAt(from.more),
      lengths: [1, 0, count],
      pure: true,
      what,
    },
    made,
    from.address,
  );
  return made;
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
  const count = values.length;
  if (count < 1 || count > 4) wrong(e, `${count} values for each lane`);
  const where = place(e, start, stack, base, at);
  const what = `poke ${stack.name} x${count}`;
  send(
    e,
    {
      sfid: SFID.UGM,
      desc: memory(true, SPACE.SURFACE_STATE, count, false),
      exFrom: address(STACKS),
      exExtra: stateAt(where.more),
      lengths: [1, count, 0],
      what,
    },
    null,
    where.address,
    gather(e, what, values),
  );
}
/** What a stack takes of a thread's scratch memory, in bytes: so that the next begins at a register's. */
export const stackBytes = (s: Stack): number => s.size * 4 * LANES;

/** Whole registers that spill() and fill() need for themselves besides: registers/ keeps them free, if it spills at all. */
export const SPILL_NEEDS = 1;

/** The instructions both begin with: a0 has the surface, `spare` the address. */
function reach(at: number, spare: number): Inst[] {
  const state = scalar(grf(0, "ud", 5 * 4));
  const temp = scalar(grf(spare, "ud"));
  return [
    // (Not in a0 itself, which so never has anything else in it.)
    instruction("and", to(temp), [state, imm("ud", STATE)], ONE),
    instruction("shr", to(address(SPILLS)), [temp, imm("ud", 4)], ONE),
    instruction("mov", to(temp), [imm("ud", at)], ONE),
  ];
}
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
  const message = describe({
    sfid: SFID.UGM,
    desc: memory(true, SPACE.SURFACE_STATE, count * LANES, true),
    exFrom: address(SPILLS),
    lengths: [1, count, 0],
    what: `spill x${count}`,
  });
  const payload = [scalar(grf(spare, "ud")), grf(first, "ud")];
  return [
    ...reach(at, spare),
    instruction("send", nothing(), payload, { ...ONE, send: message }),
  ];
}
export function fill(
  first: number,
  count: number,
  at: number,
  spare: number,
): Inst[] {
  const message = describe({
    sfid: SFID.UGM,
    desc: memory(false, SPACE.SURFACE_STATE, count * LANES, true),
    exFrom: address(SPILLS),
    lengths: [1, 0, count],
    pure: true,
    what: `fill x${count}`,
  });
  const payload = [scalar(grf(spare, "ud")), nothing()];
  const into = to(grf(first, "ud"));
  return [
    ...reach(at, spare),
    instruction("send", into, payload, { ...ONE, send: message }),
  ];
}
