// What all messages have in common: their descriptors, bit by bit, and the
// registers their payloads are in. Descriptors are as Mesa's gen_helpers.h,
// brw_eu.h and gen_encoding.cpp put them together for Xe2.
import type { Emitter, More } from "../emit";
import { CompilerError } from "../ir";
import type { Inst, Operand, RegType, Send, Virtual } from "../machine";
import { GRF, SFID, SIZE, as, lanes, nothing, to } from "../machine";

/** Ours, not the shader's. */
export function wrong(e: { readonly line: number }, what: string): never {
  throw new CompilerError(e.line, "messages", what);
}

// ---------------------------------------------------------------- descriptors

/** Where an address of the load/store unit is one: in nothing's, by itself; a surface state's, whose offset a0 has; a binding table slot's. */
export const SPACE = { FLAT: 0, SURFACE_STATE: 2, SLOT: 3 } as const;
/** How a message is cached: as the memory's own setting (MOCS) says; or not at all, which is how the URB has it. */
export const CACHE = { MOCS: 0, NONE: 2 } as const;
/** How many values, and the number that says so. */
const COUNTS = [1, 2, 3, 4, 8, 16, 32, 64];

/**
 * A load's or a store's, of 32-bit values at 32-bit addresses. Of each lane
 * (`block` false), `count` values from its own address on, a register for
 * each; or a block: `count` values from the one address there is, next to
 * each other in registers.
 */
export function memory(
  store: boolean,
  space: number,
  count: number,
  block: boolean,
  cache: number = CACHE.MOCS,
): number {
  const size = COUNTS.indexOf(count);
  if (size < 0 || (!block && count > 8))
    throw new Error(`xe2: no message has ${count} values`);
  const [a32, d32] = [2, 2];
  return (
    ((store ? 4 : 0) |
      (a32 << 7) |
      (d32 << 9) |
      (size << 12) |
      (block ? 1 << 15 : 0) |
      (cache << 16) |
      (space << 29)) >>>
    0
  );
}
/** The extended one for a slot of the binding table, with what's added to each address: from -2048 to 2047. */
export const slotAt = (slot: number, offset = 0): number =>
  ((slot << 24) | ((offset & 0xfff) << 12)) >>> 0;
/** The biggest that slotAt() takes. */
export const SLOT_OFFSETS = 0x7ff;
/** The same without a surface (the URB): 20 bits, with a sign. */
export const flatAt = (offset: number): number => (offset << 12) >>> 0;
/** The same where a0 has the surface state: Send's `exExtra`, 17 bits with a sign. */
export const stateAt = (offset: number): number =>
  ((((offset >> 4) & 0x1fff) << 19) | ((offset & 0xf) << 12)) >>> 0;
export const STATE_OFFSETS = 0xffff;

/** The sampler's messages: their numbers, and in what order their parameters are. Those at the end that are 0 needn't be sent. */
export const SAMPLER = {
  /** lod, u, v, r, ai */
  SAMPLE_L: 2,
  /** u, v, lod, r */
  LD: 7,
  /** lod */
  RESINFO: 10,
  /** u, v, r, ai */
  SAMPLE_LZ: 24,
  /** u, v, r */
  LD_LZ: 26,
  /** si, mcs0 to mcs3, u, v, r, lod: 16 bits each */
  LD2DMS_W: 28,
} as const;
/** For 16 lanes, with 32 bits of each back; `narrow`: parameters are 16 bits, in the lower half of a register each. */
export const sampling = (
  message: number,
  slot: number,
  sampler: number,
  narrow = false,
): number =>
  (slot |
    (sampler << 8) |
    (message << 12) |
    (1 << 17) |
    (narrow ? 1 << 29 : 0)) >>>
  0;

/** A color target's, for 16 lanes with one color each. */
export const target = (index: number, last: boolean): number =>
  index | (last ? 1 << 12 : 0) | (12 << 14);
/** The extended one: `mask` if there's a sample mask before the colors; `none` if there's no target at all. */
export const targetMore = (
  index: number,
  mask: boolean,
  none: boolean,
): number =>
  ((index << 21) | (none ? 1 << 20 : 0) | (mask ? 1 << 12 : 0)) >>> 0;

// ---------------------------------------------------------------- the instruction

/** What of a message isn't as it mostly is. `desc` is without its lengths. */
export type Message = {
  sfid: number;
  desc: number;
  lengths: readonly [number, number, number];
  what: string;
  ex?: number;
  exFrom?: Operand;
  exExtra?: number;
  eot?: boolean;
  pure?: boolean;
};
export function describe(m: Message): Send {
  const [payload, more, back] = m.lengths;
  if (payload < 1 || payload > 15 || more > 31 || back > 31)
    throw new Error(`xe2: a message of ${m.lengths.join(", ")} registers`);
  return {
    sfid: m.sfid,
    desc: (m.desc | (payload << 25) | (back << 20)) >>> 0,
    descFrom: null,
    ex: m.ex ?? 0,
    exFrom: m.exFrom ?? null,
    exExtra: m.exExtra ?? 0,
    bindless: m.exFrom !== undefined,
    lengths: m.lengths,
    eot: m.eot ?? false,
    pure: m.pure ?? false,
    what: m.what,
  };
}
/** Sends it. Null: it has no second half; nothing comes back. */
export function send(
  e: Emitter,
  m: Message,
  back: Virtual | null,
  payload: Operand,
  second: Operand | null = null,
  more: More = {},
): Inst {
  if (second !== null) second = apart(e, m, payload, second);
  return e.emit(
    // (A pixel has to wait for the one before it at the same place.)
    m.sfid === SFID.RENDER ? "sendc" : "send",
    back === null ? nothing() : to(lanes(back, "ud")),
    [payload, second ?? nothing()],
    { ...more, send: describe(m) },
  );
}

// ---------------------------------------------------------------- payloads

/** The second payload where the first isn't: they can't have a register in common, though they may be of the same value (a texel at x, x). */
function apart(
  e: Emitter,
  m: Message,
  first: Operand,
  second: Operand,
): Operand {
  const [one, other] = [first.byte / GRF, second.byte / GRF];
  if (
    first.virtual !== second.virtual ||
    one >= other + m.lengths[1] ||
    other >= one + m.lengths[0]
  )
    return second;
  const all = e.lanes(`${m.what}, again`, m.lengths[1]);
  for (let n = 0; n < m.lengths[1]; n++)
    put(e, all, n, { ...second, byte: second.byte + n * GRF });
  return lanes(all, "ud");
}

/** Whether it's a register as it is: a value of each lane, in its place. */
const whole = (o: Operand): boolean =>
  o.file === "virtual" &&
  o.vstride === 1 &&
  o.byte % GRF === 0 &&
  SIZE[o.type] === 4 &&
  !o.negate &&
  !o.abs;

/** Puts a value into register `n` of a payload, for each lane that runs. */
export function put(e: Emitter, all: Virtual, n: number, o: Operand): void {
  const plain = !o.negate && !o.abs;
  const type: RegType = plain ? "ud" : o.type;
  e.emit("mov", to(lanes(all, type, n)), [as(o, type)]);
  // It may be made there in the first place.
  if (!whole(o)) return;
  const from = o.virtual!;
  const byte = n * GRF - o.byte;
  if (
    from.hint === null &&
    !from.fixed &&
    from.shape === "lanes" &&
    byte >= 0 &&
    byte + from.bytes <= all.bytes
  )
    from.hint = { of: all, byte };
}
/**
 * Values, a register each, one after the other: where they are, if that's how
 * they are, or in new ones. `last`: the thread's last message has them.
 */
export function gather(
  e: Emitter,
  name: string,
  values: readonly Operand[],
  last = false,
): Operand {
  const [first] = values;
  const there = values.every(
    (o, n) =>
      whole(o) &&
      o.virtual === first.virtual &&
      o.byte === first.byte + n * GRF,
  );
  if (there && !last) return as(first, "ud");
  const all = e.lanes(name, values.length, last);
  values.forEach((o, n) => put(e, all, n, o));
  return lanes(all, "ud");
}

/** A value's lower 16 bits, of each lane, as a source. */
export function half(o: Operand): Operand {
  if (o.file === "imm") return { ...as(o, "uw"), bits: o.bits & 0xffff };
  if (o.vstride === 0) return as(o, "uw");
  return { ...as(o, "uw"), vstride: 2, width: 1, hstride: 0 };
}
/**
 * The same as gather(), of 16 bits each: they're in the lower half of their
 * registers. They're put there whatever lanes run, as a value of all lanes at
 * once: a message doesn't look at those of lanes that don't. Written for some
 * lanes only, the rest would have to be kept from turn to turn of a loop, as
 * registers/ sees no lane's 32 bits in it. (The last message's isn't in one.)
 */
export function gatherHalves(
  e: Emitter,
  name: string,
  values: readonly Operand[],
  last = false,
): Operand {
  const all = last
    ? e.lanes(name, values.length, last)
    : e.packed(name, (values.length * GRF) / 4, GRF);
  values.forEach((o, n) => {
    let from = o;
    if (o.negate || o.abs) {
      const made = e.lanes(name);
      put(e, made, 0, o);
      from = lanes(made, "ud");
    }
    e.emit("mov", to(lanes(all, "uw", n)), [half(from)], { noMask: !last });
  });
  return lanes(all, "ud");
}
