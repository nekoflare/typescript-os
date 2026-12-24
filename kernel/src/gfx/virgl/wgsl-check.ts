// What a shader's names mean and what types its expressions have: from the
// syntax tree (wgsl-parse.ts) to one where that's settled, conversions are
// said, and constants are computed. Whatever it's compiled to, and whichever
// entry point, needs that once. What's wrong is a WgslError.
import { parse, WgslError } from "./wgsl-parse";
import type {
  Ast,
  AstFunction,
  AstGlobal,
  AstMember,
  AstName,
  AstStatement,
  Attribute,
} from "./wgsl-parse";
import {
  add,
  array,
  binary,
  BOOL,
  convert,
  F32,
  finish,
  fromBits,
  I32,
  isComparison,
  math,
  matrix,
  pointer,
  SAMPLER,
  structure,
  texture,
  toBits,
  U32,
  unary,
  vector,
  withScalar,
  wrap,
} from "./wgsl-types";
import type { Scalar, Type } from "./wgsl-types";

export type Variable = {
  name: string;
  /** "param" and "let" are values; the others are places, but "texture" and "sampler". */
  kind:
    | "let"
    | "param"
    | "var"
    | "private"
    | "uniform"
    | "storage"
    | "texture"
    | "sampler";
  type: Type;
  /** Which of its function's it is. */
  index: number;
  /** Something's stored in it after it was made, or may be, by a pointer. */
  written: boolean;
  /** An array of which an element is taken that's only known as it runs. */
  indexed: boolean;
  init: Expr | null;
  /** An array without a value of which nothing's read that wasn't written: its zeros needn't be there. */
  stack: boolean;
  group: number;
  binding: number;
};

type Common = {
  type: Type;
  line: number;
  /** It does what others may see: writes a private variable, or by a pointer, or discards the pixel. */
  effects: boolean;
  /** About how many instructions it is; LONG and more if it's better not done for nothing. */
  cost: number;
};
export type Expr = Common &
  (
    | { k: "constant"; values: number[] }
    | { k: "variable"; of: Variable }
    | { k: "member"; a: Expr; index: number }
    | { k: "swizzle"; a: Expr; comps: number[] }
    | { k: "index"; a: Expr; index: Expr }
    | { k: "unary"; op: string; a: Expr }
    | { k: "binary"; op: string; a: Expr; b: Expr }
    /** && and ||. */
    | { k: "logical"; and: boolean; a: Expr; b: Expr }
    /** From one scalar type to another, by component. */
    | { k: "convert"; a: Expr }
    | { k: "bitcast"; a: Expr }
    /** A vector, matrix, array or structure of its parts; a vector of one scalar is that in all of it. */
    | { k: "make"; args: Expr[] }
    | { k: "call"; f: Func; args: Expr[] }
    | { k: "builtin"; name: string; args: Expr[] }
    | { k: "address"; a: Expr }
    | { k: "follow"; a: Expr }
  );
export const LONG = 1000;

/** How a statement may end, as bits. */
export const NEXT = 1;
export const BREAK = 2;
export const CONTINUE = 4;
export const RETURN = 8;

export type Statement = { exits: number; line: number } & (
  | { k: "declare"; v: Variable }
  | { k: "assign"; to: Expr; op: string; value: Expr }
  | { k: "evaluate"; value: Expr }
  | { k: "if"; test: Expr; then: Statement[]; else: Statement[] }
  | {
      k: "loop";
      init: Statement | null;
      test: Expr | null;
      body: Statement[];
      next: Statement[];
      until: Expr | null;
    }
  | { k: "block"; body: Statement[] }
  | { k: "return"; value: Expr | null }
  | { k: "break" | "continue" | "discard" }
);

/** What of the pipeline a parameter, a result or a structure's member is. */
export type Wire = {
  builtin: string;
  /** -1: none. */
  location: number;
  interpolate: string;
  sampling: string;
};
export type Func = {
  name: string;
  params: Variable[];
  /** Null: it returns nothing. */
  result: Type | null;
  body: Statement[];
  /** How many variables it has, parameters and all. */
  variables: number;
  effects: boolean;
  cost: number;
  /** Returns, but a last one. */
  early: boolean;
  /** "vertex", "fragment", or "" if it's no entry point. */
  stage: string;
  paramWires: (Wire | null)[];
  resultWire: Wire | null;
  line: number;
};
export type Checked = {
  functions: Map<string, Func>;
  /** What structures' members are of the pipeline. */
  wires: Map<Type, (Wire | null)[]>;
};

const TARGETS: Record<string, string> = {
  texture_2d: "2D",
  texture_multisampled_2d: "2D_MSAA",
};
const SHORT: Record<string, Scalar> = { f: "f32", i: "i32", u: "u32" };

// Functions of floats, by component, by how many they take.
const FLOATS: Record<string, number> = {
  acos: 1,
  asin: 1,
  atan: 1,
  ceil: 1,
  cos: 1,
  degrees: 1,
  dpdx: 1,
  dpdy: 1,
  dpdxCoarse: 1,
  dpdyCoarse: 1,
  dpdxFine: 1,
  dpdyFine: 1,
  exp: 1,
  exp2: 1,
  floor: 1,
  fract: 1,
  fwidth: 1,
  inverseSqrt: 1,
  log: 1,
  log2: 1,
  radians: 1,
  round: 1,
  saturate: 1,
  sin: 1,
  sqrt: 1,
  tan: 1,
  trunc: 1,
  atan2: 2,
  pow: 2,
  step: 2,
  fma: 3,
  smoothstep: 3,
};
// Of floats and integers.
const NUMBERS: Record<string, number> = {
  abs: 1,
  sign: 1,
  min: 2,
  max: 2,
  clamp: 3,
};
const BITS: Record<string, number> = {
  countOneBits: 1,
  reverseBits: 1,
  firstLeadingBit: 1,
  firstTrailingBit: 1,
};
/** Those of vectors that give a scalar; and those that give one again. */
const VECTORS: Record<string, number> = {
  length: 1,
  distance: 2,
  dot: 2,
  normalize: 1,
  cross: 2,
  reflect: 2,
  faceForward: 3,
};

/** What a name stands for. */
type Entity =
  | { k: "type"; type: Type }
  | { k: "value"; value: Expr }
  | { k: "variable"; variable: Variable }
  | { k: "function"; f: Func };

class Checker {
  readonly functions = new Map<string, Func>();
  readonly wires = new Map<Type, (Wire | null)[]>();
  private readonly globals = new Map<string, AstGlobal>();
  /** Those looked at already. */
  private readonly entities = new Map<string, Entity>();
  /** And those that are being: whatever needs itself. */
  private readonly begun = new Set<string>();

  // Of the function that's looked at:
  private scopes: Map<string, Entity>[] = [];
  private f: Func | null = null;

  constructor(source: string) {
    const globals = parse(source);
    for (const g of globals) {
      if (this.globals.has(g.name))
        throw new WgslError(g.line, `there's a ${g.name} already`);
      this.globals.set(g.name, g);
    }
    for (const g of globals) this.global(g.name, g.line);
  }

  // -------------------------------------------------------------- names

  private global(name: string, line: number): Entity | null {
    const known = this.entities.get(name);
    if (known !== undefined) return known;
    const g = this.globals.get(name);
    if (g === undefined) return null;
    if (this.begun.has(name))
      throw new WgslError(line, `${name} needs itself (there's no recursion)`);
    this.begun.add(name);
    // (Whoever asks may be in the middle of a function.)
    const { scopes, f } = this;
    this.scopes = [];
    this.f = null;
    const e = this.declare(g);
    this.scopes = scopes;
    this.f = f;
    this.entities.set(name, e);
    return e;
  }

  private declare(g: AstGlobal): Entity {
    switch (g.k) {
      case "alias":
        return { k: "type", type: this.type(g.type) };
      case "struct":
        return { k: "type", type: this.struct(g.name, g.members) };
      case "const": {
        let value = this.expression(g.init);
        if (g.type !== null) value = this.as(value, this.type(g.type));
        if (value.k !== "constant")
          throw new WgslError(g.line, `${g.name} isn't constant`);
        return { k: "value", value };
      }
      case "var":
        return { k: "variable", variable: this.globalVariable(g) };
      case "function":
        return { k: "function", f: this.function(g) };
    }
  }

  private globalVariable(g: AstGlobal & { k: "var" }): Variable {
    const init = g.init === null ? null : this.settle(this.expression(g.init));
    const type = g.type === null ? init!.type : this.type(g.type);
    const v = this.variable(g.name, "private", type, 0);
    const number = (name: string): number => {
      const a = g.attributes.find((x) => x.name === name);
      if (a === undefined)
        throw new WgslError(g.line, `${g.name} has no @${name}`);
      return this.constant(a.args[0]);
    };
    if (g.space === "private") {
      v.init = init === null ? null : this.as(init, type);
      v.written = true;
      if (v.init !== null && v.init.k !== "constant")
        throw new WgslError(g.line, `${g.name}'s value isn't constant`);
      return v;
    }
    if (g.space === "" && (type.kind === "texture" || type.kind === "sampler"))
      v.kind = type.kind;
    else if (g.space === "uniform" || g.space === "storage") v.kind = g.space;
    else throw new WgslError(g.line, `var<${g.space}> isn't supported`);
    v.group = number("group");
    v.binding = number("binding");
    return v;
  }

  private variable(
    name: string,
    kind: Variable["kind"],
    type: Type,
    index: number,
  ): Variable {
    return {
      name,
      kind,
      type,
      index,
      written: false,
      indexed: false,
      init: null,
      stack: false,
      group: 0,
      binding: 0,
    };
  }

  private find(name: string, line: number): Entity | null {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const e = this.scopes[i].get(name);
      if (e !== undefined) return e;
    }
    return this.global(name, line);
  }

  // -------------------------------------------------------------- types

  private constant(a: Ast): number {
    const e = this.expression(a);
    if (e.k !== "constant" || e.values.length !== 1)
      throw new WgslError(a.line, "a constant expected");
    return e.values[0];
  }

  private type(a: Ast): Type {
    const t = this.typeOrNot(a);
    if (t === null)
      throw new WgslError(
        a.line,
        a.k === "name" ? `there's no type ${a.name}` : "a type expected",
      );
    return t;
  }

  /** The type a name is, or null: with a template's arguments, all of them have to be there. */
  private typeOrNot(a: Ast): Type | null {
    if (a.k !== "name") return null;
    const { name, args, line } = a;
    const e = this.find(name, line);
    if (e !== null) return e.k === "type" ? e.type : null;
    switch (name) {
      case "bool":
        return BOOL;
      case "i32":
        return I32;
      case "u32":
        return U32;
      case "f32":
        return F32;
      case "sampler":
        return SAMPLER;
      case "array":
        if (args === null) return null;
        if (args.length === 1) return array(this.type(args[0]), 0);
        return array(this.type(args[0]), this.constant(args[1]));
      case "ptr": {
        const space = args?.[0];
        if (
          args === null ||
          space?.k !== "name" ||
          (space.name !== "function" && space.name !== "private")
        )
          throw new WgslError(line, "pointers are to functions' variables");
        return pointer(this.type(args[1]));
      }
      case "f16":
      case "atomic":
        throw new WgslError(line, `${name} isn't supported`);
    }
    const target = TARGETS[name];
    if (target !== undefined) {
      if (args === null) throw new WgslError(line, `a ${name} of what?`);
      return texture(target, this.type(args[0]).scalar);
    }
    if (name.startsWith("texture_"))
      throw new WgslError(line, `${name} isn't supported`);
    // vec3f, vec3<f32>, mat4x4f, mat4x4<f32>
    const n = name.charCodeAt(3) - 48;
    if (n < 2 || n > 4) return null;
    if (name.startsWith("vec") && name.length <= 5) {
      if (name.length === 5) {
        const s = SHORT[name[4]];
        return s === undefined ? null : vector(s, n);
      }
      if (args === null) return null;
      return vector(this.type(args[0]).scalar, n);
    }
    if (name.startsWith("mat") && name[4] === "x" && name.length <= 7) {
      if (name.length === 7 ? name[6] !== "f" : args === null) return null;
      return matrix(n, name.charCodeAt(5) - 48);
    }
    return null;
  }

  private struct(name: string, members: AstMember[]): Type {
    const t = structure(name);
    const wires: (Wire | null)[] = [];
    for (const m of members) {
      const type = this.type(m.type);
      let align = 0;
      let size = 0;
      for (const a of m.attributes) {
        if (a.name === "align") align = this.constant(a.args[0]);
        else if (a.name === "size") size = this.constant(a.args[0]);
      }
      add(t, m.name, type, align, size);
      wires.push(this.wire(m.attributes));
    }
    finish(t);
    this.wires.set(t, wires);
    return t;
  }

  private wire(attributes: Attribute[]): Wire | null {
    const w: Wire = {
      builtin: "",
      location: -1,
      interpolate: "perspective",
      sampling: "center",
    };
    const word = (a: Attribute, i: number): string => {
      const x = a.args[i];
      if (x?.k !== "name") throw new WgslError(a.line, `@${a.name} of what?`);
      return x.name;
    };
    let any = false;
    for (const a of attributes) {
      if (a.name === "builtin") w.builtin = word(a, 0);
      else if (a.name === "location") w.location = this.constant(a.args[0]);
      else if (a.name === "interpolate") {
        w.interpolate = word(a, 0);
        if (a.args.length > 1 && w.interpolate !== "flat")
          w.sampling = word(a, 1);
      } else if (a.name === "align" || a.name === "size") continue;
      else if (a.name !== "invariant")
        throw new WgslError(a.line, `@${a.name} isn't supported here`);
      any = true;
    }
    return any ? w : null;
  }

  // -------------------------------------------------------------- expressions

  private literal(type: Type, values: number[], line: number): Expr {
    return { k: "constant", type, values, line, effects: false, cost: 0 };
  }

  /** What `make` is given, as one with these parts: how much it costs, and whether it does something. */
  private of(line: number, type: Type, parts: Expr[], cost: number): Common {
    let effects = false;
    for (const p of parts) {
      effects ||= p.effects;
      cost += p.cost;
    }
    return { type, line, effects, cost };
  }

  /** As that type, if it's that or a number of no type yet that can be. */
  private as(e: Expr, type: Type): Expr {
    if (e.type === type) return e;
    const from = e.type.scalar;
    const to = type.scalar;
    if (
      e.k === "constant" &&
      e.type.abstract &&
      withScalar(e.type, to) === type &&
      to !== "bool" &&
      (from === "int" || to === "f32" || to === "float")
    ) {
      if (from === "int" && (to === "i32" || to === "u32"))
        for (const x of e.values)
          if (to === "u32" ? x < 0 || x > 0xffffffff : x !== (x | 0))
            throw new WgslError(e.line, `${x} is no ${to}`);
      return this.literal(
        type,
        e.values.map((x) => convert(from, to, x)),
        e.line,
      );
    }
    throw new WgslError(
      e.line,
      `${shown(type)} expected, not ${shown(e.type)}`,
    );
  }

  /** With a type, if it has none yet. */
  private settle(e: Expr): Expr {
    if (!e.type.abstract) return e;
    return this.as(
      e,
      withScalar(e.type, e.type.scalar === "int" ? "i32" : "f32"),
    );
  }

  /** The scalar type that all of these have or can have. */
  private common(list: Expr[], line: number): Scalar {
    let s: Scalar = "int";
    for (const { type } of list) {
      const t = type.scalar;
      if (t === s || t === "int") continue;
      if (t === "float") {
        if (s === "int") s = t;
        else if (s !== "f32")
          throw new WgslError(line, `${s} and a number with a fraction`);
      } else if (s === "int" || (s === "float" && t === "f32")) s = t;
      else throw new WgslError(line, `${s} and ${t} don't go together`);
    }
    return s;
  }
  private numeric(e: Expr): void {
    const { kind, scalar } = e.type;
    if ((kind !== "scalar" && kind !== "vector") || scalar === "bool")
      throw new WgslError(e.line, `a number expected, not ${shown(e.type)}`);
  }

  private expression(a: Ast): Expr {
    const { line } = a;
    switch (a.k) {
      case "number": {
        const s = (
          { i: "i32", u: "u32", f: "f32", ".": "float", "": "int" } as const
        )[a.suffix]!;
        return this.literal(vector(s, 1), [wrap(s, a.value)], line);
      }
      case "bool":
        return this.literal(BOOL, [a.value ? 1 : 0], line);
      case "name":
        return this.named(a);
      case "member":
        return this.member(a, this.expression(a.a));
      case "index":
        return this.indexed(a);
      case "unary":
        return this.unary(a);
      case "binary": {
        const x = this.expression(a.a);
        const y = this.expression(a.b);
        if (a.op === "&&" || a.op === "||") {
          const and = a.op === "&&";
          this.as(x, BOOL);
          this.as(y, BOOL);
          if (x.k === "constant") return (x.values[0] !== 0) === and ? y : x;
          return {
            k: "logical",
            and,
            a: x,
            b: y,
            ...this.of(line, BOOL, [x, y], 1),
          };
        }
        return this.binary(a.op, x, y, line);
      }
      case "call":
        return this.call(a.callee, a.args, line);
    }
  }

  private named(a: AstName): Expr {
    const { name, line } = a;
    const e = this.find(name, line);
    if (e === null || e.k === "type" || e.k === "function")
      throw new WgslError(line, `there's no value ${name}`);
    if (e.k === "value") return { ...e.value, line };
    const { variable: of } = e;
    const cost = of.kind === "storage" ? LONG : 0;
    return { k: "variable", of, type: of.type, line, effects: false, cost };
  }

  private member(a: Ast & { k: "member" }, x: Expr): Expr {
    const { name, line } = a;
    if (x.type.kind === "pointer") x = this.follow(x, line);
    const { type } = x;
    if (type.kind === "struct") {
      const index = type.members.findIndex((m) => m.name === name);
      if (index < 0) throw new WgslError(line, `${shown(type)} has no ${name}`);
      const m = type.members[index];
      if (x.k === "constant") {
        const from = count(type.leaves.slice(0, m.leaf));
        const values = x.values.slice(from, from + count(m.type.leaves));
        return this.literal(m.type, values, line);
      }
      return { k: "member", a: x, index, ...this.of(line, m.type, [x], 0) };
    }
    if (type.kind !== "vector")
      throw new WgslError(line, `${shown(type)} has no ${name}`);
    const comps: number[] = [];
    const letters = "xyzw".includes(name[0]) ? "xyzw" : "rgba";
    for (const c of name) {
      const i = letters.indexOf(c);
      if (i < 0 || i >= type.n || name.length > 4)
        throw new WgslError(line, `${shown(type)} has no .${name}`);
      comps.push(i);
    }
    const t = vector(type.scalar, comps.length);
    if (x.k === "constant") {
      const { values } = x;
      return this.literal(
        t,
        comps.map((c) => values[c]),
        line,
      );
    }
    return { k: "swizzle", a: x, comps, ...this.of(line, t, [x], 0) };
  }

  private indexed(a: Ast & { k: "index" }): Expr {
    const { line } = a;
    let x = this.expression(a.a);
    if (x.type.kind === "pointer") x = this.follow(x, line);
    const { type } = x;
    const index = this.settle(this.expression(a.index));
    if (index.type !== I32 && index.type !== U32)
      throw new WgslError(line, `an index is no ${shown(index.type)}`);
    let of: Type;
    let n: number;
    if (type.kind === "array") [of, n] = [type.of!, type.count];
    else if (type.kind === "matrix") [of, n] = [type.of!, type.columns];
    else if (type.kind === "vector") [of, n] = [vector(type.scalar, 1), type.n];
    else throw new WgslError(line, `${shown(type)} has no elements`);
    if (index.k === "constant") {
      const i = index.values[0];
      if (i < 0 || (n > 0 && i >= n))
        throw new WgslError(line, `${shown(type)} has no [${i}]`);
      if (type.kind === "vector") {
        if (x.k === "constant") return this.literal(of, [x.values[i]], line);
        return { k: "swizzle", a: x, comps: [i], ...this.of(line, of, [x], 0) };
      }
      if (x.k === "constant") {
        const m = count(of.leaves);
        return this.literal(of, x.values.slice(i * m, i * m + m), line);
      }
      return { k: "index", a: x, index, ...this.of(line, of, [x], 0) };
    }
    x = this.settle(x);
    if (type.kind === "vector") of = vector(x.type.scalar, 1);
    else {
      of = x.type.of!;
      // What it's in has to be somewhere it can be got from.
      let root = x;
      while (root.k === "index" || root.k === "member" || root.k === "swizzle")
        root = root.a;
      if (root.k === "variable") root.of.indexed = true;
    }
    // (An index past its end is better not used, even for nothing.)
    const cost = type.kind === "vector" ? 5 : LONG;
    return { k: "index", a: x, index, ...this.of(line, of, [x, index], cost) };
  }

  private follow(a: Expr, line: number): Expr {
    return { k: "follow", a, ...this.of(line, a.type.of!, [a], 0) };
  }

  private unary(a: Ast & { k: "unary" }): Expr {
    const { op, line } = a;
    const x = this.expression(a.a);
    const { type } = x;
    if (op === "*") {
      if (type.kind !== "pointer")
        throw new WgslError(line, `${shown(type)} is no pointer`);
      return this.follow(x, line);
    }
    if (op === "&") {
      const root = this.place(x);
      // (Of what a pointer's to all that was said when that was taken.)
      if (root.type.kind !== "pointer" || type.kind === "pointer") {
        if (root.kind !== "var" && root.kind !== "private")
          throw new WgslError(line, "pointers are to functions' variables");
        root.written = true;
        if (type.hasArray) root.indexed = true;
      }
      return { k: "address", a: x, ...this.of(line, pointer(type), [x], 0) };
    }
    const s = type.scalar;
    const whole = s === "i32" || s === "u32" || s === "int";
    if (
      (type.kind !== "scalar" && type.kind !== "vector") ||
      (op === "!"
        ? s !== "bool"
        : op === "~"
          ? !whole
          : s === "bool" || s === "u32")
    )
      throw new WgslError(line, `${op} of ${shown(type)}`);
    if (x.k === "constant")
      return this.literal(
        type,
        x.values.map((v) => unary(op, s, v)),
        line,
      );
    return { k: "unary", op, a: x, ...this.of(line, type, [x], 1) };
  }

  /** The variable that what's to be changed is in, or null if that's another function's, by a pointer. */
  private place(e: Expr): Variable {
    let x = e;
    for (;;) {
      if (x.k === "variable") return x.of;
      if (x.k === "swizzle" && x.comps.length > 1) break;
      if (x.k === "member" || x.k === "index" || x.k === "swizzle") x = x.a;
      else if (x.k === "follow") x = x.a;
      else break;
    }
    throw new WgslError(e.line, "that's no place something can be in");
  }

  private binary(op: string, x: Expr, y: Expr, line: number): Expr {
    if (x.type.kind === "matrix" || y.type.kind === "matrix")
      return this.product(op, x, y, line);
    const shift = op === "<<" || op === ">>";
    if (shift) {
      // (The number of bits says nothing of the type.)
      if (y.k !== "constant") x = this.settle(x);
      if (x.type.abstract && y.type.abstract)
        y = this.as(y, withScalar(y.type, "int"));
      else {
        x = this.settle(x);
        y = this.as(y, withScalar(y.type, "u32"));
      }
    } else {
      const s = this.common([x, y], line);
      x = this.as(x, withScalar(x.type, s));
      y = this.as(y, withScalar(y.type, s));
    }
    const s = x.type.scalar;
    const compares = isComparison(op);
    const whole = s === "i32" || s === "u32" || s === "int";
    const bits = shift || op === "&" || op === "|" || op === "^";
    let right = x.type.kind === "scalar" || x.type.kind === "vector";
    right &&= y.type.kind === "scalar" || y.type.kind === "vector";
    // (Only arithmetic goes with a vector and a scalar.)
    if (compares || bits) right &&= x.type.n === y.type.n;
    else right &&= x.type.n === y.type.n || x.type.n === 1 || y.type.n === 1;
    if (s === "bool")
      right &&= op === "==" || op === "!=" || op === "&" || op === "|";
    else if (bits) right &&= whole;
    if (!right)
      throw new WgslError(line, `${shown(x.type)} ${op} ${shown(y.type)}`);
    const n = Math.max(x.type.n, y.type.n);
    const type = vector(compares ? "bool" : s, n);
    if (x.k === "constant" && y.k === "constant") {
      if (whole && (op === "/" || op === "%") && y.values.includes(0))
        throw new WgslError(line, "a division by 0");
      const values: number[] = [];
      for (let i = 0; i < n; i++)
        values.push(
          binary(
            op,
            s,
            x.values[x.type.n === 1 ? 0 : i],
            y.values[y.type.n === 1 ? 0 : i],
          ),
        );
      return this.literal(type, values, line);
    }
    const cost = whole && (op === "/" || op === "%") ? 6 : 1;
    return {
      k: "binary",
      op,
      a: x,
      b: y,
      ...this.of(line, type, [x, y], cost),
    };
  }

  private product(op: string, x: Expr, y: Expr, line: number): Expr {
    const [a, b] = [x.type, y.type];
    let type: Type | null = null;
    if (op === "*") {
      if (a.kind === "matrix" && b.kind === "matrix") {
        if (a.columns === b.n) type = matrix(b.columns, a.n);
      } else if (a.kind === "matrix" && b.kind === "vector") {
        if (a.columns === b.n) type = vector("f32", a.n);
      } else if (a.kind === "vector" && b.kind === "matrix") {
        if (a.n === b.n) type = vector("f32", b.columns);
      } else if (a.kind === "scalar") type = b;
      else if (b.kind === "scalar") type = a;
    }
    if (type === null)
      throw new WgslError(line, `${shown(a)} ${op} ${shown(b)}`);
    if (a.kind !== "matrix") x = this.as(x, withScalar(a, "f32"));
    if (b.kind !== "matrix") y = this.as(y, withScalar(b, "f32"));
    return { k: "binary", op, a: x, b: y, ...this.of(line, type, [x, y], 16) };
  }

  // -------------------------------------------------------------- calls

  private call(callee: AstName, args: Ast[], line: number): Expr {
    const { name } = callee;
    const e = this.find(name, line);
    if (e?.k === "function") return this.callOf(e.f, args, line);
    if (e !== null && e.k !== "type")
      throw new WgslError(line, `${name} is no function`);
    const list = args.map((a) => this.expression(a));
    if (e === null) {
      if (name === "bitcast") {
        const x = this.settle(list[0]);
        const type = this.type(callee.args![0]);
        if (type.n !== x.type.n || type.kind !== x.type.kind)
          throw new WgslError(line, `no bitcast of ${shown(x.type)}`);
        if (x.k === "constant")
          return this.literal(
            type,
            x.values.map((v) =>
              fromBits(type.scalar, toBits(x.type.scalar, v)),
            ),
            line,
          );
        return { k: "bitcast", a: x, ...this.of(line, type, [x], 0) };
      }
      const made = this.untyped(callee, list, line);
      if (made !== null) return made;
    }
    const type = this.typeOrNot(callee);
    if (type !== null) return this.make(type, list, line);
    return this.builtin(name, list, line);
  }

  private callOf(f: Func, args: Ast[], line: number): Expr {
    if (args.length !== f.params.length)
      throw new WgslError(line, `${f.name} takes ${f.params.length} arguments`);
    if (f.stage !== "")
      throw new WgslError(line, `${f.name} is an entry point`);
    const list = args.map((a, i) =>
      this.as(this.expression(a), f.params[i].type),
    );
    const common = this.of(line, f.result ?? BOOL, list, LONG);
    common.effects ||= f.effects;
    if (this.f !== null) this.f.effects ||= f.effects;
    return { k: "call", f, args: list, ...common };
  }

  /** vec3(...) and array(...), whose types come from what they're of; null if it's neither. */
  private untyped(callee: AstName, list: Expr[], line: number): Expr | null {
    const { name, args } = callee;
    if (args !== null || list.length === 0) return null;
    if (name === "vec2" || name === "vec3" || name === "vec4") {
      const s = this.common(list, line);
      return this.make(vector(s, name.charCodeAt(3) - 48), list, line);
    }
    if (name !== "array") return null;
    const { type } = list[0];
    const s =
      type.kind === "scalar" || type.kind === "vector"
        ? this.common(list, line)
        : type.scalar;
    return this.make(array(withScalar(type, s), list.length), list, line);
  }

  private make(type: Type, args: Expr[], line: number): Expr {
    const zero = args.length === 0;
    if (zero) return this.zero(type, line);
    const wrong = (): never => {
      throw new WgslError(
        line,
        `no ${shown(type)} of (${args.map((a) => shown(a.type)).join(", ")})`,
      );
    };
    const { scalar } = type;
    let list: Expr[];
    if (type.kind === "scalar") {
      if (args.length !== 1 || args[0].type.kind !== "scalar") return wrong();
      return this.convert(args[0], type);
    }
    if (type.kind === "vector") {
      const [a] = args;
      if (args.length === 1 && a.type.kind === "vector" && a.type.n === type.n)
        return this.convert(a, type);
      let n = 0;
      list = args.map((x) => {
        if (x.type.kind !== "scalar" && x.type.kind !== "vector")
          return wrong();
        n += x.type.n;
        // (A lone scalar, or numbers of no type, are converted.)
        return this.as(x, withScalar(x.type, scalar));
      });
      if (n !== type.n && !(args.length === 1 && n === 1)) return wrong();
      if (n === 1 && list[0].k === "constant")
        return this.literal(
          type,
          new Array<number>(type.n).fill(list[0].values[0]),
          line,
        );
    } else if (type.kind === "matrix") {
      if (args.length === type.columns)
        list = args.map((x) => this.as(x, type.of!));
      else if (args.length === type.columns * type.n) {
        list = [];
        for (let i = 0; i < args.length; i += type.n)
          list.push(this.make(type.of!, args.slice(i, i + type.n), line));
      } else return wrong();
    } else if (type.kind === "array") {
      if (args.length !== type.count) return wrong();
      list = args.map((x) => this.as(x, type.of!));
    } else if (type.kind === "struct") {
      if (args.length !== type.members.length) return wrong();
      list = args.map((x, i) => this.as(x, type.members[i].type));
    } else return wrong();
    if (list.every((x) => x.k === "constant"))
      return this.literal(
        type,
        list.flatMap((x) => (x as Expr & { k: "constant" }).values),
        line,
      );
    return { k: "make", args: list, ...this.of(line, type, list, list.length) };
  }

  private zero(type: Type, line: number): Expr {
    if (type.kind === "array" && type.count === 0)
      throw new WgslError(line, `${shown(type)} has no size`);
    const values = new Array<number>(count(type.leaves)).fill(0);
    return this.literal(type, values, line);
  }

  private convert(a: Expr, type: Type): Expr {
    const from = a.type.scalar;
    if (a.type === type) return a;
    if (a.k === "constant")
      return this.literal(
        type,
        a.values.map((v) => convert(from, type.scalar, v)),
        a.line,
      );
    return { k: "convert", a, ...this.of(a.line, type, [a], 1) };
  }

  private builtin(name: string, args: Expr[], line: number): Expr {
    const wrong = (): never => {
      throw new WgslError(
        line,
        `no ${name} of (${args.map((a) => shown(a.type)).join(", ")})`,
      );
    };
    const result = (type: Type, list: Expr[], cost: number): Expr => ({
      k: "builtin",
      name,
      args: list,
      ...this.of(line, type, list, cost),
    });
    if (name.startsWith("texture")) return this.sampled(name, args, line);
    const takes =
      FLOATS[name] ?? NUMBERS[name] ?? BITS[name] ?? VECTORS[name] ?? -1;
    if (takes >= 0) {
      if (args.length !== takes) return wrong();
      for (const a of args) this.numeric(a);
      let s = this.common(args, line);
      const whole = s !== "f32" && s !== "float";
      // Constants of no type stay that where something's known of them.
      if (name in FLOATS || (name in VECTORS && name !== "dot")) {
        if (whole && s !== "int") return wrong();
        if (s === "int") s = "float";
      } else if (name in BITS && !whole) return wrong();
      let list = args.map((a) => this.as(a, withScalar(a.type, s)));
      const { type } = list[0];
      if (list.some((a) => a.type !== type)) return wrong();
      const known = this.compute(name, list, line);
      if (known !== null) return known;
      list = list.map((a) => this.settle(a));
      const t = list[0].type;
      if (name in VECTORS) {
        if (name === "cross" && t.n !== 3) return wrong();
        if (name === "dot" || name === "length" || name === "distance")
          return result(vector(t.scalar, 1), list, 3);
        return result(t, list, 4);
      }
      return result(t, list, name === "atan2" || name.startsWith("a") ? 12 : 3);
    }
    switch (name) {
      case "mix": {
        if (args.length !== 3) return wrong();
        for (const a of args) this.numeric(a);
        const s = this.common(args, line);
        if (s !== "f32" && !args[0].type.abstract) return wrong();
        const list = args.map((a) => this.as(a, withScalar(a.type, "f32")));
        const { type } = list[0];
        if (list[1].type !== type) return wrong();
        if (list[2].type !== type && list[2].type !== F32) return wrong();
        return result(type, list, 3);
      }
      case "select": {
        if (args.length !== 3) return wrong();
        const s = this.common(args.slice(0, 2), line);
        const c = args[2];
        const [f, t] = [0, 1].map((i) =>
          this.settle(this.as(args[i], withScalar(args[i].type, s))),
        );
        if (
          f.type !== t.type ||
          (f.type.kind !== "scalar" && f.type.kind !== "vector")
        )
          return wrong();
        if (c.type !== BOOL && c.type !== vector("bool", f.type.n))
          return wrong();
        if (c.k === "constant" && c.type === BOOL && !f.effects && !t.effects)
          return c.values[0] !== 0 ? t : f;
        return result(f.type, [f, t, c], 1);
      }
      case "all":
      case "any": {
        const [a] = args;
        if (args.length !== 1 || a.type.scalar !== "bool") return wrong();
        if (a.type.n === 1) return a;
        return result(BOOL, args, a.type.n - 1);
      }
      case "unpack4x8unorm":
      case "unpack4x8snorm":
        return result(vector("f32", 4), [this.as(args[0], U32)], 4);
      case "pack4x8unorm":
        return result(U32, [this.as(args[0], vector("f32", 4))], 8);
      case "extractBits":
      case "insertBits": {
        const last = args.length - 2;
        if (last !== (name === "extractBits" ? 1 : 2)) return wrong();
        const list = args.map((a, i) =>
          i < last ? this.settle(a) : this.as(a, U32),
        );
        const s = list[0].type.scalar;
        if (s !== "i32" && s !== "u32") return wrong();
        if (last === 2) list[1] = this.as(args[1], list[0].type);
        return result(list[0].type, list, 6);
      }
    }
    throw new WgslError(line, `there's no function ${name} here`);
  }

  /** What a function of constants comes to, if that can be told here. */
  private compute(name: string, list: Expr[], line: number): Expr | null {
    const { type } = list[0];
    const values: number[][] = [];
    for (const a of list) {
      if (a.k !== "constant") return null;
      values.push(a.values);
    }
    const s = type.scalar;
    const [a, b, c] = values;
    let out: (number | null)[];
    if (name === "min") out = a.map((x, i) => Math.min(x, b[i]));
    else if (name === "max") out = a.map((x, i) => Math.max(x, b[i]));
    else if (name === "clamp")
      out = a.map((x, i) => Math.min(Math.max(x, b[i]), c[i]));
    else if (name === "pow") out = a.map((x, i) => x ** b[i]);
    else if (list.length === 1 && !(name in VECTORS))
      out = a.map((x) => math(name, x));
    else return null;
    if (out.includes(null)) return null;
    return this.literal(
      type,
      out.map((x) => wrap(s, x!)),
      line,
    );
  }

  private sampled(name: string, args: Expr[], line: number): Expr {
    const wrong = (): never => {
      throw new WgslError(
        line,
        `no ${name} of (${args.map((a) => shown(a.type)).join(", ")})`,
      );
    };
    const t = args[0];
    if (t?.k !== "variable" || t.of.kind !== "texture") return wrong();
    const { target, scalar } = t.type;
    const list = args.slice();
    const whole = (i: number, n: number): void => {
      if (args[i] === undefined) wrong();
      list[i] = this.settle(args[i]);
      const { scalar: s, n: has } = list[i].type;
      if ((s !== "i32" && s !== "u32") || has !== n) wrong();
    };
    let type = vector(scalar, 4);
    let used = 1;
    switch (name) {
      case "textureLoad":
        whole(1, 2);
        whole(2, 1);
        used = 3;
        break;
      case "textureDimensions":
        type = vector("u32", 2);
        used = args.length;
        if (used === 2) whole(1, 1);
        break;
      case "textureNumLevels":
        type = U32;
        if (target !== "2D") return wrong();
        break;
      case "textureSample":
      case "textureSampleLevel":
      case "textureSampleBias": {
        const s = args[1];
        if (s?.k !== "variable" || s.of.kind !== "sampler" || scalar !== "f32")
          return wrong();
        used = name === "textureSample" ? 3 : 4;
        if (target !== "2D" || args.length !== used) return wrong();
        list[2] = this.as(args[2], vector("f32", 2));
        if (used === 4) list[3] = this.as(args[3], F32);
        break;
      }
      default:
        throw new WgslError(line, `there's no function ${name} here`);
    }
    if (args.length !== used) return wrong();
    return {
      k: "builtin",
      name,
      args: list,
      ...this.of(line, type, list, LONG),
    };
  }

  // -------------------------------------------------------------- statements

  private function(g: AstFunction): Func {
    const f: Func = {
      name: g.name,
      params: [],
      result: g.result === null ? null : this.type(g.result),
      body: [],
      variables: 0,
      effects: false,
      cost: LONG,
      early: false,
      stage: "",
      paramWires: [],
      resultWire: this.wire(g.resultAttributes),
      line: g.line,
    };
    for (const a of g.attributes) {
      if (a.name === "vertex" || a.name === "fragment") f.stage = a.name;
      else if (a.name === "compute" || a.name === "workgroup_size")
        throw new WgslError(a.line, "compute shaders aren't supported");
      else if (a.name !== "must_use")
        throw new WgslError(a.line, `@${a.name} isn't supported here`);
    }
    const scope = new Map<string, Entity>();
    this.scopes = [scope];
    this.f = f;
    for (const p of g.params) {
      const v = this.variable(
        p.name,
        "param",
        this.type(p.type),
        f.variables++,
      );
      f.params.push(v);
      f.paramWires.push(this.wire(p.attributes));
      scope.set(p.name, { k: "variable", variable: v });
    }
    f.body = this.statements(g.body);
    findStacks(f.body);
    const exits = exitsOf(f.body);
    if (f.result !== null && (exits & NEXT) !== 0)
      throw new WgslError(g.line, `${g.name} may end without a value`);
    f.early =
      returns(f.body) > (f.body[f.body.length - 1]?.k === "return" ? 1 : 0);
    this.functions.set(g.name, f);
    return f;
  }

  private statements(list: AstStatement[]): Statement[] {
    this.scopes.push(new Map());
    const out = list.map((s) => this.statement(s));
    this.scopes.pop();
    return out;
  }

  /** A new variable's name, from here on. */
  private name(name: string, e: Entity, line: number): void {
    const scope = this.scopes[this.scopes.length - 1];
    if (scope.has(name)) throw new WgslError(line, `there's a ${name} already`);
    scope.set(name, e);
  }

  private statement(s: AstStatement): Statement {
    const { line } = s;
    switch (s.k) {
      case "declare": {
        let init = s.init === null ? null : this.expression(s.init);
        if (init !== null && s.type !== null)
          init = this.as(init, this.type(s.type));
        if (s.how === "const") {
          if (init!.k !== "constant")
            throw new WgslError(line, `${s.name} isn't constant`);
          this.name(s.name, { k: "value", value: init! }, line);
          return { k: "block", body: [], exits: NEXT, line };
        }
        init =
          init === null
            ? this.zero(this.type(s.type!), line)
            : this.settle(init);
        if (init.k === "call" && init.f.result === null)
          throw new WgslError(line, `${init.f.name} returns nothing`);
        const v = this.variable(s.name, s.how, init.type, this.f!.variables++);
        v.init = init;
        this.name(s.name, { k: "variable", variable: v }, line);
        return { k: "declare", v, exits: NEXT, line };
      }
      case "assign": {
        if (s.to === null)
          return {
            k: "evaluate",
            value: this.settle(this.expression(s.value)),
            exits: NEXT,
            line,
          };
        const to = this.expression(s.to);
        const root = this.place(to);
        if (root.kind === "private") this.f!.effects = true;
        else if (root.type.kind === "pointer") this.f!.effects = true;
        else if (root.kind !== "var")
          throw new WgslError(line, `${root.name} can't be changed`);
        root.written = true;
        let value = this.expression(s.value);
        if (s.op === "") value = this.as(value, to.type);
        else {
          const sum = this.binary(s.op, to, value, line);
          if (sum.type !== to.type)
            throw new WgslError(
              line,
              `${shown(to.type)} ${s.op}= ${shown(value.type)}`,
            );
          value = (sum as Expr & { k: "binary" }).b;
        }
        return { k: "assign", to, op: s.op, value, exits: NEXT, line };
      }
      case "call": {
        const value = this.expression(s.call);
        if (value.k === "constant" || value.k === "make")
          throw new WgslError(line, "a value that isn't used");
        return { k: "evaluate", value, exits: NEXT, line };
      }
      case "if": {
        const test = this.as(this.expression(s.test), BOOL);
        const then = this.statements(s.then);
        const other = this.statements(s.else);
        const exits = exitsOf(then) | exitsOf(other);
        return { k: "if", test, then, else: other, exits, line };
      }
      case "loop": {
        // (What init declares is there in all of it, and what body and then continuing do in what follows them.)
        this.scopes.push(new Map());
        const init = s.init === null ? null : this.statement(s.init);
        const test =
          s.test === null ? null : this.as(this.expression(s.test), BOOL);
        this.scopes.push(new Map());
        const body = s.body.map((b) => this.statement(b));
        this.scopes.push(new Map());
        const next = s.next.map((n) => this.statement(n));
        const until =
          s.until === null ? null : this.as(this.expression(s.until), BOOL);
        this.scopes.pop();
        this.scopes.pop();
        this.scopes.pop();
        const inside = exitsOf(body);
        let exits = inside & RETURN;
        if (test !== null || until !== null || (inside & BREAK) !== 0)
          exits |= NEXT;
        return { k: "loop", init, test, body, next, until, exits, line };
      }
      case "block": {
        const body = this.statements(s.body);
        return { k: "block", body, exits: exitsOf(body), line };
      }
      case "return": {
        const { result } = this.f!;
        if ((s.value === null) !== (result === null))
          throw new WgslError(line, "a function's value, or none");
        const value =
          s.value === null ? null : this.as(this.expression(s.value), result!);
        return { k: "return", value, exits: RETURN, line };
      }
      case "break":
        return { k: "break", exits: BREAK, line };
      case "continue":
        return { k: "continue", exits: CONTINUE, line };
      case "discard":
        this.f!.effects = true;
        return { k: "discard", exits: NEXT, line };
    }
  }
}

/** A type as WGSL has it. */
export const shown = (t: Type): string => t.name.replace(/#\d+/g, "");

const count = (leaves: { n: number }[]): number => {
  let n = 0;
  for (const l of leaves) n += l.n;
  return n;
};

export function exitsOf(list: Statement[]): number {
  let exits = NEXT;
  for (const s of list) {
    exits = (exits & ~NEXT) | s.exits;
    if ((exits & NEXT) === 0) break;
  }
  return exits;
}

function returns(list: Statement[]): number {
  let n = 0;
  for (const s of list) {
    if (s.k === "return") n++;
    else if (s.k === "if") n += returns(s.then) + returns(s.else);
    else if (s.k === "loop" || s.k === "block") n += returns(s.body);
  }
  return n;
}

// ---------------------------------------------------------------- stacks

/** Every expression in one, and it itself. */
function eachIn(e: Expr | null, what: (e: Expr) => void): void {
  if (e === null) return;
  what(e);
  switch (e.k) {
    case "index":
      eachIn(e.a, what);
      return eachIn(e.index, what);
    case "member":
    case "swizzle":
    case "unary":
    case "convert":
    case "bitcast":
    case "address":
    case "follow":
      return eachIn(e.a, what);
    case "binary":
    case "logical":
      eachIn(e.a, what);
      return eachIn(e.b, what);
    case "make":
    case "call":
    case "builtin":
      for (const a of e.args) eachIn(a, what);
  }
}

/** Every list of statements there is in one, and it itself. */
function eachList(list: Statement[], what: (list: Statement[]) => void): void {
  what(list);
  for (const s of list) {
    if (s.k === "block") eachList(s.body, what);
    else if (s.k === "if") {
      eachList(s.then, what);
      eachList(s.else, what);
    } else if (s.k === "loop") {
      if (s.init !== null) what([s.init]);
      eachList(s.body, what);
      eachList(s.next, what);
    }
  }
}

/** A statement's own expressions, but for those of statements in it. */
function expressionsOf(s: Statement): (Expr | null)[] {
  switch (s.k) {
    case "declare":
      return [s.v.init];
    case "assign":
      return [s.to, s.value];
    case "evaluate":
    case "return":
      return [s.value];
    case "if":
      return [s.test];
    case "loop":
      return [s.test, s.until];
  }
  return [];
}

/** The variable that's one more or one less after a statement; null if that isn't what it does. */
function stepped(s: Statement | undefined, op: string): Variable | null {
  if (s?.k !== "assign" || s.op !== op || s.to.k !== "variable") return null;
  if (s.value.k !== "constant" || s.value.values[0] !== 1) return null;
  return s.to.of;
}

/**
 * Finds arrays that are stacks: what's written is `a[n] = x; n++;`, what's
 * read is `n--; ... a[n] ...`, and n begins from 0 where a does, and is
 * changed by nothing else. Then all that's below n has been written, and
 * what's read is. (To clear one of a ray tracer's for each of its rays took
 * a quarter of the time of all it does.)
 */
function findStacks(body: Statement[]): void {
  const pairs: [a: Variable, n: Variable][] = [];
  const arrays = new Set<Variable>();
  eachList(body, (list) => {
    for (const s of list)
      if (s.k === "declare" && s.v.type.kind === "array" && s.v.indexed)
        arrays.add(s.v);
  });
  if (arrays.size === 0) return;

  // How often each is named, and how often as a stack is.
  const named = new Map<Variable, number>();
  const right = new Map<Variable, number>();
  const count = (m: Map<Variable, number>, v: Variable): void => {
    m.set(v, (m.get(v) ?? 0) + 1);
  };
  /** Those that are changed another way than as a stack's height is. */
  const loose = new Set<Variable>();
  /** `a[n]`: a, if it's that. */
  const top = (e: Expr, n: Variable): Variable | null =>
    e.k === "index" &&
    e.a.k === "variable" &&
    e.index.k === "variable" &&
    e.index.of === n
      ? e.a.of
      : null;
  eachList(body, (list) =>
    list.forEach((s, i) => {
      for (const e of expressionsOf(s))
        eachIn(e, (x) => {
          if (x.k === "variable") count(named, x.of);
          if (x.k !== "address") return;
          let root = x.a;
          while (
            root.k === "member" ||
            root.k === "index" ||
            root.k === "swizzle"
          )
            root = root.a;
          if (root.k === "variable") loose.add(root.of);
        });
      if (s.k === "assign") {
        const up = stepped(list[i + 1], "+");
        const pushed = up !== null && s.op === "" ? top(s.to, up) : null;
        if (pushed !== null) {
          pairs.push([pushed, up!]);
          count(right, pushed);
        }
        if (s.to.k === "variable" && stepped(s, "-") === null) {
          const n = stepped(s, "+");
          const before = list[i - 1];
          const after =
            n !== null && before?.k === "assign" && before.op === ""
              ? top(before.to, n)
              : null;
          if (after === null) loose.add(s.to.of);
        }
      }
      const down = stepped(list[i - 1], "-");
      if (down === null || (s.k !== "declare" && s.k !== "assign")) return;
      const read = s.k === "declare" ? s.v.init! : s.value;
      if (read.effects) return;
      eachIn(read, (x) => {
        const popped = top(x, down);
        if (popped === null) return;
        pairs.push([popped, down]);
        count(right, popped);
      });
    }),
  );
  eachList(body, (list) => {
    for (const s of list) {
      if (s.k !== "declare" || !arrays.has(s.v) || loose.has(s.v)) continue;
      const a = s.v;
      // (It may be named nowhere, if all that had it was folded.)
      if (!right.has(a) || named.get(a) !== right.get(a)) continue;
      if (a.init?.k !== "constant") continue;
      if (a.init.values.some((x) => x !== 0)) continue;
      // (The height of one stack only, or another's would count for it.)
      const n = pairs.find((p) => p[0] === a)![1];
      a.stack =
        pairs.every((p) => (p[0] === a) === (p[1] === n)) &&
        !loose.has(n) &&
        n.init?.k === "constant" &&
        n.init.values[0] === 0 &&
        list.some((other) => other.k === "declare" && other.v === n);
    }
  });
}

export function check(source: string): Checked {
  const c = new Checker(source);
  return { functions: c.functions, wires: c.wires };
}
