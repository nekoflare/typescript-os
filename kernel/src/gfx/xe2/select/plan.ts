// What's decided before anything's selected, by who uses what: which temps
// need no instruction of their own, or no register, and what's written to a
// cell at once.
import { argsOf, blocksOf, temps } from "../ir";
import type { Block, Cell, Node, OpName, Program, Temp, Value } from "../ir";
import type { Flag } from "../machine";

/** What a value is needed for. */
type Need =
  /** By floats' arithmetic: -x and |x| are as good. */
  | "float"
  /** By one that adds integers: -x is as good. */
  | "integer"
  /** By and, or, xor of bools: ~x is as good. */
  | "logic"
  /** An `if`, or a select, goes by it: it can be in a flag. */
  | "test"
  /** As it is, in a register, or an immediate. */
  | "value";
type Use = { at: number; block: Block; need: Need };

/** How a temp comes to be. */
export type Way =
  /** Its operand's, seen in another way (-x, |x|, ~x, other types, the same): no instruction. */
  | "view"
  /** The operand is saturated where it's made. */
  | "saturated"
  /** By instructions of its own. */
  | "made";

export type Plan = {
  way(t: Temp): Way;
  /** Whether it has to be in a register: a bool may be in a flag only. */
  register(t: Temp): boolean;
  /** The flag a bool is in, too, from where it's made to its last use in this block; or null. */
  flag(t: Temp): Flag | null;
  /** Whether what it's made by saturates: for another that's "saturated". */
  saturates(t: Temp): boolean;
  /** The cell its value is made in at once: the set that comes later is for nothing then. */
  cell(t: Temp): Cell | null;
};

/** Those it's given: the last one, FREE, is for what's only used at once. */
const FLAGS = 5;
export const FREE: Flag = 5;

const FLOATS: ReadonlySet<OpName> = new Set<OpName>([
  "fadd",
  "fmul",
  "fmad",
  "fmin",
  "fmax",
  "fneg",
  "fabs",
  "fsat",
  "ffloor",
  "fceil",
  "ftrunc",
  "fround",
  "ffract",
  "finv",
  "fsqrt",
  "frsq",
  "fexp2",
  "flog2",
  "fsin",
  "fcos",
  "feq",
  "fne",
  "flt",
  "fge",
  "f2i",
  "f2u",
]);
const LOGIC: ReadonlySet<OpName> = new Set<OpName>([
  "band",
  "bor",
  "bxor",
  "bnot",
]);
/** What makes a bool by an instruction that can write a flag as well. */
export const FLAGGED: ReadonlySet<OpName> = new Set<OpName>([
  "feq",
  "fne",
  "flt",
  "fge",
  "ieq",
  "ine",
  "ilt",
  "ige",
  "ult",
  "uge",
  "band",
  "bor",
  "bxor",
  "bnot",
]);
const SATURATE: ReadonlySet<OpName> = new Set<OpName>(["fadd", "fmul", "fmad"]);

function needOf(n: Node, arg: number): Need {
  if (n.k === "if") return "test";
  if (n.k !== "op") return "value";
  if (FLOATS.has(n.op)) return "float";
  if (LOGIC.has(n.op)) return "logic";
  if (n.op === "iadd" || n.op === "ineg") return "integer";
  if (n.op !== "select") return "value";
  return arg === 0 ? "test" : n.dst.type === "f32" ? "float" : "value";
}

/** An `if` that's only a break or a continue takes one instruction, and no blocks: flags stay as they are. */
export function isLeave(n: Node): boolean {
  if (n.k !== "if" || n.then.length + n.else.length !== 1) return false;
  const [only] = [...n.then, ...n.else];
  return only.k === "break" || only.k === "continue";
}

/** Whether some lanes go to their loop's next turn from the middle of a block of it. (Those of a loop inside go to that one's.) */
export const goesOn = (block: Block): boolean =>
  block.some(
    (n) =>
      n.k === "continue" ||
      (n.k === "if" && (goesOn(n.then) || goesOn(n.else))),
  );

export function plan(p: Program): Plan {
  /** Every node has a number, in the order they're run; a loop has one for its end, too. */
  const numbers = new Map<Node, number>();
  const blocks = new Map<Node, Block>();
  const made = new Map<number, Node>();
  const loops: { from: number; to: number }[] = [];
  const sets = new Map<Cell, number[]>();
  const all: Node[] = [];
  let next = 0;
  /** How often it's read in the program as it is. */
  const read = new Map<number, number>();
  const number = (block: Block): void => {
    for (const n of block) {
      numbers.set(n, next++);
      blocks.set(n, block);
      all.push(n);
      for (const t of temps(n)) made.set(t.id, n);
      for (const v of argsOf(n))
        if (v.k === "temp") read.set(v.id, (read.get(v.id) ?? 0) + 1);
      if (n.k === "set") {
        const l = sets.get(n.cell) ?? [];
        l.push(numbers.get(n)!);
        sets.set(n.cell, l);
      }
      const from = next;
      blocksOf(n).forEach(number);
      if (n.k === "loop") loops.push({ from, to: next++ });
    }
  };
  number(p.body);
  /** Until when what's made at `from` and used at `at` is needed: if that's in a loop it was made before, to the loop's end. */
  const until = (from: number, at: number): number => {
    let last = at;
    for (const l of loops)
      if (l.from > from && l.from <= at && at <= l.to)
        last = Math.max(last, l.to);
    return last;
  };

  const uses = new Map<number, Use[]>();
  const add = (v: Value, use: Use): void => {
    if (v.k !== "temp") return;
    const l = uses.get(v.id);
    if (l === undefined) uses.set(v.id, [use]);
    else l.push(use);
  };
  const ways = new Map<number, Way>();
  /** What saturates for an fsat after it. */
  const saturates = new Set<number>();
  const flags = new Map<number, Flag>();
  const registers = new Set<number>();
  const cells = new Map<number, Cell>();
  /** Where cells are read besides their gets: by temps that are views of them. */
  const looks = new Map<Cell, number[]>();
  const lookAt = (c: Cell, at: number): void => {
    const l = looks.get(c);
    if (l === undefined) looks.set(c, [at]);
    else l.push(at);
  };

  /** Whether an op's result is only its operand, seen in another way, for all who use it. */
  function isView(n: Extract<Node, { k: "op" }>, own: readonly Use[]): boolean {
    const only = (...needs: Need[]): boolean =>
      own.every((u) => needs.includes(u.need));
    if (n.args[0].k === "const") return false;
    switch (n.op) {
      case "mov":
      case "bits":
        return true;
      case "fneg":
      case "fabs":
        return only("float");
      case "ineg":
        return only("integer");
      case "bnot":
        return only("test", "logic");
    }
    return false;
  }

  // From the end back: who uses a temp is known by then, also through views of it.
  for (const n of [...all].reverse()) {
    const at = numbers.get(n)!;
    const block = blocks.get(n)!;
    if (n.k === "get") {
      const own = uses.get(n.dst.id) ?? [];
      const last = Math.max(at, ...own.map((u) => until(at, u.at)));
      const changed = sets.get(n.cell)?.some((s) => s > at && s <= last);
      ways.set(n.dst.id, changed === true ? "made" : "view");
      registers.add(n.dst.id);
      lookAt(n.cell, at);
      if (changed !== true) for (const u of own) lookAt(n.cell, u.at);
      continue;
    }
    if (n.k === "op") {
      const own = uses.get(n.dst.id) ?? [];
      const [x] = n.args;
      if (isView(n, own)) {
        ways.set(n.dst.id, "view");
        // (Its bits, taken for another type, have to be there as they are.)
        for (const u of own)
          add(x, n.op === "bits" ? { ...u, need: "value" } : u);
        continue;
      }
      const from = x.k === "temp" ? made.get(x.id) : undefined;
      if (
        n.op === "fsat" &&
        from?.k === "op" &&
        SATURATE.has(from.op) &&
        blocks.get(from) === block &&
        read.get(from.dst.id) === 1
      ) {
        ways.set(n.dst.id, "saturated");
        saturates.add(from.dst.id);
        for (const u of own) add(x, u);
        continue;
      }
      ways.set(n.dst.id, "made");
      if (!FLAGGED.has(n.op)) registers.add(n.dst.id);
    }
    argsOf(n).forEach((v, arg) => add(v, { at, block, need: needOf(n, arg) }));
  }

  // Flags: from where a bool's made to its last use, as long as nothing's in
  // between that has blocks of its own, which may need all of them.
  const passes = (n: Node): boolean => blocksOf(n).length === 0 || isLeave(n);
  const assign = (block: Block): void => {
    const ends = new Array<number>(FLAGS).fill(-1);
    block.forEach((n, index) => {
      blocksOf(n).forEach(assign);
      if (n.k !== "op" || !FLAGGED.has(n.op)) return;
      if (ways.get(n.dst.id) === "view") return;
      const own = uses.get(n.dst.id) ?? [];
      let i = index + 1;
      while (i < block.length && passes(block[i])) i++;
      const border = i < block.length ? numbers.get(block[i])! : Infinity;
      const near = own.filter(
        (u) => u.need === "test" && u.block === block && u.at <= border,
      );
      const at = numbers.get(n)!;
      const flag = near.length === 0 ? -1 : ends.findIndex((e) => e <= at);
      if (flag >= 0) {
        ends[flag] = Math.max(...near.map((u) => u.at));
        flags.set(n.dst.id, flag);
      }
      if (flag < 0 || near.length < own.length) registers.add(n.dst.id);
    });
  };
  assign(p.body);

  // A cell's value is made in the cell, if nobody wants what was in it by
  // then, and nobody leaves before it's set.
  const direct = (block: Block): void => {
    block.forEach((n, index) => {
      blocksOf(n).forEach(direct);
      if (n.k !== "set" || n.value.k !== "temp") return;
      const t = n.value;
      let from = made.get(t.id);
      if (from?.k === "op" && ways.get(t.id) === "saturated")
        from = made.get((from.args[0] as Temp).id);
      if (from?.k !== "op" || blocks.get(from) !== block) return;
      const { dst } = from;
      if (ways.get(dst.id) !== "made" || !registers.has(dst.id)) return;
      if (dst.uniform !== n.cell.uniform) return;
      const at = numbers.get(n)!;
      if (read.get(t.id) !== 1 || uses.get(t.id)!.some((u) => u.at !== at))
        return;
      const begin = numbers.get(from)!;
      const between = (l: readonly number[] | undefined): boolean =>
        l?.some((x) => x > begin && x < at) === true;
      if (between(sets.get(n.cell)) || between(looks.get(n.cell))) return;
      for (let i = index - 1; block[i] !== from; i--)
        if (blocksOf(block[i]).length > 0) return;
      cells.set(dst.id, n.cell);
    });
  };
  direct(p.body);

  return {
    way: (t) => ways.get(t.id) ?? "made",
    register: (t) => registers.has(t.id),
    flag: (t) => flags.get(t.id) ?? null,
    saturates: (t) => saturates.has(t.id),
    cell: (t) => cells.get(t.id) ?? null,
  };
}
