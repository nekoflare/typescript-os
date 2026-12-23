// Puts instructions into blocks as ir.ts's Builder does, but what can be
// worked out now is: an index that's constant where a function is put, a test
// that's always true. The rest of what makes a program better is optimize/'s.
import {
  Builder,
  constant,
  evaluate,
  float,
  i32,
  numberOf,
  OPS,
  u32,
} from "../ir";
import type { Constant, IrType, OpName, Value } from "../ir";

const TYPES: Record<string, IrType> = {
  f: "f32",
  i: "i32",
  u: "u32",
  b: "bool",
};

const is = (v: Value, x: number): boolean =>
  v.k === "const" && numberOf(v) === x;

export class Maker extends Builder {
  /** An operation's value, or what's the same without it. */
  do(op: OpName, ...args: Value[]): Value {
    if (args.every((a) => a.k === "const")) {
      const bits = evaluate(
        op,
        args.map((a) => (a as Constant).bits),
      );
      // (Where it's one of the operands' type, all of those that matter have it: but a shift's second hasn't.)
      const type =
        TYPES[OPS[op].slice(-1)] ??
        args[op === "shl" ? 0 : args.length - 1].type;
      return { k: "const", type, bits };
    }
    const [a, b] = args;
    switch (op) {
      case "iadd":
        if (is(a, 0)) return b;
        if (is(b, 0)) return a;
        break;
      case "imul":
        if (is(a, 1)) return b;
        if (is(b, 1)) return a;
        break;
      case "shl":
        if (is(b, 0)) return a;
        break;
      case "band":
        if (a.k === "const") return a.bits === 0 ? a : b;
        if (b.k === "const") return b.bits === 0 ? b : a;
        break;
      case "bor":
        if (a.k === "const") return a.bits === 0 ? b : a;
        if (b.k === "const") return b.bits === 0 ? a : b;
        break;
      case "select":
        if (a.k === "const") return a.bits !== 0 ? b : args[2];
        if (b === args[2]) return b;
        break;
    }
    return this.op(op, args);
  }

  /** The same bits as another type (none of them bool). */
  bits(v: Value, type: IrType): Value {
    if (v.type === type) return v;
    if (v.k === "const") return { k: "const", type, bits: v.bits };
    return this.op("bits", [v], type);
  }

  /** a - b, of floats or integers. */
  minus(a: Value, b: Value): Value {
    if (a.type === "f32") return this.do("fadd", a, this.do("fneg", b));
    return this.do("iadd", a, this.do("ineg", b));
  }
  /** a / b, of floats. */
  over(a: Value, b: Value): Value {
    return this.do("fmul", a, this.do("finv", b));
  }
  /** An integer, so many times. */
  times(v: Value, n: number): Value {
    const shift = Math.log2(n);
    if (Number.isInteger(shift)) return this.do("shl", v, u32(shift));
    return this.do("imul", v, v.type === "i32" ? i32(n) : u32(n));
  }
  /** The sum of the products of floats. */
  dot(a: readonly Value[], b: readonly Value[]): Value {
    let sum = this.do("fmul", a[0], b[0]);
    for (let i = 1; i < a.length; i++) sum = this.do("fmad", a[i], b[i], sum);
    return sum;
  }

  /** Whether an integer divisor is one the hardware must not be given, as WGSL says what comes of it; else null. */
  private bad(a: Value, b: Value): Value {
    const none = this.do("ieq", b, constant(b.type, 0));
    if (b.type === "u32") return none;
    const one = this.do("ieq", b, i32(-1));
    if (one.k === "const" && one.bits === 0) return none;
    const least = this.do("ieq", a, i32(-0x80000000));
    return this.do("bor", none, this.do("band", least, one));
  }
  /** Integers: a / 0 is a, and the rest 0; and so with the least there is by -1. */
  divide(a: Value, b: Value, rest: boolean): Value {
    const signed = a.type === "i32";
    if (!signed && b.k === "const" && b.bits !== 0) {
      const shift = Math.log2(b.bits);
      if (Number.isInteger(shift))
        return rest
          ? this.do("and", a, u32(b.bits - 1))
          : this.do("shr", a, u32(shift));
    }
    // (By 1 it's just that.)
    const by = this.do("select", this.bad(a, b), constant(b.type, 1), b);
    if (signed) return this.do(rest ? "irem" : "idiv", a, by);
    return this.do(rest ? "urem" : "udiv", a, by);
  }

  /** From one type to another, as WGSL's constructors do it. */
  convert(v: Value, to: IrType): Value {
    const from = v.type;
    if (from === to) return v;
    if (to === "bool")
      return this.do(from === "f32" ? "fne" : "ine", v, constant(from, 0));
    if (from === "bool")
      return this.do("select", v, constant(to, 1), constant(to, 0));
    if (to === "f32") return this.do(from === "i32" ? "i2f" : "u2f", v);
    if (from === "f32") return this.do(to === "i32" ? "f2i" : "f2u", v);
    return this.bits(v, to);
  }

  /** WGSL's operators, but && and ||, of a component each. */
  binary(op: string, a: Value, b: Value): Value {
    const kind = a.type === "f32" ? 0 : a.type === "i32" ? 1 : 2;
    switch (op) {
      // (a > b is b < a, and so also where one is no number.)
      case ">":
        return this.do(LESS[kind], b, a);
      case "<":
        return this.do(LESS[kind], a, b);
      case ">=":
        return this.do(LEAST[kind], a, b);
      case "<=":
        return this.do(LEAST[kind], b, a);
    }
    if (a.type === "bool") {
      if (op === "&") return this.do("band", a, b);
      if (op === "|") return this.do("bor", a, b);
      const other = this.do("bxor", a, b);
      return op === "!=" ? other : this.do("bnot", other);
    }
    if (op === "-") return this.minus(a, b);
    if (a.type === "f32")
      switch (op) {
        case "+":
          return this.do("fadd", a, b);
        case "*":
          return this.do("fmul", a, b);
        case "/":
          return this.over(a, b);
        case "%": {
          const whole = this.do("ftrunc", this.over(a, b));
          return this.do("fmad", this.do("fneg", b), whole, a);
        }
        case "==":
          return this.do("feq", a, b);
        default:
          return this.do("fne", a, b);
      }
    switch (op) {
      case "/":
      case "%":
        return this.divide(a, b, op === "%");
      case ">>":
        return this.do(a.type === "i32" ? "asr" : "shr", a, b);
    }
    return this.do(WHOLE[op], a, b);
  }

  unary(op: string, a: Value): Value {
    if (op === "!") return this.do("bnot", a);
    if (op === "~") return this.do("not", a);
    return this.do(a.type === "f32" ? "fneg" : "ineg", a);
  }

  /** Whether a condition is so: 1 or 0, as a float. */
  one(test: Value): Value {
    return this.do("select", test, float(1), float(0));
  }
}

const LESS: OpName[] = ["flt", "ilt", "ult"];
const LEAST: OpName[] = ["fge", "ige", "uge"];
const WHOLE: Record<string, OpName> = {
  "+": "iadd",
  "*": "imul",
  "&": "and",
  "|": "or",
  "^": "xor",
  "<<": "shl",
  "==": "ieq",
  "!=": "ine",
};
