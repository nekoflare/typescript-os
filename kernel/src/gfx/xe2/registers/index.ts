// Virtual registers to real ones.
//
//   steps.ts      what there is to go over: instructions, spills and fills
//   stretches.ts  from when to when each piece of a virtual register is taken
//   places.ts     where it goes
//   scratch.ts    what finds no place: to scratch memory
//   check.ts      whether that's right, by other means
import { CompilerError } from "../ir";
import { GRF, GRFS, reads, real, writes } from "../machine";
import type { Code, Inst, Operand, Touch, Virtual } from "../machine";
import { fill, spill, SPILL_NEEDS } from "../messages/memory";
import { checkPlaces } from "./check";
import { copies, nearOf, Places } from "./places";
import { toScratch } from "./scratch";
import { isControl, remake } from "./steps";
import { atOnce } from "../steps";
import type { Steps } from "../steps";
import type { Besides } from "./scratch";
import type { Stay, Step } from "./steps";
import { stretches } from "./stretches";
import type { Stretches } from "./stretches";

/** spill() and fill() of messages/memory.ts, or a test's. */
export type Memory = {
  readonly spill: typeof spill;
  readonly fill: typeof fill;
};

export type Used = {
  /** Most that are taken at once. */
  registers: number;
  /** Virtual ones that are in scratch memory. */
  spilled: number;
};

/**
 * Gives every virtual register its place (`at`) and every operand its real
 * one (file "grf"), of the first `registers` there are (128, or fewer to try
 * spilling), but for `high` ones, which are from HIGH on whatever that is.
 *
 * A register is taken while there may be something in it that a lane still
 * wants: that it reads later, on some way it may go, and that's not certainly
 * written before (a write with a predicate, or one that not all lanes come by
 * that read it, isn't one). It may be free in between, and taken again by the
 * same virtual register later. It's not only the lanes that run which count.
 * Instructions are run in the order they're in memory, so others wait
 * meanwhile, and packed registers, messages' results and whatever is noMask
 * are written over all of a register:
 *
 * - on one side of an `if` those wait that go to the other, or to its end;
 * - in a loop those that have left it, and after a `continue` those that wait
 *   for the next turn.
 *
 * What's never written has nothing in it, so nobody is kept from its place but
 * by the instruction that reads it.
 *
 * Each register of a virtual one is by itself in that, and each 4 bytes of a
 * packed one: a message's payload is taken as it's filled, and what of its
 * result nobody wants is free again at once.
 *
 * Fixed ones are taken from the beginning. What's dead after an instruction
 * may have its register taken by that one's result if both are of the same
 * shape and region; never by a message's.
 *
 * What doesn't fit goes to scratch memory (spill() and fill() of
 * messages/memory.ts), after the stacks (code.scratch grows): whole registers.
 * A register that's written under the mask, or in part, is fetched before
 * that, as all of it is stored after. r0 stays, then. Nothing is put between
 * what writes the part of a0 that spill() and fill() have and what reads it. A
 * virtual register that's in scratch memory has no place (`at` is -1); new
 * ones in code.virtuals stand for it where it's named.
 *
 * mov's that move something to where it is go. `check`: goes over it once
 * more, by other means, and throws a CompilerError if two have the same place
 * at the same time.
 */
export function allocate(code: Code, registers: number, check: boolean): Used {
  return atOnce(allocating(code, registers, check));
}
/** The same, a try at a time. */
export const allocating = (
  code: Code,
  registers: number,
  check: boolean,
): Steps<Used> => allocatingWith(code, registers, check, { spill, fill });

/** For tests. `away`: values that go to scratch memory however much room there is. */
export const allocateWith = (...of: Parameters<typeof allocatingWith>): Used =>
  atOnce(allocatingWith(...of));
function* allocatingWith(
  code: Code,
  registers: number,
  check: boolean,
  memory: Memory,
  away: ReadonlySet<Virtual> = new Set(),
): Steps<Used> {
  const known = besides(memory);
  const out = yield* givingOut(code, registers, known, away);
  const { steps, spilled, most, stay } = out;
  if (check) checkPlaces(steps, code.virtuals, registers, stay);
  code.insts = toReal(steps, memory);
  return { registers: most, spilled };
}

/** All but the last step: virtual registers have their places, but operands are still theirs. */
export const giveOut = (...of: Parameters<typeof givingOut>): Given =>
  atOnce(givingOut(...of));
type Given = {
  steps: Step[];
  spilled: number;
  most: number;
  stay: Stay;
};
function* givingOut(
  code: Code,
  registers: number,
  besides: Besides,
  away: ReadonlySet<Virtual> = new Set(),
): Steps<Given> {
  if (registers < 1 || registers > GRFS)
    throw new CompilerError(0, "registers", `there are no ${registers}`);
  let steps = code.insts.map((inst): Step => ({ kind: "inst", inst }));
  // What can't go to scratch memory: what's there for that itself, and r0.
  const stay = new Map<Virtual, number | null>();
  for (const v of code.virtuals) if (v.fixed && v.at < GRF) stay.set(v, null);
  const all = new Set<Virtual>();
  let s = stretches(steps, code.virtuals, stay);
  const goes = (out: ReadonlySet<Virtual>) => {
    for (const v of out) all.add(v);
    steps = toScratch(code, steps, s, out, stay, besides);
    s = stretches(steps, code.virtuals, stay);
  };
  if (away.size > 0) goes(away);
  for (;;) {
    const near = nearOf(steps, code.virtuals);
    const places = () => {
      for (const v of code.virtuals) if (!v.fixed) v.at = -1;
      const keep = all.size > 0;
      return new Places(steps, code.virtuals, s, registers, keep, near);
    };
    const order = inTurn(code.virtuals, s, stay);
    const first = places();
    if (first.fill(order, null) !== null)
      return { steps, spilled: all.size, most: first.most(), stay };
    const there = code.virtuals.map((v) => v.at);
    yield;
    const other = places();
    if (other.fill(bigFirst(order), null) !== null)
      return { steps, spilled: all.size, most: other.most(), stay };
    yield;
    // The first goes on from where it found no place.
    code.virtuals.forEach((v, n) => (v.at = there[n]));
    const out = first.fill(order, stay)!;
    // (Making room may have been enough.)
    if (out.size === 0)
      return { steps, spilled: all.size, most: first.most(), stay };
    yield;
    goes(out);
    yield;
  }
}

/** Those that have to be somewhere first, and those that can't go anywhere else; then as they come. */
function inTurn(
  virtuals: readonly Virtual[],
  s: Stretches,
  stay: Stay,
): Virtual[] {
  const first = (v: Virtual) => {
    let from = Infinity;
    for (let p = s.base[v.id]; p < s.base[v.id + 1]; p++)
      from = Math.min(from, s.when[p][0] ?? Infinity);
    return from;
  };
  const rank = (v: Virtual) => (v.high ? 0 : stay.has(v) ? 1 : 2);
  return virtuals
    .filter((v) => !v.fixed)
    .map((v) => ({ v, rank: rank(v), first: first(v) }))
    .sort(
      (a, b) =>
        a.rank - b.rank ||
        (a.rank === 1 ? b.v.bytes - a.v.bytes : 0) ||
        a.first - b.first ||
        a.v.id - b.v.id,
    )
    .map((o) => o.v);
}
/** The same, but those of several registers before those of one, and what's packed last. */
function bigFirst(order: readonly Virtual[]): Virtual[] {
  const big = (v: Virtual) =>
    v.high ? Infinity : Math.max(v.bytes, v.shape === "lanes" ? GRF : 0);
  return order
    .map((v, n) => ({ v, n }))
    .sort((a, b) => (big(a.v) === big(b.v) ? a.n - b.n : big(b.v) - big(a.v)))
    .map((o) => o.v);
}

/** What isn't a register, but is written by what spills and fills: they're asked for one of each. */
export function besides(memory: Memory): Besides {
  const out: Touch[] = [];
  for (const i of [...memory.spill(1, 1, 0, 2), ...memory.fill(1, 1, 0, 2)])
    writes(i, (t) => t.file === "arf" && out.push(t));
  return out;
}

/** Instructions on real registers. */
export function toReal(steps: readonly Step[], memory: Memory): Inst[] {
  const placed = (o: Operand): Operand =>
    o.file === "virtual" ? real(o, o.virtual!.at + o.byte) : o;
  const out: Inst[] = [];
  const known = besides(memory);
  for (const s of steps) {
    if (s.kind !== "inst") {
      const first = Math.floor(s.of.at / GRF) + s.first;
      const made = memory[s.kind](first, s.count, s.at, s.spare.at / GRF);
      for (const i of made) {
        i.line = s.line;
        only(s.kind, i, first, s.count, s.spare.at / GRF, known);
        out.push(i);
      }
      continue;
    }
    const i = s.inst;
    const plain = copies(i);
    remake(i, placed);
    // A mov to where it is.
    if (
      plain &&
      i.dst!.file === "grf" &&
      i.src[0].file === "grf" &&
      i.dst!.nr === i.src[0].nr &&
      i.dst!.byte === i.src[0].byte
    )
      continue;
    out.push(i);
  }
  return out;
}

/** Throws if what spills or fills reads or writes anything but what it was given, r0 and what all of them write. */
function only(
  kind: "spill" | "fill",
  i: Inst,
  first: number,
  count: number,
  spare: number,
  known: Besides,
): void {
  const inside = (from: number, to: number, nr: number, n: number) =>
    from >= nr * GRF && to <= (nr + n) * GRF;
  let right = i.noMask && !isControl(i);
  reads(i, (t) => {
    if (t.file === "grf")
      right &&=
        inside(t.from, t.to, spare, SPILL_NEEDS) ||
        inside(t.from, t.to, 0, 1) ||
        (kind === "spill" && inside(t.from, t.to, first, count));
  });
  writes(i, (t) => {
    right &&=
      t.file === "grf"
        ? inside(t.from, t.to, spare, SPILL_NEEDS) ||
          (kind === "fill" && inside(t.from, t.to, first, count))
        : known.some((k) => k.nr === t.nr && k.from <= t.from && k.to >= t.to);
  });
  if (!right)
    throw new CompilerError(
      i.line,
      "registers",
      `a ${kind} does more than that`,
    );
}
