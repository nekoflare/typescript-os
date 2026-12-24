// Finds what wasn't waited for: goes through a program with annotations (SWSB)
// the way control flow may take, and has everything be done as late as it can
// be: nothing is until somebody has waited for it. What then reads or writes a
// register that's still being written, or writes one that's still to be read,
// is a hazard.
//
// It's another way than src/gfx/xe2/waits/ goes, on purpose: that keeps for
// each register who had it last, for all ways at once; this keeps a list of
// what's still running, on one way after another. And it works out by itself
// which bytes an instruction touches.
import type { Inst, Operand, Pipe, Wait } from "../../../src/gfx/xe2/machine";
import { SIZE } from "../../../src/gfx/xe2/machine";

/** An instruction, and what's waited for by the syncs before it. */
export type Noted = { inst: Inst; before: Wait[]; wait: Wait };
/** One that's come by, on the way that was taken. */
export type Event = {
  n: number;
  /** A taken branch led here. */
  jumped: boolean;
  /** False: it has a predicate, or isn't for all lanes, and none ran. */
  runs: boolean;
};
/** `n` goes wrong because of `on`; `back`: how many instructions ago that was, of its own pipe (0: a message). */
export type Hazard = { n: number; on: number; back: number; what: string };

/** Of the syncs in between, and "do" where Mesa's has none, only the real ones are left. */
export function apart(insts: readonly Inst[]): Noted[] {
  const out: Noted[] = [];
  let before: Wait[] = [];
  for (const inst of insts) {
    if (inst.op !== "sync") {
      out.push({ inst, before, wait: inst.wait });
      before = [];
      continue;
    }
    if (inst.sync === "nop" || inst.wait.distance > 0 || inst.wait.mode !== "")
      before.push(inst.wait);
    if (inst.sync === "nop") continue;
    if (inst.sync !== "allwr" && inst.sync !== "allrd")
      throw new Error(`sync.${inst.sync}`);
    const mode = inst.sync === "allwr" ? "dst" : "src";
    const mask = inst.src[0]?.file === "imm" ? inst.src[0].bits : ~0;
    for (let token = 0; token < 32; token++)
      if ((mask >>> token) & 1)
        before.push({ distance: 0, pipe: "", token, mode });
  }
  if (before.length > 0)
    throw new Error("a sync at the end, that nobody comes after");
  return out;
}

// ---------------------------------------------------------------- the way

const ENDS = ["else", "endif", "while"];
/** Lanes that do as others do: those of a flag that was made of uniform values. */
const isUniform = (i: Inst): boolean =>
  i.src.every((s) => s.file === "imm" || (s.vstride === 0 && s.hstride === 0));

/** A way through it, with lanes that go here and there by chance; `skips`: some with a predicate have no lane that runs. */
export function way(
  insts: readonly Inst[],
  random: () => number,
  skips: boolean,
): Event[] {
  type If = { outer: number; other: number; loop: false };
  type Loop = { entry: number; gone: number; begin: number; loop: true };
  const open: (If | Loop)[] = [];
  const events: Event[] = [];
  const uniform = new Map<number, boolean>();
  const some = () => Math.floor(random() * 0xffff) + 1;
  let mask = some();
  let at = 0;
  let jumped = false;
  const innermost = () => [...open].reverse().find((o): o is Loop => o.loop);
  const cond = (i: Inst): number => {
    const p = i.predicate;
    if (p === null) return 0xffff;
    if (events.length > 40000) throw new Error("it goes on for ever");
    if (events.length > 6000) return i.op === "break" ? 0xffff : 0;
    const by = random();
    if (p.how !== "normal" || uniform.get(p.flag) === true)
      return by < 0.4 ? 0 : 0xffff;
    return by < 0.25 ? 0 : by < 0.5 ? 0xffff : some();
  };
  /** The end of the block it's in; from an `if` on, of the part that's skipped. */
  const end = (from: number): number => {
    let depth = 0;
    for (let n = from + 1; n < insts.length; n++) {
      const { op } = insts[n];
      if (depth === 0 && ENDS.includes(op)) return n;
      if (op === "do" || op === "if") depth++;
      if (op === "while" || op === "endif") depth--;
    }
    throw new Error("a block without an end");
  };
  const jump = (to: number) => {
    at = to;
    jumped = true;
  };
  while (at < insts.length) {
    const i = insts[at];
    const certain =
      i.predicate === null && (i.noMask || (i.exec >= 16 && i.first === 0));
    const branch = ENDS.includes(i.op) || ["if", "break"].includes(i.op);
    const runs = branch || certain || !skips || random() < 0.6;
    events.push({ n: at, jumped, runs });
    jumped = false;
    if (i.condition !== "" && i.op !== "sel" && i.op !== "csel")
      uniform.set(i.flag, isUniform(i));
    const flagged = i.dst?.file === "arf" && (i.dst.nr & 0xf0) === 0x30;
    if (flagged) uniform.clear();
    const here = at++;
    if (i.op === "do")
      open.push({ entry: mask, gone: 0, begin: here, loop: true });
    else if (i.op === "if") {
      const which = cond(i);
      const other = mask & ~which;
      open.push({ outer: mask, other, loop: false });
      mask &= which;
      if (mask !== 0) continue;
      mask = other;
      const to = end(here);
      jump(insts[to].op === "else" ? to + 1 : to);
    } else if (i.op === "else") {
      const top = open[open.length - 1] as If;
      mask = top.other & ~(innermost()?.gone ?? 0);
      if (mask === 0) jump(end(here));
    } else if (i.op === "endif") {
      const top = open.pop() as If;
      mask = top.outer & ~(innermost()?.gone ?? 0);
      if (mask === 0) jump(end(here));
    } else if (i.op === "break") {
      const leaves = mask & cond(i);
      innermost()!.gone |= leaves;
      mask &= ~leaves;
      if (mask === 0) jump(end(here));
    } else if (i.op === "while") {
      const top = open[open.length - 1] as Loop;
      mask = top.entry & ~top.gone & cond(i);
      top.gone = top.entry & ~mask;
      if (mask !== 0) jump(top.begin + 1);
      else {
        mask = top.entry;
        open.pop();
      }
    } else if (["halt", "goto", "join", "jmpi", "cont"].includes(i.op))
      throw new Error(`${i.op}: that way isn't known here`);
  }
  return events;
}

// ---------------------------------------------------------------- bytes

/** From one byte to before another: r0's first is 0, and ARFs come after all of the registers. */
type Bytes = [from: number, to: number];
const ARFS = 0x8000;
const arf = (nr: number, from = 0, to = 64): Bytes => [
  ARFS + nr * 64 + from,
  ARFS + nr * 64 + to,
];
const FLAG = 0x30;
const ACC = 0x20;

function region(o: Operand, exec: number): Bytes[] {
  if (o.file === "imm" || (o.file === "arf" && o.nr === 0)) return [];
  if (o.file === "virtual") throw new Error("a register that isn't real");
  if (o.address >= 0) return [arf(0x10, 0, 32), [0, ARFS]];
  // (Whichever of a0's words it is: nobody says they're apart.)
  if (o.file === "arf" && (o.nr & 0xf0) === 0x10) return [arf(0x10, 0, 32)];
  const base = (o.file === "arf" ? ARFS : 0) + o.nr * 64 + o.byte;
  const size = SIZE[o.type];
  const out: Bytes[] = [];
  for (let lane = 0; lane < exec; lane++) {
    const width = o.width === 0 ? exec : o.width;
    const value =
      Math.floor(lane / width) * o.vstride + (lane % width) * o.hstride;
    const from = base + value * size;
    const last = out[out.length - 1];
    if (last !== undefined && last[1] === from) last[1] = from + size;
    else if (last === undefined || last[0] !== from)
      out.push([from, from + size]);
  }
  return out;
}
const whole = (o: Operand | null, count: number): Bytes[] =>
  o === null || o.file !== "grf" || count === 0
    ? []
    : [[o.nr * 64, (o.nr + count) * 64]];
const half = (flag: number, exec: number): Bytes =>
  arf(FLAG + (flag >> 1), (flag & 1) * 2, exec > 16 ? 4 : (flag & 1) * 2 + 2);

export function touched(
  i: Inst,
  strict = true,
): { reads: Bytes[]; writes: Bytes[] } {
  const reads: Bytes[] = [];
  const writes: Bytes[] = [];
  if (i.send !== null) {
    i.src.forEach((s, n) => reads.push(...whole(s, i.send!.lengths[n] ?? 0)));
    if (!strict && i.exec === 1) for (const r of reads) r[1] = r[0] + 4;
    for (const from of [i.send.descFrom, i.send.exFrom])
      if (from !== null) reads.push(...region(from, 1));
    writes.push(...whole(i.dst, i.send.lengths[2]));
  } else {
    for (const s of i.src) reads.push(...region(s, i.exec));
    if (i.dst !== null) writes.push(...region(i.dst, i.exec));
  }
  if (i.predicate !== null) reads.push(half(i.predicate.flag, i.exec));
  if (i.condition !== "" && !["sel", "csel"].includes(i.op))
    writes.push(half(i.flag, i.exec));
  // Of integers, 16 lanes have 64 bits each in acc0: that's acc1, too.
  const acc = arf(ACC, 0, i.dst === null || isFloat(i.dst.type) ? 64 : 128);
  const toAcc = i.dst?.file === "arf" && i.dst.nr === ACC;
  if (["mac", "mach", "macl"].includes(i.op)) reads.push(acc);
  if (toAcc || ["mach", "macl", "addc", "subb"].includes(i.op))
    writes.push(acc);
  // (Nobody says that accumulators are apart, either; but jay has them so.)
  if (strict)
    for (const b of [...reads, ...writes])
      if (b[0] >= ARFS + ACC * 64 && b[0] < ARFS + FLAG * 64)
        [b[0], b[1]] = arf(ACC, 0, 16 * 64);
  return { reads, writes };
}
/** Bytes that both have; the hardware sees to some of them within a pipe. */
function shared(a: Bytes[], b: Bytes[], seenTo: boolean): Bytes | null {
  for (const x of a)
    for (const y of b) {
      if (x[0] >= y[1] || y[0] >= x[1]) continue;
      const kind = ((x[0] - ARFS) >> 6) & 0xf0;
      if (x[0] < ARFS || !seenTo || (kind !== FLAG && kind !== ACC)) return x;
    }
  return null;
}
const named = ([from]: Bytes): string => {
  const nr = (from >> 6) & 0xff;
  if (from < ARFS) return `r${nr}.${from & 63}`;
  return `${{ 0x10: "a", 0x20: "acc", 0x30: "f" }[nr & 0xf0] ?? "arf"}${nr & 15}`;
};

// ---------------------------------------------------------------- hazards

const isFloat = (type: string): boolean =>
  ["f", "hf", "bf", "vf"].includes(type);
const BRANCH = ["if", "else", "endif", "while", "break", "cont"];
/** Which pipe runs it. */
export function pipeOf(i: Inst): Pipe {
  if (i.send !== null || ["do", "nop", "illegal"].includes(i.op)) return "";
  if (i.op === "math") return "M";
  if (BRANCH.includes(i.op) || i.dst === null) return "I";
  return i.dst.type === "df" ? "L" : isFloat(i.dst.type) ? "F" : "I";
}
/** The pipe a distance is of that has none said; null: it isn't clear. */
export function implied(i: Inst): Pipe | null {
  const of = i.src.filter((s) => s.file !== "arf" || s.nr !== 0);
  if (of.some((s) => SIZE[s.type] === 8)) return null;
  const floats = of.filter((s) => isFloat(s.type)).length;
  if (floats === of.length && floats > 0) return "F";
  return floats === 0 && of.length > 0 ? "I" : null;
}

/** Why an instruction has no room for what it waits for, by gen_swsb_encode() of Mesa's; null: it has. */
export function noRoom(i: Inst, w: Wait): string | null {
  if (w.token < 0 || w.token > 15) return `token ${w.token}`;
  if (w.distance < 0 || w.distance > 7) return `distance ${w.distance}`;
  const message = i.send !== null && !i.send.eot;
  if (message !== (w.mode === "set")) return "a token to set, or none";
  if (i.send !== null && !message && w.mode !== "") return "the last waits";
  if (w.distance === 0) return w.pipe === "" ? null : "a pipe, no distance";
  if (w.mode === "") return w.pipe === "" ? "no pipe is said" : null;
  if (w.mode === "set")
    return ["A", "F", "I"].includes(w.pipe) ? null : `set, and ${w.pipe}`;
  if (w.pipe === "A") return w.mode === "dst" ? null : "src, and A";
  if (w.pipe !== "") return `${w.mode}, and ${w.pipe}`;
  return implied(i) === null ? "whose distance isn't clear" : null;
}

export type How = {
  /** Whether branches count as I's: nobody but Mesa says so. */
  branches: boolean;
  /**
   * False for Mesa's code, which takes chances that ours doesn't: a0 may be
   * written while a message reads it (jay), messages may still be on their way
   * at the end, what comes after a read of state needn't wait (jay),
   * accumulators are apart (jay), and of a payload for one lane only the first
   * value counts.
   */
  strict: boolean;
};

/** What was done so many of the same pipe ago is done. */
const FAR: Record<string, number> = { F: 11, I: 11, L: 15, M: 18 };

/** Of state, control, which lanes run, and the like: ARFs that aren't a0, an accumulator or a flag. */
const isSpecial = (t: { reads: Bytes[]; writes: Bytes[] }): boolean =>
  [...t.reads, ...t.writes].some(([from]) => from >= ARFS + 0x40 * 64);

type Running = {
  n: number;
  pipe: Pipe;
  /** The how-manieth of its pipe it is. */
  nth: number;
  token: number;
  reads: Bytes[];
  writes: Bytes[];
};

/** What's still running, for all one knows, as a program goes its way. */
export class Machine {
  running: Running[] = [];
  private readonly count: Record<string, number> = { F: 0, I: 0, L: 0, M: 0 };
  private readonly touched: ReturnType<typeof touched>[];

  constructor(
    private readonly program: readonly Noted[],
    private readonly how: How,
  ) {
    this.touched = program.map((x) => touched(x.inst, how.strict));
  }

  private wait(i: Inst, w: Wait): void {
    if (w.distance > 0) {
      const of = w.pipe === "" ? implied(i) : w.pipe;
      this.running = this.running.filter(
        (r) =>
          r.pipe === "" ||
          (of !== "A" && of !== r.pipe) ||
          r.nth > this.count[r.pipe] - w.distance + 1,
      );
    }
    if (w.mode === "dst" || w.mode === "set")
      this.running = this.running.filter(
        (r) => r.pipe !== "" || r.token !== w.token,
      );
    if (w.mode === "src")
      for (const r of this.running)
        if (r.pipe === "" && r.token === w.token) r.reads = [];
  }

  /** What it waits for; then what's wrong. begin() is to come after. */
  arrive(e: Event): Hazard[] {
    const { inst: i, before, wait } = this.program[e.n];
    if (e.jumped) this.running = this.running.filter((r) => r.pipe === "");
    // (To where a branch goes, syncs before the end of a block are left out.)
    if (!e.jumped || !ENDS.includes(i.op))
      for (const w of before) this.wait(i, w);
    // (A nop does nothing, and nobody says that it'd wait.)
    if (!e.runs || i.op === "do" || i.op === "nop") return [];
    this.wait(i, wait);
    return this.wrong(e);
  }
  /** What's wrong with one that begins now, having waited for no more than has been. */
  wrong(e: Event): Hazard[] {
    const { inst: i } = this.program[e.n];
    return this.running.flatMap((r) => {
      const what = this.against(r, i, this.touched[e.n]);
      if (what === null) return [];
      const back = r.pipe === "" ? 0 : this.count[r.pipe] - r.nth + 1;
      return [{ n: e.n, on: r.n, back, what }];
    });
  }
  private against(
    r: Running,
    i: Inst,
    t: ReturnType<typeof touched>,
  ): string | null {
    const same = r.pipe !== "" && r.pipe === pipeOf(i);
    const { strict } = this.how;
    if (!same || this.count[r.pipe] - r.nth + 1 <= FAR[r.pipe]) {
      const both = shared(r.writes, t.reads, same);
      if (both !== null) return `reads ${named(both)}, being written`;
    }
    if (!same) {
      const both = shared(r.writes, t.writes, false);
      if (both !== null) return `writes ${named(both)}, being written`;
      const read = shared(r.reads, t.writes, false);
      const lax = !strict && r.pipe === "" && (read?.[0] ?? 0) >= ARFS;
      if (read !== null && !lax) return `writes ${named(read)}, being read`;
    }
    if (!strict) return null;
    if (r.pipe === "")
      return i.send?.eot === true && r.writes.length > 0
        ? "the end, with a message on its way"
        : null;
    if (isSpecial(t)) return "has to do with something special";
    if (isSpecial(r)) return "comes after something special";
    return null;
  }

  begin(e: Event): void {
    const { inst: i, wait } = this.program[e.n];
    const pipe = pipeOf(i);
    const branch = BRANCH.includes(i.op);
    if (["do", "nop", "illegal"].includes(i.op)) return;
    if (branch && !this.how.branches) return;
    if (pipe !== "") this.count[pipe]++;
    if (!e.runs) return;
    // (One that ran before is done when this one is.)
    this.running = this.running.filter((r) => r.n !== e.n || r.pipe === "");
    const { reads, writes } = this.touched[e.n];
    const { token } = wait;
    this.running.push({
      n: e.n,
      pipe,
      nth: this.count[pipe] ?? 0,
      token: pipe === "" ? token : -1,
      reads,
      writes,
    });
  }
}

/** All hazards on a way, each once. */
export function hazards(
  program: readonly Noted[],
  events: readonly Event[],
  how: How,
): Hazard[] {
  const machine = new Machine(program, how);
  const found = new Map<string, Hazard>();
  for (const e of events) {
    for (const h of machine.arrive(e)) found.set(`${h.n} ${h.on}`, h);
    machine.begin(e);
  }
  return [...found.values()];
}

/** "F@2 $3.dst" */
export const said = (w: Wait): string =>
  [
    w.distance > 0 ? `${w.pipe}@${w.distance}` : "",
    w.mode === "" ? "" : `$${w.token}${w.mode === "set" ? "" : `.${w.mode}`}`,
  ]
    .filter((x) => x !== "")
    .join(" ");

const wide = (all: Bytes[]): Bytes[] =>
  all.map(([from, to]) => [from & ~63, (to + 63) & ~63]);
/** Whether one of them writes what the other has, if registers are only taken as wholes. */
export function haveInCommon(a: Inst, b: Inst): boolean {
  const [x, y] = [touched(a), touched(b)];
  const meet = (p: Bytes[], q: Bytes[]) => shared(wide(p), wide(q), false);
  return (
    meet(x.writes, y.reads) !== null ||
    meet(x.writes, y.writes) !== null ||
    meet(x.reads, y.writes) !== null
  );
}

/** Mesa's code, decoded, has no "do": puts one where each loop begins. `at`: where instructions are, in bytes. */
export function withLoops(
  insts: readonly Inst[],
  at: ArrayLike<number>,
): Inst[] {
  const begins = new Map<number, number>();
  insts.forEach((i, n) => {
    const to = at[n] + i.jip;
    if (i.op === "while") begins.set(to, (begins.get(to) ?? 0) + 1);
  });
  return insts.flatMap((i, n) => {
    const loops = begins.get(at[n]) ?? 0;
    const begin = {
      ...i,
      op: "do",
      dst: null,
      src: [],
      predicate: null,
      condition: "",
      send: null,
      wait: { distance: 0, pipe: "", token: 0, mode: "" },
    } as Inst;
    return [...Array.from({ length: loops }, () => ({ ...begin })), i];
  });
}
