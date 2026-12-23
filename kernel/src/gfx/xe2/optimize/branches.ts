// Fewer ifs, breaks, continues and loops: each costs a few instructions, and
// keeps lanes apart that could go together.
import { blocksOf, Builder, temps } from "../ir";
import type { Block, Cell, Node, OpName, Program, Value } from "../ir";
import { same } from "./algebra";
import { rename } from "./simplify";

type If = Extract<Node, { k: "if" }>;
type Loop = Extract<Node, { k: "loop" }>;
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
    const inside = new Set<number>();
    const own = (block: Block): void => {
      for (const x of block) {
        for (const t of temps(x)) inside.add(t.id);
        blocksOf(x).forEach(own);
      }
    };
    own(n.then);
    own(n.else);
    const outside = (v: Value): boolean => v.k === "const" || !inside.has(v.id);

    for (let i = 0; i < n.then.length; i++) {
      const x = n.then[i];
      if (x.k !== "op" || !x.args.every(outside)) continue;
      const j = n.else.findIndex(
        (y) =>
          y.k === "op" &&
          y.op === x.op &&
          y.dst.type === x.dst.type &&
          y.args.every((v, a) => same(v, x.args[a])),
      );
      if (j < 0) continue;
      const [y] = n.else.splice(j, 1);
      n.then.splice(i--, 1);
      before.push(x);
      inside.delete(x.dst.id);
      if (y.k === "op") rename(n.else, new Map([[y.dst.id, x.dst]]));
    }
    // (Whoever leaves doesn't come to what's after it.)
    if (leaves(n.then) !== null || leaves(n.else) !== null)
      return { before, after };
    const last = (
      block: Block,
      cell: Cell,
    ): Extract<Node, { k: "set" }> | null => {
      for (let i = block.length - 1; i >= 0; i--) {
        const x = block[i];
        if (x.k === "set" && x.cell === cell) return x;
        if (names(x, cell)) return null;
      }
      return null;
    };
    for (const x of [...n.then]) {
      if (x.k !== "set" || !outside(x.value)) continue;
      const y = last(n.else, x.cell);
      if (last(n.then, x.cell) !== x || y === null) continue;
      if (!same(x.value, y.value)) continue;
      n.then.splice(n.then.indexOf(x), 1);
      n.else.splice(n.else.indexOf(y), 1);
      after.push(x);
    }
    return { before, after };
  }

  /** Both sides of an `if` with little in them are done by all, and what cells get is chosen. */
  function chosen(n: If, into: Block): boolean {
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
    for (const n of block) {
      blocksOf(n).forEach(walk);
      if (n.k === "loop") {
        const body = once(n);
        if (body !== null) {
          changed = true;
          out.push(...body);
          continue;
        }
        if (has(n.body, "continue")) tail(n.body, "continue");
      }
      if (n.k !== "if") {
        out.push(n);
        continue;
      }
      const { before, after } = shared(n);
      out.push(...before);
      const gone = chosen(n, out);
      if (!gone) out.push(n);
      out.push(...after);
      changed ||= gone || before.length + after.length > 0;
    }
    block.splice(0, block.length, ...out);
  }
  walk(p.body);
  return changed;
}

/** Whether a node has to do with a cell, or anything inside of it has. */
function names(n: Node, cell: Cell): boolean {
  if ((n.k === "get" || n.k === "set") && n.cell === cell) return true;
  return blocksOf(n).some((b) => b.some((x) => names(x, cell)));
}
