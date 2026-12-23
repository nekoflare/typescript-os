// From when to when each virtual register is taken: index.ts says by what
// rules. A piece at a time: a register of what lanes have, 4 bytes of what's
// packed; so what a message gives goes back a component at a time, and its
// payload is only taken as it's filled.
import { CompilerError } from "../ir";
import type { Touch, Virtual } from "../machine";
import { GRF, nesting } from "../machine";
import type { Inst } from "../machine";
import { certainty, stepReads, stepWrites } from "./steps";
import type { Step } from "./steps";

/**
 * Times are twice a step's index for what it reads, and one more for what it
 * writes. What a step only reads is taken until it has written, too (`to` is
 * odd): whether its result may have the same place is places.ts's to say.
 */
export const readAt = (step: number): number => step * 2;
export const writtenAt = (step: number): number => step * 2 + 1;

export type Stretches = {
  /** The first piece of each virtual, by its id, and at the end how many there are. */
  readonly base: Int32Array;
  /** Of each piece: its first time and its last. `to` is -1 if nobody names it. */
  readonly from: Int32Array;
  readonly to: Int32Array;
  /** Of each virtual: how often it's named, one in a loop counting for eight. */
  readonly uses: Float64Array;
  /** Of each virtual: how many registers it takes, for how long. */
  readonly size: Float64Array;
};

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

/** `brief`: what scratch.ts made; it's for a step or a few, whatever loops they're in. */
export function stretches(
  steps: readonly Step[],
  virtuals: readonly Virtual[],
  brief: ReadonlySet<Virtual>,
): Stretches {
  const base = new Int32Array(virtuals.length + 1);
  virtuals.forEach((v, n) => {
    if (v.id !== n) throw new CompilerError(0, "registers", `${v.name}'s id`);
    base[n + 1] = base[n] + Math.ceil(v.bytes / pieceOf(v));
  });
  const pieces = base[virtuals.length];
  const from = new Int32Array(pieces).fill(0x7fffffff);
  const to = new Int32Array(pieces).fill(-1);
  const uses = new Float64Array(virtuals.length);

  // Which pieces each step reads, writes, and certainly writes for each lane
  // that runs.
  const read: number[][] = [];
  const sure: number[][] = [];
  let weight = 1;
  steps.forEach((s, at) => {
    if (s.kind === "inst") {
      if (s.inst.op === "do") weight *= 8;
      if (s.inst.op === "while") weight /= 8;
    }
    const r: number[] = [];
    const w: number[] = [];
    const named = (t: Touch, time: number, each: (p: number) => void) => {
      if (t.file !== "virtual") return;
      if (t.from < 0 || t.to > virtuals[t.nr].bytes)
        throw new CompilerError(
          s.kind === "inst" ? s.inst.line : s.line,
          "registers",
          `${virtuals[t.nr].name} has ${virtuals[t.nr].bytes} bytes, not ${t.from} to ${t.to}`,
        );
      uses[t.nr] += weight;
      piecesOf(virtuals, base, t, (p) => {
        from[p] = Math.min(from[p], time);
        to[p] = Math.max(to[p], writtenAt(at));
        each(p);
      });
    };
    stepReads(s, (t) => named(t, readAt(at), (p) => r.push(p)));
    stepWrites(s, (t) => {
      named(t, writtenAt(at), () => {});
      if (certainty(s, t) !== "none")
        piecesOf(virtuals, base, t, (p, whole) => whole && w.push(p));
    });
    read.push(r);
    sure.push(w);
  });
  for (const v of virtuals)
    if (v.fixed)
      for (let p = base[v.id]; p < base[v.id + 1]; p++)
        if (to[p] >= 0) from[p] = -1;

  // Loops. Whether a piece is named outside of one goes by where it's named,
  // not by what inner loops have made of that.
  const [first, last] = [from.slice(), to.slice()];
  for (const v of virtuals)
    if (!v.fixed && brief.has(v)) last.fill(-1, base[v.id], base[v.id + 1]);
  const insts = steps.map((s) => (s.kind === "inst" ? s.inst : null));
  for (const [begin, end] of loops(insts)) {
    const [start, stop] = [readAt(begin), writtenAt(end)];
    const open = exposed(insts, read, sure, begin, end, pieces);
    for (let p = 0; p < pieces; p++) {
      if (last[p] < start || first[p] > stop) continue;
      const outside = first[p] < start || last[p] > stop;
      if (!outside && (open[p >> 5] & (1 << (p & 31))) === 0) continue;
      from[p] = Math.min(from[p], start);
      to[p] = Math.max(to[p], stop);
    }
  }

  const size = new Float64Array(virtuals.length);
  for (const v of virtuals)
    for (let p = base[v.id]; p < base[v.id + 1]; p++)
      if (to[p] >= 0) size[v.id] += ((to[p] - from[p] + 1) * pieceOf(v)) / GRF;
  return { base, from, to, uses, size };
}

function loops(insts: readonly (Inst | null)[]): [number, number][] {
  const real: Inst[] = [];
  const where: number[] = [];
  insts.forEach((i, at) => {
    if (i === null) return;
    if (["halt", "goto", "join", "jmpi"].includes(i.op))
      throw new CompilerError(i.line, "registers", `there's a ${i.op}`);
    real.push(i);
    where.push(at);
  });
  return [...nesting(real)]
    .filter(([begin]) => real[begin].op === "do")
    .map(([begin, end]) => [where[begin], where[end]]);
}

type Set32 = Uint32Array;
/** What's in both; null is where nobody gets to. */
function both(a: Set32 | null, b: Set32 | null): Set32 | null {
  if (a === null || b === null) return a ?? b;
  return a.map((x, n) => x & b[n]);
}

/**
 * Which pieces a lane may read in the loop from `begin` to `end` before it has
 * written them in the same turn. A lane's way is followed, not the
 * hardware's: one that has left an inner loop, or was sent to its next turn,
 * hasn't written what comes after that. One pass is enough, as more turns of
 * an inner loop only write more.
 */
function exposed(
  insts: readonly (Inst | null)[],
  read: readonly number[][],
  sure: readonly number[][],
  begin: number,
  end: number,
  pieces: number,
): Set32 {
  const out = new Uint32Array((pieces + 31) >> 5);
  type If = { loop: false; other: Set32 | null };
  type Loop = { loop: true; left: Set32 | null; next: Set32 | null };
  const open: (If | Loop)[] = [];
  const inner = (): Loop | undefined =>
    [...open].reverse().find((f): f is Loop => f.loop);
  let now: Set32 | null = new Uint32Array(out.length);
  for (let at = begin + 1; at < end; at++) {
    if (now !== null) {
      for (const p of read[at])
        if ((now[p >> 5] & (1 << (p & 31))) === 0) out[p >> 5] |= 1 << (p & 31);
      for (const p of sure[at]) now[p >> 5] |= 1 << (p & 31);
    }
    const i = insts[at];
    if (i === null) continue;
    switch (i.op) {
      case "do":
        open.push({ loop: true, left: null, next: null });
        break;
      case "if":
        open.push({ loop: false, other: now?.slice() ?? null });
        break;
      case "else": {
        const f = open.at(-1) as If;
        [now, f.other] = [f.other, now];
        break;
      }
      case "endif":
        now = both(now, (open.pop() as If).other);
        break;
      case "break":
      case "cont": {
        const f = inner();
        if (f !== undefined) {
          if (i.op === "break") f.left = both(f.left, now);
          else f.next = both(f.next, now);
        }
        now = i.predicate === null ? null : (now?.slice() ?? null);
        break;
      }
      case "while": {
        const f = open.pop() as Loop;
        now = both(now, f.next);
        now = i.predicate === null ? f.left : both(f.left, now);
        now = now?.slice() ?? null;
        break;
      }
    }
  }
  return out;
}
