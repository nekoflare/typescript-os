// Whether registers were given out right, found out by other means than how
// they were: it follows a lane through the code, and knows for each piece of
// every virtual register whether something else was written to its place since
// it was. Of stretches.ts it has only how virtuals are cut into pieces.
import { CompilerError } from "../ir";
import type { Operand, Touch, Virtual } from "../machine";
import { GRF, GRFS, HIGH, SIZE } from "../machine";
import { certainty, stepReads, stepWrites } from "./steps";
import type { Step } from "./steps";
import { pieceOf, piecesOf } from "./stretches";

/** For each piece, a bit: whether it may have been written, and whether it may have been overwritten by another since. */
type State = { had: Uint32Array; lost: Uint32Array };
const copy = (s: State): State => ({
  had: s.had.slice(),
  lost: s.lost.slice(),
});
/** Either: a state that both ways lead to. */
function either(a: State | null, b: State | null): State | null {
  if (a === null || b === null) return a ?? b;
  return {
    had: a.had.map((x, n) => x | b.had[n]),
    lost: a.lost.map((x, n) => x | b.lost[n]),
  };
}
const within = (a: State | null, b: State | null): boolean =>
  a === null ||
  (b !== null &&
    a.had.every((x, n) => (x & ~b.had[n]) === 0) &&
    a.lost.every((x, n) => (x & ~b.lost[n]) === 0));

/** Where a lane waits that doesn't run now. */
type Frame = {
  at: number;
  /** An if's: for its other side, and for its end. */
  other: State | null;
  end: State | null;
  /** A loop's: for its next turn, and for its end. */
  next: State | null;
  left: State | null;
  /** What a loop's turn has begun with so far: the lane's that runs, and all the others'. */
  begun: (State | null)[] | null;
};

const KEYS = ["other", "end", "next", "left"] as const;

/**
 * `brief`: those that stand for what's in scratch memory, and never have
 * anything from one turn of a loop to the next.
 *
 * Throws a CompilerError if two are in the same place at the same time, or one
 * is where it can't be.
 */
export function checkPlaces(
  steps: readonly Step[],
  virtuals: readonly Virtual[],
  registers: number,
  brief: ReadonlySet<Virtual>,
): void {
  const base = new Int32Array(virtuals.length + 1);
  virtuals.forEach((v, n) => {
    base[n + 1] = base[n] + Math.ceil(v.bytes / pieceOf(v));
  });
  const pieces = base[virtuals.length];
  const owner = new Int32Array(pieces);
  for (const v of virtuals) owner.fill(v.id, base[v.id], base[v.id + 1]);
  const lineOf = (at: number) => {
    const s = steps[at];
    return s.kind === "inst" ? s.inst.line : s.line;
  };
  const wrong = (at: number, what: string): never => {
    throw new CompilerError(lineOf(at), "registers", `step ${at}: ${what}`);
  };

  // Which pieces are in each register.
  const here: { piece: number; low: number; high: number }[][] = Array.from(
    { length: GRFS },
    () => [],
  );
  const named = new Set<number>();
  steps.forEach((s, at) => {
    const name = (t: Touch) => {
      if (t.file !== "virtual") return;
      if (t.from < 0 || t.to > virtuals[t.nr].bytes)
        wrong(at, `${virtuals[t.nr].name} isn't that big`);
      piecesOf(virtuals, base, t, (p) => named.add(p));
    };
    stepReads(s, name);
    stepWrites(s, name);
  });
  const whose = new Set([...named].map((p) => owner[p]));
  for (const id of whose) {
    const v = virtuals[id];
    const to = v.at + v.bytes;
    const right =
      v.fixed ||
      (v.at >= (v.high ? HIGH * GRF : 0) &&
        to <= (v.high ? GRFS : registers) * GRF &&
        v.at % (v.shape === "lanes" ? GRF : v.align) === 0 &&
        // (Nothing goes from one register to the next that would fit in one.)
        (v.bytes > GRF
          ? v.at % GRF === 0
          : Math.floor(v.at / GRF) === Math.floor((to - 1) / GRF)));
    if (!right) wrong(0, `${v.name} can't be at byte ${v.at}`);
  }
  for (const p of named) {
    const v = virtuals[owner[p]];
    const size = pieceOf(v);
    const low = v.at + (p - base[v.id]) * size;
    const nr = Math.floor(low / GRF);
    const high = Math.min(v.at + v.bytes, low + size);
    here[nr].push({ piece: p, low, high });
  }

  // Those of `brief` that a step is the first to name.
  const begins = steps.map((): number[] => []);
  const met = new Set<number>();
  steps.forEach((s, at) => {
    const name = (t: Touch) => {
      if (t.file !== "virtual" || met.has(t.nr)) return;
      met.add(t.nr);
      const v = virtuals[t.nr];
      if (!brief.has(v) || v.fixed) return;
      for (let p = base[t.nr]; p < base[t.nr + 1]; p++) begins[at].push(p);
    };
    stepReads(s, name);
    stepWrites(s, name);
  });

  // What each step does.
  const work = steps.map((s, at) => {
    const reads: number[] = [];
    const had: number[] = [];
    const whole: number[] = [];
    const loses: number[] = [];
    stepReads(s, (t) => {
      // (What was in its spare register before nobody asks.)
      if (s.kind !== "inst" && t.nr === s.spare.id) return;
      piecesOf(virtuals, base, t, (p) => reads.push(p));
    });
    stepWrites(s, (t) => {
      if (t.file !== "virtual") return;
      const sure = certainty(s, t) !== "none";
      piecesOf(virtuals, base, t, (p, all) => {
        had.push(p);
        if (sure && all) whole.push(p);
      });
      const [from, to] = [virtuals[t.nr].at + t.from, virtuals[t.nr].at + t.to];
      for (let nr = Math.floor(from / GRF); nr * GRF < to; nr++)
        for (const o of here[nr])
          if (o.low < to && o.high > from && owner[o.piece] !== t.nr)
            loses.push(o.piece);
    });
    if (s.kind === "inst") operands(s, (what) => wrong(at, what));
    else apart(s, (what) => wrong(at, what));
    return { reads, had, whole, loses };
  });

  const has = (set: Uint32Array, p: number) => (set[p >> 5] >>> (p & 31)) & 1;
  const add = (set: Uint32Array, p: number) => (set[p >> 5] |= 1 << (p & 31));
  const step = (at: number, s: State, runs: boolean) => {
    const w = work[at];
    for (const p of begins[at]) s.had[p >> 5] &= ~(1 << (p & 31));
    for (const p of begins[at]) s.lost[p >> 5] &= ~(1 << (p & 31));
    if (runs)
      for (const p of w.reads)
        if (has(s.lost, p)) {
          const v = virtuals[owner[p]];
          wrong(at, `${v.name} (${v.id}), at byte ${v.at}, was overwritten`);
        }
    for (const p of w.loses) if (has(s.had, p)) add(s.lost, p);
    for (const p of w.had) add(s.had, p);
    if (runs) for (const p of w.whole) s.lost[p >> 5] &= ~(1 << (p & 31));
  };

  const words = (pieces + 31) >> 5;
  let now: State | null = {
    had: new Uint32Array(words),
    lost: new Uint32Array(words),
  };
  for (const v of virtuals)
    if (v.fixed)
      for (let p = base[v.id]; p < base[v.id + 1]; p++) add(now.had, p);
  const open: Frame[] = [];
  const waiting = (): (State | null)[] =>
    open.flatMap((f) => KEYS.map((k) => f[k]));
  for (let at = 0; at < steps.length; at++) {
    if (now !== null) step(at, now, true);
    for (const f of open)
      for (const k of KEYS) {
        const s = f[k];
        if (s !== null) step(at, s, false);
      }
    const x = steps[at];
    if (x.kind !== "inst") continue;
    const i = x.inst;
    switch (i.op) {
      case "do":
      case "if": {
        const f: Frame = {
          at,
          other: null,
          end: null,
          next: null,
          left: null,
          begun: null,
        };
        if (i.op === "if") f.other = now && copy(now);
        open.push(f);
        if (i.op === "do")
          f.begun = [now, ...waiting()].map((s) => s && copy(s));
        break;
      }
      case "else": {
        const f = open.at(-1)!;
        [f.end, now, f.other] = [now, f.other, null];
        break;
      }
      case "endif": {
        const f = open.pop()!;
        now = either(now, either(f.other, f.end));
        break;
      }
      case "break":
      case "cont": {
        const f = [...open].reverse().find((o) => o.begun !== null)!;
        const s = now && copy(now);
        if (i.op === "break") f.left = either(f.left, s);
        else f.next = either(f.next, s);
        if (i.predicate === null) now = null;
        break;
      }
      case "while": {
        const f = open.at(-1)!;
        now = either(now, f.next);
        f.next = null;
        if (i.predicate !== null) f.left = either(f.left, now && copy(now));
        // Once more, if a turn may begin with something that none has yet.
        const all = [now, ...waiting()];
        if (all.every((s, n) => within(s, f.begun![n]))) {
          now = f.left;
          open.pop();
          break;
        }
        const begun = all.map((s, n) => either(s, f.begun![n]));
        f.begun = begun.map((s) => s && copy(s));
        now = begun[0] && copy(begun[0]);
        open.forEach((o, n) =>
          KEYS.forEach((k, m) => {
            const s = begun[1 + n * KEYS.length + m];
            o[k] = s && copy(s);
          }),
        );
        at = f.at;
        break;
      }
    }
  }
}

/** Bytes from `from` to before `to`. */
type Bytes = readonly [number, number];
const meet = (a: Bytes, b: Bytes): boolean => a[0] < b[1] && b[0] < a[1];

/** What an instruction can't have of its own operands. */
function operands(
  s: Extract<Step, { kind: "inst" }>,
  wrong: (what: string) => void,
): void {
  const i = s.inst;
  const begin = (o: Operand) => o.virtual!.at + o.byte;
  const real = (o: Operand | null): o is Operand => o?.file === "virtual";
  if (i.send !== null) {
    const all = [...i.src.slice(0, 2), i.dst].flatMap((o, n): Bytes[] => {
      const count = i.send!.lengths[n];
      if (!real(o) || count === 0) return [];
      if (begin(o) % GRF !== 0) wrong("a message in part of a register");
      return [[begin(o), begin(o) + count * GRF]];
    });
    if (all.some((a, n) => all.some((b, m) => n < m && meet(a, b))))
      wrong("a message's registers are for two things");
    return;
  }
  if (!real(i.dst)) return;
  // No lane may read what another one writes.
  const dst = i.dst;
  const bytes = (o: Operand, lane: number): Bytes => {
    const width = o === dst ? i.exec : o.width;
    const value =
      Math.floor(lane / width) * o.vstride + (lane % width) * o.hstride;
    const from = begin(o) + value * SIZE[o.type];
    return [from, from + SIZE[o.type]];
  };
  for (const o of i.src) {
    if (!real(o) || o.address >= 0 || o.virtual === dst.virtual) continue;
    for (let a = 0; a < i.exec; a++)
      for (let b = 0; b < i.exec; b++)
        if (a !== b && meet(bytes(dst, a), bytes(o, b)))
          wrong(`${o.virtual!.name} is read where it's being written`);
  }
}

function apart(
  s: Exclude<Step, { kind: "inst" }>,
  wrong: (what: string) => void,
): void {
  const from = Math.floor(s.of.at / GRF) * GRF + s.first * GRF;
  const spare: Bytes = [s.spare.at, s.spare.at + s.spare.bytes];
  if (meet([from, from + s.count * GRF], spare))
    wrong("what's spilled is where its message is made");
}
