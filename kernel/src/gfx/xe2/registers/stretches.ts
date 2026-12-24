// From when to when each virtual register is taken: index.ts says by what
// rules. A piece at a time: a register of what lanes have, 4 bytes of what's
// packed; so what a message gives goes back a component at a time, and its
// payload is only taken as it's filled.
import { CompilerError } from "../ir";
import type { Touch, Virtual } from "../machine";
import { GRF, nesting } from "../machine";
import type { Inst } from "../machine";
import { certainty, isControl, stepReads, stepWrites } from "./steps";
import type { Stay, Step } from "./steps";

/**
 * Times are twice a step's index for what it reads, and one more for what it
 * writes. What a step only reads is taken until it has written, too (a
 * stretch's end is odd): whether its result may have the same place is
 * places.ts's to say.
 */
export const readAt = (step: number): number => step * 2;
export const writtenAt = (step: number): number => step * 2 + 1;

/** How many turns a loop is taken to have. */
export const IN_LOOP = 8;

export type Stretches = {
  /** The first piece of each virtual, by its id, and at the end how many there are. */
  readonly base: Int32Array;
  /**
   * Of each piece, when it's taken: a stretch's first time and its last, then
   * the next one's. In between nobody wants what's in it, and somebody else
   * may have its place. None if nobody names it.
   */
  readonly when: readonly (readonly number[])[];
  /** Of each virtual: how often it's named, once in a loop counting for IN_LOOP. */
  readonly uses: Float64Array;
  /** Of each virtual: how many registers it takes, for how long. */
  readonly size: Float64Array;
};

/** Whether a piece has something from before a step that's wanted then, or later. */
export const wantedBefore = (s: Stretches, piece: number, step: number) =>
  reaches(s.when[piece], readAt(step) - 1, readAt(step));
/** The same of what it has after a step. */
export const wantedAfter = (s: Stretches, piece: number, step: number) =>
  reaches(s.when[piece], writtenAt(step), writtenAt(step) + 1);
/** Whether one stretch has both times in it. */
function reaches(when: readonly number[], a: number, b: number): boolean {
  for (let n = 0; n < when.length; n += 2)
    if (when[n] <= a && when[n + 1] >= b) return true;
  return false;
}

/** How big a virtual's pieces are, in bytes. */
export const pieceOf = (v: Virtual): number =>
  v.shape === "lanes" && !(v.fixed && v.at % GRF !== 0) ? GRF : 4;

/** Calls `each` with every piece that `t` has some of, and whether it has all of it. */
export function piecesOf(
  virtuals: readonly Virtual[],
  base: Int32Array,
  t: Touch,
  each: (piece: number, whole: boolean) => void,
): void {
  if (t.file !== "virtual") return;
  const v = virtuals[t.nr];
  const size = pieceOf(v);
  for (let n = Math.floor(t.from / size); n * size < t.to; n++) {
    const end = Math.min(v.bytes, (n + 1) * size);
    each(base[t.nr] + n, t.from <= n * size && t.to >= end);
  }
}

/** `brief`: what scratch.ts made; it's for a step or a few, whatever loops they're in, and there from the first to the last. */
export function stretches(
  steps: readonly Step[],
  virtuals: readonly Virtual[],
  brief: Stay,
): Stretches {
  const base = new Int32Array(virtuals.length + 1);
  virtuals.forEach((v, n) => {
    if (v.id !== n) throw new CompilerError(0, "registers", `${v.name}'s id`);
    base[n + 1] = base[n] + Math.ceil(v.bytes / pieceOf(v));
  });
  const pieces = base[virtuals.length];
  const uses = new Float64Array(virtuals.length);

  // Which pieces each step reads, writes, and certainly writes for each lane
  // that runs; and which steps are the first and the last to name each.
  const read: number[][] = [];
  const written: number[][] = [];
  const sure: number[][] = [];
  // (The time of the first.)
  const first = new Int32Array(pieces).fill(-1);
  const last = new Int32Array(pieces).fill(-1);
  // From when on there may be something in it: from what writes it, or from
  // the beginning of the outermost loop that's in.
  const begun = new Int32Array(pieces).fill(0x7fffffff);
  let weight = 1;
  let outermost = -1;
  steps.forEach((s, at) => {
    if (s.kind === "inst") {
      if (s.inst.op === "do") {
        if (weight === 1) outermost = at;
        weight *= IN_LOOP;
      }
      if (s.inst.op === "while") weight /= IN_LOOP;
      if (weight === 1) outermost = -1;
    }
    const r: number[] = [];
    const w: number[] = [];
    const all: number[] = [];
    const named = (
      t: Touch,
      time: number,
      each: (p: number, whole: boolean) => void,
    ) => {
      if (t.file !== "virtual") return;
      if (t.from < 0 || t.to > virtuals[t.nr].bytes)
        throw new CompilerError(
          s.kind === "inst" ? s.inst.line : s.line,
          "registers",
          `${virtuals[t.nr].name} has ${virtuals[t.nr].bytes} bytes, not ${t.from} to ${t.to}`,
        );
      uses[t.nr] += weight;
      piecesOf(virtuals, base, t, (p, whole) => {
        if (first[p] < 0) first[p] = time;
        last[p] = at;
        each(p, whole);
      });
    };
    stepReads(s, (t) => named(t, readAt(at), (p) => r.push(p)));
    stepWrites(s, (t) => {
      const certain = certainty(s, t) !== "none";
      named(t, writtenAt(at), (p, whole) => {
        w.push(p);
        if (certain && whole) all.push(p);
        const time = outermost >= 0 ? readAt(outermost) : writtenAt(at);
        begun[p] = Math.min(begun[p], time);
      });
    });
    read.push(r);
    written.push(w);
    sure.push(all);
  });
  for (const v of virtuals)
    if (v.fixed) begun.fill(-1, base[v.id], base[v.id + 1]);

  const when: number[][] = Array.from({ length: pieces }, () => []);
  const insts = steps.map((s) => (s.kind === "inst" ? s.inst : null));
  const taken = new Taken(when, begun);
  wanted(insts, read, sure, pieces, (at, before, after, waiting) => {
    taken.is(writtenAt(at), after, waiting, [...written[at], ...read[at]]);
    taken.is(readAt(at), before, waiting, read[at]);
  });
  taken.end();
  // (What a spill stores is all lanes', those that wait, too: so it's not for
  // what one lane does with it to say when it's wanted.)
  for (const v of virtuals)
    if (!v.fixed && brief.has(v))
      for (let p = base[v.id]; p < base[v.id + 1]; p++)
        if (first[p] >= 0) when[p] = [first[p], writtenAt(last[p])];

  const size = new Float64Array(virtuals.length);
  for (const v of virtuals)
    for (let p = base[v.id]; p < base[v.id + 1]; p++)
      for (let n = 0; n < when[p].length; n += 2)
        size[v.id] += ((when[p][n + 1] - when[p][n] + 1) * pieceOf(v)) / GRF;
  return { base, when, uses, size };
}

type Set32 = Uint32Array;
const add = (set: Set32, p: number): void => {
  set[p >> 5] |= 1 << (p & 31);
};
const drop = (set: Set32, p: number): void => {
  set[p >> 5] &= ~(1 << (p & 31));
};
const join = (into: Set32, other: Set32): void => {
  for (let n = 0; n < into.length; n++) into[n] |= other[n];
};

/** Makes stretches of what's taken at each time, told from the last one back. */
class Taken {
  /** What's taken at the time it was told of last: `ends` has until when. */
  private now: Set32;
  private readonly ends: Int32Array;
  /** What there may be something in, by then; and the pieces by when that begins. */
  private readonly filled: Set32;
  private readonly begins = new Map<number, number[]>();
  private time = 0;

  constructor(
    private readonly when: number[][],
    begun: Int32Array,
  ) {
    this.now = new Uint32Array((when.length + 31) >> 5);
    this.filled = this.now.slice();
    this.ends = new Int32Array(when.length);
    begun.forEach((time, p) => {
      if (time === 0x7fffffff) return;
      add(this.filled, p);
      const others = this.begins.get(time);
      if (others === undefined) this.begins.set(time, [p]);
      else others.push(p);
    });
  }

  /** What's `wanted` by lanes that run, or by those that wait, is taken if there may be something in it; and so is what's `named`, whatever's in it. */
  is(
    time: number,
    wanted: Set32,
    waiting: Set32,
    named: readonly number[],
  ): void {
    const { filled, now } = this;
    const next = new Uint32Array(now.length);
    for (let n = 0; n < next.length; n++)
      next[n] = (wanted[n] | waiting[n]) & filled[n];
    for (const p of named) add(next, p);
    this.change(next, time);
    for (const p of this.begins.get(time) ?? []) drop(filled, p);
    this.time = time;
  }
  end(): void {
    // (What's there at the first instruction has been there from the start.)
    this.change(new Uint32Array(this.now.length), -2);
    for (const w of this.when) {
      w.reverse();
      if (w[0] === 0) w[0] = -1;
    }
  }
  private change(next: Set32, time: number): void {
    for (let n = 0; n < next.length; n++)
      for (let bits = next[n] ^ this.now[n]; bits !== 0; bits &= bits - 1) {
        const p = n * 32 + 31 - Math.clz32(bits & -bits);
        // (Backwards: the end first.)
        if ((next[n] >>> (p & 31)) & 1) this.ends[p] = time;
        else this.when[p].push(this.ends[p], this.time);
      }
    this.now = next;
  }
}

/** Where lanes wait that don't run now. */
type Around = {
  /** The `do`; -1: it's an if. */
  readonly loop: number;
  /** What's wanted by those that come back at its end: an if's `endif`, or after the loop. */
  readonly end: Set32;
  /** By those of an if's other side; or by those that wait for the loop's next turn. */
  other: Set32 | null;
};

/**
 * What of the pieces lanes want, before and after each step, from the last
 * one back: those that run, and those that `wait`. Wanted is what's read
 * later, unless it's certainly written before that: each lane's own way is
 * followed, not the hardware's. That one goes over both sides of an if, and
 * through a loop as long as there's a lane in it; so what's wanted on the
 * other side, after the if, or after the loop has to stay meanwhile.
 */
function wanted(
  insts: readonly (Inst | null)[],
  read: readonly number[][],
  sure: readonly number[][],
  pieces: number,
  each: (at: number, before: Set32, after: Set32, waiting: Set32) => void,
): void {
  const loops = loopsOf(insts);
  const none = new Uint32Array((pieces + 31) >> 5);
  /** By their `do`s: what's wanted at the beginning of a turn, as far as that's known. */
  const heads = new Map<number, Set32>();
  for (const { begin } of loops.values()) heads.set(begin, none);

  /** True if there was more wanted at the beginning of a turn than was known. */
  const walk = (told: typeof each | null): boolean => {
    let more = false;
    const open: Around[] = [];
    let waiting = none;
    const wait = (): void => {
      waiting = none.slice();
      for (const f of open) {
        join(waiting, f.end);
        if (f.other !== null) join(waiting, f.other);
      }
    };
    const inner = (): Around => [...open].reverse().find((f) => f.loop >= 0)!;
    /** What's wanted at a loop's `while`, by those that come there. */
    const turns = new Map<number, Set32>();
    let now = none.slice();
    for (let at = insts.length - 1; at >= 0; at--) {
      const i = insts[at];
      const after = now;
      switch (i?.op) {
        case "endif":
          open.push({ loop: -1, end: now, other: null });
          wait();
          now = now.slice();
          break;
        case "else": {
          const f = open.at(-1)!;
          f.other = now;
          now = f.end.slice();
          wait();
          break;
        }
        case "if": {
          const f = open.pop()!;
          now = now.slice();
          join(now, f.other ?? f.end);
          wait();
          break;
        }
        case "while": {
          const { begin, waits } = loops.get(at)!;
          const again = heads.get(begin)!.slice();
          if (i.predicate !== null) join(again, now);
          turns.set(begin, again);
          open.push({ loop: begin, end: now, other: waits < 0 ? null : again });
          wait();
          now = again.slice();
          break;
        }
        case "do": {
          // (Of the turns before some wait there already.)
          told?.(at, now, now, waiting);
          open.pop();
          wait();
          const known = heads.get(at)!;
          if (now.some((x, n) => (x & ~known[n]) !== 0)) {
            more = true;
            heads.set(at, now.slice());
          }
          continue;
        }
        case "break":
        case "cont": {
          const f = inner();
          const to = i.op === "break" ? f.end : turns.get(f.loop)!;
          now = to.slice();
          if (i.predicate !== null) join(now, after);
          // (Nobody waits for the next turn before the first that does.)
          if (i.op === "cont" && at === loops.get(f.loop)!.waits) {
            f.other = null;
            wait();
          }
          break;
        }
      }
      if (i !== null && isControl(i)) {
        // (From there lanes go different ways: what's wanted on any of them.)
        told?.(at, now, now, waiting);
        continue;
      }
      now = now.slice();
      for (const p of sure[at]) drop(now, p);
      for (const p of read[at]) add(now, p);
      told?.(at, now, after, waiting);
    }
    return more;
  };
  while (walk(null));
  walk(each);
}

type Turns = {
  readonly begin: number;
  /** The first `cont` of its own, or -1. */
  waits: number;
};
/** All loops, both by where their `do` is and by where their `while` is. */
function loopsOf(insts: readonly (Inst | null)[]): Map<number, Turns> {
  const out = new Map<number, Turns>();
  const real: Inst[] = [];
  const where: number[] = [];
  insts.forEach((i, at) => {
    if (i === null) return;
    if (["halt", "goto", "join", "jmpi"].includes(i.op))
      throw new CompilerError(i.line, "registers", `there's a ${i.op}`);
    real.push(i);
    where.push(at);
  });
  for (const [begin, end] of nesting(real)) {
    if (real[begin].op !== "do") continue;
    const loop = { begin: where[begin], waits: -1 };
    out.set(where[begin], loop);
    out.set(where[end], loop);
  }
  const open: Turns[] = [];
  insts.forEach((i, at) => {
    if (i?.op === "do") open.push(out.get(at)!);
    if (i?.op === "while") open.pop();
    if (i?.op === "cont" && open.at(-1)!.waits < 0) open.at(-1)!.waits = at;
  });
  return out;
}
