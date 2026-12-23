// WGSL's own functions, of what the hardware has: but for those of textures,
// which are lowering.ts's.
import { WgslError } from "../../virgl/wgsl-parse";
import { constant, float, i32, numberOf, u32 } from "../ir";
import type { OpName, Value } from "../ir";
import type { Maker } from "./maker";

type Vector = readonly Value[];

/** Those that are one operation of one float, by component. */
const SIMPLE: Record<string, OpName> = {
  floor: "ffloor",
  ceil: "fceil",
  trunc: "ftrunc",
  round: "fround",
  fract: "ffract",
  saturate: "fsat",
  sqrt: "fsqrt",
  inverseSqrt: "frsq",
  sin: "fsin",
  cos: "fcos",
  exp2: "fexp2",
  log2: "flog2",
};
/** And those that are a number times it. */
const SCALED: Record<string, number> = {
  radians: Math.PI / 180,
  degrees: 180 / Math.PI,
};
const LIMITS: Record<string, readonly [f: OpName, i: OpName, u: OpName]> = {
  min: ["fmin", "imin", "umin"],
  max: ["fmax", "imax", "umax"],
};
/** atan(t) / t for t from 0 to 1, as a polynomial of t's square, the highest power first: its error is less than 1e-8 before it's rounded. */
const ATAN = [
  0.002766283482, -0.01573124904, 0.04213762346, -0.07456854815, 0.1061837063,
  -0.1419779779, 0.1999187203, -0.3333303671, 0.9999999818,
];

/** The angle of (x, y): atan of the smaller by the greater, which is at most 1, and from that which eighth of a circle it is. */
function angle(m: Maker, y: Value, x: Value): Value {
  const [ax, ay] = [m.do("fabs", x), m.do("fabs", y)];
  const more = m.do("fmax", ax, ay);
  // (0 for the point in the middle.)
  const by = m.do("select", m.do("feq", more, float(0)), float(1), more);
  const t = m.over(m.do("fmin", ax, ay), by);
  const tt = m.do("fmul", t, t);
  let sum: Value = float(ATAN[0]);
  for (const k of ATAN.slice(1)) sum = m.do("fmad", sum, tt, float(k));
  let a = m.do("fmul", sum, t);
  const turned = (when: Value, from: number): Value =>
    m.do("select", when, m.minus(float(from), a), a);
  a = turned(m.do("flt", ax, ay), Math.PI / 2);
  a = turned(m.do("flt", x, float(0)), Math.PI);
  return m.do("select", m.do("flt", y, float(0)), m.do("fneg", a), a);
}

const known = (v: Value, x: number): boolean =>
  v.k === "const" && numberOf(v) === x;

/** What a function of these comes to, component by component. */
export function call(
  m: Maker,
  name: string,
  args: readonly Vector[],
  line: number,
): Value[] {
  const [a, b, c] = args;
  /** By component; a scalar goes with each of a vector's. */
  const each = (what: (x: Value, y: Value, z: Value) => Value): Value[] =>
    a.map((x, i) => what(x, b?.[i] ?? b?.[0], c?.[i] ?? c?.[0]));
  const { type } = a[0];
  const kind = type === "f32" ? 0 : type === "i32" ? 1 : 2;

  const simple = SIMPLE[name];
  if (simple !== undefined) return a.map((x) => m.do(simple, x));
  const scale = SCALED[name];
  if (scale !== undefined) return a.map((x) => m.do("fmul", x, float(scale)));
  const limit = LIMITS[name];
  if (limit !== undefined) return each((x, y) => m.do(limit[kind], x, y));

  switch (name) {
    case "abs":
      if (kind === 2) return [...a];
      return a.map((x) => m.do(kind === 0 ? "fabs" : "iabs", x));
    case "sign":
      return a.map((x) => {
        if (kind === 1) return m.do("imax", m.do("imin", x, i32(1)), i32(-1));
        if (kind === 2) return m.do("umin", x, u32(1));
        const less = m.do("select", m.do("flt", x, float(0)), float(-1), x);
        return m.do("select", m.do("flt", float(0), x), float(1), less);
      });
    case "clamp":
      return each((x, low, high) => {
        if (kind === 0 && known(low, 0) && known(high, 1))
          return m.do("fsat", x);
        const over = m.do(LIMITS.max[kind], x, low);
        return m.do(LIMITS.min[kind], over, high);
      });
    case "mix":
      // x * (1 - z) + y * z: just y where z is 1.
      return each((x, y, z) =>
        m.do("fmad", y, z, m.do("fmad", m.do("fneg", x), z, x)),
      );
    case "fma":
      return each((x, y, z) => m.do("fmad", x, y, z));
    case "step":
      return each((edge, x) => m.one(m.do("fge", x, edge)));
    case "smoothstep":
      return each((low, high, x) => {
        const t = m.do("fsat", m.over(m.minus(x, low), m.minus(high, low)));
        const u = m.do("fmad", t, float(-2), float(3));
        return m.do("fmul", m.do("fmul", t, t), u);
      });
    case "pow":
      return each((x, y) => m.do("fpow", x, y));
    case "exp":
      return a.map((x) => m.do("fexp2", m.do("fmul", x, float(Math.LOG2E))));
    case "log":
      return a.map((x) => m.do("fmul", m.do("flog2", x), float(Math.LN2)));
    case "tan":
      return a.map((x) => m.over(m.do("fsin", x), m.do("fcos", x)));
    case "atan":
      return a.map((x) => angle(m, x, float(1)));
    case "atan2":
      return each((y, x) => angle(m, y, x));
    case "asin":
    case "acos":
      return a.map((x) => {
        // The other side of a triangle: sqrt((1 - x) * (1 + x)).
        const square = m.do(
          "fmul",
          m.minus(float(1), x),
          m.do("fadd", float(1), x),
        );
        const other = m.do("fsqrt", square);
        return name === "asin" ? angle(m, x, other) : angle(m, other, x);
      });
    case "dot":
      return [dot(m, a, b)];
    case "length":
      return [length(m, a)];
    case "distance":
      return [
        length(
          m,
          each((x, y) => m.minus(x, y)),
        ),
      ];
    case "normalize": {
      const by = m.do("frsq", m.dot(a, a));
      return a.map((x) => m.do("fmul", x, by));
    }
    case "cross":
      return [0, 1, 2].map((i) => {
        const [j, k] = [(i + 1) % 3, (i + 2) % 3];
        const less = m.do("fneg", m.do("fmul", a[k], b[j]));
        return m.do("fmad", a[j], b[k], less);
      });
    case "reflect": {
      const twice = m.do("fmul", m.dot(b, a), float(-2));
      return each((x, n) => m.do("fmad", twice, n, x));
    }
    case "faceForward": {
      const is = m.do("flt", m.dot(b, c), float(0));
      return a.map((x) => m.do("select", is, x, m.do("fneg", x)));
    }
    case "select":
      return each((no, yes, test) => m.do("select", test, yes, no));
    case "all":
    case "any": {
      const op = name === "all" ? "band" : "bor";
      return [a.slice(1).reduce((x, y) => m.do(op, x, y), a[0])];
    }
    case "countOneBits":
      return a.map((x) => m.do("popcount", x));
    case "reverseBits":
      return a.map((x) => m.do("bitrev", x));
    case "extractBits": {
      // (What's past the last bit isn't there; and none are 0.)
      const from = m.do("umin", b[0], u32(31));
      const room = m.minus(u32(32), m.do("umin", b[0], u32(32)));
      const count = m.do("umin", c[0], room);
      const none = m.do("ieq", count, u32(0));
      const some = m.do("umax", count, u32(1));
      return a.map((x) => {
        const bits = m.do(kind === 1 ? "ibfe" : "ubfe", x, from, some);
        return m.do("select", none, constant(type, 0), bits);
      });
    }
    case "unpack4x8unorm":
      return [0, 8, 16, 24].map((at) => {
        const byte = m.do("ubfe", a[0], u32(at), u32(8));
        return m.do("fmul", m.do("u2f", byte), float(1 / 255));
      });
    case "unpack4x8snorm":
      return [0, 8, 16, 24].map((at) => {
        const byte = m.do("ibfe", m.bits(a[0], "i32"), u32(at), u32(8));
        const x = m.do("fmul", m.do("i2f", byte), float(1 / 127));
        return m.do("fmax", x, float(-1));
      });
    case "pack4x8unorm": {
      const bytes = a.map((x, i) => {
        const near = m.do("fmad", m.do("fsat", x), float(255), float(0.5));
        return m.do("shl", m.do("f2u", near), u32(8 * i));
      });
      return [bytes.slice(1).reduce((x, y) => m.do("or", x, y), bytes[0])];
    }
  }
  throw new WgslError(line, `${name} isn't supported`);
}

function dot(m: Maker, a: Vector, b: Vector): Value {
  if (a[0].type === "f32") return m.dot(a, b);
  return a
    .map((x, i) => m.do("imul", x, b[i]))
    .reduce((x, y) => m.do("iadd", x, y));
}
const length = (m: Maker, a: Vector): Value =>
  a.length === 1 ? m.do("fabs", a[0]) : m.do("fsqrt", m.dot(a, a));
