// One walk over a program, from its beginning to its end, with what's known at
// each place: which values are there already, what cells have in them, which
// way was gone. What comes to the same as something that's there is that, and
// what never runs goes.
import {
  argsOf,
  blocksOf,
  COMMUTES,
  each,
  FALSE,
  mapArgs,
  temps,
  TRUE,
} from "../ir";
import type {
  Binding,
  Block,
  Cell,
  IrType,
  Node,
  OpName,
  Program,
  Temp,
  Value,
} from "../ir";
import { instead, same } from "./algebra";
import type { OpNode } from "./algebra";

type Load = Extract<Node, { k: "load" }>;
/** Of a block: what's worked out in it, for it and the blocks inside of it. */
class Scope {
  readonly made = new Map<string, Temp>();
  /** Messages: their results' temps, by component. */
  readonly got = new Map<string, (Temp | null)[]>();
  readonly loads = new Map<string, { node: Load; scope: Scope }>();
  readonly defined = new Set<number>();
  /** What's a constant here: the test of an `if` that this is a side of. */
  readonly facts = new Map<number, Value>();
  constructor(readonly outer: Scope | null) {}

  find<T>(what: (s: Scope) => T | undefined): T | undefined {
    for (let s: Scope | null = this; s !== null; s = s.outer) {
      const x = what(s);
      if (x !== undefined) return x;
    }
    return undefined;
  }
  sees(v: Value): boolean {
    return (
      v.k === "const" ||
      this.find((s) => s.defined.has(v.id) || undefined) === true
    );
  }
}
/** What's in the cells of which that's known; null: nobody comes here. */
type Cells = Map<Cell, Value> | null;

const key = (v: Value): string =>
  v.k === "temp" ? `%${v.id}` : `${v.type}${v.bits}`;
const at = (b: Binding): string => `${b.group}.${b.binding}`;

/** What's known where several ways come together: what's the same on each, and to be seen from `scope`. */
function together(ways: Cells[], scope: Scope): Cells {
  const [one, ...others] = ways.filter((w) => w !== null);
  if (one === undefined) return null;
  const all = new Map<Cell, Value>();
  for (const [cell, v] of one)
    if (
      scope.sees(v) &&
      others.every((o) => {
        const x = o.get(cell);
        return x !== undefined && same(x, v);
      })
    )
      all.set(cell, v);
  return all;
}

/** Cells that are set in a block, or in those inside of it. */
export function cellsSet(block: Block, into = new Set<Cell>()): Set<Cell> {
  each(block, (n) => {
    if (n.k === "set") into.add(n.cell);
  });
  return into;
}

/** True if there was anything to do. `exact`: as algebra.ts has it. */
export function simplify(p: Program, exact: boolean): boolean {
  let changed = false;
  /** Temps that are something else now. */
  const now = new Map<number, Value>();
  const ops = new Map<number, OpNode>();

  /** The block that's written: where it goes, and what's seen from there. */
  let out: Block = [];
  let scope = new Scope(null);
  let line = 0;

  const value = (v: Value): Value => {
    let x = v;
    while (x.k === "temp") {
      const { id } = x;
      const next = now.get(id) ?? scope.find((s) => s.facts.get(id));
      if (next === undefined) return x;
      x = next;
    }
    return x;
  };
  const replace = (t: Temp, v: Value): void => {
    now.set(t.id, v);
    changed = true;
  };
  /** The same bits, though they may be got as another type. */
  const again = (t: Temp, other: Temp): void => {
    const v =
      other.type === t.type ? other : known.make("bits", [other], t.type);
    replace(t, v);
  };
  const define = (n: Node): void => {
    for (const t of temps(n)) scope.defined.add(t.id);
    out.push(n);
  };
  const def = (v: Value): OpNode | null =>
    v.k === "temp" ? (ops.get(v.id) ?? null) : null;

  /** An op's value: one that's there, or that of a node that's put here, with `dst` if it's given. */
  function make(
    op: OpName,
    given: Value[],
    type: IrType,
    dst: Temp | null,
  ): Value {
    let args = given.map(value);
    if (COMMUTES.has(op) && args[0].k === "const" && args[1].k !== "const")
      args = [args[1], args[0], ...args.slice(2)];
    const other = instead(op, args, type, known);
    if (other !== null) return value(other);
    const keys = args.map(key);
    if (COMMUTES.has(op) && keys[0] > keys[1])
      [keys[0], keys[1]] = [keys[1], keys[0]];
    const name = `${op} ${type} ${keys.join()}`;
    const there = scope.find((s) => s.made.get(name));
    if (there !== undefined) return value(there);
    const t: Temp = dst ?? { k: "temp", id: p.next++, type, uniform: false };
    const node: OpNode = { k: "op", op, dst: t, args, line };
    ops.set(t.id, node);
    scope.made.set(name, t);
    define(node);
    return t;
  }
  const known = {
    def,
    make: (op: OpName, args: Value[], type: IrType) =>
      make(op, args, type, null),
    exact,
  };

  /** What's true once `test` is known to be `is`. */
  function learn(into: Scope, test: Value, is: boolean): void {
    if (test.k !== "temp") return;
    into.facts.set(test.id, is ? TRUE : FALSE);
    const n = ops.get(test.id);
    if (n === undefined) return;
    const { op, args } = n;
    if (op === "bnot") learn(into, args[0], !is);
    if ((op === "band" && is) || (op === "bor" && !is))
      for (const a of args) learn(into, a, is);
    if (
      ((op === "ieq" && is) || (op === "ine" && !is)) &&
      args[0].k === "temp" &&
      args[1].k === "const"
    )
      into.facts.set(args[0].id, args[1]);
  }

  /** The cells at each break of the loop that's walked. */
  let leaves: Cells[] = [];

  function walkIn(block: Block, inner: Scope, cells: Cells): [Block, Cells] {
    const [block0, scope0, line0] = [out, scope, line];
    [out, scope] = [[], inner];
    const after = walk(block, cells);
    const made = out;
    [out, scope, line] = [block0, scope0, line0];
    return [made, after];
  }

  /** Puts what's left of `block` to `out`. */
  function walk(block: Block, cells: Cells): Cells {
    for (const n of block) {
      if (cells === null) {
        changed = true;
        break;
      }
      line = n.line;
      mapArgs(n, value);
      switch (n.k) {
        case "op": {
          const before = n.args;
          const v = make(n.op, before, n.dst.type, n.dst);
          if (!same(v, n.dst)) replace(n.dst, v);
          continue;
        }
        case "get": {
          const v = cells.get(n.cell);
          if (v !== undefined) {
            replace(n.dst, v);
            continue;
          }
          cells.set(n.cell, n.dst);
          break;
        }
        case "set": {
          const v = cells.get(n.cell);
          if (v !== undefined && same(v, n.value)) {
            changed = true;
            continue;
          }
          cells.set(n.cell, n.value);
          break;
        }
        case "load":
          if (loaded(n)) continue;
          break;
        case "sample":
        case "fetch":
        case "size": {
          const names = [
            n.k,
            at(n.texture),
            n.k === "sample" ? at(n.sampler) : "",
            ...argsOf(n).map(key),
          ];
          const name = names.join(" ");
          const there = scope.find((s) => s.got.get(name));
          if (there === undefined) {
            scope.got.set(name, n.dst);
            break;
          }
          n.dst.forEach((t, i) => {
            if (t === null) return;
            const other = there[i];
            if (other !== null) return again(t, other);
            there[i] = t;
            // (It's there from where the first one is.)
            scope.find((s) => {
              if (s.got.get(name) !== there) return undefined;
              s.defined.add(t.id);
              return true;
            });
          });
          changed = true;
          continue;
        }
        case "if": {
          const { test } = n;
          if (test.k === "const") {
            changed = true;
            cells = walk(test.bits !== 0 ? n.then : n.else, cells);
            continue;
          }
          const sides = [n.then, n.else].map((side, i) => {
            const inner = new Scope(scope);
            learn(inner, test, i === 0);
            return walkIn(side, inner, new Map(cells));
          });
          [n.then, n.else] = [sides[0][0], sides[1][0]];
          if (n.then.length + n.else.length === 0) {
            changed = true;
            continue;
          }
          out.push(n);
          const [yes, no]: Cells[] = [sides[0][1], sides[1][1]];
          if (yes === null && no !== null) learn(scope, test, false);
          if (no === null && yes !== null) learn(scope, test, true);
          cells = together([yes, no], scope);
          continue;
        }
        case "loop": {
          const before = leaves;
          leaves = [];
          const inside = new Map(cells);
          for (const c of cellsSet(n.body)) inside.delete(c);
          [n.body] = walkIn(n.body, new Scope(scope), inside);
          // (Without a break nobody comes further; but there has to be an end.)
          cells = together(leaves, scope) ?? new Map();
          leaves = before;
          out.push(n);
          continue;
        }
        case "break":
          leaves.push(new Map(cells));
          out.push(n);
          cells = null;
          continue;
        case "continue":
          out.push(n);
          cells = null;
          continue;
        case "finish":
          if (n.alive !== null && same(n.alive, TRUE)) {
            n.alive = null;
            changed = true;
          }
      }
      define(n);
    }
    return cells;
  }

  /** Whether another load has it already, or has it from now on. */
  function loaded(n: Load): boolean {
    const name = `${at(n.binding)} ${key(n.offset)}`;
    const there = scope.find((s) => s.loads.get(name));
    if (there === undefined) {
      scope.loads.set(name, { node: n, scope });
      return false;
    }
    const { dst } = there.node;
    if (n.dst.length > dst.length && n.dst.length > 4) return false;
    n.dst.forEach((t, i) => {
      if (i >= dst.length) dst.push(null);
      if (t === null) return;
      const other = dst[i];
      if (other !== null) return again(t, other);
      dst[i] = t;
      there.scope.defined.add(t.id);
    });
    changed = true;
    return true;
  }

  const body = p.body;
  walk(body, new Map());
  p.body = out;
  return changed;
}

/** Has every use of a temp in a block, and in those inside of it, be what `to` says. */
export function rename(block: Block, to: ReadonlyMap<number, Value>): void {
  const value = (v: Value): Value =>
    (v.k === "temp" ? to.get(v.id) : undefined) ?? v;
  for (const n of block) {
    mapArgs(n, value);
    for (const b of blocksOf(n)) rename(b, to);
  }
}
