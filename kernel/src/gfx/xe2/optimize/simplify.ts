// One walk over a program, from its beginning to its end, with what's known at
// each place: which values are there already, what cells have in them, which
// way was gone. What comes to the same as something that's there is that, and
// what never runs goes.
import { argsOf, blocksOf, COMMUTES, each, FALSE, mapArgs, TRUE } from "../ir";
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
import { algebra, same } from "./algebra";
import type { OpNode } from "./algebra";

type Load = Extract<Node, { k: "load" }>;
type If = Extract<Node, { k: "if" }>;
type Loop = Extract<Node, { k: "loop" }>;
/**
 * A block, while it and those inside of it are walked: what's known there and
 * not outside of it, to be forgotten at its end. All that's known is kept once,
 * by what it's of, and not a map for each block: they're many, and small.
 */
type Scope = {
  /** How many ops, facts and temps to be seen there were before it. */
  readonly ops: number;
  readonly facts: number;
  readonly seen: number;
  /** Temps that came to be seen from here while a block inside of it was walked. */
  late: number[] | null;
  /** Names of messages, and of loads. */
  names: string[] | null;
};
/** What one side of an `if` comes to. */
type Side = {
  readonly block: Block;
  /** Whether anybody comes to its end. */
  readonly comes: boolean;
  /** Cells that have something else in them then, each once, and what; undefined: that's not known. */
  readonly cells: readonly number[];
  readonly values: readonly (Value | undefined)[];
};

const key = (v: Value): string =>
  v.k === "temp" ? `%${v.id}` : `${v.type}${v.bits}`;
const at = (b: Binding): string => `${b.group}.${b.binding}`;
/** What ops are found by; that it's right is seen from the op itself. */
const hashOf = (v: Value): number =>
  v.k === "temp" ? v.id : Math.imul(v.bits, 0x2545f491) ^ 0x5bd1e995;
const HASH = 0x9e3779b1;

/** Whether they're the same operands, those of an op that COMMUTES in either order. */
function alike(op: OpName, a: readonly Value[], b: readonly Value[]): boolean {
  const n = a.length;
  if (n > 2 && !same(a[2], b[2])) return false;
  if (same(a[0], b[0])) {
    if (n < 2 || same(a[1], b[1])) return true;
  }
  return n > 1 && COMMUTES.has(op) && same(a[0], b[1]) && same(a[1], b[0]);
}

/** Cells that are set in a block, or in those inside of it. */
export function cellsSet(block: Block, into = new Set<Cell>()): Set<Cell> {
  each(block, (n) => {
    if (n.k === "set") into.add(n.cell);
  });
  return into;
}

/**
 * What simplify() has of each temp, by its id. The arrays are kept from one
 * walk to the next, as making them anew took a good part of one. Between two
 * there's nothing in them (or a shader would stay in memory), unless one
 * threw.
 */
const kept = {
  instead: [] as (Value | undefined)[],
  ops: [] as (OpNode | null)[],
  seen: [] as boolean[],
  busy: false,
};
function grow(): void {
  kept.instead.push(undefined);
  kept.ops.push(null);
  kept.seen.push(false);
}
function clear(count: number): void {
  const { instead, ops, seen } = kept;
  for (let i = 0; i < count; i++) {
    instead[i] = undefined;
    ops[i] = null;
    seen[i] = false;
  }
  kept.busy = false;
}
/** With room for so many. */
function begun(count: number): typeof kept {
  if (kept.busy) clear(kept.ops.length);
  while (kept.ops.length < count) grow();
  kept.busy = true;
  return kept;
}

/** True if there was anything to do. `exact`: as algebra.ts has it. */
export function simplify(p: Program, exact: boolean): boolean {
  let changed = false;

  // Of each temp, by its id: what it is instead, or what it is here, as the
  // test of an `if` that this is a side of says so (it's never both); the op
  // that makes it; whether it's seen from here.
  const { instead, ops, seen } = begun(p.next);
  /** Those that are seen, in the order they came to be. */
  const inSight: number[] = [];
  let sights = 0;
  /** Those that facts were learnt of, in order, and what was known of each before. */
  const learnt: number[] = [];
  const unlearnt: (Value | undefined)[] = [];

  // Ops whose results can be had again, those of the innermost block last; by
  // their operands' hash the last one, and for each the one before it there.
  const made: OpNode[] = [];
  let count = 0;
  const hashes: number[] = [];
  const before: number[] = [];
  const shift = Math.max(0, Math.clz32(p.next) - 1);
  const last = new Int32Array(2 ** (32 - shift)).fill(-1);

  /** Messages' results, by component, and loads; and where they are. */
  const messages = new Map<
    string,
    { readonly dst: (Temp | null)[]; readonly scope: Scope }
  >();
  const loads = new Map<
    string,
    { readonly node: Load; readonly scope: Scope }
  >();

  // What's in each cell, by its number, if that's known; and what was, in the
  // order it was changed, to go back to where an `if` or a loop began.
  const numbers = new Int32Array(p.next);
  const cells = p.cells.length;
  const nothing = (): (Value | undefined)[] => {
    const all: (Value | undefined)[] = [];
    for (let c = 0; c < cells; c++) all.push(undefined);
    return all;
  };
  const held = nothing();
  for (let c = 0; c < cells; c++) numbers[p.cells[c].id] = c;
  const trail: number[] = [];
  const old: (Value | undefined)[] = [];
  /** For whoever goes over cells: which it had already, and one more value of each. */
  const mark = new Int32Array(cells);
  let marks = 0;
  const other = nothing();

  /** The block that's written. */
  let out: Block = [];
  const begin = (): Scope => ({
    ops: count,
    facts: learnt.length,
    seen: sights,
    late: null,
    names: null,
  });
  let scope = begin();
  let line = 0;

  function end(s: Scope): void {
    while (sights > s.seen) seen[inSight[--sights]] = false;
    if (s.late !== null) for (const id of s.late) seen[id] = false;
    if (s.names !== null)
      for (const name of s.names) {
        messages.delete(name);
        loads.delete(name);
      }
    while (count > s.ops) {
      count--;
      last[hashes[count]] = before[count];
    }
    while (learnt.length > s.facts) instead[learnt.pop()!] = unlearnt.pop();
  }
  const see = (t: Temp): void => {
    seen[t.id] = true;
    if (sights === inSight.length) inSight.push(t.id);
    else inSight[sights] = t.id;
    sights++;
  };
  /** From where another message was that gives it, too. */
  const seeFrom = (t: Temp, from: Scope): void => {
    seen[t.id] = true;
    (from.late ??= []).push(t.id);
  };
  const named = (name: string): void => {
    (scope.names ??= []).push(name);
  };
  const sees = (v: Value): boolean => v.k === "const" || seen[v.id];

  const put = (cell: number, v: Value | undefined): void => {
    const was = held[cell];
    if (was === v) return;
    trail.push(cell);
    old.push(was);
    held[cell] = v;
  };
  const back = (to: number): void => {
    while (trail.length > to) held[trail.pop()!] = old.pop();
  };

  const value = (v: Value): Value => {
    let x = v;
    while (x.k === "temp") {
      const next = instead[x.id];
      if (next === undefined) return x;
      x = next;
    }
    return x;
  };
  const replace = (t: Temp, v: Value): void => {
    instead[t.id] = v;
    changed = true;
  };
  /** The same bits, though they may be got as another type. */
  const again = (t: Temp, there: Temp): void => {
    const v =
      there.type === t.type ? there : known.make("bits", [there], t.type);
    replace(t, v);
  };
  const def = (v: Value): OpNode | null => (v.k === "temp" ? ops[v.id] : null);

  /** An op's value: one that's there, or that of a node that's put here: `node`, if it's given. */
  function make(
    op: OpName,
    given: readonly Value[],
    type: IrType,
    node: OpNode | null,
  ): Value {
    const n = given.length;
    let a = value(given[0]);
    let b = n > 1 ? value(given[1]) : a;
    const c = n > 2 ? value(given[2]) : a;
    if (n > 1 && a.k === "const" && b.k !== "const" && COMMUTES.has(op)) {
      const first = a;
      a = b;
      b = first;
    }
    // (Mostly they're what they were.)
    const args =
      node !== null &&
      a === given[0] &&
      (n < 2 || b === given[1]) &&
      (n < 3 || c === given[2])
        ? node.args
        : n === 1
          ? [a]
          : n === 2
            ? [a, b]
            : [a, b, c];
    const better = simpler(op, args, type);
    if (better !== null) return value(better);
    let hash = hashOf(a);
    if (n > 1) hash += hashOf(b);
    if (n > 2) hash ^= Math.imul(hashOf(c), 31);
    hash = Math.imul(hash, HASH) >>> shift;
    for (let i = last[hash]; i >= 0; i = before[i]) {
      const there = made[i];
      if (
        there.op === op &&
        there.dst.type === type &&
        alike(op, args, there.args)
      )
        return value(there.dst);
    }
    let it = node;
    if (it === null) {
      const dst: Temp = { k: "temp", id: p.next++, type, uniform: false };
      if (dst.id === ops.length) grow();
      it = { k: "op", op, dst, args, line };
    } else it.args = args;
    const { dst } = it;
    ops[dst.id] = it;
    if (count === made.length) {
      made.push(it);
      hashes.push(hash);
      before.push(last[hash]);
    } else {
      made[count] = it;
      hashes[count] = hash;
      before[count] = last[hash];
    }
    last[hash] = count++;
    see(dst);
    out.push(it);
    return dst;
  }
  const known = {
    def,
    make: (op: OpName, args: Value[], type: IrType) =>
      make(op, args, type, null),
    exact,
  };
  const simpler = algebra(known);

  function fact(t: Temp, v: Value): void {
    learnt.push(t.id);
    unlearnt.push(instead[t.id]);
    instead[t.id] = v;
  }
  /** What's true here once `test` is known to be `is`. */
  function learn(test: Value, is: boolean): void {
    if (test.k !== "temp") return;
    fact(test, is ? TRUE : FALSE);
    const n = ops[test.id];
    if (n === null) return;
    const { op, args } = n;
    if (op === "bnot") learn(args[0], !is);
    if ((op === "band" && is) || (op === "bor" && !is))
      for (const a of args) learn(a, is);
    if (
      ((op === "ieq" && is) || (op === "ine" && !is)) &&
      args[0].k === "temp" &&
      args[1].k === "const"
    )
      fact(args[0], args[1]);
  }

  // Of the loop that's walked, and those it's in: how many breaks there were
  // so far, and what's in the cells at each of them alike.
  const leaves: number[] = [];
  const left: (Value | undefined)[][] = [];
  let depth = -1;
  function leave(): void {
    const all = left[depth];
    if (leaves[depth]++ === 0) for (let c = 0; c < cells; c++) all[c] = held[c];
    else
      for (let c = 0; c < cells; c++) {
        const v = all[c];
        if (v === undefined) continue;
        const x = held[c];
        if (x === undefined || !same(x, v)) all[c] = undefined;
      }
  }

  function side(block: Block, test: Value, is: boolean): Side {
    const out0 = out;
    const scope0 = scope;
    const line0 = line;
    const from = trail.length;
    out = [];
    scope = begin();
    learn(test, is);
    const comes = walk(block);
    const cells: number[] = [];
    const values: (Value | undefined)[] = [];
    if (comes) {
      marks++;
      for (let i = from; i < trail.length; i++) {
        const c = trail[i];
        if (mark[c] === marks) continue;
        mark[c] = marks;
        cells.push(c);
        values.push(held[c]);
      }
    }
    back(from);
    end(scope);
    const written = out;
    out = out0;
    scope = scope0;
    line = line0;
    return { block: written, comes, cells, values };
  }

  /** What's known of a cell that has `v` one way and `x` the other: what's the same on both, and to be seen from here. */
  const both = (
    v: Value | undefined,
    x: Value | undefined,
  ): Value | undefined =>
    v !== undefined && x !== undefined && same(x, v) && sees(v) ? v : undefined;

  /** What's in the cells after an `if`. */
  function together(yes: Side, no: Side): void {
    if (!yes.comes || !no.comes) {
      const { cells, values } = yes.comes ? yes : no;
      for (let i = 0; i < cells.length; i++) {
        const v = values[i];
        put(cells[i], both(v, v));
      }
      return;
    }
    // (What neither has changed is as it was.)
    marks += 2;
    for (let i = 0; i < no.cells.length; i++) {
      mark[no.cells[i]] = marks;
      other[no.cells[i]] = no.values[i];
    }
    for (let i = 0; i < yes.cells.length; i++) {
      const c = yes.cells[i];
      const x = mark[c] === marks ? other[c] : held[c];
      mark[c] = marks - 1;
      put(c, both(yes.values[i], x));
    }
    for (let i = 0; i < no.cells.length; i++) {
      const c = no.cells[i];
      if (mark[c] === marks) put(c, both(held[c], no.values[i]));
    }
  }

  function branch(n: If): boolean {
    const { test } = n;
    if (test.k === "const") {
      changed = true;
      return walk(test.bits !== 0 ? n.then : n.else);
    }
    const yes = side(n.then, test, true);
    const no = side(n.else, test, false);
    n.then = yes.block;
    n.else = no.block;
    if (n.then.length + n.else.length === 0) {
      changed = true;
      return true;
    }
    out.push(n);
    if (!yes.comes && !no.comes) return false;
    if (!yes.comes) learn(test, false);
    if (!no.comes) learn(test, true);
    together(yes, no);
    return true;
  }

  /** Nothing's known of the cells that are set in there. */
  function forget(block: Block): void {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      if (n.k === "set") put(numbers[n.cell.id], undefined);
      else if (n.k === "if") {
        forget(n.then);
        forget(n.else);
      } else if (n.k === "loop") forget(n.body);
    }
  }
  function loop(n: Loop): void {
    const out0 = out;
    const scope0 = scope;
    const line0 = line;
    const from = trail.length;
    if (++depth === left.length) {
      left.push(nothing());
      leaves.push(0);
    }
    leaves[depth] = 0;
    forget(n.body);
    out = [];
    scope = begin();
    walk(n.body);
    end(scope);
    n.body = out;
    back(from);
    out = out0;
    scope = scope0;
    line = line0;
    // (Without a break nobody comes further; but there has to be an end.)
    const all = left[depth];
    const some = leaves[depth--] > 0;
    for (let c = 0; c < cells; c++) {
      const v = some ? all[c] : undefined;
      put(c, v !== undefined && sees(v) ? v : undefined);
    }
    out.push(n);
  }

  /** Puts what's left of `block` to `out`; false if nobody comes to its end. */
  function walk(block: Block): boolean {
    for (let i = 0; i < block.length; i++) {
      const n = block[i];
      line = n.line;
      if (n.k === "op") {
        const v = make(n.op, n.args, n.dst.type, n);
        if (!same(v, n.dst)) replace(n.dst, v);
        continue;
      }
      mapArgs(n, value);
      let comes = true;
      switch (n.k) {
        case "input":
          see(n.dst);
          out.push(n);
          break;
        case "get": {
          const cell = numbers[n.cell.id];
          const v = held[cell];
          if (v !== undefined) {
            replace(n.dst, v);
            break;
          }
          put(cell, n.dst);
          see(n.dst);
          out.push(n);
          break;
        }
        case "set": {
          const cell = numbers[n.cell.id];
          const v = held[cell];
          if (v !== undefined && same(v, n.value)) {
            changed = true;
            break;
          }
          put(cell, n.value);
          out.push(n);
          break;
        }
        case "load":
          if (!loaded(n)) results(n, n.dst);
          break;
        case "peek":
          results(n, n.dst);
          break;
        case "sample":
        case "fetch":
        case "size":
          if (!sampled(n)) results(n, n.dst);
          break;
        case "if":
          comes = branch(n);
          break;
        case "loop":
          loop(n);
          break;
        case "break":
          leave();
          out.push(n);
          comes = false;
          break;
        case "continue":
          out.push(n);
          comes = false;
          break;
        case "finish":
          if (n.alive !== null && same(n.alive, TRUE)) {
            n.alive = null;
            changed = true;
          }
          out.push(n);
          break;
        default:
          out.push(n);
      }
      if (comes) continue;
      if (i + 1 < block.length) changed = true;
      return false;
    }
    return true;
  }
  /** Puts a message here. */
  function results(n: Node, dst: readonly (Temp | null)[]): void {
    for (const t of dst) if (t !== null) see(t);
    out.push(n);
  }

  /** Whether another message has got it already, or gets it from now on. */
  function sampled(n: Extract<Node, { k: "sample" | "fetch" | "size" }>) {
    const names = [
      n.k,
      at(n.texture),
      n.k === "sample" ? at(n.sampler) : "",
      ...argsOf(n).map(key),
    ];
    const name = names.join(" ");
    const there = messages.get(name);
    if (there === undefined) {
      messages.set(name, { dst: n.dst, scope });
      named(name);
      return false;
    }
    n.dst.forEach((t, i) => {
      if (t === null) return;
      const other = there.dst[i];
      if (other !== null) return again(t, other);
      there.dst[i] = t;
      // (It's there from where the first one is.)
      seeFrom(t, there.scope);
    });
    changed = true;
    return true;
  }
  function loaded(n: Load): boolean {
    const name = `${at(n.binding)} ${key(n.offset)}`;
    const there = loads.get(name);
    if (there === undefined) {
      loads.set(name, { node: n, scope });
      named(name);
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
      seeFrom(t, there.scope);
    });
    changed = true;
    return true;
  }

  walk(p.body);
  p.body = out;
  clear(p.next);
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
