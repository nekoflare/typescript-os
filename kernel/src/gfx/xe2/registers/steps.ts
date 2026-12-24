// What registers/ goes over: a shader's instructions, and between them the
// places where something goes to scratch memory or comes back, which are
// instructions only once it's known which registers they're for.
import type { Inst, Operand, Touch, Virtual } from "../machine";
import { GRF, reads, writes } from "../machine";

/** Registers `first` to `first + count - 1` of `of`, counted from the one it begins in, to or from byte `at` of scratch memory. */
export type Move = {
  readonly kind: "spill" | "fill";
  readonly of: Virtual;
  readonly first: number;
  readonly count: number;
  readonly at: number;
  /** What spill() and fill() need for themselves. */
  readonly spare: Virtual;
  readonly line: number;
};
export type Step = { readonly kind: "inst"; readonly inst: Inst } | Move;

/**
 * Virtual registers that can't go to scratch memory (again). Those that are
 * there have the byte which their first register is at, and so have those that
 * stand for them for a step or a few; others, null.
 */
export type Stay = ReadonlyMap<Virtual, number | null>;

const CONTROL = new Set(
  "do if else endif while break cont halt goto join jmpi".split(" "),
);
export const isControl = (i: Inst): boolean => CONTROL.has(i.op);

type Each = (t: Touch) => void;
const all = (v: Virtual): Touch => ({
  file: "virtual",
  nr: v.id,
  from: 0,
  to: v.bytes,
});
function moved(m: Move): Touch {
  // (One that's fixed may begin somewhere in a register.)
  const from = m.first * GRF - (m.of.fixed ? m.of.at % GRF : 0);
  return {
    file: "virtual",
    nr: m.of.id,
    from: Math.max(0, from),
    to: Math.min(m.of.bytes, from + m.count * GRF),
  };
}
/** As reads() of ../machine.ts. */
export function stepReads(s: Step, each: Each): void {
  if (s.kind === "inst") return reads(s.inst, each);
  if (s.kind === "spill") each(moved(s));
  each(all(s.spare));
}
export function stepWrites(s: Step, each: Each): void {
  if (s.kind === "inst") return writes(s.inst, each);
  if (s.kind === "fill") each(moved(s));
  each(all(s.spare));
}

/**
 * Of what a step writes (`t`), what's certainly written: "none" of it, if
 * there's a predicate or there are holes; for each lane that runs its own
 * ("lane"); or every byte ("all"). `t` has to be from stepWrites().
 */
export function certainty(s: Step, t: Touch): "none" | "lane" | "all" {
  if (s.kind !== "inst") return "all";
  const i = s.inst;
  if (i.predicate !== null && i.op !== "sel") return "none";
  if (i.dst === null) return "none";
  // (What's packed is everybody's: a lane that runs has written its own only.)
  const lanes = i.dst.virtual?.shape === "lanes";
  if (i.send !== null) return i.noMask ? "all" : lanes ? "lane" : "none";
  if (i.dst.hstride !== 1 && i.exec > 1) return "none";
  if (i.noMask) return "all";
  // A lane's 32 bits, where they are in a register: whoever reads that lane's
  // finds them written.
  return lanes && i.exec === 16 && t.to - t.from === GRF && t.from % GRF === 0
    ? "lane"
    : "none";
}

/** Has every operand be what `make` makes of it, those of a message's descriptors, too. */
export function remake(i: Inst, make: (o: Operand) => Operand): void {
  if (i.dst !== null) i.dst = make(i.dst);
  i.src = i.src.map(make);
  if (i.send === null) return;
  const { descFrom, exFrom } = i.send;
  if (descFrom?.file !== "virtual" && exFrom?.file !== "virtual") return;
  i.send = {
    ...i.send,
    descFrom: descFrom && make(descFrom),
    exFrom: exFrom && make(exFrom),
  };
}
