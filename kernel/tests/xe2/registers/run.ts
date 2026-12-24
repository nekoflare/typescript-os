// Runs code whose registers are virtual, and the same with real ones, and says
// where a lane reads something else than it should. It knows nothing of how
// registers are given out. What's in a register is only a number for each
// byte, which says who wrote it; whether branches are taken is the same dice
// both times, whatever they compared.
import { ARF, GRF, GRFS, SIZE } from "../../../src/gfx/xe2/machine";
import type { Inst, Operand, Virtual } from "../../../src/gfx/xe2/machine";

/** What a spill or a fill was asked to do: known of the last of its instructions, by the test. */
export type Moved = {
  kind: "spill" | "fill";
  first: number;
  count: number;
  at: number;
  spare: number;
};
export type Run = {
  /** By instruction (its line), how often it had run, and source: what the bytes it read were. */
  read: Map<string, number[]>;
  /** What can't be, whatever's in registers. */
  faults: string[];
};

const ALL = 0xffff;
/** Never 0: that's what nothing was written to. */
function hash(...from: number[]): number {
  let h = 0x811c9dc5;
  for (const x of from) {
    h = Math.imul(h ^ (x | 0), 0x01000193);
    h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
    h ^= h >>> 15;
  }
  return h | 1;
}

/**
 * Turns of a loop: from so many on every lane goes where the way out is, if
 * the dice are asked. Those that never come by one end there after LAST:
 * nothing but a way out that's in the code leads out of a loop, as what's
 * wanted after it goes by that.
 */
const TURNS = 3;
const LAST = 10;

/**
 * `moves`: null for virtual registers; or those instructions that spill and
 * fill, with nothing for all but the last of each. `seed`: the dice.
 */
export function run(
  insts: readonly Inst[],
  virtuals: readonly Virtual[],
  moves: ReadonlyMap<Inst, Moved | null> | null,
  seed: number,
): Run {
  const real = moves !== null;
  const grf = new Int32Array(GRFS * GRF);
  const own = virtuals.map((v) => new Int32Array(v.bytes));
  const arf = new Int32Array(256 * GRF);
  const flags = Array.from({ length: 8 }, (_, n) => hash(seed, n) & ALL);
  const memory = new Map<number, number>();
  const out: Run = { read: new Map(), faults: [] };
  let junk = 0;
  const rubbish = () => hash(seed, -1, junk++);
  if (real) for (let n = 0; n < grf.length; n++) grf[n] = rubbish();
  for (const v of virtuals)
    if (v.fixed)
      for (let n = 0; n < v.bytes; n++)
        grf[v.at + n] = own[v.id][n] = hash(seed, -2, v.id, n);
  const header = grf.slice(0, GRF);

  const file = (o: Operand): [Int32Array, number] => {
    if (o.file === "virtual") return [own[o.virtual!.id], o.byte];
    return [o.file === "grf" ? grf : arf, o.nr * GRF + o.byte];
  };
  const isNull = (o: Operand | null) =>
    o === null || o.file === "imm" || (o.file === "arf" && o.nr === ARF.NULL);
  /** Where a lane's value is. */
  const place = (o: Operand, lane: number, dst: boolean) => {
    const value = dst
      ? lane * o.hstride
      : Math.floor(lane / o.width) * o.vstride + (lane % o.width) * o.hstride;
    return value * SIZE[o.type];
  };

  const seen = new Map<number, number>();
  let mask = ALL;
  type If = { loop: false; outside: number; other: number };
  type Loop = {
    loop: true;
    outside: number;
    at: number;
    next: number;
    turns: number;
  };
  const open: (If | Loop)[] = [];
  /** Lanes that have left the innermost loop, or this turn, don't run at an endif either. */
  const gone = (lanes: number) => {
    for (let n = open.length - 1; n >= 0; n--) {
      const f = open[n];
      if (f.loop) break;
      f.outside &= ~lanes;
      f.other &= ~lanes;
    }
  };
  const ends = (at: number): number => {
    let depth = 0;
    for (let n = at + 1; ; n++) {
      const { op } = insts[n];
      if (op === "if" || op === "do") depth++;
      if (depth === 0 && (op === "else" || op === "endif")) return n;
      if (op === "endif" || op === "while") depth--;
    }
  };

  for (let at = 0; at < insts.length; at++) {
    const i = insts[at];
    const move = moves?.get(i);
    const time = seen.get(i.line) ?? 0;
    if (move === undefined && mask !== 0) seen.set(i.line, time + 1);
    let passes = ALL;
    if (i.predicate !== null) {
      const f = flags[i.predicate.flag];
      const { how, inverse } = i.predicate;
      passes =
        how === "normal"
          ? f
          : how === "any"
            ? f
              ? ALL
              : 0
            : f === ALL
              ? ALL
              : 0;
      if (inverse) passes = ~passes & ALL;
      const inner = [...open].reverse().find((o): o is Loop => o.loop);
      const turns = inner?.turns ?? 0;
      if (turns >= TURNS && i.op === "break") passes = ALL;
      if (turns >= TURNS && (i.op === "cont" || i.op === "while")) passes = 0;
    }
    const run = (i.noMask ? ALL : mask) & passes;
    switch (i.op) {
      case "if":
        open.push({ loop: false, outside: mask, other: mask & ~passes });
        mask &= passes;
        if (mask === 0) at = ends(at) - 1;
        continue;
      case "else": {
        const f = open.at(-1) as If;
        mask = f.other;
        f.other = 0;
        if (mask === 0) at = ends(at) - 1;
        continue;
      }
      case "endif":
        mask = (open.pop() as If).outside;
        continue;
      case "do":
        open.push({ loop: true, outside: mask, at, next: 0, turns: 0 });
        continue;
      case "break":
      case "cont": {
        const f = [...open].reverse().find((o): o is Loop => o.loop)!;
        if (i.op === "cont") f.next |= run;
        mask &= ~run;
        gone(run);
        continue;
      }
      case "while": {
        const f = open.at(-1) as Loop;
        mask |= f.next;
        f.next = 0;
        // (One with a predicate: those it's true for go on.)
        mask &= passes;
        if (mask !== 0 && ++f.turns < LAST) at = f.at;
        else {
          open.pop();
          for (const o of open) {
            o.outside &= ~mask;
            if (o.loop) o.next &= ~mask;
            else o.other &= ~mask;
          }
          mask = f.outside & ~mask;
        }
        continue;
      }
    }
    // (It's gone further on, if nobody does.)
    if (mask === 0) continue;

    // What's read. Of a message's payload in lanes, those that run.
    if (move === undefined) {
      const sources = i.src.map(
        (o, n) => [o, i.send?.lengths[n] ?? -1] as const,
      );
      if (i.send?.exFrom) sources.push([i.send.exFrom, -1]);
      if (i.op === "macl")
        sources.push([
          {
            ...i.src[0],
            file: "arf",
            nr: ARF.ACCUMULATOR,
            byte: 0,
            virtual: null,
            vstride: 1,
            width: 1,
            hstride: 0,
          },
          -1,
        ]);
      sources.forEach(([o, registers], n) => {
        if (isNull(o)) return;
        const [f, from] = file(o);
        const got: number[] = [];
        const size = SIZE[o.type];
        for (let lane = 0; lane < i.exec; lane++) {
          if (((run >> lane) & 1) === 0 || registers >= 0) continue;
          const p = from + place(o, lane, false);
          for (let b = 0; b < size; b++) got.push(f[p + b]);
        }
        for (let b = 0; b < registers * GRF; b++)
          if ((run >> ((b % GRF) >> 2)) & 1 || i.noMask) got.push(f[from + b]);
        out.read.set(`${i.line} ${time} ${n}`, got);
      });
    } else
      for (const o of i.src)
        if (o.file === "grf" && o.nr === 0 && i.send === null)
          if (grf.subarray(0, GRF).some((x, n) => x !== header[n]))
            out.faults.push(`${at}: r0 isn't what it was`);

    // And written.
    if (i.condition !== "" && i.op !== "sel") {
      let bits = 0;
      for (let lane = 0; lane < 16; lane++)
        if (hash(seed, i.line, time, lane) & 0x100) bits |= 1 << lane;
      flags[i.flag] = (flags[i.flag] & ~run) | (bits & run);
    }
    if (move) {
      const { kind, first, count, at: slot, spare } = move;
      if (spare >= first && spare < first + count)
        out.faults.push(
          `${at}: the ${kind}'s spare register is one of its own`,
        );
      for (let b = 0; b < count * GRF; b++)
        if (kind === "spill") memory.set(slot + b, grf[first * GRF + b]);
        else grf[first * GRF + b] = memory.get(slot + b) ?? rubbish();
      continue;
    }
    if (i.dst === null || isNull(i.dst)) continue;
    const [f, from] = file(i.dst);
    if (i.send !== null) {
      const bytes = i.send.lengths[2] * GRF;
      for (let b = 0; b < bytes; b++) {
        const runs = i.noMask || (run >> ((b % GRF) >> 2)) & 1;
        f[from + b] = runs ? hash(seed, i.line, time, b) : real ? rubbish() : 0;
      }
      continue;
    }
    // A mov brings what was there: it may be gone from the real code.
    const [s] = i.src;
    const same =
      i.op === "mov" && s.file !== "imm" && !s.negate && s.type === i.dst.type;
    const values: [number, number][] = [];
    for (let lane = 0; lane < i.exec; lane++) {
      if (((run >> lane) & 1) === 0) continue;
      const p = from + place(i.dst, lane, true);
      for (let b = 0; b < SIZE[i.dst.type]; b++) {
        let x = hash(seed, i.line, time, lane, b, move === null ? 1 : 0);
        if (same) {
          const [g, other] = file(s);
          x = g[other + place(s, lane, false) + b];
        }
        values.push([p + b, x]);
      }
    }
    for (const [p, x] of values) f[p] = x;
  }
  return out;
}

/** What's different in the real run from the virtual one, but for what nothing was written to: "" if nothing is. */
export function compare(
  virtual: Run,
  real: Run,
  gone: ReadonlySet<number>,
): string {
  if (real.faults.length > 0) return real.faults[0];
  for (const [key, right] of virtual.read) {
    const got = real.read.get(key);
    const [line, time, source] = key.split(" ").map(Number);
    if (got === undefined) {
      if (gone.has(line)) continue;
      return `line ${line} didn't run a ${time + 1}. time`;
    }
    if (right.some((x, n) => x !== 0 && x !== got[n]))
      return `line ${line}, its ${time + 1}. time, reads something else as its source ${source}`;
  }
  for (const key of real.read.keys())
    if (!virtual.read.has(key)) return `line ${key} shouldn't have run`;
  return "";
}
