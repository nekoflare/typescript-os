// Statements and expressions of an entry point, and of all it calls, to
// ir.ts's: index.ts says how things are done, and does what's between the
// pipeline's stages.
import { BREAK, CONTINUE, NEXT, RETURN } from "../../virgl/wgsl-check";
import type { Expr, Func, Statement, Variable } from "../../virgl/wgsl-check";
import { WgslError } from "../../virgl/wgsl-parse";
import type { Type } from "../../virgl/wgsl-types";
import { constant, FALSE, float, TRUE, u32 } from "../ir";
import type { Binding, Block, Cell, Program, Stack, Temp, Value } from "../ir";
import { call as builtin } from "./functions";
import { Maker } from "./maker";
import { elementOf, load, memberOf, partsOf, placeOf, save } from "./places";
import type { Place, Store } from "./places";

/** An array indexed as the shader runs that has at most so many values in all is in cells, one of which is chosen by select; a bigger one is a Stack. */
export const IN_CELLS = 16;
/** What's done for nothing rather than jumped over: with && and ||, and with select. */
const CHEAP = 12;
const EAGER = 40;

type Loop = {
  /** What's done between its turns. False if it's always left then. */
  readonly turn: () => boolean;
  /** Something in it returns. */
  left: boolean;
};
/** A function as it's put where it's called. */
type Frame = {
  readonly f: Func;
  /** Where its variables are, by their index. */
  readonly slots: Place[];
  /** It returns from several places: what, is in cells, and `returned` says that it has, where somebody has to know. */
  readonly early: boolean;
  readonly result: Cell[];
  readonly returned: Cell | null;
  /** Or from its end only. */
  value: Value[];
  /** Its loops, from the outermost one. */
  readonly loops: Loop[];
  /** Whether a return has been put there that needs `returned` looked at. */
  leaves: boolean;
  readonly stacks: Stack[];
};
/** Code to be done, and what after that: what follows an `if` may be put in its half that comes to its end. */
type Chain = {
  readonly list: readonly Statement[];
  readonly from: number;
  readonly then: Chain;
} | null;
/** What's after the code that's being done, which jumps have to leave out: `next`: for `continue`; `returned`: somebody looks at that flag. */
type Need = { readonly next: boolean; readonly returned: boolean };

const chainOf = (list: readonly Statement[], then: Chain = null): Chain => ({
  list,
  from: 0,
  then,
});

export class Lowering {
  readonly m: Maker;
  /** What's done before all else: private variables' values. */
  readonly first: Block = [];
  readonly bindings = new Map<Variable, Binding>();
  /** False once the pixel is discarded; null: nothing does that. */
  alive: Cell | null = null;
  private readonly globals = new Map<Variable, Place>();
  /** Of functions that are over: another's array may be there. */
  private readonly free: Stack[] = [];
  private frame!: Frame;
  private readonly ends = new Map<Statement, number>();

  constructor(
    readonly program: Program,
    private readonly entry: Func,
  ) {
    this.m = new Maker(program, program.body);
  }

  // -------------------------------------------------------------- places

  private binding(v: Variable): Binding {
    let b = this.bindings.get(v);
    if (b === undefined) {
      const { kind, group, binding, name, type } = v;
      const texture = kind === "texture";
      const { scalar } = type;
      b = {
        kind: kind as Binding["kind"],
        group,
        binding,
        name,
        scalar: texture && scalar !== "f32" ? (scalar as "i32" | "u32") : "f32",
        multisampled: texture && type.target === "2D_MSAA",
        size: kind === "uniform" ? type.size : 0,
      };
      this.bindings.set(v, b);
    }
    return b;
  }

  private global(v: Variable): Place {
    let p = this.globals.get(v);
    if (p !== undefined) return p;
    if (v.kind === "uniform" || v.kind === "storage")
      p = placeOf(v.type, { k: "buffer", binding: this.binding(v) });
    else {
      p = this.room(v, null);
      const { m } = this;
      const { block, line } = m;
      m.block = this.first;
      const parts = partsOf(v.type);
      const values =
        v.init === null
          ? parts.map(({ type }) => constant(type, 0))
          : this.values(v.init);
      save(m, p, values);
      m.block = block;
      m.line = line;
    }
    this.globals.set(v, p);
    return p;
  }

  /** Somewhere for a variable that's written. */
  private room(v: Variable, frame: Frame | null): Place {
    const parts = partsOf(v.type);
    if (v.indexed && parts.length > IN_CELLS)
      return placeOf(v.type, this.stack(parts.length, v.name, frame));
    const cells = parts.map(({ type }) => this.m.cell(type, v.name));
    return placeOf(v.type, { k: "cells", cells });
  }
  private stack(size: number, name: string, frame: Frame | null): Store {
    const i = this.free.findIndex((s) => s.size === size);
    const stack =
      i >= 0 && frame !== null
        ? this.free.splice(i, 1)[0]
        : this.m.stack(size, name);
    frame?.stacks.push(stack);
    return { k: "stack", stack };
  }

  private place(e: Expr): Place {
    const { m } = this;
    switch (e.k) {
      case "variable": {
        const { kind, index } = e.of;
        if (kind === "let" || kind === "param" || kind === "var")
          return this.frame.slots[index];
        if (kind === "texture" || kind === "sampler") break;
        return this.global(e.of);
      }
      case "follow":
        return this.pointer(e.a);
      case "member":
        return memberOf(this.place(e.a), e.index);
      case "swizzle":
        if (e.comps.length > 1) break;
        return elementOf(m, this.place(e.a), u32(e.comps[0]));
      case "index": {
        let p = this.place(e.a);
        const [index] = this.values(e.index);
        m.line = e.line;
        if (index.k !== "const" && p.store.k === "values") {
          const values = load(m, p);
          if (values.length > IN_CELLS) {
            p = placeOf(p.type, this.stack(values.length, "all", this.frame));
            save(m, p, values);
          }
        }
        return elementOf(m, p, index);
      }
    }
    return placeOf(e.type, { k: "values", values: this.values(e) });
  }

  private pointer(e: Expr): Place {
    if (e.k === "address") return this.place(e.a);
    if (e.k === "variable") return this.frame.slots[e.of.index];
    throw new WgslError(e.line, "a pointer that isn't taken there");
  }

  // -------------------------------------------------------------- expressions

  private one(e: Expr): Value {
    return this.values(e)[0];
  }

  /** A value for each of its components. What's made has its line. */
  private values(e: Expr): Value[] {
    const { m } = this;
    const { line } = m;
    m.line = e.line;
    const values = this.valuesOf(e);
    m.line = line;
    return values;
  }

  private valuesOf(e: Expr): Value[] {
    const { m } = this;
    const { type } = e;
    switch (e.k) {
      case "constant":
        return partsOf(type).map((p, i) => constant(p.type, e.values[i]));
      case "swizzle":
        // (Only what's asked for is got.)
        if (e.a.k === "builtin" && e.a.name.startsWith("texture"))
          return this.texture(e.a, e.comps);
        return load(m, this.place(e.a), e.comps);
      case "variable":
      case "follow":
      case "member":
      case "index":
        return load(m, this.place(e));
      case "unary":
        return this.values(e.a).map((v) => m.unary(e.op, v));
      case "binary": {
        const a = this.values(e.a);
        return this.binary(e.op, e.a.type, e.b.type, a, this.values(e.b));
      }
      case "logical":
        return [this.logical(e)];
      case "convert": {
        const [to] = partsOf(type);
        return this.values(e.a).map((v) => m.convert(v, to.type));
      }
      case "bitcast": {
        const [to] = partsOf(type);
        return this.values(e.a).map((v) => m.bits(v, to.type));
      }
      case "make": {
        const all = e.args.flatMap((a) => this.values(a));
        if (type.kind !== "vector" || all.length > 1) return all;
        return new Array<Value>(type.n).fill(all[0]);
      }
      case "call":
        return this.call(e);
      case "builtin":
        if (e.name.startsWith("texture")) return this.texture(e, null);
        if (e.name === "select") return this.select(e);
        return builtin(
          m,
          e.name,
          e.args.map((a) => this.values(a)),
          e.line,
        );
    }
    throw new WgslError(e.line, "a pointer that isn't taken there");
  }

  private binary(
    op: string,
    x: Type,
    y: Type,
    a: readonly Value[],
    b: readonly Value[],
  ): Value[] {
    const { m } = this;
    if (op === "*" && (x.kind === "matrix" || y.kind === "matrix")) {
      if (x.kind === "scalar") return b.map((v) => m.do("fmul", a[0], v));
      if (y.kind === "scalar") return a.map((v) => m.do("fmul", v, b[0]));
      // Rows of the one by columns of the other; a vector is one of either.
      const rows = x.kind === "matrix" ? x.n : 1;
      const across = a.length / rows;
      const out: Value[] = [];
      for (let c = 0; c < b.length; c += across)
        for (let r = 0; r < rows; r++)
          out.push(
            m.dot(
              a.filter((_, i) => i % rows === r),
              b.slice(c, c + across),
            ),
          );
      return out;
    }
    const one = a.length > b.length ? a : b;
    return one.map((_, i) => m.binary(op, a[i] ?? a[0], b[i] ?? b[0]));
  }

  /** What's costly on the right side is only done where it's needed. */
  private logical(e: Expr & { k: "logical" }): Value {
    const { m } = this;
    const a = this.one(e.a);
    if (a.k === "const") return (a.bits !== 0) === e.and ? this.one(e.b) : a;
    if (e.b.cost <= CHEAP && !e.b.effects)
      return m.do(e.and ? "band" : "bor", a, this.one(e.b));
    const cell = m.cell("bool", e.and ? "and" : "or");
    m.set(cell, a);
    const other = () => m.set(cell, this.one(e.b));
    if (e.and) m.if(a, other);
    else m.if(a, () => {}, other);
    return m.get(cell);
  }

  private select(e: Expr & { k: "builtin" }): Value[] {
    const { m } = this;
    const [no, yes, test] = e.args;
    const lazy =
      test.type.n === 1 && !e.effects && (no.cost > EAGER || yes.cost > EAGER);
    if (!lazy) {
      const all = e.args.map((a) => this.values(a));
      return builtin(m, "select", all, e.line);
    }
    const is = this.one(test);
    if (is.k === "const") return this.values(is.bits !== 0 ? yes : no);
    const cells = partsOf(e.type).map(({ type }) => m.cell(type, "select"));
    const set = (from: Expr) => () =>
      this.values(from).forEach((v, i) => m.set(cells[i], v));
    m.if(is, set(yes), set(no));
    return cells.map((c) => m.get(c));
  }

  /** `comps`: those of the result that are wanted. */
  private texture(
    e: Expr & { k: "builtin" },
    comps: readonly number[] | null,
  ): Value[] {
    const { m } = this;
    const { name, line, args } = e;
    const texture = this.binding((args[0] as Expr & { k: "variable" }).of);
    const wanted = comps ?? partsOf(e.type).map((_, i) => i);
    /** The values that are wanted, of so many. */
    const results = (n: number, type: Temp["type"]): (Temp | null)[] =>
      Array.from({ length: n }, (_, i) =>
        wanted.includes(i) ? m.temp(type) : null,
      );
    let dst: (Temp | null)[];
    switch (name) {
      case "textureDimensions":
        if (args.length > 1) this.values(args[1]);
        dst = results(2, "u32");
        m.push({ k: "size", dst, texture, line });
        break;
      case "textureNumLevels":
        return [u32(1)];
      case "textureLoad": {
        const [x, y] = this.values(args[1]).map((v) => m.bits(v, "i32"));
        const level = m.bits(this.one(args[2]), "i32");
        dst = results(4, texture.scalar);
        m.push({ k: "fetch", dst, texture, x, y, level, line });
        break;
      }
      case "textureSample":
      case "textureSampleLevel": {
        const sampler = this.binding((args[1] as Expr & { k: "variable" }).of);
        const [u, v] = this.values(args[2]);
        const level = args.length > 3 ? this.one(args[3]) : float(0);
        dst = results(4, "f32");
        m.push({ k: "sample", dst, texture, sampler, u, v, level, line });
        break;
      }
      default:
        throw new WgslError(line, `${name} isn't supported`);
    }
    return wanted.map((i) => dst[i]!);
  }

  // -------------------------------------------------------------- functions

  private call(e: Expr & { k: "call" }): Value[] {
    return this.inline(
      e.f,
      e.f.params.map((p, i) =>
        p.type.kind === "pointer"
          ? this.pointer(e.args[i])
          : placeOf(p.type, { k: "values", values: this.values(e.args[i]) }),
      ),
    );
  }

  /** Puts a function's code here: what it returns. */
  inline(f: Func, slots: Place[]): Value[] {
    const { m } = this;
    const caller = this.frame;
    // (A discard is a return, too, in the entry point.)
    const early =
      f.early || (f === this.entry && f.body.some((s) => this.discards(s)));
    const frame: Frame = {
      f,
      slots,
      early,
      result:
        early && f.result !== null
          ? partsOf(f.result).map(({ type }) => m.cell(type, f.name))
          : [],
      returned: early ? m.cell("bool", "returned") : null,
      value: [],
      loops: [],
      leaves: false,
      stacks: [],
    };
    this.frame = frame;
    // (It's taken out again if nobody looks at it: tidy().)
    if (frame.returned !== null) m.set(frame.returned, FALSE);
    f.params.forEach((p, i) => {
      if (!p.indexed || partsOf(p.type).length <= IN_CELLS) return;
      const values = load(m, slots[i]);
      save(m, (slots[i] = this.room(p, frame)), values);
    });
    this.run(chainOf(f.body), { next: false, returned: false });
    this.frame = caller;
    this.free.push(...frame.stacks);
    return early ? frame.result.map((c) => m.get(c)) : frame.value;
  }

  // -------------------------------------------------------------- statements

  private discards(s: Statement): boolean {
    switch (s.k) {
      case "discard":
        return true;
      case "block":
      case "loop":
        return s.body.some((b) => this.discards(b));
      case "if":
        return [...s.then, ...s.else].some((b) => this.discards(b));
    }
    return false;
  }

  /** How a statement may end (NEXT and so on). It isn't as the checker has it, as what's after a discard in the entry point is never done. */
  private exits(s: Statement): number {
    let e = this.ends.get(s);
    if (e !== undefined) return e;
    e = s.exits;
    if (s.k === "discard" && this.frame.f === this.entry) e = RETURN;
    else if (s.k === "block") e = this.exitsOf(s.body);
    else if (s.k === "if") e = this.exitsOf(s.then) | this.exitsOf(s.else);
    else if (s.k === "loop") {
      const inside = this.exitsOf(s.body);
      e = inside & RETURN;
      if (s.test !== null || s.until !== null || (inside & BREAK) !== 0)
        e |= NEXT;
    }
    this.ends.set(s, e);
    return e;
  }
  private exitsOf(list: readonly Statement[]): number {
    let exits = NEXT;
    for (const s of list) {
      exits = (exits & ~NEXT) | this.exits(s);
      if ((exits & NEXT) === 0) break;
    }
    return exits;
  }

  /** Does the code of a chain. False: no lane ever comes to its end, so nothing is to be put after it. */
  private run(chain: Chain, need: Need): boolean {
    const { m } = this;
    while (chain !== null) {
      const { list, from }: { list: readonly Statement[]; from: number } =
        chain;
      if (from >= list.length) {
        chain = chain.then;
        continue;
      }
      const s = list[from];
      m.line = s.line;
      // What's left after it.
      let rest: Chain = { list, from: from + 1, then: chain.then };
      while (rest !== null && rest.from >= rest.list.length) rest = rest.then;

      switch (s.k) {
        case "block":
          chain = chainOf(s.body, rest);
          continue;
        case "if": {
          const test = this.one(s.test);
          if (test.k === "const") {
            chain = chainOf(test.bits !== 0 ? s.then : s.else, rest);
            continue;
          }
          const [then, other] = this.halves(s);
          if (rest !== null && (then || other))
            return this.either(
              test,
              chainOf(s.then, then ? null : rest),
              chainOf(s.else, other ? null : rest),
              need,
            );
          const end = this.guarded(s, rest, need, (n) =>
            this.either(test, chainOf(s.then), chainOf(s.else), n),
          );
          if (end !== null) return end;
          break;
        }
        case "loop": {
          const end = this.guarded(s, rest, need, (n) => this.loop(s, n));
          if (end !== null) return end;
          break;
        }
        case "break":
          m.push({ k: "break", line: s.line });
          return false;
        case "continue": {
          if (!need.next) return true;
          const { loops } = this.frame;
          if (loops[loops.length - 1].turn())
            m.push({ k: "continue", line: s.line });
          return false;
        }
        case "discard":
          if (this.alive === null) {
            this.alive = m.cell("bool", "alive");
            this.first.push({
              k: "set",
              cell: this.alive,
              value: TRUE,
              line: s.line,
            });
          }
          m.set(this.alive, FALSE);
          // (Elsewhere it goes on, as WGSL has it: nobody sees what comes of it.)
          if (this.frame.f !== this.entry) break;
          return this.leave(need);
        case "return": {
          const { frame } = this;
          const value = s.value === null ? [] : this.values(s.value);
          m.line = s.line;
          if (frame.early) value.forEach((v, i) => m.set(frame.result[i], v));
          else frame.value = value;
          return this.leave(need);
        }
        default:
          this.simple(s);
      }
      chain = rest;
    }
    return true;
  }

  /** The end of a return: as of run(). */
  private leave(need: Need): boolean {
    const { m, frame } = this;
    const { loops, returned } = frame;
    if (need.returned && returned !== null) m.set(returned, TRUE);
    if (loops.length === 0) {
      frame.leaves = true;
      return true;
    }
    loops[loops.length - 1].left = true;
    m.push({ k: "break", line: m.line });
    return false;
  }

  private either(test: Value, then: Chain, other: Chain, need: Need): boolean {
    const { m } = this;
    let [first, second] = [true, true];
    m.if(
      test,
      () => (first = this.run(then, need)),
      () => (second = this.run(other, need)),
    );
    const { block } = m;
    const made = block[block.length - 1];
    if (made.k === "if" && made.then.length + made.else.length === 0)
      block.pop();
    return first || second;
  }

  /** How a statement may be left that isn't by a loop's end (a break): what comes after it has to be jumped over. */
  private soft(exits: number): number {
    return exits & (this.frame.loops.length > 0 ? CONTINUE : RETURN);
  }

  /** Which halves of an `if` never come to their ends, so that what follows it can be put in the other: not where that's only by breaks, which are jump enough. */
  private halves(s: Statement & { k: "if" }): boolean[] {
    const all = [this.exitsOf(s.then), this.exitsOf(s.else)];
    const never = all.map((e) => (e & NEXT) === 0);
    return all.some((e, i) => never[i] && this.soft(e) !== 0)
      ? never
      : [false, false];
  }

  /** Does a statement; and if some returns in it leave out the rest, that, too, where it isn't left out: then it says whether the end of that is come to. Null: the rest is still to be done. */
  private guarded(
    s: Statement,
    rest: Chain,
    need: Need,
    what: (need: Need) => boolean,
  ): boolean | null {
    const { m, frame } = this;
    const soft = rest === null ? 0 : this.soft(this.exits(s));
    if (soft !== RETURN) {
      const next = need.next || soft === CONTINUE;
      return what({ ...need, next }) ? null : false;
    }
    const { leaves } = frame;
    frame.leaves = false;
    if (!what({ ...need, returned: true })) return false;
    const jumps = frame.leaves;
    frame.leaves ||= leaves;
    // (What would have returned may have turned out not to be there.)
    if (!jumps) return null;
    m.line = s.line;
    m.if(m.do("bnot", m.get(frame.returned!)), () => void this.run(rest, need));
    return true;
  }

  private loop(s: Statement & { k: "loop" }, need: Need): boolean {
    const { m, frame } = this;
    const { loops } = frame;
    if (s.init !== null) this.simple(s.init);
    if (s.test?.k === "constant" && s.test.values[0] === 0) return true;
    // Whether what comes after has to know which way it was left.
    const both = (this.exits(s) & NEXT) !== 0;
    const inner = { next: false, returned: both || need.returned };
    const loop: Loop = {
      left: false,
      turn: () =>
        this.run(chainOf(s.next), inner) &&
        (s.until === null || this.until(s.until, true)),
    };
    m.loop(() => {
      loops.push(loop);
      if (
        (s.test === null || this.until(s.test, false)) &&
        this.run(chainOf(s.body), inner)
      )
        loop.turn();
      loops.pop();
    });
    if (!loop.left) return true;
    // It was left by a return: so's the loop it's in, then.
    m.line = s.line;
    if (loops.length === 0) {
      frame.leaves = true;
      return true;
    }
    loops[loops.length - 1].left = true;
    const leave = (): void => m.push({ k: "break", line: s.line });
    if (both) m.if(m.get(frame.returned!), leave);
    else leave();
    return both;
  }

  /** Leaves the loop if that's so (or if it isn't); false if that's always. */
  private until(test: Expr, so: boolean): boolean {
    const { m } = this;
    m.line = test.line;
    let v = this.one(test);
    if (!so) v = m.do("bnot", v);
    const leave = (): void => m.push({ k: "break", line: test.line });
    if (v.k !== "const") m.if(v, leave);
    else if (v.bits !== 0) {
      leave();
      return false;
    }
    return true;
  }

  /** One that has no others in it, and after which comes the next. */
  private simple(s: Statement): void {
    const { m } = this;
    m.line = s.line;
    switch (s.k) {
      case "declare":
        return this.declare(s.v);
      case "assign": {
        const p = this.place(s.to);
        if (s.op === "") return save(m, p, this.values(s.value));
        const old = load(m, p);
        const by = this.values(s.value);
        m.line = s.line;
        const { type } = s.value;
        return save(m, p, this.binary(s.op, s.to.type, type, old, by));
      }
      case "evaluate":
        if (s.value.effects || s.value.k === "call") this.values(s.value);
        return;
    }
    throw new WgslError(s.line, "a statement that isn't taken there");
  }

  private declare(v: Variable): void {
    const { m, frame } = this;
    const { slots } = frame;
    if (v.type.kind === "pointer") {
      slots[v.index] = this.pointer(v.init!);
      return;
    }
    const big = v.indexed && partsOf(v.type).length > IN_CELLS;
    if (big && v.stack) {
      slots[v.index] = this.room(v, frame);
      return;
    }
    const values = this.values(v.init!);
    if (v.written || big)
      save(m, (slots[v.index] = this.room(v, frame)), values);
    else slots[v.index] = placeOf(v.type, { k: "values", values });
  }
}
