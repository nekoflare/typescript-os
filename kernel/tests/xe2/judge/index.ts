// What a shader's text means, worked out from the checked tree itself
// (src/gfx/virgl/wgsl-check.ts) by nobody's compiler: the judge of all that's
// made of it. It has nothing of src/gfx/xe2/'s but the types of inputs and
// outputs.
//
// A value is a list of numbers, one for each component, in the order of its
// type's leaves; a bool's is 0 or 1. Each expression becomes a function that
// works it out (once for a module: shaders are judged for thousands of
// pixels), and each statement one that does it and says how it ended.
import {
  BREAK,
  CONTINUE,
  NEXT,
  RETURN,
} from "../../../src/gfx/virgl/wgsl-check";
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
  toBits,
  unary,
} from "../../../src/gfx/virgl/wgsl-types";
import type { Scalar, Type } from "../../../src/gfx/virgl/wgsl-types";
import type { Input, IrType, Output } from "../../../src/gfx/xe2/ir";
import { key, sampled, texel, word } from "../world";
import type { Given, Result, World } from "../world";

export type JudgeOptions = {
  samples?: 1 | 4;
  /** Turns of loops and calls it may take; it throws then. */
  most?: number;
  /** Texture samples aren't rounded to where the hardware can be between texels. */
  exact?: boolean;
  /**
   * Not 0: every float that's rounded, and every quotient, is off by one in
   * its last place, or isn't, by chance (always the same for a number). A
   * lane that comes out otherwise by that hangs on how things are rounded,
   * which WGSL leaves open: nobody can be blamed for it.
   */
  shaky?: number;
};

type Values = number[];
/** Somewhere in a variable (`at` counts components), or in a buffer (in bytes). */
type Place = { in: Values | Uint32Array; at: number };
type Frame = { vars: (Values | Place)[]; result: Values };
type Work<T> = (f: Frame) => T;

const DISCARDED = { discarded: true };

/** How many numbers a value of a type is. */
const counts = new Map<Type, number>();
function count(t: Type): number {
  let n = counts.get(t);
  if (n === undefined) {
    n = 0;
    for (const l of t.leaves) n += l.n;
    counts.set(t, n);
  }
  return n;
}
const isFloat = (s: Scalar): boolean => s === "f32" || s === "float";

// ---------------------------------------------------------------- one lane's

let world: World;
let steps = 0;
let most = 0;
let exact = false;
let chance = 0;
let privates: Map<Variable, Values>;

const bits = new Uint32Array(1);
const float = new Float32Array(bits.buffer);
let round: (x: number) => number = Math.fround;
function shaken(x: number): number {
  float[0] = x;
  // (Zeros, infinities and whole numbers that are exact stay as they are.)
  return moved(float[0] !== x);
}
/** What `float` has, or one off by one. */
function moved(may: boolean): number {
  chance = (Math.imul(chance, 1664525) + 1013904223) >>> 0;
  const how = chance >>> 30;
  if (how >= 2 && may && Number.isFinite(float[0]))
    bits[0] += how === 2 ? 1 : -1;
  return float[0];
}
/**
 * WGSL lets a quotient be off by 2.5 in its last place, also one that would
 * come out even: a GPU multiplies by what 1 / b is rounded to, and 41 / 41 is
 * then a bit less than 1. Where b is a power of two that's exact.
 */
function quotient(a: number, b: number): number {
  const x = a / b;
  if (round === Math.fround || x === 0) return round(x);
  float[0] = b;
  const even = (bits[0] & 0x7fffff) === 0;
  float[0] = x;
  return moved(!even || float[0] !== x);
}
function step(): void {
  if (++steps > most) throw new Error(`more than ${most} steps`);
}

// ---------------------------------------------------------------- functions of numbers

const nearest = (x: number): number => {
  const down = Math.floor(x);
  if (x - down !== 0.5) return Math.round(x);
  return down % 2 === 0 ? down : down + 1;
};
// (Of a number and a NaN it's the number, as on every GPU.)
const min = (a: number, b: number): number =>
  Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.min(a, b);
const max = (a: number, b: number): number =>
  Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.max(a, b);
const clamp = (x: number, low: number, high: number): number =>
  min(max(x, low), high);
const saturate = (x: number): number => clamp(x, 0, 1);

/** By component, of floats. */
const FLOATS: Record<string, (a: number, b: number, c: number) => number> = {
  acos: Math.acos,
  asin: Math.asin,
  atan: Math.atan,
  ceil: Math.ceil,
  cos: Math.cos,
  degrees: (a) => (a * 180) / Math.PI,
  exp: Math.exp,
  exp2: (a) => 2 ** a,
  floor: Math.floor,
  fract: (a) => a - Math.floor(a),
  inverseSqrt: (a) => 1 / Math.sqrt(a),
  log: Math.log,
  log2: Math.log2,
  radians: (a) => (a * Math.PI) / 180,
  round: nearest,
  saturate,
  sin: Math.sin,
  sqrt: Math.sqrt,
  tan: Math.tan,
  trunc: Math.trunc,
  atan2: Math.atan2,
  pow: (a, b) => a ** b,
  step: (edge, x) => (edge <= x ? 1 : 0),
  fma: (a, b, c) => a * b + c,
  smoothstep: (low, high, x) => {
    const t = saturate((x - low) / (high - low));
    return t * t * (3 - 2 * t);
  },
};
/** Of floats and integers. */
const NUMBERS: Record<string, (a: number, b: number, c: number) => number> = {
  abs: Math.abs,
  sign: Math.sign,
  min,
  max,
  clamp,
};
const BITS: Record<string, (x: number, signed: boolean) => number> = {
  countOneBits: (x) => {
    let n = 0;
    for (let y = x >>> 0; y !== 0; y >>>= 1) n += y & 1;
    return n;
  },
  reverseBits: (x) => {
    let y = 0;
    for (let i = 0; i < 32; i++) y = (y << 1) | ((x >>> i) & 1);
    return y;
  },
  firstLeadingBit: (x, signed) =>
    31 - Math.clz32(signed && x < 0 ? ~x : x) || (x === 0 ? -1 : 0),
  firstTrailingBit: (x) => (x === 0 ? -1 : 31 - Math.clz32(x & -x)),
};

const dot = (a: Values, b: Values): number => {
  let sum = round(a[0] * b[0]);
  for (let i = 1; i < a.length; i++) sum = round(sum + round(a[i] * b[i]));
  return sum;
};
const length = (a: Values): number => round(Math.sqrt(dot(a, a)));
const minus = (a: Values, b: Values): Values =>
  a.map((x, i) => round(x - b[i]));
/** Of vectors (or numbers), as a whole. */
const VECTORS: Record<string, (a: Values, b: Values, c: Values) => Values> = {
  length: (a) => [a.length === 1 ? Math.abs(a[0]) : length(a)],
  distance: (a, b) => [length(minus(a, b))],
  normalize: (a) => {
    const l = length(a);
    return a.map((x) => round(x / l));
  },
  cross: (a, b) =>
    [0, 1, 2].map((i) => {
      const [j, k] = [(i + 1) % 3, (i + 2) % 3];
      return round(round(a[j] * b[k]) - round(a[k] * b[j]));
    }),
  reflect: (a, n) => {
    const twice = round(2 * dot(a, n));
    return a.map((x, i) => round(x - round(twice * n[i])));
  },
  faceForward: (n, i, ref) => (dot(ref, i) < 0 ? n : n.map((x) => -x)),
};

// ---------------------------------------------------------------- expressions

/** Where variables are that aren't the function's own. */
const bufferOf = (v: Variable): (() => Uint32Array) => {
  const at = key(v);
  return () => {
    const b = world.buffers.get(at);
    if (b === undefined) throw new Error(`no buffer at ${at} (${v.name})`);
    return b;
  };
};
const pictureOf = (e: Expr) => {
  const v = (e as Expr & { k: "variable" }).of;
  const p = world.textures.get(key(v));
  if (p === undefined) throw new Error(`no texture at ${key(v)} (${v.name})`);
  return p;
};

const inBuffer = (e: Expr): boolean => {
  if (e.k === "variable")
    return e.of.kind === "uniform" || e.of.kind === "storage";
  if (e.k === "member" || e.k === "index" || e.k === "swizzle")
    return inBuffer(e.a);
  return false;
};
/** Whether it's something that is somewhere, and not only a value. */
function isPlace(e: Expr): boolean {
  if (e.k === "variable")
    return (
      e.of.kind !== "texture" &&
      e.of.kind !== "sampler" &&
      e.type.kind !== "pointer"
    );
  if (e.k === "follow") return true;
  if (e.k === "member" || e.k === "index") return isPlace(e.a);
  return e.k === "swizzle" && e.comps.length === 1 && isPlace(e.a);
}

function placeOf(e: Expr): Work<Place> {
  switch (e.k) {
    case "variable": {
      const v = e.of;
      if (v.kind === "uniform" || v.kind === "storage") {
        const buffer = bufferOf(v);
        return () => ({ in: buffer(), at: 0 });
      }
      if (v.kind === "private") return () => ({ in: privates.get(v)!, at: 0 });
      return (f) => ({ in: f.vars[v.index] as Values, at: 0 });
    }
    case "follow": {
      const a = valueOf(e.a) as unknown as Work<Place>;
      return a;
    }
    case "member": {
      const a = placeOf(e.a);
      const by = inBuffer(e)
        ? e.a.type.members[e.index].offset
        : before(e.a.type, e.index);
      return (f) => {
        const p = a(f);
        return { in: p.in, at: p.at + by };
      };
    }
    case "swizzle": {
      const a = placeOf(e.a);
      const by = e.comps[0] * (inBuffer(e) ? 4 : 1);
      return (f) => {
        const p = a(f);
        return { in: p.in, at: p.at + by };
      };
    }
    case "index": {
      const a = placeOf(e.a);
      const index = valueOf(e.index);
      const t = e.a.type;
      const n =
        t.kind === "matrix" ? t.columns : t.kind === "array" ? t.count : t.n;
      if (inBuffer(e)) {
        // (Whatever's beyond a buffer's end is 0; an array's in the middle of one has what follows it.)
        const by = t.kind === "vector" ? 4 : t.stride;
        return (f) => {
          const p = a(f);
          return { in: p.in, at: (p.at + index(f)[0] * by) >>> 0 };
        };
      }
      const by = count(e.type);
      return (f) => {
        const p = a(f);
        const i = Math.min(Math.max(index(f)[0], 0), n - 1);
        return { in: p.in, at: p.at + i * by };
      };
    }
  }
  throw new Error(`line ${e.line}: ${e.k} is no place`);
}

/** How many numbers are before a struct's nth member. */
function before(t: Type, nth: number): number {
  let by = 0;
  for (let i = 0; i < nth; i++) by += count(t.members[i].type);
  return by;
}
/** One of the function's own variables, or a part of one that's always the same: that needs no place made for it. */
function ownPart(e: Expr): { index: number; at: number } | null {
  if (e.k === "variable") {
    const elsewhere = ["uniform", "storage", "private"].includes(e.of.kind);
    return elsewhere ? null : { index: e.of.index, at: 0 };
  }
  if (e.k !== "member" && e.k !== "swizzle") return null;
  const all = ownPart(e.a);
  if (all === null) return null;
  const by = e.k === "member" ? before(e.a.type, e.index) : e.comps[0];
  return { index: all.index, at: all.at + by };
}

/** What's at a place. */
function reading(e: Expr): Work<Values> {
  const own = isPlace(e) ? ownPart(e) : null;
  if (own !== null) {
    const { index, at } = own;
    const n = count(e.type);
    if (n === 1) return (f) => [(f.vars[index] as Values)[at]];
    return (f) => (f.vars[index] as Values).slice(at, at + n);
  }
  const place = placeOf(e);
  const { type } = e;
  if (inBuffer(e)) {
    const { leaves, offsets } = type;
    return (f) => {
      const { in: from, at } = place(f);
      const out: Values = [];
      for (let i = 0; i < leaves.length; i++)
        for (let c = 0; c < leaves[i].n; c++)
          out.push(
            fromBits(
              leaves[i].scalar,
              word(from as Uint32Array, at + offsets[i] + 4 * c),
            ),
          );
      return out;
    };
  }
  const n = count(type);
  return (f) => {
    const { in: from, at } = place(f);
    if (n === 1) return [from[at]];
    return (from as Values).slice(at, at + n);
  };
}

/** Of two numbers of a type. */
function arithmetic(op: string, s: Scalar): (a: number, b: number) => number {
  if (isFloat(s))
    switch (op) {
      case "+":
        return (a, b) => round(a + b);
      case "-":
        return (a, b) => round(a - b);
      case "*":
        return (a, b) => round(a * b);
      case "/":
        return quotient;
      case "%":
        return (a, b) => round(a - b * Math.trunc(a / b));
    }
  return (a, b) => binary(op, s, a, b);
}

function operation(
  op: string,
  a: Type,
  b: Type,
): (x: Values, y: Values) => Values {
  const f = arithmetic(op, a.scalar);
  if (op === "*" && (a.kind === "matrix" || b.kind === "matrix")) {
    // Rows and columns: a vector on the left is a row, on the right a column.
    if (a.kind !== "scalar" && b.kind !== "scalar") {
      const rows = a.kind === "matrix" ? a.n : 1;
      const inner = b.n;
      const columns = b.kind === "matrix" ? b.columns : 1;
      return (x, y) => {
        const out: Values = [];
        for (let c = 0; c < columns; c++)
          for (let r = 0; r < rows; r++) {
            let sum = 0;
            for (let i = 0; i < inner; i++) {
              const part = round(
                x[a.kind === "matrix" ? i * rows + r : i] * y[c * inner + i],
              );
              sum = i === 0 ? part : round(sum + part);
            }
            out.push(sum);
          }
        return out;
      };
    }
  }
  const [n, m] = [count(a), count(b)];
  if (n === 1 && m === 1) return (x, y) => [f(x[0], y[0])];
  if (n === 1) return (x, y) => y.map((v) => f(x[0], v));
  if (m === 1) return (x, y) => x.map((v) => f(v, y[0]));
  return (x, y) => x.map((v, i) => f(v, y[i]));
}

function valueOf(e: Expr): Work<Values> {
  switch (e.k) {
    case "constant": {
      const { values } = e;
      // (Of no type yet: that's as good as f32 where it's a number that's asked for.)
      return () => values;
    }
    case "variable": {
      const v = e.of;
      if (v.kind === "param" || v.kind === "let")
        return (f) => f.vars[v.index] as Values;
      return reading(e);
    }
    case "member": {
      if (isPlace(e)) return reading(e);
      const a = valueOf(e.a);
      let from = 0;
      for (let i = 0; i < e.index; i++) from += count(e.a.type.members[i].type);
      const to = from + count(e.type);
      return (f) => a(f).slice(from, to);
    }
    case "swizzle": {
      if (isPlace(e)) return reading(e);
      const a = valueOf(e.a);
      const { comps } = e;
      return (f) => {
        const x = a(f);
        return comps.map((c) => x[c]);
      };
    }
    case "index": {
      if (isPlace(e)) return reading(e);
      const a = valueOf(e.a);
      const index = valueOf(e.index);
      const n = count(e.type);
      const all = count(e.a.type) / n;
      return (f) => {
        const x = a(f);
        const i = Math.min(Math.max(index(f)[0], 0), all - 1);
        return x.slice(i * n, i * n + n);
      };
    }
    case "unary": {
      const a = valueOf(e.a);
      const { op } = e;
      const s = e.type.scalar;
      if (op === "-" && isFloat(s)) return (f) => a(f).map((x) => -x);
      return (f) => a(f).map((x) => unary(op, s, x));
    }
    case "binary": {
      const [a, b] = [valueOf(e.a), valueOf(e.b)];
      const f2 = operation(e.op, e.a.type, e.b.type);
      return (f) => {
        const x = a(f);
        return f2(x, b(f));
      };
    }
    case "logical": {
      const [a, b] = [valueOf(e.a), valueOf(e.b)];
      const { and } = e;
      return (f) => {
        const x = a(f);
        return (x[0] !== 0) === and ? b(f) : x;
      };
    }
    case "convert": {
      const a = valueOf(e.a);
      const [from, to] = [e.a.type.scalar, e.type.scalar];
      return (f) => a(f).map((x) => convert(from, to, x));
    }
    case "bitcast": {
      const a = valueOf(e.a);
      const [from, to] = [e.a.type.scalar, e.type.scalar];
      return (f) => a(f).map((x) => fromBits(to, toBits(from, x)));
    }
    case "make": {
      const args = e.args.map(valueOf);
      const n = count(e.type);
      if (args.length === 1 && count(e.args[0].type) === 1 && n > 1)
        return (f) => new Array<number>(n).fill(args[0](f)[0]);
      return (f) => {
        const out: Values = [];
        for (const a of args) for (const x of a(f)) out.push(x);
        return out;
      };
    }
    case "call": {
      const args = e.args.map(valueOf);
      const called = bodyOf(e.f);
      const { variables } = e.f;
      return (f) => {
        step();
        const vars: (Values | Place)[] = new Array(variables);
        for (let i = 0; i < args.length; i++) vars[i] = args[i](f);
        const own: Frame = { vars, result: [] };
        called()(own);
        return own.result;
      };
    }
    case "address":
      return placeOf(e.a) as unknown as Work<Values>;
    case "follow":
      return reading(e);
    case "builtin":
      return builtin(e);
  }
}

function builtin(e: Expr & { k: "builtin" }): Work<Values> {
  const { name, line } = e;
  if (name.startsWith("texture")) return textured(e);
  const args = e.args.map(valueOf);
  const [a, b, c] = args;
  const { scalar } = e.args[0].type;
  if (name in FLOATS) {
    const g = FLOATS[name];
    // (These are exact, or have no more to be off by than what they're given.)
    const plain = ["ceil", "floor", "round", "trunc", "saturate", "step"];
    const off = !plain.includes(name);
    return (f) => {
      const [x, y, z] = [a(f), b?.(f), c?.(f)];
      return x.map((v, i) => {
        const r = g(v, y?.[i], z?.[i]);
        return off ? round(r) : Math.fround(r);
      });
    };
  }
  if (name in NUMBERS) {
    const g = NUMBERS[name];
    return (f) => {
      const [x, y, z] = [a(f), b?.(f), c?.(f)];
      return x.map((v, i) => {
        const r = g(v, y?.[i], z?.[i]);
        // (The least i32 has no other sign.)
        return scalar === "i32" ? r | 0 : r;
      });
    };
  }
  if (name in BITS) {
    const g = BITS[name];
    return (f) =>
      a(f).map((x) => {
        const r = g(x, scalar === "i32");
        return scalar === "i32" ? r | 0 : r >>> 0;
      });
  }
  if (name === "dot" && !isFloat(scalar)) {
    const product = arithmetic("*", scalar);
    const sum = arithmetic("+", scalar);
    return (f) => {
      const [x, y] = [a(f), b(f)];
      return [x.reduce((s, v, i) => sum(s, product(v, y[i])), 0)];
    };
  }
  if (name === "dot") return (f) => [dot(a(f), b(f))];
  if (name in VECTORS) {
    const g = VECTORS[name];
    return (f) => {
      const [x, y] = [a(f), b?.(f)];
      return g(x, y, c?.(f));
    };
  }
  switch (name) {
    case "mix":
      return (f) => {
        const [x, y, t] = [a(f), b(f), c(f)];
        return x.map((v, i) => {
          const k = t[t.length === 1 ? 0 : i];
          return round(round(v * round(1 - k)) + round(y[i] * k));
        });
      };
    case "select":
      return (f) => {
        const [no, yes, which] = [a(f), b(f), c(f)];
        return no.map((v, i) =>
          which[which.length === 1 ? 0 : i] !== 0 ? yes[i] : v,
        );
      };
    case "all":
      return (f) => [a(f).every((x) => x !== 0) ? 1 : 0];
    case "any":
      return (f) => [a(f).some((x) => x !== 0) ? 1 : 0];
    case "unpack4x8unorm":
      return (f) => {
        const [x] = a(f);
        return [0, 8, 16, 24].map((s) => round(((x >>> s) & 255) / 255));
      };
    case "unpack4x8snorm":
      return (f) => {
        const [x] = a(f);
        return [0, 8, 16, 24].map((s) =>
          round(Math.max(-1, ((x << (24 - s)) >> 24) / 127)),
        );
      };
    case "pack4x8unorm":
      return (f) => {
        let x = 0;
        a(f).forEach((v, i) => {
          x |= Math.floor(0.5 + 255 * saturate(v)) << (8 * i);
        });
        return [x >>> 0];
      };
    case "extractBits":
      return (f) => {
        const [x, [from], [n]] = [a(f), b(f), c(f)];
        const at = Math.min(from, 32);
        const many = Math.min(n, 32 - at);
        return x.map((v) => {
          if (many === 0) return 0;
          const top = v << (32 - at - many);
          return scalar === "i32" ? top >> (32 - many) : top >>> (32 - many);
        });
      };
    case "insertBits": {
      const d = args[3];
      return (f) => {
        const [x, y, [from], [n]] = [a(f), b(f), c(f), d(f)];
        const at = Math.min(from, 32);
        const many = Math.min(n, 32 - at);
        const mask = many === 32 ? -1 : at === 32 ? 0 : ((1 << many) - 1) << at;
        return x.map((v, i) => {
          const r = (v & ~mask) | ((y[i] << (at & 31)) & mask);
          return scalar === "i32" ? r : r >>> 0;
        });
      };
    }
  }
  throw new Error(`line ${line}: the judge knows no ${name}`);
}

function textured(e: Expr & { k: "builtin" }): Work<Values> {
  const { name, args, line } = e;
  const { scalar } = args[0].type;
  const as = (list: number[]): Values => list.map((x) => fromBits(scalar, x));
  const more = args
    .slice(1)
    .map((a) =>
      a.k === "variable" && a.of.kind === "sampler" ? () => [] : valueOf(a),
    );
  switch (name) {
    case "textureDimensions":
      return () => {
        const p = pictureOf(args[0]);
        return [p.width, p.height];
      };
    case "textureNumLevels":
      return () => [1];
    case "textureLoad":
      return (f) => {
        const p = pictureOf(args[0]);
        const [[x, y], [level]] = [more[0](f), more[1](f)];
        // (There's one level; of several samples it says which.)
        if (p.samples === 1 && level !== 0) return as([0, 0, 0, 0]);
        return as(texel(p, x, y, level));
      };
    case "textureSample":
    case "textureSampleLevel": {
      const s = (args[1] as Expr & { k: "variable" }).of;
      return (f) => {
        const p = pictureOf(args[0]);
        const [u, v] = more[1](f);
        const how = world.samplers.get(key(s));
        if (how === undefined) throw new Error(`no sampler at ${key(s)}`);
        return as(sampled(p, how.linear, u, v, exact));
      };
    }
  }
  throw new Error(`line ${line}: the judge knows no ${name}`);
}

// ---------------------------------------------------------------- statements

function store(to: Place, x: Values): void {
  const { in: list, at } = to;
  for (let i = 0; i < x.length; i++) list[at + i] = x[i];
}

function statement(s: Statement): Work<number> {
  switch (s.k) {
    case "declare": {
      const init = valueOf(s.v.init!);
      const { index } = s.v;
      // (A variable's own: whatever it was made from isn't changed with it.)
      return (f) => {
        f.vars[index] = init(f).slice();
        return NEXT;
      };
    }
    case "assign": {
      if (s.to.k === "swizzle" && s.to.comps.length > 1)
        throw new Error(`line ${s.line}: several components are no place`);
      const to = placeOf(s.to);
      const value = valueOf(s.value);
      if (s.op === "")
        return (f) => {
          const p = to(f);
          store(p, value(f));
          return NEXT;
        };
      const was = reading(s.to);
      const f2 = operation(s.op, s.to.type, s.value.type);
      return (f) => {
        const p = to(f);
        const x = was(f);
        store(p, f2(x, value(f)));
        return NEXT;
      };
    }
    case "evaluate": {
      const value = valueOf(s.value);
      return (f) => {
        value(f);
        return NEXT;
      };
    }
    case "if": {
      const test = valueOf(s.test);
      const [then, other] = [list(s.then), list(s.else)];
      return (f) => (test(f)[0] !== 0 ? then(f) : other(f));
    }
    case "loop": {
      const init = s.init === null ? null : statement(s.init);
      const test = s.test === null ? null : valueOf(s.test);
      const until = s.until === null ? null : valueOf(s.until);
      const [body, next] = [list(s.body), list(s.next)];
      return (f) => {
        init?.(f);
        for (;;) {
          step();
          if (test !== null && test(f)[0] === 0) return NEXT;
          const how = body(f);
          if (how === BREAK) return NEXT;
          if (how === RETURN) return RETURN;
          next(f);
          if (until !== null && until(f)[0] !== 0) return NEXT;
        }
      };
    }
    case "block":
      return list(s.body);
    case "return": {
      if (s.value === null) return () => RETURN;
      const value = valueOf(s.value);
      return (f) => {
        f.result = value(f);
        return RETURN;
      };
    }
    case "break":
      return () => BREAK;
    case "continue":
      return () => CONTINUE;
    case "discard":
      return () => {
        // (What's after it changes nothing that anybody sees.)
        throw DISCARDED;
      };
  }
}
function list(all: Statement[]): Work<number> {
  const each = all.map(statement);
  if (each.length === 1) return each[0];
  return (f) => {
    for (const s of each) {
      const how = s(f);
      if (how !== NEXT) return how;
    }
    return NEXT;
  };
}

const bodies = new WeakMap<Func, Work<number>>();
/** A function's body, made when it's first called. */
function bodyOf(f: Func): () => Work<number> {
  let own: Work<number> | null = null;
  return () => {
    if (own !== null) return own;
    own = bodies.get(f) ?? list(f.body);
    bodies.set(f, own);
    return own;
  };
}

// ---------------------------------------------------------------- the pipeline

const irOf = (s: Scalar): IrType => s as IrType;

/** What a parameter or a member of one is given by, component by component. */
function inputsOf(type: Type, w: Wire, vertex: boolean): Input[] {
  if (w.builtin === "vertex_index" || w.builtin === "instance_index")
    return [{ kind: w.builtin, type: "u32" }];
  const out: Input[] = [];
  for (let comp = 0; comp < type.n; comp++) {
    const { location } = w;
    const t = irOf(type.scalar);
    if (w.builtin === "position")
      out.push({ kind: "position", comp, type: "f32" });
    else if (w.builtin !== "") throw new Error(`no builtin ${w.builtin}`);
    else if (vertex) out.push({ kind: "attribute", location, comp, type: t });
    else {
      const how =
        w.interpolate === "flat" || t !== "f32"
          ? "flat"
          : w.interpolate === "linear"
            ? "linear"
            : "perspective";
      out.push({ kind: "varying", location, comp, type: t, how });
    }
  }
  return out;
}

type Entry = {
  params: { inputs: Input[]; scalars: Scalar[] }[];
  outputs: Output[];
  /** Which of the result's numbers each output is, and of what type. */
  from: number[];
  scalars: Scalar[];
  body: () => Work<number>;
  variables: number;
};
const entries = new WeakMap<Func, Entry>();

function entryOf(module: Checked, f: Func): Entry {
  const known = entries.get(f);
  if (known !== undefined) return known;
  const vertex = f.stage === "vertex";
  const parts = (type: Type, wire: Wire | null): [Type, Wire][] =>
    type.kind === "struct"
      ? type.members.map((m, i) => [m.type, module.wires.get(type)![i]!])
      : [[type, wire!]];
  const params = f.params.map((p, i) => {
    const all = parts(p.type, f.paramWires[i]);
    const inputs = all.flatMap(([t, w]) => inputsOf(t, w, vertex));
    const scalars = all.flatMap(([t]) => new Array<Scalar>(t.n).fill(t.scalar));
    return { inputs, scalars };
  });
  const found: {
    output: Output;
    from: number;
    scalar: Scalar;
    order: number;
  }[] = [];
  let from = 0;
  for (const [t, w] of f.result === null ? [] : parts(f.result, f.resultWire))
    for (let comp = 0; comp < t.n; comp++, from++) {
      const type = irOf(t.scalar);
      const { location } = w;
      let output: Output;
      let order = location * 4 + comp;
      if (w.builtin === "position") {
        output = { kind: "position", comp, type: "f32" };
        order = comp - 4;
      } else if (w.builtin === "sample_mask") {
        output = { kind: "sample_mask", type: "u32" };
        order = Infinity;
      } else if (w.builtin !== "") throw new Error(`no builtin ${w.builtin}`);
      else
        output = { kind: vertex ? "varying" : "color", location, comp, type };
      found.push({ output, from, scalar: t.scalar, order });
    }
  found.sort((a, b) => a.order - b.order);
  const e: Entry = {
    params,
    outputs: found.map((x) => x.output),
    from: found.map((x) => x.from),
    scalars: found.map((x) => x.scalar),
    body: bodyOf(f),
    variables: f.variables,
  };
  entries.set(f, e);
  return e;
}

const globals = new WeakMap<Checked, Variable[]>();
/** A module's private variables that an entry point may come to. */
function privatesOf(module: Checked): Variable[] {
  let list = globals.get(module);
  if (list !== undefined) return list;
  const all = new Set<Variable>();
  const look = (x: unknown): void => {
    if (Array.isArray(x)) return x.forEach(look);
    if (typeof x !== "object" || x === null) return;
    const node = x as Record<string, unknown>;
    if (node.k === "variable") {
      const v = node.of as Variable;
      if (v.kind === "private") all.add(v);
    } else if (node.k === "declare") look((node.v as Variable).init);
    else
      for (const name in node)
        if (name !== "type" && name !== "f") look(node[name]);
  };
  for (const f of module.functions.values()) look(f.body);
  list = [...all];
  globals.set(module, list);
  return list;
}

/** What it's given and what it ends with, by its declaration: position first, then by location, with all components, and the sample mask last. */
export function interfaceOf(
  module: Checked,
  entryPoint: string,
): { inputs: Input[]; outputs: Output[] } {
  const f = module.functions.get(entryPoint);
  if (f === undefined) throw new Error(`no entry point ${entryPoint}`);
  const { params, outputs } = entryOf(module, f);
  return { inputs: params.flatMap((p) => p.inputs), outputs };
}

/**
 * One lane. Floats are rounded to 32 bits after each operation, as WGSL has
 * it. `outputs` are in the order of a Program's (position first; varyings
 * and colors by location, with all the components they're declared with). With
 * one sample the sample mask is no output, but says whether it's alive.
 */
export function judge(
  module: Checked,
  entryPoint: string,
  given_world: World,
  given: Given,
  options: JudgeOptions = {},
): { outputs: Output[]; result: Result } {
  const f = module.functions.get(entryPoint);
  if (f === undefined) throw new Error(`no entry point ${entryPoint}`);
  const e = entryOf(module, f);
  world = given_world;
  steps = 0;
  most = options.most ?? 2e6;
  exact = options.exact ?? false;
  // (Stirred, so that numbers next to each other have nothing in common.)
  chance = Math.imul((options.shaky ?? 0) ^ 0x5bd1e995, 0x9e3779b1) >>> 0;
  round = options.shaky ? shaken : Math.fround;
  privates = new Map();
  for (const v of privatesOf(module)) {
    const init = v.init as (Expr & { k: "constant" }) | null;
    const zeros = new Array<number>(count(v.type)).fill(0);
    privates.set(v, init === null ? zeros : init.values.slice());
  }
  const vars: (Values | Place)[] = new Array(e.variables);
  e.params.forEach(({ inputs, scalars }, i) => {
    vars[i] = inputs.map((x, k) => fromBits(scalars[k], given(x) >>> 0));
  });
  const one = (options.samples ?? 1) === 1;
  const mask = e.outputs.length - 1;
  const masked = one && e.outputs[mask]?.kind === "sample_mask";
  const outputs = masked ? e.outputs.slice(0, mask) : e.outputs;
  const frame: Frame = { vars, result: [] };
  try {
    e.body()(frame);
  } catch (x) {
    if (x !== DISCARDED) throw x;
    return { outputs, result: { alive: false, outputs: [] } };
  }
  const values = e.from.map((n, i) => toBits(e.scalars[i], frame.result[n]));
  const alive = !masked || (values[mask] & 1) !== 0;
  return {
    outputs,
    result: { alive, outputs: alive ? values.slice(0, outputs.length) : [] },
  };
}
