// What an operation is besides, by what's known of its operands: something
// there is already, or one that costs less.
import {
  bitsOf,
  constant,
  evaluate,
  FALSE,
  floatOf,
  OPS,
  TRUE,
  u32,
} from "../ir";
import type { Constant, IrType, Node, OpName, Value } from "../ir";

export type OpNode = Extract<Node, { k: "op" }>;
export type Known = {
  /** What a temp is made by, if that's an op. */
  def(v: Value): OpNode | null;
  /** One more op, before the one that's looked at, as good as it can be made. */
  make(op: OpName, args: Value[], type: IrType): Value;
  /**
   * Only what comes to the same bits. Else what WGSL allows, too: the sign of
   * a zero doesn't count, NaN and infinities needn't be thought of, and pow
   * may be products.
   */
  exact: boolean;
};

export const same = (a: Value, b: Value): boolean =>
  a === b ||
  (a.k === "const"
    ? b.k === "const" && a.bits === b.bits && a.type === b.type
    : b.k === "temp" && a.id === b.id);

/** The opposite of a comparison; not of flt and fge, which are both false for NaN. */
const OPPOSITE: Partial<Record<OpName, OpName>> = {
  feq: "fne",
  fne: "feq",
  ieq: "ine",
  ine: "ieq",
  ilt: "ige",
  ige: "ilt",
  ult: "uge",
  uge: "ult",
};
/** Of a whole number, these give that. */
const WHOLE: ReadonlySet<OpName> = new Set<OpName>([
  "ffloor",
  "fceil",
  "ftrunc",
  "fround",
  "i2f",
  "u2f",
]);
/** Of the same operation twice, with a constant each, one is enough. */
const TWICE: ReadonlySet<OpName> = new Set<OpName>([
  "iadd",
  "imul",
  "and",
  "or",
  "xor",
  "imin",
  "imax",
  "umin",
  "umax",
  "fmin",
  "fmax",
]);
const POWERS = [2, 3, 4, 5, 6, 8, 10, 12, 16];

const log2 = (bits: number): number =>
  bits !== 0 && (bits & (bits - 1)) === 0 ? 31 - Math.clz32(bits) : -1;

/** What `op` of `args` is instead, or null: that's all there is to it. Constants are last where operands can be exchanged. */
export function instead(
  op: OpName,
  args: readonly Value[],
  type: IrType,
  known: Known,
): Value | null {
  const { def, make, exact } = known;
  const [a, b, c] = args;
  /** The bits of a constant, else -1. */
  const bits = (v: Value | undefined): number =>
    v !== undefined && v.k === "const" ? v.bits : -1;
  const is = (v: Value | undefined, x: number): boolean =>
    v !== undefined &&
    v.k === "const" &&
    v.bits === (v.type === "f32" ? bitsOf(x) : x >>> 0);
  const isZero = (v: Value | undefined): boolean =>
    is(v, 0) || (v !== undefined && v.type === "f32" && is(v, -0));
  /** The operand of `v`, if it's made by that operation. */
  const of = (v: Value, by: OpName): Value | null => {
    const n = def(v);
    return n !== null && n.op === by ? n.args[0] : null;
  };
  const k = (x: number): Constant => constant(type, x);
  const raw = (b: number): Constant => ({ k: "const", type, bits: b >>> 0 });

  if (args.every((v) => v.k === "const"))
    return raw(evaluate(op, args.map(bits)));

  // An operation on one of two constants is one of two constants.
  if (op !== "select") {
    const at = args.findIndex((v) => v.k !== "const");
    const choice = def(args[at]);
    if (
      choice?.op === "select" &&
      choice.args[1].k === "const" &&
      choice.args[2].k === "const" &&
      args.every((v, i) => i === at || v.k === "const")
    ) {
      const [yes, no] = [1, 2].map((side) =>
        raw(
          evaluate(
            op,
            args.map((v, i) => bits(i === at ? choice.args[side] : v)),
          ),
        ),
      );
      return make("select", [choice.args[0], yes, no], type);
    }
  }
  const first = def(a);
  if (
    TWICE.has(op) &&
    first?.op === op &&
    b.k === "const" &&
    first.args[1].k === "const"
  )
    return make(
      op,
      [first.args[0], raw(evaluate(op, [first.args[1].bits, b.bits]))],
      type,
    );

  switch (op) {
    case "mov":
      return a;
    case "bits": {
      if (a.type === type) return a;
      const inner = of(a, "bits");
      return inner === null ? null : make("bits", [inner], type);
    }

    // ---- floats
    case "fneg":
      return of(a, "fneg");
    case "fabs": {
      const inner = of(a, "fneg") ?? of(a, "fabs");
      return inner === null ? null : make("fabs", [inner], type);
    }
    case "fadd":
      if (is(b, -0) || (!exact && is(b, 0))) return a;
      if (!exact) {
        const [na, nb] = [of(a, "fneg"), of(b, "fneg")];
        if ((na !== null && same(na, b)) || (nb !== null && same(nb, a)))
          return k(0);
      }
      return null;
    case "fmul": {
      if (is(b, 1)) return a;
      if (is(b, -1)) return make("fneg", [a], type);
      if (!exact && isZero(b)) return k(0);
      const [na, nb] = [of(a, "fneg"), of(b, "fneg")];
      if (na !== null && nb !== null) return make("fmul", [na, nb], type);
      if (na !== null && b.k === "const")
        return make("fmul", [na, raw(b.bits ^ 0x80000000)], type);
      return null;
    }
    case "fmad": {
      if (is(b, 1)) return make("fadd", [a, c], type);
      if (is(b, -1)) return make("fadd", [make("fneg", [a], type), c], type);
      if (is(c, -0) || (!exact && is(c, 0))) return make("fmul", [a, b], type);
      if (!exact && isZero(b)) return c;
      if (!exact && a.k === "const" && b.k === "const")
        return make("fadd", [c, k(floatOf(a.bits) * floatOf(b.bits))], type);
      const [na, nb] = [of(a, "fneg"), of(b, "fneg")];
      if (na !== null && nb !== null) return make("fmad", [na, nb, c], type);
      if (na !== null && b.k === "const")
        return make("fmad", [na, raw(b.bits ^ 0x80000000), c], type);
      return null;
    }
    case "fmin":
      if (same(a, b)) return a;
      if (first?.op === "fmax" && is(b, 1) && is(first.args[1], 0))
        return make("fsat", [first.args[0]], type);
      if (first?.op === "fsat" && b.k === "const" && floatOf(b.bits) >= 1)
        return a;
      return null;
    case "fmax":
      if (same(a, b)) return a;
      if (!exact && first?.op === "fmin" && is(b, 0) && is(first.args[1], 1))
        return make("fsat", [first.args[0]], type);
      if (first?.op === "fsat" && b.k === "const" && floatOf(b.bits) <= 0)
        return a;
      return null;
    case "fsat":
      return first?.op === "fsat" ? a : null;
    case "ffloor":
    case "fceil":
    case "ftrunc":
    case "fround":
      return first !== null && WHOLE.has(first.op) ? a : null;
    case "finv": {
      if (exact) return null;
      const root = of(a, "fsqrt");
      if (root !== null) return make("frsq", [root], type);
      return of(a, "finv");
    }
    case "fpow": {
      if (exact || b.k !== "const") return null;
      const n = floatOf(b.bits);
      if (n === 1) return a;
      if (n === 0.5) return make("fsqrt", [a], type);
      if (!POWERS.includes(n)) return null;
      let [all, square]: [Value | null, Value] = [null, a];
      for (let left = n; left > 0; left >>= 1) {
        if (left & 1)
          all = all === null ? square : make("fmul", [all, square], type);
        if (left > 1) square = make("fmul", [square, square], type);
      }
      return all;
    }

    // ---- integers
    case "iadd": {
      if (is(b, 0)) return a;
      const [na, nb] = [of(a, "ineg"), of(b, "ineg")];
      if ((na !== null && same(na, b)) || (nb !== null && same(nb, a)))
        return k(0);
      return null;
    }
    case "imul": {
      if (b.k !== "const") return null;
      if (b.bits === 0) return b;
      if (b.bits === 1) return a;
      if (b.bits === 0xffffffff) return make("ineg", [a], type);
      const n = log2(b.bits);
      if (n > 0) return make("shl", [a, u32(n)], type);
      if (first?.op === "shl" && first.args[1].k === "const") {
        const by = raw(b.bits << (first.args[1].bits & 31));
        return make("imul", [first.args[0], by], type);
      }
      return outOf("imul", first, b);
    }
    case "umulh":
      return is(b, 0) || is(b, 1) ? k(0) : null;
    case "ineg":
      return of(a, "ineg");
    case "iabs": {
      const inner = of(a, "ineg") ?? of(a, "iabs");
      return inner === null ? null : make("iabs", [inner], type);
    }
    case "imin":
    case "imax":
      return same(a, b) ? a : null;
    case "umin":
      if (same(a, b) || is(b, 0xffffffff)) return a;
      return is(b, 0) ? b : null;
    case "umax":
      if (same(a, b) || is(b, 0)) return a;
      return is(b, 0xffffffff) ? b : null;
    case "idiv":
      return is(b, 1) ? a : null;
    case "irem":
      return is(b, 1) ? k(0) : null;
    case "udiv": {
      const n = b.k === "const" ? log2(b.bits) : -1;
      return n < 0 ? null : make("shr", [a, u32(n)], type);
    }
    case "urem": {
      const n = b.k === "const" ? log2(b.bits) : -1;
      return n < 0
        ? null
        : make("and", [a, u32((b as Constant).bits - 1)], type);
    }
    case "and":
      if (same(a, b) || is(b, 0xffffffff)) return a;
      return is(b, 0) ? b : null;
    case "or":
      if (same(a, b) || is(b, 0)) return a;
      return is(b, 0xffffffff) ? b : null;
    case "xor":
      if (same(a, b)) return k(0);
      if (is(b, 0)) return a;
      return is(b, 0xffffffff) ? make("not", [a], type) : null;
    case "not":
      return of(a, "not");
    case "shl":
    case "shr":
    case "asr": {
      if (is(a, 0)) return a;
      if (b.k !== "const") return null;
      const by = b.bits & 31;
      if (by === 0) return a;
      if (by !== b.bits) return make(op, [a, u32(by)], type);
      if (first?.op === op && first.args[1].k === "const") {
        const all = by + (first.args[1].bits & 31);
        if (all < 32 || op === "asr")
          return make(op, [first.args[0], u32(Math.min(all, 31))], type);
        return k(0);
      }
      return op === "shl" ? outOf("shl", first, b) : null;
    }
    case "ubfe":
    case "ibfe": {
      if (b.k !== "const" || c.k !== "const") return null;
      const signed = op === "ibfe";
      const after = 32 - b.bits - c.bits;
      if (after === 0) return make(signed ? "asr" : "shr", [a, b], type);
      if (signed)
        return make(
          "asr",
          [make("shl", [a, u32(after)], type), u32(32 - c.bits)],
          type,
        );
      const mask = u32(0xffffffff >>> (32 - c.bits));
      return make("and", [make("shr", [a, b], type), mask], type);
    }
    case "ieq":
    case "ine":
      if (same(a, b)) return op === "ieq" ? TRUE : FALSE;
      if (first?.op === "iadd" && b.k === "const") {
        const off = first.args[1];
        if (off.k === "const") {
          const goal = { ...b, bits: (b.bits - off.bits) >>> 0 };
          return make(op, [first.args[0], goal], type);
        }
      }
      return null;
    case "ilt":
      return same(a, b) ? FALSE : null;
    case "ige":
      return same(a, b) ? TRUE : null;
    case "ult":
      if (same(a, b) || is(b, 0) || is(a, 0xffffffff)) return FALSE;
      return is(b, 1) ? make("ieq", [a, u32(0)], type) : null;
    case "uge":
      if (same(a, b) || is(b, 0) || is(a, 0xffffffff)) return TRUE;
      return is(b, 1) ? make("ine", [a, u32(0)], type) : null;

    // ---- bools
    case "band":
    case "bor": {
      if (same(a, b)) return a;
      const all = op === "band" ? TRUE : FALSE;
      if (b.k === "const") return same(b, all) ? a : b;
      const [na, nb] = [of(a, "bnot"), of(b, "bnot")];
      if ((na !== null && same(na, b)) || (nb !== null && same(nb, a)))
        return op === "band" ? FALSE : TRUE;
      // (a and (a and b), and the like.)
      for (const [x, y] of [args, [b, a]] as Value[][]) {
        const inner = def(y);
        if (inner?.op === op && inner.args.some((v) => same(v, x))) return y;
      }
      return null;
    }
    case "bxor":
      if (same(a, b)) return FALSE;
      if (b.k !== "const") return null;
      return b.bits === 0 ? a : make("bnot", [a], type);
    case "bnot": {
      const inner = of(a, "bnot");
      if (inner !== null) return inner;
      const opposite = first === null ? undefined : OPPOSITE[first.op];
      return opposite === undefined ? null : make(opposite, first!.args, type);
    }
    case "select": {
      if (a.k === "const") return a.bits !== 0 ? b : c;
      if (same(b, c)) return b;
      const inverse = of(a, "bnot");
      if (inverse !== null) return make("select", [inverse, c, b], type);
      const [yes, no] = [def(b), def(c)];
      if (yes?.op === "select" && same(yes.args[0], a))
        return make("select", [a, yes.args[1], c], type);
      if (no?.op === "select" && same(no.args[0], a))
        return make("select", [a, b, no.args[2]], type);
      if (type !== "bool") return null;
      if (b.k === "const")
        return b.bits !== 0
          ? make("bor", [a, c], type)
          : make("band", [make("bnot", [a], type), c], type);
      if (c.k === "const")
        return c.bits === 0
          ? make("band", [a, b], type)
          : make("bor", [make("bnot", [a], type), b], type);
      return null;
    }
  }
  return null;

  /** (x + c) times or shifted by `by`: x is, and then c is added. */
  function outOf(
    how: "imul" | "shl",
    sum: OpNode | null,
    by: Constant,
  ): Value | null {
    if (sum?.op !== "iadd" || sum.args[1].k !== "const") return null;
    const more = raw(evaluate(how, [sum.args[1].bits, by.bits]));
    return make("iadd", [make(how, [sum.args[0], by], type), more], type);
  }
}

/** The type of what an op gives, but for `bits`. */
export function typeOf(op: OpName, args: readonly Value[]): IrType {
  switch (OPS[op].slice(-1)) {
    case "f":
      return "f32";
    case "b":
      return "bool";
    case "i":
      return "i32";
    case "u":
      return "u32";
  }
  return op === "select" ? args[1].type : args[0].type;
}
