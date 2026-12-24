// Values that find no register go to scratch memory: each has a place there,
// and where it's named there's a register for just as long, which is filled
// before and stored after, if that's needed.
import { CompilerError } from "../ir";
import type { Code, Touch, Virtual } from "../machine";
import { GRF } from "../machine";
import { SPILL_NEEDS } from "../messages/memory";
import { certainty, isControl, remake, stepReads, stepWrites } from "./steps";
import type { Move, Step } from "./steps";
import { piecesOf, pieceOf, wantedAfter, wantedBefore } from "./stretches";
import type { Stretches } from "./stretches";

/** What spilling and filling write besides registers (a0, or some of it). */
export type Besides = readonly Touch[];

/**
 * Steps nothing may be put in between, as [first, last]: from where something
 * is written that spilling writes, too, to where it's read last.
 */
function together(
  steps: readonly Step[],
  besides: Besides,
): [number, number][] {
  const out: [number, number][] = [];
  // Of each byte of those: the step that wrote it.
  const wrote = new Map<number, number>();
  const each = (t: Touch, then: (key: number) => void) => {
    if (t.file !== "arf") return;
    for (const b of besides)
      if (b.nr === t.nr)
        for (let n = Math.max(b.from, t.from); n < Math.min(b.to, t.to); n++)
          then(t.nr * GRF + n);
  };
  steps.forEach((s, at) => {
    let from = at;
    if (s.kind === "inst") {
      stepReads(s, (t) =>
        each(t, (key) => (from = Math.min(from, wrote.get(key) ?? at))),
      );
      stepWrites(s, (t) => each(t, (key) => wrote.set(key, at)));
    }
    // (All between them is one, however many it was.)
    while (out.length > 0 && out.at(-1)![1] >= from)
      from = Math.min(from, out.pop()![0]);
    for (let n = from; n < at; n++) {
      const x = steps[n];
      if (x.kind !== "inst" || isControl(x.inst))
        throw new CompilerError(
          s.kind === "inst" ? s.inst.line : s.line,
          "registers",
          "what spilling needs of a0 is kept across a branch",
        );
    }
    out.push([from, at]);
  });
  return out;
}

/** What one group of steps needs of a virtual that's in scratch memory. */
type Need = {
  of: Virtual;
  /** Registers that are named, to be fetched before, and to be stored after. */
  named: Set<number>;
  fills: Set<number>;
  spills: Set<number>;
};

/**
 * Has `out` be in scratch memory. What's made for that is added to
 * code.virtuals and to `stay`: these can't go there themselves.
 */
export function toScratch(
  code: Code,
  steps: readonly Step[],
  s: Stretches,
  out: ReadonlySet<Virtual>,
  stay: Map<Virtual, number | null>,
  besides: Besides,
): Step[] {
  // Whole registers. One that's fixed is stored with what's around it.
  const slots = new Map<Virtual, number>();
  code.scratch = Math.ceil(code.scratch / GRF) * GRF;
  const shift = (v: Virtual) => (v.fixed ? v.at % GRF : 0);
  for (const v of out) {
    slots.set(v, code.scratch);
    stay.set(v, code.scratch);
    code.scratch += Math.ceil((shift(v) + v.bytes) / GRF) * GRF;
  }
  const register = (v: Virtual, piece: number) =>
    Math.floor((shift(v) + (piece - s.base[v.id]) * pieceOf(v)) / GRF);

  const groups = together(steps, besides).map(([first, last]) => ({
    first,
    last,
    needs: needs(code.virtuals, steps, s, out, first, last, register),
  }));
  // What never comes back needn't be stored.
  const back = new Map<Virtual, Set<number>>();
  for (const v of out) back.set(v, new Set());
  for (const g of groups)
    for (const n of g.needs) for (const r of n.fills) back.get(n.of)!.add(r);

  const make = (
    v: Omit<Virtual, "id" | "at" | "fixed" | "hint" | "high">,
    at: number | null,
  ) => {
    const made: Virtual = {
      ...v,
      id: code.virtuals.length,
      at: -1,
      fixed: false,
      high: false,
      hint: null,
    };
    code.virtuals.push(made);
    stay.set(made, at);
    return made;
  };
  const made: Step[] = [];
  /** Registers of `v`, which are at `from` on of `of`, one move for 4, 2 or 1 of them. */
  const move = (
    kind: Move["kind"],
    v: Virtual,
    all: ReadonlySet<number>,
    of: Virtual,
    from: number,
    line: number,
  ) => {
    const sorted = [...all].sort((a, b) => a - b);
    while (sorted.length > 0) {
      let run = 1;
      while (run < 4 && sorted[run] === sorted[0] + run) run++;
      const count = run === 3 ? 2 : run;
      const [first] = sorted.splice(0, count);
      const spare = make(
        {
          shape: "lanes",
          bytes: SPILL_NEEDS * GRF,
          align: GRF,
          name: `${kind}'s`,
        },
        null,
      );
      const at = slots.get(v)! + first * GRF;
      made.push({ kind, of, first: first - from, count, at, spare, line });
    }
  };
  for (const v of out) if (v.fixed) move("spill", v, back.get(v)!, v, 0, 0);

  for (const { first, last, needs } of groups) {
    const line = (n: number) => {
      const x = steps[n];
      return x.kind === "inst" ? x.inst.line : x.line;
    };
    const stands = new Map<Virtual, { now: Virtual; from: number }>();
    for (const n of needs) {
      const from = Math.min(...n.named);
      const count = Math.max(...n.named) - from + 1;
      const now = make(
        {
          shape: n.of.shape,
          bytes: count * GRF,
          align: GRF,
          name: n.of.name,
        },
        slots.get(n.of)! + from * GRF,
      );
      stands.set(n.of, { now, from });
      move("fill", n.of, n.fills, now, from, line(first));
    }
    for (let at = first; at <= last; at++) {
      const x = steps[at];
      made.push(x);
      if (x.kind === "inst" && needs.length > 0)
        remake(x.inst, (o) => {
          const stand = o.virtual && stands.get(o.virtual);
          if (!stand) return o;
          const byte = o.byte + shift(o.virtual!) - stand.from * GRF;
          return { ...o, virtual: stand.now, byte };
        });
    }
    for (const n of needs) {
      const { now, from } = stands.get(n.of)!;
      const spills = new Set(
        [...n.spills].filter((r) => back.get(n.of)!.has(r)),
      );
      move("spill", n.of, spills, now, from, line(last));
    }
  }
  return made;
}

function needs(
  virtuals: readonly Virtual[],
  steps: readonly Step[],
  s: Stretches,
  out: ReadonlySet<Virtual>,
  first: number,
  last: number,
  register: (v: Virtual, piece: number) => number,
): Need[] {
  const all = new Map<Virtual, Need>();
  // Pieces that were written, all of each, before anything read them.
  const made = new Set<number>();
  const seen = new Set<number>();
  const written = new Map<Virtual, Set<number>>();
  const before = (p: number) => wantedBefore(s, p, first);
  for (let at = first; at <= last; at++) {
    const x = steps[at];
    const need = (nr: number): Need | null => {
      const of = virtuals[nr];
      if (!out.has(of)) return null;
      if (x.kind !== "inst" || isControl(x.inst))
        throw new CompilerError(0, "registers", `${of.name} is in a branch`);
      let n = all.get(of);
      if (n === undefined) {
        n = { of, named: new Set(), fills: new Set(), spills: new Set() };
        all.set(of, n);
        written.set(of, new Set());
      }
      return n;
    };
    stepReads(x, (t) => {
      const n = t.file === "virtual" ? need(t.nr) : null;
      if (n === null) return;
      piecesOf(virtuals, s.base, t, (p) => {
        n.named.add(register(n.of, p));
        if (!made.has(p) && before(p)) n.fills.add(register(n.of, p));
        seen.add(p);
      });
    });
    stepWrites(x, (t) => {
      const n = t.file === "virtual" ? need(t.nr) : null;
      if (n === null) return;
      // Written under the mask, it's only whole with what it was before.
      const sure = certainty(x, t) === "all";
      piecesOf(virtuals, s.base, t, (p, whole) => {
        n.named.add(register(n.of, p));
        written.get(n.of)!.add(register(n.of, p));
        if (sure && whole && !seen.has(p)) made.add(p);
        else if (!made.has(p) && before(p)) n.fills.add(register(n.of, p));
        seen.add(p);
      });
    });
  }
  for (const n of all.values()) {
    const dirty = written.get(n.of)!;
    for (let p = s.base[n.of.id]; p < s.base[n.of.id + 1]; p++) {
      const r = register(n.of, p);
      if (!dirty.has(r)) continue;
      // What else is in the register, and is still wanted, is stored with it.
      if (!wantedAfter(s, p, last)) continue;
      if (!seen.has(p) && before(p)) n.fills.add(r);
      n.spills.add(r);
    }
  }
  return [...all.values()];
}
