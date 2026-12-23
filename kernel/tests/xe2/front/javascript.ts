// WGSL as JavaScript, for language.test.mjs: a function is a function here, a
// loop a loop, a return a return and a pointer two functions, so nothing is
// done as front/ does it. From the checked tree, as front/ is; floats are
// rounded to 32 bits after every operation. It keeps to WGSL's order where an
// expression changes what another one reads, which judge/, that the desktop's
// shaders are compared with, needn't.
import type {
  Checked,
  Expr,
  Func,
  Statement,
  Variable,
  Wire,
} from "../../../src/gfx/virgl/wgsl-check";
import {
  binary,
  convert,
  fromBits,
  math,
  toBits,
  unary,
} from "../../../src/gfx/virgl/wgsl-types";
import type { Scalar, Type } from "../../../src/gfx/virgl/wgsl-types";
import type { Input, IrType, Output } from "../../../src/gfx/xe2/ir";
import { key, sampled, texel, word } from "../world";
import type { Given, Result, World } from "../world";

/** A scalar (a bool is 0 or 1), or a vector's, a matrix's columns, an array's or a structure's. */
type Data = number | Data[];

const DISCARD = new Error("discard");
const f = Math.fround;

const copy = (x: Data): Data => (typeof x === "number" ? x : x.map(copy));
const by = (a: Data, b: Data, what: (x: number, y: number) => number): Data => {
  if (typeof a === "number" && typeof b === "number") return what(a, b);
  const n = typeof a === "number" ? (b as Data[]).length : a.length;
  return Array.from({ length: n }, (_, i) =>
    by(
      typeof a === "number" ? a : a[i],
      typeof b === "number" ? b : b[i],
      what,
    ),
  );
};
const each = (a: Data, what: (x: number) => number): Data =>
  typeof a === "number" ? what(a) : a.map((x) => each(x, what));

const dot = (a: number[], b: number[]): number =>
  a.map((x, i) => f(x * b[i])).reduce((x, y) => f(x + y));
const length = (a: Data): number =>
  typeof a === "number"
    ? Math.abs(a)
    : f(Math.sqrt(dot(a as number[], a as number[])));
const clamp = (x: number, low: number, high: number): number =>
  Math.min(Math.max(x, low), high);

/** Of numbers, component by component. */
const NUMBERS: Record<string, (...x: number[]) => number> = {
  min: (a, b) => Math.min(a, b),
  max: (a, b) => Math.max(a, b),
  clamp,
  pow: (a, b) => a ** b,
  atan2: (a, b) => Math.atan2(a, b),
  step: (edge, x) => (edge <= x ? 1 : 0),
  fma: (a, b, c) => a * b + c,
  mix: (a, b, t) => f(a * f(1 - t)) + f(b * t),
  smoothstep: (low, high, x) => {
    const t = clamp(f(f(x - low) / f(high - low)), 0, 1);
    return f(t * t) * f(3 - f(2 * t));
  },
};

/** What the code calls: `$`. */
class Library {
  constructor(
    private readonly world: World,
    private readonly types: readonly Type[],
    private readonly exact: boolean,
  ) {}
  readonly copy = copy;
  discard(): never {
    throw DISCARD;
  }
  binary(op: string, s: Scalar, a: Data, b: Data): Data {
    return by(a, b, (x, y) => binary(op, s, x, y));
  }
  unary(op: string, s: Scalar, a: Data): Data {
    return each(a, (x) => unary(op, s, x));
  }
  convert(from: Scalar, to: Scalar, a: Data): Data {
    return each(a, (x) => convert(from, to, x));
  }
  bitcast(from: Scalar, to: Scalar, a: Data): Data {
    return each(a, (x) => fromBits(to, toBits(from, x)));
  }
  /** Of a matrix and a vector, either way round, or two matrices. */
  product(a: Data[], b: Data[]): Data {
    const columns = (m: Data): number[][] => m as number[][];
    if (typeof a[0] === "number")
      return columns(b).map((c) => dot(a as number[], c));
    const times = (v: number[]): number[] =>
      columns(a)[0].map((_, r) =>
        dot(
          columns(a).map((c) => c[r]),
          v,
        ),
      );
    return typeof b[0] === "number"
      ? times(b as number[])
      : columns(b).map(times);
  }
  /** An index, which has to be one there is. */
  at(i: number, count: number): number {
    if (i < 0 || i >= count) throw new Error(`[${i}] of ${count}`);
    return i;
  }
  load(where: string, type: number, offset: number): Data {
    const buffer = this.world.buffers.get(where);
    if (buffer === undefined) throw new Error(`nothing's bound at ${where}`);
    const get = (t: Type, at: number): Data => {
      if (t.kind === "scalar") return fromBits(t.scalar, word(buffer, at));
      if (t.kind === "struct")
        return t.members.map((m) => get(m.type, at + m.offset));
      const [n, stride] =
        t.kind === "vector"
          ? [t.n, 4]
          : [t.kind === "matrix" ? t.columns : t.count, t.stride];
      return Array.from({ length: n }, (_, i) =>
        t.kind === "vector"
          ? fromBits(t.scalar, word(buffer, at + 4 * i))
          : get(t.of!, at + stride * i),
      );
    };
    return get(this.types[type], offset);
  }
  texture(name: string, where: string, sampler: string, args: Data[]): Data {
    const p = this.world.textures.get(where);
    if (p === undefined) throw new Error(`nothing's bound at ${where}`);
    if (name === "textureDimensions") return [p.width, p.height];
    const [x, y] = args[0] as number[];
    if (name === "textureLoad") {
      const level = args[1] as number;
      if (p.samples === 1 && level !== 0) return [0, 0, 0, 0];
      return texel(p, x, y, level).map((b) => fromBits(p.scalar, b));
    }
    const s = this.world.samplers.get(sampler);
    if (s === undefined) throw new Error(`nothing's bound at ${sampler}`);
    return sampled(p, s.linear, x, y, this.exact).map((b) =>
      fromBits("f32", b),
    );
  }
  call(name: string, s: Scalar, args: Data[]): Data {
    const [a, b, c] = args;
    const v = args as number[][];
    const round = s === "f32" ? f : (x: number): number => convert(s, s, x);
    switch (name) {
      case "dot":
        if (s === "f32") return dot(v[0], v[1]);
        return v[0]
          .map((x, i) => binary("*", s, x, v[1][i]))
          .reduce((x, y) => binary("+", s, x, y));
      case "length":
        return length(a);
      case "distance":
        return length(by(a, b, (x, y) => f(x - y)));
      case "normalize": {
        const l = length(a);
        return each(a, (x) => f(x / l));
      }
      case "cross":
        return [0, 1, 2].map((i) => {
          const [j, k] = [(i + 1) % 3, (i + 2) % 3];
          return f(f(v[0][j] * v[1][k]) - f(v[0][k] * v[1][j]));
        });
      case "reflect": {
        const d = f(2 * dot(v[1], v[0]));
        return by(a, b, (x, n) => f(x - f(d * n)));
      }
      case "faceForward":
        return dot(v[1], v[2]) < 0 ? a : each(a, (x) => -x);
      case "select":
        if (typeof c === "number") return c !== 0 ? b : a;
        return c.map((t, i) => (t !== 0 ? v[1][i] : v[0][i]));
      case "all":
        return v[0].every((x) => x !== 0) ? 1 : 0;
      case "any":
        return v[0].some((x) => x !== 0) ? 1 : 0;
      case "countOneBits":
        return each(a, (x) => (x >>> 0).toString(2).replaceAll("0", "").length);
      case "reverseBits":
        return each(a, (x) => {
          const bits = (x >>> 0).toString(2).padStart(32, "0");
          return fromBits(s, parseInt([...bits].reverse().join(""), 2));
        });
      case "extractBits": {
        const from = Math.min(b as number, 32);
        const n = Math.min(c as number, 32 - from);
        return each(a, (x) => {
          if (n === 0) return 0;
          const bits = Math.floor((x >>> 0) / 2 ** from) % 2 ** n;
          return s === "i32" && bits >= 2 ** (n - 1) ? bits - 2 ** n : bits;
        });
      }
      case "unpack4x8unorm":
      case "unpack4x8snorm":
        return [0, 1, 2, 3].map((i) => {
          const byte = ((a as number) >>> (8 * i)) & 255;
          if (name === "unpack4x8unorm") return f(byte / 255);
          return f(Math.max(((byte << 24) >> 24) / 127, -1));
        });
      case "pack4x8unorm":
        return v[0]
          .map((x, i) => Math.floor(0.5 + 255 * clamp(x, 0, 1)) * 256 ** i)
          .reduce((x, y) => x + y);
    }
    const own = NUMBERS[name];
    if (own !== undefined)
      return componentwise(args, (...x) => round(own(...x)));
    return each(a, (x) => {
      const y = math(name, x);
      if (y === null) throw new Error(`there's no ${name} here`);
      return round(y);
    });
  }
}
/** A scalar among vectors goes with each of their components. */
function componentwise(args: Data[], what: (...x: number[]) => number): Data {
  const n = Math.max(
    ...args.map((a) => (typeof a === "number" ? 0 : a.length)),
  );
  if (n === 0) return what(...(args as number[]));
  return Array.from({ length: n }, (_, i) =>
    what(...args.map((a) => (typeof a === "number" ? a : (a[i] as number)))),
  );
}

// ---------------------------------------------------------------- the code

class Writer {
  readonly functions: string[] = [];
  readonly globals: string[] = [];
  readonly types: Type[] = [];
  private readonly written = new Set<Func>();
  private readonly declared = new Set<Variable>();
  private labels = 0;
  private readonly loops: number[] = [];

  function(g: Func): string {
    const name = `f_${g.name}`;
    if (this.written.has(g)) return name;
    this.written.add(g);
    const params = g.params.map((p) => this.name(p)).join(", ");
    this.functions.push(`function ${name}(${params}) {\n${this.list(g.body)}}`);
    return name;
  }
  private name(v: Variable): string {
    if (v.kind !== "private") return `${v.name}_${v.index}`;
    const name = `g_${v.name}`;
    if (!this.declared.has(v)) {
      this.declared.add(v);
      const value =
        v.init === null ? this.zero(v.type) : this.expression(v.init);
      this.globals.push(`let ${name} = ${value};`);
    }
    return name;
  }
  private zero(t: Type): string {
    if (t.kind === "scalar") return "0";
    if (t.kind === "vector") return `[${new Array(t.n).fill(0).join()}]`;
    if (t.kind === "struct")
      return `[${t.members.map((m) => this.zero(m.type)).join()}]`;
    const n = t.kind === "matrix" ? t.columns : t.count;
    return `[${new Array(n).fill(this.zero(t.of!)).join()}]`;
  }

  // -------------------------------------------------------------- statements

  private list(list: readonly Statement[]): string {
    return list.map((s) => `${this.statement(s)}\n`).join("");
  }
  private statement(s: Statement): string {
    switch (s.k) {
      case "declare":
        return `var ${this.name(s.v)} = ${this.expression(s.v.init!)};`;
      case "assign": {
        // (Where it goes is settled first, and what's there got before the rest.)
        const to = this.pointerTo(s.to);
        const by = this.expression(s.value);
        const value =
          s.op === "" ? by : this.operator(s.op, s.to, s.value, "p.get()", by);
        return `{ const p = ${to}; p.set(${value}); }`;
      }
      case "evaluate":
        return `${this.expression(s.value)};`;
      case "if":
        return `if (${this.expression(s.test)}) {\n${this.list(s.then)}} else {\n${this.list(s.else)}}`;
      case "loop": {
        const n = this.labels++;
        const init = s.init === null ? "" : this.statement(s.init);
        const test =
          s.test === null
            ? ""
            : `if (!${this.expression(s.test)}) break L${n};`;
        this.loops.push(n);
        const body = this.list(s.body);
        this.loops.pop();
        const until =
          s.until === null
            ? ""
            : `if (${this.expression(s.until)}) break L${n};`;
        return `${init}\nL${n}: for (;;) { $steps(); ${test}\nC${n}: {\n${body}}\n${this.list(s.next)}${until} }`;
      }
      case "block":
        return `{\n${this.list(s.body)}}`;
      case "return":
        return `return ${s.value === null ? "" : this.expression(s.value)};`;
      case "break":
        return `break L${this.loops[this.loops.length - 1]};`;
      case "continue":
        return `break C${this.loops[this.loops.length - 1]};`;
      case "discard":
        return "$.discard();";
    }
  }

  // -------------------------------------------------------------- expressions

  /** Where in which buffer something is; null if it's in none. */
  private inBuffer(e: Expr): { of: Variable; offset: string } | null {
    switch (e.k) {
      case "variable":
        if (e.of.kind !== "uniform" && e.of.kind !== "storage") return null;
        return { of: e.of, offset: "0" };
      case "member": {
        const p = this.inBuffer(e.a);
        if (p === null) return null;
        const { offset } = e.a.type.members[e.index];
        return { ...p, offset: `${p.offset} + ${offset}` };
      }
      case "index": {
        const p = this.inBuffer(e.a);
        if (p === null) return null;
        const stride = e.a.type.kind === "vector" ? 4 : e.a.type.stride;
        const i = this.expression(e.index);
        return { ...p, offset: `${p.offset} + ${i} * ${stride}` };
      }
    }
    return null;
  }
  /** Something that's in a variable, or in a value. `fixed`: gets what indices are, which are names then. */
  private path(e: Expr, fixed: string[] | null = null): string {
    switch (e.k) {
      case "variable":
        return this.name(e.of);
      case "follow":
        return `${this.pointer(e.a)}.get()`;
      case "member":
        return `${this.part(e.a, fixed)}[${e.index}]`;
      case "swizzle":
        return `${this.part(e.a, fixed)}[${e.comps[0]}]`;
      case "index": {
        const { type } = e.a;
        const count =
          type.kind === "vector"
            ? type.n
            : type.kind === "matrix"
              ? type.columns
              : type.count;
        const a = this.part(e.a, fixed);
        const at = `$.at(${this.expression(e.index)}, ${count})`;
        if (fixed === null) return `${a}[${at}]`;
        return `${a}[at${fixed.push(at) - 1}]`;
      }
    }
    throw new Error(`line ${e.line}: a ${e.k} that's no place`);
  }
  private part(e: Expr, fixed: string[] | null): string {
    const place =
      e.k === "variable" ||
      e.k === "follow" ||
      e.k === "member" ||
      e.k === "index";
    if (place && this.inBuffer(e) === null) return this.path(e, fixed);
    return this.expression(e);
  }
  private pointer(e: Expr): string {
    if (e.k === "variable") return this.name(e.of);
    if (e.k !== "address") throw new Error(`line ${e.line}: a pointer`);
    return this.pointerTo(e.a);
  }
  private pointerTo(e: Expr): string {
    if (e.k === "follow") return this.pointer(e.a);
    const fixed: string[] = [];
    const p = this.path(e, fixed);
    const names = fixed.map((_, i) => `at${i}`).join();
    return `((${names}) => ({ get: () => ${p}, set: (x) => { ${p} = x; } }))(${fixed.join()})`;
  }
  private operator(op: string, a: Expr, b: Expr, x: string, y: string): string {
    const [s, t] = [a.type, b.type];
    const scaled = s.kind === "scalar" || t.kind === "scalar";
    if ((s.kind === "matrix" || t.kind === "matrix") && op === "*" && !scaled)
      return `$.product(${x}, ${y})`;
    return `$.binary("${op}", "${s.scalar}", ${x}, ${y})`;
  }
  private constant(t: Type, values: number[]): string {
    if (t.kind === "scalar") {
      const x = values.shift()!;
      return Object.is(x, -0) ? "-0" : `(${x})`;
    }
    const parts =
      t.kind === "struct"
        ? t.members.map((m) => m.type)
        : new Array<Type | null>(
            t.kind === "vector"
              ? t.n
              : t.kind === "matrix"
                ? t.columns
                : t.count,
          ).fill(t.of);
    return `[${parts.map((p) => (p === null ? `(${values.shift()})` : this.constant(p, values))).join()}]`;
  }

  expression(e: Expr): string {
    const { type } = e;
    switch (e.k) {
      case "constant":
        return this.constant(type, e.values.slice());
      case "variable":
      case "follow":
      case "member":
      case "index": {
        const p = this.inBuffer(e);
        if (p !== null) {
          const n = this.types.push(type) - 1;
          return `$.load("${key(p.of)}", ${n}, ${p.offset})`;
        }
        if (type.kind === "pointer") return this.pointer(e);
        const path = this.path(e);
        return type.kind === "scalar" ? path : `$.copy(${path})`;
      }
      case "swizzle": {
        const a = this.expression(e.a);
        if (type.kind === "scalar") return `${a}[${e.comps[0]}]`;
        return `((v) => [${e.comps.map((c) => `v[${c}]`).join()}])(${a})`;
      }
      case "unary":
        return `$.unary("${e.op}", "${type.scalar}", ${this.expression(e.a)})`;
      case "binary":
        return this.operator(
          e.op,
          e.a,
          e.b,
          this.expression(e.a),
          this.expression(e.b),
        );
      case "logical":
        return `(${this.expression(e.a)} ${e.and ? "&&" : "||"} ${this.expression(e.b)})`;
      case "convert":
      case "bitcast":
        return `$.${e.k}("${e.a.type.scalar}", "${type.scalar}", ${this.expression(e.a)})`;
      case "make": {
        const args = e.args.map((a) => this.expression(a));
        if (type.kind !== "vector") return `[${args.join()}]`;
        if (args.length === 1) return `new Array(${type.n}).fill(${args[0]})`;
        return `[${args.map((a, i) => (e.args[i].type.kind === "scalar" ? a : `...${a}`)).join()}]`;
      }
      case "call":
        return `${this.function(e.f)}(${e.args.map((a) => (a.type.kind === "pointer" ? this.pointer(a) : this.expression(a))).join(", ")})`;
      case "address":
        return this.pointer(e);
      case "builtin": {
        if (!e.name.startsWith("texture")) {
          const args = e.args.map((a) => this.expression(a)).join(", ");
          return `$.call("${e.name}", "${e.args[0].type.scalar}", [${args}])`;
        }
        const [t, s] = e.args.map((a) =>
          a.k === "variable" &&
          (a.of.kind === "texture" || a.of.kind === "sampler")
            ? key(a.of)
            : null,
        );
        const args = e.args.slice(s ? 2 : 1).map((a) => this.expression(a));
        return `$.texture("${e.name}", "${t}", "${s}", [${args.join()}])`;
      }
    }
  }
}

// ---------------------------------------------------------------- running it

type Part = { type: Type; wire: Wire };
const partsOf = (c: Checked, type: Type, own: Wire | null): Part[] =>
  own !== null
    ? [{ type, wire: own }]
    : type.members.map((m, i) => ({
        type: m.type,
        wire: c.wires.get(type)![i]!,
      }));

export type Meaning = (
  world: World,
  given: Given,
) => { outputs: Output[]; result: Result };

/** An entry point, to be run for a lane at a time. `most`: turns its loops may take in all. */
export function meaning(
  checked: Checked,
  entryPoint: string,
  { samples = 1, most = 1e6, exact = false } = {},
): Meaning {
  const entry = checked.functions.get(entryPoint)!;
  const w = new Writer();
  const name = w.function(entry);
  const code = [
    `let steps = 0; const $steps = () => { if (++steps > ${most}) throw new Error("no end"); };`,
    ...w.globals,
    ...w.functions,
    `return ${name}(...args);`,
  ].join("\n");
  const made = new Function("$", "args", code) as (
    $: Library,
    args: Data[],
  ) => Data | undefined;
  const vertex = entry.stage === "vertex";
  const input = ({ type, wire }: Part, given: Given): Data => {
    const get = (comp: number): number => {
      const { location, builtin } = wire;
      const own = type.scalar as IrType;
      const flat = own !== "f32" || wire.interpolate === "flat";
      const i =
        location >= 0
          ? vertex
            ? { kind: "attribute", location, comp, type: own }
            : {
                kind: "varying",
                location,
                comp,
                type: own,
                how: flat ? "flat" : wire.interpolate,
              }
          : builtin === "position"
            ? { kind: "position", comp, type: "f32" }
            : { kind: builtin, type: "u32" };
      return fromBits(own, given(i as Input));
    };
    return type.kind === "scalar"
      ? get(0)
      : Array.from({ length: type.n }, (_, c) => get(c));
  };
  return (world, given) => {
    const args = entry.params.map((p, i) => {
      const parts = partsOf(checked, p.type, entry.paramWires[i]);
      const values = parts.map((x) => input(x, given));
      return entry.paramWires[i] !== null ? values[0] : values;
    });
    let alive = true;
    let value: Data = 0;
    try {
      value = made(new Library(world, w.types, exact), args) ?? 0;
    } catch (e) {
      if (e !== DISCARD) throw e;
      alive = false;
    }
    const list: { o: Output; bits: number; at: number }[] = [];
    if (entry.result !== null)
      partsOf(checked, entry.result, entry.resultWire).forEach((p, i) => {
        const { location, builtin } = p.wire;
        const all = !alive
          ? 0
          : entry.resultWire !== null
            ? value
            : (value as Data[])[i];
        const type = p.type.scalar as IrType;
        if (builtin === "sample_mask") {
          if (samples === 1) alive &&= ((all as number) & 1) !== 0;
          else
            list.push({
              o: { kind: "sample_mask", type: "u32" },
              bits: all as number,
              at: 1e9,
            });
          return;
        }
        for (let comp = 0; comp < p.type.n; comp++) {
          const x = typeof all === "number" ? all : (all[comp] as number);
          const o =
            builtin === "position"
              ? { kind: "position", comp, type }
              : { kind: vertex ? "varying" : "color", location, comp, type };
          list.push({ o: o as Output, bits: toBits(type, x), at: location });
        }
      });
    list.sort((a, b) => a.at - b.at);
    return {
      outputs: list.map((x) => x.o),
      result: { alive, outputs: alive ? list.map((x) => x.bits) : [] },
    };
  };
}
