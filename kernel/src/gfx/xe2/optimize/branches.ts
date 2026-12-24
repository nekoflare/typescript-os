// Fewer ifs, breaks, continues and loops: each costs a few instructions, and
// keeps lanes apart that could go together.
import { Builder } from "../ir";
import type { Block, Cell, Node, OpName, Program, Value } from "../ir";
import { same } from "./algebra";
import { rename } from "./simplify";

type If = Extract<Node, { k: "if" }>;
type Loop = Extract<Node, { k: "loop" }>;
type Op = Extract<Node, { k: "op" }>;
type Leave = "break" | "continue";

/** What operations cost, in cheap instructions, where they aren't one. */
const COSTS: Partial<Record<OpName, number>> = {
  finv: 4,
  fsqrt: 4,
  frsq: 4,
  fexp2: 4,
  flog2: 4,
  fsin: 6,
  fcos: 6,
  fpow: 12,
  imul: 2,
  umulh: 2,
  idiv: 20,
  irem: 20,
  udiv: 20,
  urem: 20,
  mov: 0,
  bits: 0,
  fneg: 0,
  fabs: 0,
  ineg: 0,
  bnot: 0,
};
export const costOf = (op: OpName): number => COSTS[op] ?? 1;
/** What an `if` with an `endif` comes to, about, and so what may be done for nothing instead. */
const WORTH = 6;

/** How a block is always left, if it is at its end. */
function leaves(block: Block): Leave | null {
  const last = block[block.length - 1];
  if (last === undefined) return null;
  if (last.k === "break" || last.k === "continue") return last.k;
  if (last.k !== "if") return null;
  const [yes, no] = [leaves(last.then), leaves(last.else)];
  // (Where they go to different places either will do: nobody comes after it.)
  return yes !== null && no !== null ? yes : null;
}
/** Whether a loop's body has such a node of its own, not of a loop inside of it. */
const has = (block: Block, what: Leave): boolean =>
  block.some(
    (n) =>
      n.k === what ||
      (n.k === "if" && (has(n.then, what) || has(n.else, what))),
  );

/** True if there was anything to do. */
export function straighten(p: Program): boolean {
  let changed = false;

  /**
   * `block` ends where a `how` goes to, too: so that's not needed at its end,
   * and what comes after an `if` that's left by one is the other side's.
   */
  function tail(block: Block, how: Leave): void {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      if (n.k === how) {
        block.length = i;
        changed = true;
        return;
      }
      if (n.k !== "if") continue;
      const last = i === block.length - 1;
      if (!last) {
        const side = [n.then, n.else].findIndex(
          (s) => s[s.length - 1]?.k === how,
        );
        if (side < 0) continue;
        const other = side === 0 ? n.else : n.then;
        const rest = block.splice(i + 1);
        if (leaves(other) === null) other.push(...rest);
        changed = true;
      }
      tail(n.then, how);
      tail(n.else, how);
      return;
    }
  }

  /** A loop that has only one turn is no loop, if what leaves it does so at its end. */
  function once(n: Loop): Block | null {
    if (leaves(n.body) === null || has(n.body, "continue")) return null;
    if (n.body[n.body.length - 1].k === "break") n.body.pop();
    tail(n.body, "break");
    if (!has(n.body, "break")) return n.body;
    n.body.push({ k: "break", line: n.line });
    return null;
  }

  /** What both sides begin with, or end with, is before the `if`, or after it. */
  function shared(n: If): { before: Block; after: Block } {
    const [before, after]: [Block, Block] = [[], []];
    // (Mostly there's nothing on one of them.)
    if (n.then.length === 0 || n.else.length === 0) return { before, after };
    // (What takes the same on both sides takes nothing that's made on one.)
    marks++;
    for (const y of n.else) if (y.k === "op") marked[markOf(y)] = marks;
    for (let i = 0; i < n.then.length; i++) {
      const x = n.then[i];
      if (x.k !== "op" || marked[markOf(x)] !== marks) continue;
      const j = sameIn(n.else, x);
      if (j < 0) continue;
      const [y] = n.else.splice(j, 1);
      n.then.splice(i--, 1);
      before.push(x);
      if (y.k !== "op") continue;
      rename(n.else, new Map([[y.dst.id, x.dst]]));
      for (const y of n.else) if (y.k === "op") marked[markOf(y)] = marks;
    }
    // (Whoever leaves doesn't come to what's after it.)
    if (leaves(n.then) !== null || leaves(n.else) !== null)
      return { before, after };
    if (!n.then.some(sets) || !n.else.some(sets)) return { before, after };
    const [ends, others] = [lastSets(n.then), lastSets(n.else)];
    for (const x of [...n.then]) {
      if (x.k !== "set") continue;
      const y = others.get(x.cell);
      if (ends.get(x.cell) !== x || y === undefined) continue;
      if (!same(x.value, y.value)) continue;
      n.then.splice(n.then.indexOf(x), 1);
      n.else.splice(n.else.indexOf(y), 1);
      after.push(x);
    }
    return { before, after };
  }

  /** Both sides of an `if` with little in them are done by all, and what cells get is chosen. */
  function chosen(n: If, into: Block): boolean {
    // (Most have what can't be done by all.)
    if (!n.then.every(plain) || !n.else.every(plain)) return false;
    let cost = 0;
    const cells = new Set<Cell>();
    for (const side of [n.then, n.else]) {
      const set = new Set<Cell>();
      for (const x of side) {
        if (x.k === "op") cost += costOf(x.op);
        else if (x.k === "set") {
          set.add(x.cell);
          cells.add(x.cell);
        } else if (x.k !== "get" || set.has(x.cell)) return false;
      }
    }
    if (cost + cells.size > WORTH) return false;
    const values = [n.then, n.else].map((side) => {
      const set = new Map<Cell, Value>();
      for (const x of side)
        if (x.k === "set") set.set(x.cell, x.value);
        else into.push(x);
      return set;
    });
    const b = new Builder(p, into);
    b.line = n.line;
    const all = [...cells].map((cell) => {
      const [yes, no] = values.map((v) => v.get(cell));
      const before = yes === undefined || no === undefined ? b.get(cell) : null;
      return b.op("select", [n.test, yes ?? before!, no ?? before!]);
    });
    [...cells].forEach((cell, i) => b.set(cell, all[i]));
    return true;
  }

  function walk(block: Block): void {
    const out: Block = [];
    let other = false;
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      if (n.k !== "if" && n.k !== "loop") {
        out.push(n);
        continue;
      }
      if (n.k === "loop") {
        walk(n.body);
        const body = once(n);
        if (body !== null) {
          changed = other = true;
          out.push(...body);
          continue;
        }
        if (has(n.body, "continue")) tail(n.body, "continue");
        out.push(n);
        continue;
      }
      walk(n.then);
      walk(n.else);
      const { before, after } = shared(n);
      out.push(...before);
      const gone = chosen(n, out);
      if (!gone) out.push(n);
      out.push(...after);
      if (gone || before.length + after.length > 0) changed = other = true;
    }
    if (other) block.splice(0, block.length, ...out);
  }
  walk(p.body);
  return changed;
}

const plain = (n: Node): boolean =>
  n.k === "op" || n.k === "set" || n.k === "get";
const sets = (n: Node): boolean => n.k === "set";

/** For ops of an `if`'s one side, by what they take: which `if` had such a one last. Most of the other's are told by it that they're not there. */
const marked = new Int32Array(1024);
let marks = 0;
function markOf({ args }: Op): number {
  let mark = 0;
  for (let i = 0; i < args.length; i++) {
    const v = args[i];
    mark = Math.imul(mark, 31) + (v.k === "temp" ? v.id : v.bits);
  }
  return mark & 1023;
}

/** Where the first op in a block is that does the same as `x`, or -1. */
function sameIn(block: Block, x: Op): number {
  for (let j = 0; j < block.length; j++) {
    const y = block[j];
    if (y.k !== "op" || y.op !== x.op || y.dst.type !== x.dst.type) continue;
    let i = 0;
    while (i < y.args.length && same(y.args[i], x.args[i])) i++;
    if (i === y.args.length) return j;
  }
  return -1;
}

/** Of each cell that's set in a block itself: the node, if nothing after it there has to do with the cell, or leaves the block. */
function lastSets(block: Block): Map<Cell, Extract<Node, { k: "set" }>> {
  const out = new Map<Cell, Extract<Node, { k: "set" }>>();
  const named = new Set<Cell>();
  for (let i = block.length - 1; i >= 0; i--) {
    const n = block[i];
    // (Some leave here already, and need what was set by then.)
    if (n.k === "if" && (has([n], "break") || has([n], "continue"))) break;
    if (n.k === "set" && !named.has(n.cell)) out.set(n.cell, n);
    name(n, named);
  }
  return out;
}
/** `into` gets the cells that a node, or anything inside of it, has to do with. */
function name(n: Node, into: Set<Cell>): void {
  if (n.k === "get" || n.k === "set") into.add(n.cell);
  else if (n.k === "if") {
    for (const x of n.then) name(x, into);
    for (const x of n.else) name(x, into);
  } else if (n.k === "loop") for (const x of n.body) name(x, into);
}
