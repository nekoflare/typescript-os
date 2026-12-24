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

const raw = (type: IrType, bits: number): Constant => ({
  k: "const",
  type,
  bits: bits >>> 0,
});
/** What an operation whose operands are all constants comes to. */
function folded(op: OpName, args: readonly Value[], type: IrType): Constant {
  const bits: number[] = [];
  for (let i = 0; i < args.length; i++) bits.push((args[i] as Constant).bits);
  return raw(type, evaluate(op, bits));
}
/** Whether it's the constant `x`; not what's another zero. */
const is = (v: Value, x: number): boolean =>
  v.k === "const" && v.bits === (v.type === "f32" ? bitsOf(x) : x >>> 0);
const isZero = (v: Value): boolean =>
  v.k === "const" &&
  (v.bits === 0 || (v.type === "f32" && v.bits === 0x80000000));

type Instead = (
  op: OpName,
  args: readonly Value[],
  type: IrType,
) => Value | null;
/**
 * What tells of `op` of `args` what it is instead, or null: that's all there
 * is to it. Constants are last where operands can be exchanged. (It's asked
 * about every operation, again and again: so its parts are made here, once.)
 */
export function algebra({ def, make, exact }: Known): Instead {
  /** The operand of `v`, if it's made by that operation. */
  const of = (v: Value, by: OpName): Value | null => {
    const n = def(v);
    return n !== null && n.op === by ? n.args[0] : null;
  };

  /** An operation on one of two constants (the operand `at`) is one of two constants. */
  function ofChoice(
    op: OpName,
    args: readonly Value[],
    type: IrType,
    at: number,
    choice: OpNode,
  ): Value {
    const by = (side: Value): Value =>
      folded(
        op,
        args.map((v, i) => (i === at ? side : v)),
        type,
      );
    const [test, yes, no] = choice.args;
    return make("select", [test, by(yes), by(no)], type);
  }

  /** (x + c) times or shifted by `by`: x is, and then c is added. */
  function outOf(
    how: "imul" | "shl",
    sum: OpNode | null,
    by: Constant,
    type: IrType,
  ): Value | null {
    if (sum?.op !== "iadd" || sum.args[1].k !== "const") return null;
    const more = raw(type, evaluate(how, [sum.args[1].bits, by.bits]));
    return make("iadd", [make(how, [sum.args[0], by], type), more], type);
  }

  return function instead(op, args, type) {
    const n = args.length;
    const a = args[0];
    const b = args[1];
    const c = args[2];
    const first = def(a);
    // How many aren't constants, and which one that is if there's one.
    let others = 0;
    let at = 0;
    if (a.k !== "const") others++;
    if (n > 1 && b.k !== "const") {
      others++;
      at = 1;
    }
    if (n > 2 && c.k !== "const") {
      others++;
      at = 2;
    }
    if (others === 0) return folded(op, args, type);
    if (others === 1 && op !== "select") {
      const choice = at === 0 ? first : def(args[at]);
      if (
        choice !== null &&
        choice.op === "select" &&
        choice.args[1].k === "const" &&
        choice.args[2].k === "const"
      )
        return ofChoice(op, args, type, at, choice);
    }
    if (
      first !== null &&
      first.op === op &&
      TWICE.has(op) &&
      b.k === "const" &&
      first.args[1].k === "const"
    )
      return make(
        op,
        [first.args[0], raw(type, evaluate(op, [first.args[1].bits, b.bits]))],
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
            return constant(type, 0);
        }
        return null;
      case "fmul": {
        if (is(b, 1)) return a;
        if (is(b, -1)) return make("fneg", [a], type);
        if (!exact && isZero(b)) return constant(type, 0);
        const [na, nb] = [of(a, "fneg"), of(b, "fneg")];
        if (na !== null && nb !== null) return make("fmul", [na, nb], type);
        if (na !== null && b.k === "const")
          return make("fmul", [na, raw(type, b.bits ^ 0x80000000)], type);
        return null;
      }
      case "fmad": {
        if (is(b, 1)) return make("fadd", [a, c], type);
        if (is(b, -1)) return make("fadd", [make("fneg", [a], type), c], type);
        if (is(c, -0) || (!exact && is(c, 0)))
          return make("fmul", [a, b], type);
        if (!exact && isZero(b)) return c;
        if (!exact && a.k === "const" && b.k === "const")
          return make(
            "fadd",
            [c, constant(type, floatOf(a.bits) * floatOf(b.bits))],
            type,
          );
        const [na, nb] = [of(a, "fneg"), of(b, "fneg")];
        if (na !== null && nb !== null) return make("fmad", [na, nb, c], type);
        if (na !== null && b.k === "const")
          return make("fmad", [na, raw(type, b.bits ^ 0x80000000), c], type);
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
          return constant(type, 0);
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
          const by = raw(type, b.bits << (first.args[1].bits & 31));
          return make("imul", [first.args[0], by], type);
        }
        return outOf("imul", first, b, type);
      }
      case "umulh":
        return is(b, 0) || is(b, 1) ? constant(type, 0) : null;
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
        return is(b, 1) ? constant(type, 0) : null;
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
        if (same(a, b)) return constant(type, 0);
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
          return constant(type, 0);
        }
        return op === "shl" ? outOf("shl", first, b, type) : null;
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
        return opposite === undefined
          ? null
          : make(opposite, first!.args, type);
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
  };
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
