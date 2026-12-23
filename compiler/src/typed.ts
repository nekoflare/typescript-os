// Typed expressions: numbers as C doubles and int32s between operators.
//
// `texpr` compiles an expression to a `Val`: a boxed jsval as usual, or an
// unboxed `double` or `int32_t` when the expression is known to give a
// number (an arithmetic or bitwise operator, a numeric local; see
// numeric.ts). An operator takes its operands in whatever form they come,
// converts them (ToNumber or ToInt32, in order, after both are evaluated,
// as the spec does) and leaves its result unboxed; values are boxed only
// where they leave typed code. Comparisons of numbers branch on doubles
// directly.
import { type Node, literalKind, strip, walk } from "./ast.ts";
import {
  type Binding,
  type View,
  Compiler,
  TA_NAMES,
  hasView,
  hoistVars,
  paramItems,
  readBinding,
} from "./codegen.ts";
import { BINARY } from "./expr.ts";
import { MATH_LIBM, type Names, alwaysNumber, isNum, mathCall, neverBig } from "./numeric.ts";
import type { Sym } from "./scope.ts";
import { patternIds } from "./scope.ts";
import type { CType } from "./cbuild.ts";
import { f64 } from "./value.ts";

export type Val =
  | { k: "boxed"; v: string }
  | { k: "f64"; v: string }
  | { k: "i32"; v: string }
  /**
   * An integer in an int64_t, known to lie in [lo, hi] within ±2^53, where
   * doubles are exact: the same value the double arithmetic gives, never
   * -0. Integer math stays in integer registers this way (the idea of
   * SpiderMonkey's range analysis and JavaScriptCore's Int52).
   */
  | { k: "int"; v: string; lo: number; hi: number };

/** The largest magnitude an `int` may have: every integer up to it is a double. */
const EXACT = 2 ** 53;
const I32_MIN = -(2 ** 31);
const I32_MAX = 2 ** 31 - 1;

/** The element type of each kind (may_alias, compiled.h), and whether it is a signed integer. */
const TA_TYPES: [string, boolean][] = [
  ["jsosc_i8", true],
  ["jsosc_u8", false],
  ["jsosc_u8", false],
  ["jsosc_i16", true],
  ["jsosc_u16", false],
  ["jsosc_i32", true],
  ["jsosc_u32", false],
  ["jsosc_f32", false],
  ["jsosc_f64", false],
];
const UINT8_CLAMPED = 2;
const FLOAT32 = 7;
const FLOAT64 = 8;
/**
 * The kinds a body gets a copy of its own for (`versionedBody`): not
 * Int8Array or Uint8ClampedArray, which hardly anything uses; those take
 * the copy with dynamic views.
 */
const KIND_COPIES = [1, 3, 4, 5, 6, FLOAT32, FLOAT64];

/** An int64 constant. */
function i64c(n: number): string {
  return `((int64_t)${n})`;
}

/** A member expression's key in sets (a[i][j]'s two share a start). */
function spanKey(n: Node): string {
  return `${n.start}:${n.end}`;
}

declare module "./codegen.ts" {
  interface Compiler {
    names(cx: FnCtx): Names;
    numFn(cx: FnCtx, id: Node): number | null;
    numericBinding(cx: FnCtx, id: Node): Binding | null;
    boxVal(cx: FnCtx, v: Val): string;
    asI64(cx: FnCtx, v: Val): string;
    readNumeric(cx: FnCtx, b: Binding): Val;
    writeNumeric(cx: FnCtx, b: Binding, v: Val): void;
    asInt(cx: FnCtx, v: Val): [string, number, number] | null;
    asF64(cx: FnCtx, v: Val): string;
    asI32(cx: FnCtx, v: Val): string;
    texpr(cx: FnCtx, e: Node): Val;
    tryTexpr(cx: FnCtx, e: Node): Val | null;
    tryTexprAt(cx: FnCtx, e: Node): Val | null;
    tbinary(cx: FnCtx, op: string, l: Val, r: Val): Val;
    intBinary(cx: FnCtx, op: string, l: Val, r: Val): Val | null;
    sdkView(cx: FnCtx, w: string): { data: string; len: string };
    viewModule(cx: FnCtx, global: string, name: string, kind: number): View;
    viewOf(cx: FnCtx, obj: Node): [View, Binding] | null;
    viewIndex(cx: FnCtx, view: View, k: Val): [string, string];
    viewData(cx: FnCtx, view: View): string;
    perKind(cx: FnCtx, view: View, each: (kind: number) => void): void;
    viewRead(cx: FnCtx, view: View, b: Binding, key: Node): string;
    viewStore(cx: FnCtx, view: View, i: string, v: Val): void;
    viewAssign(cx: FnCtx, view: View, b: Binding, key: Node, op: string, right: Node): Val;
    viewAssignAt(cx: FnCtx, view: View, i: string, op: string, right: Node): Val;
    viewGet(cx: FnCtx, view: View, b: Binding, k: Val, boxed: boolean): string;
    viewValue(cx: FnCtx, view: View, i: string): Val;
    viewElem(cx: FnCtx, view: View, i: string): string;
    invariant(cx: FnCtx, e: Node, reads: string[]): boolean;
    invariantValue(cx: FnCtx, e: Node): string;
    exact(cx: FnCtx, name: string, at: number): Binding | null;
    uncheckedIndex(cx: FnCtx, m: Node): string | null;
    countedCopy(cx: FnCtx, s: Node, name: string, si: string, lim: string, join: string, unchecked: Set<string> | null): void;
    setIntSlot(cx: FnCtx, name: string, slot: string | null): void;
    tryMathCall(cx: FnCtx, call: Node): Val | null;
    tryInline(cx: FnCtx, call: Node): Val | null;
  }
}

const proto = Compiler.prototype;

/** How `isNum` sees identifiers here, with the bindings visible here. */
proto.names = function (cx) {
  return {
    num: (id) => {
      const b = cx.resolve(id.name, id.start);
      return !!b && b.numeric && b.init === "yes";
    },
    global: (id) => cx.resolve(id.name, id.start) === null,
    view: (id) => {
      const b = cx.resolve(id.name, id.start);
      return !!b && hasView(b);
    },
    call: (id) => this.numFn(cx, id),
  };
};

/** Whether `e` is a number, with the bindings visible here. */
proto.isNum = function (cx, e) {
  return isNum(e, this.names(cx));
};

/** `numFns`' parameter count for a call of `id`, if it's one of those functions (resolved here: not shadowed). */
proto.numFn = function (cx, id) {
  const b = cx.resolve(id.name, id.start);
  if (!b || b.direct?.k !== "function" || !b.sym) return null;
  return this.numFns.get(b.sym) ?? null;
};

/** A numeric local that this code may read and write directly. */
proto.numericBinding = function (cx, id) {
  const b = cx.resolve(id.name, id.start);
  return b && b.numeric && b.init === "yes" && !b.constant && !b.intSlot ? b : null;
};

proto.boxVal = function (cx, v) {
  switch (v.k) {
    case "boxed":
      return v.v;
    case "f64":
      return cx.fb.value("jsval", `jsosc_box(${v.v})`);
    case "i32":
    case "int":
      return cx.fb.value("jsval", `jsosc_double_bits((double)${v.v})`);
  }
};

/** `v` as an int64_t, for an integer slot: exact, as the range analysis proved every value stored there an integer in range. */
proto.asI64 = function (cx, v) {
  if (v.k === "int") return v.v;
  if (v.k === "i32") return cx.fb.value("int64_t", `(int64_t)${v.v}`);
  return cx.fb.value("int64_t", `(int64_t)${this.asF64(cx, v)}`);
};

/** A numeric binding's value. */
proto.readNumeric = function (cx, b) {
  if (b.intRange) return { k: "int", v: cx.fb.value("int64_t", b.ptr), lo: b.intRange[0], hi: b.intRange[1] };
  return { k: "f64", v: cx.fb.value("double", b.ptr) };
};

/** Store `v` into numeric binding `b`'s slot. */
proto.writeNumeric = function (cx, b, v) {
  if (b.intRange) cx.fb.emit(`${b.ptr} = ${this.asI64(cx, v)};`);
  else cx.fb.emit(`${b.ptr} = ${this.asF64(cx, v)};`);
};

/** `v` as an integer with bounds, if it is one (an int32 is). */
proto.asInt = function (cx, v) {
  if (v.k === "int") return [v.v, v.lo, v.hi];
  if (v.k === "i32") return [cx.fb.value("int64_t", `(int64_t)${v.v}`), I32_MIN, I32_MAX];
  return null;
};

/** ToNumber. */
proto.asF64 = function (cx, v) {
  switch (v.k) {
    case "f64":
      return v.v;
    case "i32":
    case "int":
      return cx.fb.value("double", `(double)${v.v}`);
    case "boxed":
      return cx.fb.value("double", `jsosf_to_double(${v.v})`);
  }
};

/** ToInt32. */
proto.asI32 = function (cx, v) {
  switch (v.k) {
    case "i32":
      return v.v;
    case "int":
      return cx.fb.value("int32_t", `(int32_t)(uint32_t)(uint64_t)${v.v}`);
    case "f64":
      return cx.fb.value("int32_t", `jsosf_f64_to_i32(${v.v})`);
    case "boxed":
      return cx.fb.value("int32_t", `jsosf_to_i32(${v.v})`);
  }
};

proto.texpr = function (cx, e) {
  return this.tryTexpr(cx, e) ?? { k: "boxed", v: this.expr(cx, e) };
};

/** The typed form of `e`, if it has one (else nothing is evaluated). */
proto.tryTexpr = function (cx, e) {
  const before = this.debugAt(cx, e.start);
  try {
    return this.tryTexprAt(cx, e);
  } finally {
    cx.fb.loc = before;
  }
};

proto.tryTexprBoxed = function (cx, e) {
  const v = this.tryTexpr(cx, e);
  return v === null ? null : this.boxVal(cx, v);
};

proto.texprF64 = function (cx, e) {
  return this.asF64(cx, this.texpr(cx, e));
};

proto.tryTexprAt = function (cx, e) {
  const fb = cx.fb;
  e = strip(e);
  switch (e.type) {
    case "Literal": {
      if (literalKind(e) !== "number") return null;
      const x: number = e.value;
      if (Number.isInteger(x) && Math.abs(x) <= EXACT && !Object.is(x, -0)) return { k: "int", v: i64c(x), lo: x, hi: x };
      return { k: "f64", v: f64(x) };
    }
    case "Identifier": {
      const b = cx.resolve(e.name, e.start);
      if (!b || !b.numeric || b.init !== "yes") return null;
      if (b.intSlot) return { k: "i32", v: fb.value("int32_t", b.intSlot) };
      if (b.intRange) return { k: "int", v: fb.value("int64_t", b.ptr), lo: b.intRange[0], hi: b.intRange[1] };
      return { k: "f64", v: fb.value("double", b.ptr) };
    }
    case "BinaryExpression": {
      // Numbers only: an operand that isn't a BigInt rules out the other
      // being one (numeric.ts); else the generic operator.
      if (e.operator === "**" || !this.isNum(cx, e)) return null;
      const l = this.texpr(cx, e.left);
      const r = this.texpr(cx, e.right);
      return this.tbinary(cx, e.operator, l, r);
    }
    case "UnaryExpression":
      switch (e.operator) {
        case "-": {
          if (!neverBig(e.argument, this.names(cx))) return null;
          const v = this.texpr(cx, e.argument);
          // -x of an integer that can't be 0 (which would give -0).
          if (v.k === "int" && (v.lo > 0 || v.hi < 0)) return { k: "int", v: fb.value("int64_t", `-${v.v}`), lo: -v.hi, hi: -v.lo };
          return { k: "f64", v: fb.value("double", `-${this.asF64(cx, v)}`) };
        }
        case "+":
          return { k: "f64", v: this.asF64(cx, this.texpr(cx, e.argument)) };
        case "~": {
          if (!neverBig(e.argument, this.names(cx))) return null;
          const i = this.asI32(cx, this.texpr(cx, e.argument));
          return { k: "i32", v: fb.value("int32_t", `~${i}`) };
        }
      }
      return null;
    case "UpdateExpression": {
      if (e.argument.type !== "Identifier") return null;
      const b = this.numericBinding(cx, e.argument);
      if (!b) return null;
      const op = e.operator === "++" ? "+" : "-";
      if (b.intRange) {
        // In range by the analysis, which saw this update.
        const old = fb.value("int64_t", b.ptr);
        const nw = fb.value("int64_t", `${old} ${op} 1`);
        fb.emit(`${b.ptr} = ${nw};`);
        return { k: "int", v: e.prefix ? nw : old, lo: b.intRange[0], hi: b.intRange[1] };
      }
      const old = fb.value("double", b.ptr);
      const nw = fb.value("double", `${old} ${op} 1.0`);
      fb.emit(`${b.ptr} = ${nw};`);
      return { k: "f64", v: e.prefix ? nw : old };
    }
    case "CallExpression":
      return this.tryMathCall(cx, e) ?? this.tryInline(cx, e);
    case "MemberExpression": {
      if (!e.computed || e.optional || e.property.type === "PrivateIdentifier" || !this.isNum(cx, e.property)) return null;
      const vb = this.viewOf(cx, e.object);
      if (!vb) return null;
      const [view, b] = vb;
      const i = this.uncheckedIndex(cx, e);
      return i !== null ? this.viewValue(cx, view, i) : { k: "f64", v: this.viewRead(cx, view, b, e.property) };
    }
    case "AssignmentExpression": {
      const op: string = e.operator;
      const left = e.left;
      if (left.type === "MemberExpression" && left.computed) {
        let numericOp: boolean;
        if (op === "=") numericOp = true;
        else {
          const bop = op.slice(0, -1);
          numericOp = (alwaysNumber(bop) && bop !== "**") || (bop === "+" && neverBig(e.right, this.names(cx)));
        }
        if (left.optional || !numericOp || !this.isNum(cx, left.property)) return null;
        const vb = this.viewOf(cx, left.object);
        if (!vb) return null;
        const [view, b] = vb;
        const i = this.uncheckedIndex(cx, left);
        return i !== null ? this.viewAssignAt(cx, view, i, op, e.right) : this.viewAssign(cx, view, b, left.property, op, e.right);
      }
      if (left.type !== "Identifier") return null;
      const b = this.numericBinding(cx, left);
      if (!b) return null;
      let v: Val;
      if (op === "=") v = this.texpr(cx, e.right);
      else if (op === "+=" && !neverBig(e.right, this.names(cx))) return null;
      else {
        const bop = op.slice(0, -1);
        if (!((alwaysNumber(bop) && bop !== "**") || bop === "+")) return null;
        const old = this.readNumeric(cx, b);
        const r = this.texpr(cx, e.right);
        v = this.tbinary(cx, bop, old, r);
      }
      this.writeNumeric(cx, b, v);
      return v;
    }
  }
  return null;
};

/** A numeric binary operator on evaluated operands. */
proto.tbinary = function (cx, op, l0, r0) {
  const fb = cx.fb;
  // A boxed operand is ToNumeric'd now: a BigInt meeting a number is a
  // TypeError (`>>>` has its own).
  const conv = op === ">>>" ? "ushr" : "mix";
  const unbox = (v: Val): Val => (v.k === "boxed" ? { k: "f64", v: fb.value("double", `jsosf_to_double_${conv}(${v.v})`) } : v);
  const l = unbox(l0);
  const r = unbox(r0);
  const i = this.intBinary(cx, op, l, r);
  if (i) return i;
  const float = (o: string): Val => {
    const x = this.asF64(cx, l);
    const y = this.asF64(cx, r);
    return { k: "f64", v: fb.value("double", `${x} ${o} ${y}`) };
  };
  const int = (expr: (x: string, y: string) => string, count: boolean): string => {
    const x = this.asI32(cx, l);
    let y = this.asI32(cx, r);
    if (count) y = fb.value("int32_t", `${y} & 31`);
    return fb.value("int32_t", expr(x, y));
  };
  switch (op) {
    case "+":
    case "-":
    case "*":
    case "/":
      return float(op);
    case "%": {
      const x = this.asF64(cx, l);
      const y = this.asF64(cx, r);
      return { k: "f64", v: fb.value("double", `jsosf_fmod(${x}, ${y})`) };
    }
    case "**": {
      // The runtime's pow: ECMAScript's cases (NaN ** 0, 1 ** Infinity) aren't C's.
      const x = this.asF64(cx, l);
      const y = this.asF64(cx, r);
      return { k: "f64", v: fb.value("double", `jsos_pow(${x}, ${y})`) };
    }
    case "&":
    case "|":
    case "^":
      return { k: "i32", v: int((x, y) => `${x} ${op} ${y}`, false) };
    case "<<":
      return { k: "i32", v: int((x, y) => `(int32_t)((uint32_t)${x} << ${y})`, true) };
    case ">>":
      return { k: "i32", v: int((x, y) => `${x} >> ${y}`, true) };
    case ">>>": {
      const u = int((x, y) => `(int32_t)((uint32_t)${x} >> ${y})`, true);
      return { k: "f64", v: fb.value("double", `(double)(uint32_t)${u}`) };
    }
  }
  throw new Error(`not a numeric operator: ${op}`);
};

/**
 * `op` on two integers with bounds, in integer registers, when the result is
 * the exact one the double arithmetic gives: within ±2^53, and (for `*`,
 * `%`) never -0.
 */
proto.intBinary = function (cx, op, l, r) {
  const fb = cx.fb;
  const isInt = (v: Val) => v.k === "int" || v.k === "i32";
  switch (op) {
    case "+":
    case "-":
    case "*": {
      if (!isInt(l) || !isInt(r)) return null;
      const [a, alo0, ahi0] = this.asInt(cx, l)!;
      const [b, blo0, bhi0] = this.asInt(cx, r)!;
      const [alo, ahi, blo, bhi] = [alo0, ahi0, blo0, bhi0].map(BigInt);
      let lo: bigint;
      let hi: bigint;
      if (op === "+") [lo, hi] = [alo + blo, ahi + bhi];
      else if (op === "-") [lo, hi] = [alo - bhi, ahi - blo];
      else {
        // 0 times a negative number is -0: rule it out.
        const zero = (x: bigint, y: bigint) => x <= 0n && y >= 0n;
        if ((zero(alo, ahi) && blo < 0n) || (zero(blo, bhi) && alo < 0n)) return null;
        const p = [alo * blo, alo * bhi, ahi * blo, ahi * bhi];
        lo = p.reduce((x, y) => (x < y ? x : y));
        hi = p.reduce((x, y) => (x > y ? x : y));
      }
      if (lo < -BigInt(EXACT) || hi > BigInt(EXACT)) return null;
      // A result that fits in 32 bits is computed in 32 bits (+, - and *
      // wrap modulo 2^32, so its bits are right) and then extended: narrow
      // operations the C compiler vectorises in 32-bit lanes.
      let v: string;
      const narrow = `((uint32_t)${a} ${op} (uint32_t)${b})`;
      if (lo >= 0n && hi <= 0xffffffffn) v = fb.value("int64_t", `(int64_t)(uint32_t)${narrow}`);
      else if (lo >= BigInt(I32_MIN) && hi <= BigInt(I32_MAX)) v = fb.value("int64_t", `(int64_t)(int32_t)${narrow}`);
      else v = fb.value("int64_t", `${a} ${op} ${b}`);
      return { k: "int", v, lo: Number(lo), hi: Number(hi) };
    }
    case "%": {
      // x % y with x >= 0 and y > 0: never -0, and the integer remainder.
      if (l.k !== "int" || r.k !== "int" || l.lo < 0 || r.lo <= 0) return null;
      return { k: "int", v: fb.value("int64_t", `(int64_t)((uint64_t)${l.v} % (uint64_t)${r.v})`), lo: 0, hi: Math.min(l.hi, r.hi - 1) };
    }
    case "&": {
      // A non-negative int32 operand bounds the result.
      const bound = (v: Val) => (v.k === "int" && v.lo >= 0 && v.hi <= I32_MAX ? v.hi : null);
      const a = bound(l);
      const b = bound(r);
      if (a === null && b === null) return null;
      const hi = a !== null && b !== null ? Math.min(a, b) : (a ?? b)!;
      const x = this.asI32(cx, l);
      const y = this.asI32(cx, r);
      return { k: "int", v: fb.value("int64_t", `(int64_t)(uint32_t)(${x} & ${y})`), lo: 0, hi };
    }
    case ">>>":
    case ">>": {
      // By a constant: the result's bounds follow from the count.
      if (r.k !== "int" || r.lo !== r.hi) return null;
      const count = Number(BigInt.asIntN(64, BigInt(r.lo)) & 31n);
      const x = this.asI32(cx, l);
      if (op === ">>>") return { k: "int", v: fb.value("int64_t", `(int64_t)((uint32_t)${x} >> ${count})`), lo: 0, hi: 0xffffffff >>> count };
      return { k: "int", v: fb.value("int64_t", `(int64_t)(${x} >> ${count})`), lo: I32_MIN >> count, hi: I32_MAX >> count };
    }
  }
  return null;
};

/**
 * A comparison that can be done on doubles, as a C condition: both operands
 * numbers, or (for `<`, `>`, `<=`, `>=`) at least one, since the other is
 * then compared by ToNumber whatever it is.
 */
proto.tryNumCompare = function (cx, e0) {
  const e = strip(e0);
  if (e.type !== "BinaryExpression" || e.left.type === "PrivateIdentifier") return null;
  const ln = this.isNum(cx, e.left);
  const rn = this.isNum(cx, e.right);
  let pred: string;
  switch (e.operator) {
    case "<":
    case ">":
    case "<=":
    case ">=":
      if (!(ln || rn)) return null;
      pred = e.operator;
      break;
    case "===":
    case "==":
      if (!(ln && rn)) return null;
      pred = "==";
      break;
    case "!==":
    case "!=":
      if (!(ln && rn)) return null;
      pred = "!=";
      break;
    default:
      return null;
  }
  const fb = cx.fb;
  const l = this.texpr(cx, e.left);
  const r = this.texpr(cx, e.right);
  if ((l.k === "int" || l.k === "i32") && (r.k === "int" || r.k === "i32")) {
    const [x] = this.asInt(cx, l)!;
    const [y] = this.asInt(cx, r)!;
    return fb.value("int", `${x} ${pred} ${y}`);
  }
  // A side that may be a BigInt (or an object that becomes one) compares as
  // a double only when it is a number; anything else goes to the runtime's
  // operator.
  const names = this.names(cx);
  const check: string[] = [];
  if (l.k === "boxed" && !neverBig(e.left, names)) check.push(l.v);
  if (r.k === "boxed" && !neverBig(e.right, names)) check.push(r.v);
  if (check.length === 0) {
    const x = this.asF64(cx, l);
    const y = this.asF64(cx, r);
    return fb.value("int", `${x} ${pred} ${y}`);
  }
  const nums = check.map((v) => `jsosc_number(${v})`).join(" && ");
  const slot = fb.slot("cmp", "int");
  const fastL = fb.label("cmp_num");
  const slowL = fb.label("cmp_generic");
  const doneL = fb.label("cmp_done");
  fb.cbr(nums, fastL, slowL);
  fb.block(fastL);
  const x = this.asF64(cx, l);
  const y = this.asF64(cx, r);
  fb.emit(`${slot} = ${x} ${pred} ${y};`);
  fb.br(doneL);
  fb.block(slowL);
  const lb = this.boxVal(cx, l);
  const rb = this.boxVal(cx, r);
  const g = fb.value("jsval", `jsos_${BINARY[e.operator]}(${lb}, ${rb})`);
  fb.emit(`${slot} = ${g} == JS_TRUE;`);
  fb.br(doneL);
  fb.block(doneL);
  return fb.value("int", slot);
};

/** `obj[key]` with a view where the value itself is wanted: boxed, and undefined when it isn't an element. */
proto.viewReadBoxed = function (cx, m) {
  if (!this.isNum(cx, m.property)) return null;
  const vb = this.viewOf(cx, m.object);
  if (!vb) return null;
  const [view, b] = vb;
  const i = this.uncheckedIndex(cx, m);
  if (i !== null) return cx.fb.value("jsval", `jsosc_box(${this.viewElem(cx, view, i)})`);
  let k = this.texpr(cx, m.property);
  if (k.k === "boxed") k = { k: "f64", v: this.asF64(cx, k) };
  return this.viewGet(cx, view, b, k, true);
};

// ------------------------------------------------------------- typed array views
//
// A typed array's data pointer, length and kind never change (no detached
// or resizable buffers), so a binding that always holds the same one can
// read them once, into slots written only there, which the C compiler keeps
// in registers across loops. Two kinds of bindings qualify:
//
// - `const a = new Uint8Array(...)` with the built-in constructor: the kind
//   is known statically;
// - parameters that the function indexes and never assigns: the function
//   body is compiled twice, and the copy with views runs when every such
//   parameter is a typed array on entry (`versionedBody`).
//
// `a[k]` with a numeric key then reads and writes the elements directly;
// out of range it is undefined (NaN in typed code) and writes are dropped,
// after ToNumber of the value, as TypedArraySetElement does.

/** Read the view of typed array `obj` (a boxed value) into new slots. */
proto.viewLoad = function (cx, obj, kind) {
  const fb = cx.fb;
  if (this.sdk) {
    // The kernel may give no view of it (sdk.ts): then this one is empty, and
    // what's no element goes the generic way, as with a module's typed array.
    const array = fb.slot("viewed");
    fb.emit(`${array} = ${obj};`);
    const w = fb.slot("view", "struct tsos_view" as CType);
    fb.emit(`${w} = jsosc_view(${array});`);
    return { ...this.sdkView(cx, w), kind: kind ?? `${w}.kind`, module: { global: array, name: "" } };
  }
  const field = (f: string) => {
    const slot = fb.slot("view", "uint64_t");
    fb.emit(`${slot} = JSOSC_SLOT(${obj}, ${f});`);
    return slot;
  };
  const data = field("TA_DATA");
  const len = field("OBJ_LENGTH");
  return { data, len, kind: kind ?? field("TA_KIND"), module: null };
};

/** The data and length of the struct tsos_view in slot `w`, in slots of their own. */
proto.sdkView = function (cx, w) {
  const data = cx.fb.slot("view", "uint64_t");
  const len = cx.fb.slot("view", "uint64_t");
  cx.fb.emit(`${data} = (uint64_t)(uintptr_t)${w}.data;`);
  cx.fb.emit(`${len} = ${w}.length;`);
  return { data, len };
};

/**
 * The view of a module's `const t = new Int8Array(...)` (or a `var` nothing
 * reassigns), from its global, at the function's start: that binding only
 * ever holds that typed array, once it's initialised. Before, it holds
 * `HOLE` (or undefined), and the view is empty (JSOSC_ZERO_VIEW).
 */
proto.viewModule = function (cx, global, name, kind) {
  const fb = cx.fb;
  const g = fb.prelude("jsval", global);
  if (this.sdk) {
    const w = fb.prelude("struct tsos_view" as CType, `jsosc_view(${g})`);
    return { data: fb.prelude("uint64_t", `(uint64_t)(uintptr_t)${w}.data`), len: fb.prelude("uint64_t", `${w}.length`), kind, module: { global, name } };
  }
  const cell = fb.prelude("void *", `${g} == JS_HOLE || ${g} == JS_UNDEFINED ? (void *)JSOSC_ZERO_VIEW : (void *)js_as_cell(${g})`);
  const data = fb.prelude("uint64_t", `jsos_cell_values((jsos_cell *)${cell})[TA_DATA]`);
  const len = fb.prelude("uint64_t", `jsos_cell_values((jsos_cell *)${cell})[OBJ_LENGTH]`);
  return { data, len, kind, module: { global, name } };
};

/** Views of the module's typed arrays that the function `src` mentions, read on entry; their symbols. */
proto.attachModuleViews = function (cx, src) {
  const syms = new Set<Sym>();
  if (this.moduleViews.size === 0 || cx.fb.coroutine || cx.coro) return syms;
  const text = this.source.slice(src.start, src.end);
  for (const name of [...cx.scopes[0].keys()].sort()) {
    const b = cx.scopes[0].get(name)!;
    const kind = b.sym ? this.moduleViews.get(b.sym) : undefined;
    if (kind === undefined || b.view || !text.includes(name)) continue;
    b.view = this.viewModule(cx, b.ptr, name, kind);
    syms.add(b.sym!);
  }
  return syms;
};

/** The kind of typed array `new C(...)` makes, if C is a built-in typed array constructor (not shadowed). */
proto.typedArrayKind = function (cx, e) {
  e = strip(e);
  if (e.type !== "NewExpression" || e.callee.type !== "Identifier") return null;
  if (cx.resolve(e.callee.name, e.callee.start)) return null;
  const k = TA_NAMES.indexOf(e.callee.name);
  return k < 0 ? null : k;
};

/** The view of `obj` if it is a binding with one, and its binding. */
proto.viewOf = function (cx, obj) {
  obj = strip(obj);
  if (obj.type !== "Identifier") return null;
  const b = cx.resolve(obj.name, obj.start);
  if (!b || !hasView(b)) return null;
  return [b.view!, b];
};

/** The element index `k` names, as an integer, and whether it is one below the view's length. */
proto.viewIndex = function (cx, view, k) {
  const fb = cx.fb;
  let i: string;
  let ok: string;
  switch (k.k) {
    case "int":
      i = k.v;
      ok = k.lo >= 0 ? "1" : fb.value("int", `${k.v} >= 0`);
      break;
    case "i32":
      ok = fb.value("int", `${k.v} >= 0`);
      i = fb.value("int64_t", `(int64_t)(uint32_t)${k.v}`);
      break;
    case "f64": {
      const rng = fb.value("int", `${k.v} >= 0.0 && ${k.v} < 4294967295.0`);
      // Converting out of range is undefined: only its value under `rng` matters.
      const safe = fb.value("double", `${rng} ? ${k.v} : 0.0`);
      i = fb.value("int64_t", `(int64_t)(uint64_t)${safe}`);
      ok = fb.value("int", `${rng} && (double)(uint64_t)${i} == ${k.v}`);
      break;
    }
    case "boxed":
      throw new Error("view keys are numbers");
  }
  return [i, fb.value("int", `${ok} && (uint64_t)${i} < ${view.len}`)];
};

proto.viewData = function (cx, view) {
  return cx.fb.value("void *", `(void *)(uintptr_t)${view.data}`);
};

/**
 * Per kind (one for a static view, a switch over all for a dynamic one):
 * `each(kind)` emits that kind's code in the current block and leaves it
 * open; then they all continue at one block.
 */
proto.perKind = function (cx, view, each) {
  if (typeof view.kind === "number") {
    each(view.kind);
    return;
  }
  const fb = cx.fb;
  const kind = fb.value("uint64_t", view.kind);
  const labels: string[] = [];
  for (let k = 0; k <= FLOAT64; k++) labels.push(fb.label(`kind${k}`));
  const done = fb.label("kind_done");
  let cases = "";
  for (let k = 0; k < FLOAT64; k++) cases += `case ${k}: goto ${labels[k]}; `;
  fb.terminate(`switch (${kind}) { ${cases}default: goto ${labels[FLOAT64]}; }`);
  for (let k = 0; k <= FLOAT64; k++) {
    fb.block(labels[k]);
    each(k);
    fb.br(done);
  }
  fb.block(done);
};

/** `obj[key]` with a view: a double. */
proto.viewRead = function (cx, view, b, key) {
  let k = this.texpr(cx, key);
  if (k.k === "boxed") k = { k: "f64", v: this.asF64(cx, k) };
  return this.viewGet(cx, view, b, k, false);
};

/** Store `v` into element `i` of the view (in range), converted for its kind. */
proto.viewStore = function (cx, view, i, v) {
  const data = this.viewData(cx, view);
  this.perKind(cx, view, (kind) => {
    const ty = TA_TYPES[kind][0];
    let x: string;
    if (kind === FLOAT64) x = this.asF64(cx, v);
    else if (kind === FLOAT32) x = cx.fb.value("float", `(float)${this.asF64(cx, v)}`);
    else if (kind === UINT8_CLAMPED) {
      const d = this.asF64(cx, v);
      x = cx.fb.value("uint8_t", `jsosc_clamp_u8(${d})`);
    } else {
      const w = this.asI32(cx, v);
      x = ty === "jsosc_i32" ? w : `(${ty})${w}`;
    }
    cx.fb.emit(`((${ty} *)${data})[${i}] = ${x};`);
  });
};

/** `obj[key] = right` / `obj[key] op= right` with a view; the value of the assignment. */
proto.viewAssign = function (cx, view, b, key, op, right) {
  const fb = cx.fb;
  let k = this.texpr(cx, key);
  if (k.k === "boxed") k = { k: "f64", v: this.asF64(cx, k) };
  let v: Val;
  if (op === "=") v = this.texpr(cx, right);
  else {
    // The old value: read through the same view.
    const old = this.viewGet(cx, view, b, k, false);
    const r = this.texpr(cx, right);
    v = this.tbinary(cx, op.slice(0, -1), { k: "f64", v: old }, r);
  }
  // The assignment's value is the value assigned, unconverted.
  const result = v;
  // TypedArraySetElement: ToNumber once, before the index check.
  if (v.k === "boxed") v = { k: "f64", v: this.asF64(cx, v) };
  const [i, ok] = this.viewIndex(cx, view, k);
  const write = fb.label("elem_write");
  const done = fb.label("elem_written");
  const other = view.module ? fb.label("elem_other") : done;
  fb.cbr(ok, write, other);
  fb.block(write);
  this.viewStore(cx, view, i, v);
  if (view.module) {
    // A module's typed array: the binding may not be one yet.
    fb.br(done);
    fb.block(other);
    const o = fb.value("jsval", view.module.global);
    this.checkHole(cx, o, view.module.name);
    const kb = this.boxVal(cx, k);
    const xb = this.boxVal(cx, v);
    fb.emit(`jsosf_set_elem(${o}, ${kb}, ${xb});`);
  }
  fb.block(done);
  return result;
};

/** `obj[key] op= right` where the key is element `i`, known in range. */
proto.viewAssignAt = function (cx, view, i, op, right) {
  let v: Val;
  if (op === "=") v = this.texpr(cx, right);
  else {
    const old = this.viewValue(cx, view, i);
    const r = this.texpr(cx, right);
    v = this.tbinary(cx, op.slice(0, -1), old, r);
  }
  const result = v;
  if (v.k === "boxed") v = { k: "f64", v: this.asF64(cx, v) };
  this.viewStore(cx, view, i, v);
  return result;
};

/**
 * Element `k` through the view: a double (ToNumber of what isn't an
 * element, which is undefined: NaN), or with `boxed` the boxed value.
 */
proto.viewGet = function (cx, view, _b, k, boxed) {
  const fb = cx.fb;
  const [i, ok] = this.viewIndex(cx, view, k);
  const out = fb.slot("elem", boxed ? "jsval" : "double");
  const read = fb.label("elem_read");
  const other = fb.label("elem_other");
  const done = fb.label("elem_done");
  fb.cbr(ok, read, other);
  fb.block(read);
  const data = this.viewData(cx, view);
  this.perKind(cx, view, (kind) => {
    const d = fb.value("double", `(double)((${TA_TYPES[kind][0]} *)${data})[${i}]`);
    fb.emit(`${out} = ${boxed ? `jsosc_box(${d})` : d};`);
  });
  fb.br(done);
  // Not an element (out of range, -1, 1.5): undefined, since numeric keys
  // of typed arrays never reach the prototype chain (ToNumber: NaN).
  fb.block(other);
  if (view.module) {
    // A module's typed array: the binding may not be one yet.
    const o = fb.value("jsval", view.module.global);
    this.checkHole(cx, o, view.module.name);
    const key = this.boxVal(cx, k);
    const r = fb.value("jsval", `jsosf_get_elem(${o}, ${key})`);
    fb.emit(`${out} = ${boxed ? r : this.asF64(cx, { k: "boxed", v: r })};`);
  } else {
    fb.emit(`${out} = ${boxed ? "JS_UNDEFINED" : f64(NaN)};`);
  }
  fb.block(done);
  return fb.value(boxed ? "jsval" : "double", out);
};

/** Element `i` (in range) of the view: an integer with its type's bounds for a static integer kind, else a double. */
proto.viewValue = function (cx, view, i) {
  if (typeof view.kind === "number" && view.kind < FLOAT32) {
    const [ty, signed] = TA_TYPES[view.kind];
    const data = this.viewData(cx, view);
    const bits = ty.endsWith("8") ? 8 : ty.endsWith("16") ? 16 : 32;
    const lo = signed ? -(2 ** (bits - 1)) : 0;
    const hi = signed ? 2 ** (bits - 1) - 1 : 2 ** bits - 1;
    return { k: "int", v: cx.fb.value("int64_t", `(int64_t)((${ty} *)${data})[${i}]`), lo, hi };
  }
  return { k: "f64", v: this.viewElem(cx, view, i) };
};

/** Element `i` (in range) of the view, as a double. */
proto.viewElem = function (cx, view, i) {
  const out = cx.fb.slot("elem", "double");
  const data = this.viewData(cx, view);
  this.perKind(cx, view, (kind) => {
    cx.fb.emit(`${out} = (double)((${TA_TYPES[kind][0]} *)${data})[${i}];`);
  });
  return cx.fb.value("double", out);
};

// ------------------------------------------------------------- versioned bodies

/** Whether the body indexes one of `views` inside a loop: what copies per kind pay off for. */
proto.indexesInLoop = function (body, views) {
  let found = false;
  const go = (n: Node, depth: number): void => {
    if (found || !n || typeof n !== "object") return;
    if (n.type === "MemberExpression" && n.computed && depth > 0) {
      const o = strip(n.object);
      if (o.type === "Identifier" && views.includes(o.name)) found = true;
    }
    const loop = n.type === "ForStatement" || n.type === "ForOfStatement" || n.type === "ForInStatement" || n.type === "WhileStatement" || n.type === "DoWhileStatement";
    walk(n, (c) => {
      if (c === n) return;
      go(c, depth + (loop ? 1 : 0));
      return false;
    });
  };
  go(body, 0);
  return found;
};

/**
 * The parameters a function's body never assigns that it indexes (`p[k]`:
 * views if they are typed arrays) and that it uses as numbers (operands of
 * arithmetic, bitwise operators and comparisons, keys, values stored into
 * elements), if the body has no nested functions or classes (it is
 * compiled in several copies).
 */
proto.versionParams = function (src, body) {
  if (src.isAsync || src.generator || src.derived) return [[], []];
  const symbols = this.symbols;
  const indexed = new Set<string>();
  const numeric = new Set<string>();
  /** Passed straight to a function call (helpers taking pixels and colors). */
  const callArgs = new Set<string>();
  const assigned = new Set<string>();
  /** Names the body declares (shadowing a parameter somewhere). */
  const shadowed = new Set<string>();
  /** Indexed, but holding objects (`p[i].x`, `p.push(x)`): not a typed array. */
  const objects = new Set<string>();
  /** Locals initialised to an element (`const v = p[i]`), by the indexed name. */
  const elements = new Map<string, string>();
  let nested = false;
  const elementOf = (e: Node): string | null => {
    e = strip(e);
    if (e.type === "MemberExpression" && e.computed) {
      const o = strip(e.object);
      return o.type === "Identifier" ? o.name : null;
    }
    if (e.type === "Identifier") return elements.get(e.name) ?? null;
    return null;
  };
  const operand = (e: Node): void => {
    e = strip(e);
    if (e.type === "Identifier") numeric.add(e.name);
    else if (e.type === "ConditionalExpression") {
      // Either branch may be the value: both are used as numbers.
      operand(e.consequent);
      operand(e.alternate);
    }
  };
  const isString = (e: Node) => {
    e = strip(e);
    return literalKind(e) === "string" || e.type === "TemplateLiteral";
  };
  walk(body, (n) => {
    switch (n.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
        nested = true;
        return false;
      case "MemberExpression":
        if (n.computed) {
          if (n.object.type === "Identifier") indexed.add(n.object.name);
          // A typed array's elements are numbers: indexing one isn't done.
          const p = elementOf(n.object);
          if (p !== null) objects.add(p);
          operand(n.property);
        } else if (n.property.type === "Identifier") {
          // Numbers have no properties worth reading (an element's), and
          // typed arrays none of an Array's that change its length.
          const p = elementOf(n.object);
          const o = strip(n.object);
          if (p !== null) objects.add(p);
          else if (o.type === "Identifier" && ["push", "pop", "shift", "unshift", "splice", "concat", "flat", "flatMap"].includes(n.property.name)) {
            objects.add(o.name);
          }
        }
        break;
      case "BinaryExpression":
        if (alwaysNumber(n.operator) || ["<", ">", "<=", ">="].includes(n.operator)) {
          operand(n.left);
          operand(n.right);
        }
        // `+` adds numbers unless a string is involved.
        if (n.operator === "+" && !isString(n.left) && !isString(n.right)) {
          operand(n.left);
          operand(n.right);
        }
        break;
      case "CallExpression":
        // Math.min(a, b) and friends take numbers.
        if (mathCall(n)) for (const a of n.arguments) operand(a);
        else if (n.callee.type === "Identifier") {
          for (const a of n.arguments) {
            const s = strip(a);
            if (s.type === "Identifier") callArgs.add(s.name);
          }
        }
        break;
      case "UnaryExpression":
        if (n.operator === "-" || n.operator === "+" || n.operator === "~") operand(n.argument);
        break;
      case "AssignmentExpression":
        if (n.left.type === "MemberExpression" && n.left.computed) operand(n.right);
        break;
      case "VariableDeclarator":
        // `let y = y0`: y0 is likely a number if y is used as one; if it
        // isn't, only the fast copy is lost.
        if (n.init) {
          operand(n.init);
          const init = strip(n.init);
          if (n.id.type === "Identifier" && init.type === "MemberExpression" && init.computed) {
            const p = elementOf(init);
            if (p !== null) elements.set(n.id.name, p);
          }
        }
        break;
      case "Identifier": {
        const r = symbols.ref(n.start);
        if (r?.write) assigned.add(n.name);
        // A body binding with a parameter's name shadows it somewhere.
        else if (!r && symbols.symbol(n.start)) shadowed.add(n.name);
        break;
      }
    }
  });
  if (nested) return [[], []];
  const views: string[] = [];
  const nums: string[] = [];
  const params = paramItems(src).filter((p) => p.type === "Identifier");
  for (const p of params) {
    const name: string = p.name;
    if (shadowed.has(name) || views.includes(name) || nums.includes(name) || objects.has(name)) continue;
    // An assigned parameter can't be a view (it's read once), but it can be
    // a number if every assignment keeps it one (the typed copy's numeric
    // analysis says; versionedBody).
    if (indexed.has(name)) {
      if (!assigned.has(name)) views.push(name);
    } else if (numeric.has(name)) nums.push(name);
  }
  // In a function over typed arrays, what it hands to helper functions (a
  // color, a coordinate) is most likely a number too; if it isn't, the
  // check at entry takes the generic copy.
  if (views.length) {
    for (const p of params) {
      const name: string = p.name;
      if (callArgs.has(name) && !shadowed.has(name) && !indexed.has(name) && !objects.has(name) && !views.includes(name) && !nums.includes(name)) {
        nums.push(name);
      }
    }
  }
  return [views, nums];
};

/**
 * A function body that indexes parameters `views` and uses parameters
 * `nums` as numbers, compiled in copies picked on entry. When the views are
 * typed arrays and the numbers are numbers, a copy with views and with the
 * numbers unboxed (and the numeric analysis redone assuming them): one per
 * kind when all views share one (small functions only: there are seven,
 * KIND_COPIES), else one with dynamic views. Otherwise the generic copy.
 * Where the source's types say what each view is (`saidType`), there's one
 * copy for just those kinds, and the generic one for anything else; where
 * they say what all of the parameters are, the generic one is made small, as
 * it hardly ever runs: nothing's inlined there, and loops have one copy.
 */
proto.versionedBody = function (cx, src, views, nums, stmts, small) {
  const fb = cx.fb;
  const conds: string[] = [];
  const viewValues: string[] = [];
  for (const name of views) {
    const v = readBinding(fb, cx.lookup(name)!);
    if (this.sdk) {
      const w = fb.slot("view", "struct tsos_view" as CType);
      conds.push(`tsos_view(${v}, TSOS_KINDS, &${w})`);
      viewValues.push(w);
      continue;
    }
    conds.push(`jsos_is_typed_array(${v})`);
    viewValues.push(v);
  }
  const numValues: string[] = [];
  for (const name of nums) {
    const v = readBinding(fb, cx.lookup(name)!);
    conds.push(`jsosc_number(${v})`);
    numValues.push(v);
  }
  const fast = fb.label("typed");
  const generic = fb.label("generic");
  const end = fb.label("versions_end");
  fb.cbr(conds.join(" && ") || "1", fast, generic);
  fb.block(fast);
  const loaded = viewValues.map((v): View => (this.sdk ? { ...this.sdkView(cx, v), kind: `${v}.kind`, module: null } : this.viewLoad(cx, v, null)));
  // The numbers, unboxed, in double slots of their own.
  const numSlots = numValues.map((v) => {
    const slot = fb.slot("param", "double");
    fb.emit(`${slot} = jsosc_bits_double(${v});`);
    return slot;
  });
  const dynamic = fb.label("typed_dynamic");
  // Each copy's label, and the kind of each view in it (null: dynamic).
  const versions: [string, (number | null)[]][] = [];
  const kindOf = (v: View) => (typeof v.kind === "number" ? String(v.kind) : fb.value("uint64_t", v.kind));
  const every = (k: number | null) => loaded.map(() => k);
  const params = new Map<string, Node>();
  for (const p of src.params ?? []) if (p.type === "Identifier") params.set(p.name, p);
  const type = (name: string) => (params.has(name) ? this.saidType(params.get(name)!) : null);
  const said = views.map((name) => TA_NAMES.indexOf(type(name) ?? ""));
  const known = said.length > 0 && !said.includes(-1);
  const rare = !said.includes(-1) && nums.every((name) => type(name) === "number");
  if (known) {
    const label = fb.label("typed_known");
    fb.cbr(loaded.map((v, i) => `${kindOf(v)} == ${said[i]}`).join(" && "), label, generic);
    versions.push([label, said]);
  } else if (small && loaded.length) {
    const k0 = kindOf(loaded[0]);
    const same = loaded.slice(1).map((v) => `${kindOf(v)} == ${k0}`);
    const uniform = fb.label("typed_uniform");
    fb.cbr(same.join(" && ") || "1", uniform, dynamic);
    fb.block(uniform);
    const labels: [string, number][] = KIND_COPIES.map((k) => [fb.label(`typed_kind${k}`), k]);
    fb.terminate(`switch (${k0}) { ${labels.map(([l, k]) => `case ${k}: goto ${l};`).join(" ")} default: goto ${dynamic}; }`);
    for (const [l, k] of labels) versions.push([l, every(k)]);
  } else {
    fb.br(dynamic);
  }
  if (!known) versions.push([dynamic, every(null)]);
  versions.push([generic, every(null)]);

  const originals: Binding[] = [...views, ...nums].map((n) => ({ ...cx.lookup(n)! }));
  const genericNumeric = new Set(cx.numeric);
  const genericRanges = new Map(cx.intRanges);
  const assumed = new Set<Sym>(nums.map((n) => cx.lookup(n)!.sym).filter((s): s is Sym => s !== null));
  const viewSyms = new Set<Sym>(views.map((n) => cx.lookup(n)!.sym).filter((s): s is Sym => s !== null));
  for (const b of cx.scopes[0].values()) if (b.view?.module && b.sym) viewSyms.add(b.sym);
  const typedN = nums.length === 0 && views.length === 0 ? { decls: genericNumeric, ranges: genericRanges, params: new Set<Sym>() } : this.numericFn(src, assumed, viewSyms);
  const paramNames = new Set<string>();
  for (const p of src.params ?? []) for (const id of patternIds(p)) paramNames.add(id.name);
  const n = versions.length;
  // Only one copy runs per call: each gets the whole inlining budget.
  const budgetStart = cx.inlined;
  let budgetEnd = budgetStart;
  const fnScope = cx.scopes[cx.fnScope];
  versions.forEach(([label, kinds], vi) => {
    fb.block(label);
    cx.inlined = budgetStart;
    const typed = vi + 1 < n;
    views.forEach((name, j) => {
      const view = loaded[j];
      const kind = kinds[j];
      fnScope.get(name)!.view = typed ? (kind !== null ? { ...view, kind } : view) : null;
    });
    nums.forEach((name, j) => {
      const original = originals[views.length + j];
      const b: Binding = { ...original };
      // An assigned parameter some assignment may make a non-number stays boxed.
      if (typed && original.sym && typedN.params.has(original.sym)) {
        b.ptr = numSlots[j];
        b.numeric = true;
      }
      fnScope.set(name, b);
    });
    cx.numeric = new Set(typed ? typedN.decls : genericNumeric);
    cx.intRanges = new Map(typed ? typedN.ranges : genericRanges);
    cx.scopes.push(new Map());
    // The body's `var`s again, as this copy's analysis has them (numeric
    // ones may index views only this copy has).
    const savedFnScope = cx.fnScope;
    cx.fnScope = cx.scopes.length - 1;
    const versioned = cx.noLoopVersions;
    if (rare && !typed) cx.noLoopVersions = true;
    try {
      hoistVars(cx, stmts, paramNames);
      this.predeclare(cx, stmts, "no");
      this.stmts(cx, stmts);
    } finally {
      cx.scopes.pop();
      cx.fnScope = savedFnScope;
      cx.noLoopVersions = versioned;
    }
    if (!fb.isTerminated()) fb.br(end);
    budgetEnd = Math.max(budgetEnd, cx.inlined);
  });
  cx.inlined = budgetEnd;
  [...views, ...nums].forEach((name, j) => fnScope.set(name, originals[j]));
  cx.numeric = genericNumeric;
  cx.intRanges = genericRanges;
  fb.block(end);
};

// ------------------------------------------------------------- counted loops
//
// `for (let i = a; i < b; i++) body` (or `<=`, `++i`, `i += 1`) where the
// body never assigns `i` and `b` is a numeric expression of literals,
// locals the loop doesn't assign and views' lengths (or a local that might
// not be a number, checked on entry): when `a` is an int32 and the bound
// keeps `i` within int32, a copy of the loop counts in an `int32_t` (which
// reads of `i` use: an index without conversions, and the C compiler sees
// an integer induction variable); otherwise the generic loop runs. Loops
// inside the generic copy aren't versioned again, so copies grow with
// depth, not exponentially.

interface Access {
  member: string;
  object: Node;
  offset: Node | null;
}

interface Counted {
  name: string;
  /** A local that may not hold a number (checked on entry), or a numeric expression evaluated once, with no side effects. */
  bound: { k: "var"; b: Binding } | { k: "expr"; e: Node };
  inclusive: boolean;
  /**
   * Element accesses `v[i]`, `v[c + i]`, `v[i + c]` of views, with `c`
   * invariant: a copy of the loop leaves them unchecked when the entry
   * finds them in bounds for the whole range.
   */
  accesses: Access[];
}

/** An unchecked copy of a counted loop being compiled (FnCtx.unchecked). */
interface Unchecked {
  counter: string;
  iv: string;
  members: Set<string>;
}

/** `key` as the counter plus an offset: null for no, { offset: null } for the counter alone, { offset: c } for `c + counter` or `counter + c`. */
function affine(key: Node, counter: string): { offset: Node | null } | null {
  const isCounter = (e: Node) => {
    e = strip(e);
    return e.type === "Identifier" && e.name === counter;
  };
  const k = strip(key);
  if (isCounter(k)) return { offset: null };
  if (k.type === "BinaryExpression" && k.operator === "+") {
    if (isCounter(k.left)) return { offset: k.right };
    if (isCounter(k.right)) return { offset: k.left };
  }
  return null;
}

/** Whether `body` assigns any of `names` (or declares a binding with one). */
function assignsAny(c: Compiler, body: Node, names: string[]): boolean {
  let found = false;
  walk(body, (n) => {
    if (found) return false;
    if (n.type !== "Identifier" || !names.includes(n.name)) return;
    const r = c.symbols.ref(n.start);
    if (r ? r.write : c.symbols.symbol(n.start)) found = true;
  });
  return found;
}

/** Whether `e` is a numeric expression the loop doesn't change (see Counted's bound). The locals it reads go into `reads`. */
proto.invariant = function (cx, e, reads) {
  e = strip(e);
  switch (e.type) {
    case "Literal":
      return literalKind(e) === "number";
    case "Identifier": {
      const b = this.exact(cx, e.name, e.start);
      if (b && b.numeric && b.init === "yes" && !b.boxed && b.ptr.startsWith("_s")) {
        reads.push(e.name);
        return true;
      }
      return false;
    }
    case "MemberExpression": {
      // (Not a module's typed array: its view is empty in the TDZ.)
      if (e.computed || e.property.name !== "length" || e.object.type !== "Identifier") return false;
      const b = this.exact(cx, e.object.name, e.object.start);
      return !!b?.view && b.view.module === null;
    }
    case "UnaryExpression":
      return (e.operator === "-" || e.operator === "+" || e.operator === "~") && this.invariant(cx, e.argument, reads);
    case "BinaryExpression":
      return (alwaysNumber(e.operator) || e.operator === "+") && this.invariant(cx, e.left, reads) && this.invariant(cx, e.right, reads);
  }
  return false;
};

/** The value of an invariant expression (`invariant`), as a double. */
proto.invariantValue = function (cx, e) {
  e = strip(e);
  if (e.type === "MemberExpression" && !e.computed && e.object.type === "Identifier") {
    const view = cx.resolve(e.object.name, e.object.start)!.view!;
    return cx.fb.value("double", `(double)${view.len}`);
  }
  if (e.type === "BinaryExpression" && (e.operator === "+" || alwaysNumber(e.operator))) {
    const l = this.invariantValue(cx, e.left);
    const r = this.invariantValue(cx, e.right);
    return this.asF64(cx, this.tbinary(cx, e.operator, { k: "f64", v: l }, { k: "f64", v: r }));
  }
  if (e.type === "UnaryExpression" && e.operator === "-") {
    const v = this.invariantValue(cx, e.argument);
    return cx.fb.value("double", `-${v}`);
  }
  return this.asF64(cx, this.texpr(cx, e));
};

proto.countedLoop = function (cx, s) {
  if (cx.noLoopVersions || s.end - s.start > 3000) return null;
  const v = s.init;
  if (v?.type !== "VariableDeclaration" || v.kind !== "let" || v.declarations.length !== 1) return null;
  const id = v.declarations[0].id;
  if (id.type !== "Identifier") return null;
  const name: string = id.name;
  const b = cx.lookup(name);
  if (!b || !b.numeric || b.init !== "yes") return null;
  const u = s.update ? strip(s.update) : null;
  let steps = false;
  if (u?.type === "UpdateExpression") steps = u.operator === "++" && u.argument.type === "Identifier" && u.argument.name === name;
  else if (u?.type === "AssignmentExpression") {
    const r = strip(u.right);
    steps = u.operator === "+=" && u.left.type === "Identifier" && u.left.name === name && literalKind(r) === "number" && r.value === 1;
  }
  const test = s.test ? strip(s.test) : null;
  if (test?.type !== "BinaryExpression") return null;
  let inclusive: boolean;
  if (test.operator === "<") inclusive = false;
  else if (test.operator === "<=") inclusive = true;
  else return null;
  const tl = strip(test.left);
  if (!steps || tl.type !== "Identifier" || tl.name !== name) return null;
  const assigned = [name];
  const reads: string[] = [];
  const right = strip(test.right);
  let bound: Counted["bound"];
  if (this.invariant(cx, right, reads)) {
    if (reads.includes(name)) return null;
    assigned.push(...reads);
    bound = { k: "expr", e: right };
  } else if (right.type === "Identifier") {
    const rb = cx.resolve(right.name, right.start);
    // A local slot: not a module global (which calls could change), not
    // boxed (closures could), initialised.
    if (!rb || !rb.ptr.startsWith("_s") || rb.boxed || rb.init !== "yes" || rb.intSlot) return null;
    assigned.push(right.name);
    bound = { k: "var", b: rb };
  } else return null;
  // Accesses to leave unchecked, and what their offsets read.
  const accesses: Access[] = [];
  walk(s.body, (m) => {
    if (m.type !== "MemberExpression" || !m.computed || m.object.type !== "Identifier") return;
    const a = affine(m.property, name);
    if (!a || m.optional) return;
    const ob = this.exact(cx, m.object.name, m.object.start);
    if (!ob || !hasView(ob)) return;
    const r: string[] = [];
    if (a.offset && (!this.invariant(cx, a.offset, r) || r.includes(name))) return;
    assigned.push(...r);
    accesses.push({ member: spanKey(m), object: m.object, offset: a.offset });
  });
  if (assignsAny(this, s.body, assigned)) return null;
  return { name, bound, inclusive, accesses } satisfies Counted;
};

proto.countedFor = function (cx, s, counted) {
  const c = counted as Counted;
  const fb = cx.fb;
  const b = cx.lookup(c.name)!;
  const start = fb.value("double", b.intRange ? `(double)${b.ptr}` : b.ptr);
  // The bound as a double, and whether it is a number at all (a boxed local
  // might hold an object whose valueOf must run each time).
  let bound: string;
  let isNumber = "1";
  if (c.bound.k === "expr") bound = this.invariantValue(cx, c.bound.e);
  else {
    const v = readBinding(fb, c.bound.b);
    isNumber = fb.value("int", `jsosc_number(${v})`);
    bound = fb.value("double", `${isNumber} ? jsosc_bits_double(${v}) : 0.0`);
  }
  // i < b is i < ceil(b) for integers, i <= b is i < floor(b) + 1.
  const limit = c.inclusive ? fb.value("double", `__builtin_floor(${bound}) + 1.0`) : fb.value("double", `__builtin_ceil(${bound})`);
  const inI32 = (d: string) => fb.value("int", `${d} >= -2147483648.0 && ${d} <= 2147483647.0`);
  const sOk = inI32(start);
  const si = fb.value("int32_t", `(int32_t)(${sOk} ? ${start} : 0.0)`);
  const lOk = inI32(limit);
  // -0 compares equal to 0 but must stay -0.
  const ok = fb.value(
    "int",
    `${sOk} && (double)${si} == ${start} && jsosc_double_bits(${start}) != 0x8000000000000000ull && ${lOk} && ${isNumber}`,
  );
  const fast = fb.label("counted");
  const generic = fb.label("counted_generic");
  const join = fb.label("counted_end");
  fb.cbr(ok, fast, generic);
  const labels = [...cx.pendingLabels];

  fb.block(fast);
  const lim = fb.value("int32_t", `(int32_t)(${lOk} ? ${limit} : 0.0)`);
  if (c.accesses.length === 0) {
    this.countedCopy(cx, s, c.name, si, lim, join, null);
  } else {
    // Every access the copy leaves unchecked is in bounds for every value of
    // the counter (or there are none).
    const conds: string[] = [];
    const s64 = fb.value("int64_t", `(int64_t)${si}`);
    const last = fb.value("int64_t", `(int64_t)${lim} - 1`);
    for (const a of c.accesses) {
      const view = this.exact(cx, a.object.name, a.object.start)!.view!;
      const off = a.offset ? this.invariantValue(cx, a.offset) : "0.0";
      const rng = fb.value("int", `${off} >= -2147483648.0 && ${off} <= 2147483647.0`);
      const oi = fb.value("int64_t", `(int64_t)(${rng} ? ${off} : 0.0)`);
      conds.push(`${rng} && (double)${oi} == ${off} && ${s64} + ${oi} >= 0 && ${last} + ${oi} < (int64_t)${view.len}`);
    }
    const okAll = fb.value("int", `${lim} <= ${si} || (${conds.join(" && ")})`);
    const uncheckedL = fb.label("counted_unchecked");
    const checkedL = fb.label("counted_checked");
    fb.cbr(okAll, uncheckedL, checkedL);
    fb.block(uncheckedL);
    this.countedCopy(cx, s, c.name, si, lim, join, new Set(c.accesses.map((a) => a.member)));
    fb.block(checkedL);
    cx.pendingLabels = [...labels];
    // The rare copy: loops inside it aren't versioned again.
    const outer = cx.noLoopVersions;
    cx.noLoopVersions = true;
    try {
      this.countedCopy(cx, s, c.name, si, lim, join, null);
    } finally {
      cx.noLoopVersions = outer;
    }
  }

  fb.block(generic);
  cx.pendingLabels = labels;
  const outer = cx.noLoopVersions;
  cx.noLoopVersions = true;
  try {
    this.forRest(cx, s, []);
  } finally {
    cx.noLoopVersions = outer;
  }
  fb.block(join);
};

/** One copy of a counted loop with an int32_t counter from `si` to `lim`; `unchecked`: the element accesses it indexes without bounds checks. */
proto.countedCopy = function (cx, s, name, si, lim, join, unchecked) {
  const fb = cx.fb;
  const iv = fb.slot("iv", "int32_t");
  fb.emit(`${iv} = ${si};`);
  this.setIntSlot(cx, name, iv);
  if (unchecked) (cx.unchecked as Unchecked[]).push({ counter: name, iv, members: unchecked });
  const condL = fb.label("counted_cond");
  const bodyL = fb.label("counted_body");
  const updateL = fb.label("counted_update");
  fb.block(condL);
  const i = fb.value("int32_t", iv);
  fb.cbr(`${i} < ${lim}`, bodyL, join);
  fb.block(bodyL);
  try {
    this.loopBody(cx, s.body, join, updateL);
  } finally {
    if (unchecked) cx.unchecked.pop();
  }
  fb.block(updateL);
  const i2 = fb.value("int32_t", iv);
  fb.emit(`${iv} = ${i2} + 1;`);
  fb.br(condL);
  this.setIntSlot(cx, name, null);
};

/**
 * The binding the reference `name` at `at` resolves to, only if codegen has
 * it (no fallback by name: inside a loop body not compiled yet, a name may
 * mean a binding that doesn't exist yet).
 */
proto.exact = function (cx, name, at) {
  const sym = cx.symbols.reference(at);
  if (!sym) return null;
  for (let i = cx.scopes.length - 1; i >= 0; i--) {
    const b = cx.scopes[i].get(name);
    if (b && b.sym === sym) return b;
  }
  return null;
};

/** The index of element access `m` in an unchecked loop copy: the counter plus the offset, which the copy's entry checked. */
proto.uncheckedIndex = function (cx, m) {
  const key = spanKey(m);
  const u = [...(cx.unchecked as Unchecked[])].reverse().find((u) => u.members.has(key));
  if (!u) return null;
  const a = affine(m.property, u.counter);
  if (!a) return null;
  const i = cx.fb.value("int64_t", `(int64_t)${u.iv}`);
  if (!a.offset) return i;
  const off = this.invariantValue(cx, a.offset);
  return cx.fb.value("int64_t", `${i} + (int64_t)${off}`);
};

proto.setIntSlot = function (cx, name, slot) {
  for (let i = cx.scopes.length - 1; i >= 0; i--) {
    const b = cx.scopes[i].get(name);
    if (b) {
      b.intSlot = slot;
      return;
    }
  }
};

// ------------------------------------------------------------- declarations

proto.numericInit = function (cx, b, id, e, constant) {
  let v = this.texpr(cx, e);
  if (b.intRange) {
    cx.fb.emit(`${b.ptr} = ${this.asI64(cx, v)};`);
    b.init = "yes";
    return true;
  }
  if (constant && v.k === "i32") v = { k: "int", v: cx.fb.value("int64_t", `(int64_t)${v.v}`), lo: I32_MIN, hi: I32_MAX };
  b.init = "yes";
  // A const integer keeps its bounds in an integer slot.
  if (constant && v.k === "int") {
    const ptr = cx.fb.slot(id.name, "int64_t");
    cx.fb.emit(`${ptr} = ${v.v};`);
    b.ptr = ptr;
    b.intRange = [v.lo, v.hi];
    return true;
  }
  cx.fb.emit(`${b.ptr} = ${this.asF64(cx, v)};`);
  return true;
};

proto.numericAssign = function (cx, b, e) {
  this.writeNumeric(cx, b, this.texpr(cx, e));
};

// ------------------------------------------------------------- Math
//
// `Math.sqrt(x)` and the rest of numeric.ts's MATH_INLINE are computed
// inline while Math is as the runtime made it (jsos_math_pristine, which
// object.c clears when anything changes Math). The flag is read before the
// arguments are evaluated, as the spec gets the function first; if it's
// cleared, that's got then, and called with them. The arguments are compiled
// once, before the two ways part: compiled in both, code would double with
// each call in another's arguments. A replacement that returns something
// other than a number traps, since code may treat the result as a number.

proto.tryMathCall = function (cx, call) {
  const m = mathCall(call);
  if (!m) return null;
  const [math, name] = m;
  if (cx.resolve(math.name, math.start)) return null;
  const fb = cx.fb;
  const unguarded = cx.mathUnguarded;
  const out = unguarded ? "" : fb.slot("math", "double");
  const fast = fb.label("math_inline");
  const slow = fb.label("math_call");
  const done = fb.label("math_done");
  let pristine = "";
  let replaced = "";
  if (!unguarded) {
    pristine = fb.value("int", "jsos_math_pristine != 0");
    replaced = fb.value("jsval", `${pristine} ? JS_UNDEFINED : jsos_get(${this.builtin("Math")}, ${this.stringConst(cx, name)})`);
  }
  const args: Val[] = call.arguments.map((a: Node) => this.texpr(cx, a));
  if (!unguarded) {
    fb.cbr(pristine, fast, slow);
    fb.block(fast);
  }
  const arg = (i: number): Val => args[i] ?? { k: "boxed", v: "JS_UNDEFINED" };
  const unary = (f: string) => fb.value("double", `${f}(${this.asF64(cx, arg(0))})`);
  let r: string;
  switch (name) {
    case "sqrt":
      r = unary("jsosc_sqrt");
      break;
    case "floor":
      r = unary("__builtin_floor");
      break;
    case "ceil":
      r = unary("__builtin_ceil");
      break;
    case "trunc":
      r = unary("__builtin_trunc");
      break;
    case "abs":
      r = unary("__builtin_fabs");
      break;
    case "fround":
      r = fb.value("double", `(double)(float)${this.asF64(cx, arg(0))}`);
      break;
    case "round": {
      // Half up, keeping -0 for -0.5 <= x <= -0 (as math.c's).
      const x = this.asF64(cx, arg(0));
      const f = fb.value("double", `__builtin_floor(${x})`);
      const q = fb.value("double", `${x} - ${f} >= 0.5 ? ${f} + 1.0 : ${f}`);
      r = fb.value("double", `${q} == 0.0 ? __builtin_copysign(0.0, ${x}) : ${q}`);
      break;
    }
    case "sign": {
      const x = this.asF64(cx, arg(0));
      r = fb.value("double", `${x} > 0.0 ? 1.0 : ${x} < 0.0 ? -1.0 : ${x}`);
      break;
    }
    case "min":
    case "max": {
      // Every argument converted, in order; NaN wins, -0 < +0. As compares
      // and selects, which vectorise: a NaN gives a + b (NaN), equal values
      // their bits ORed (min: -0 wins) or ANDed (max: +0 wins).
      const min = name === "min";
      r = f64(min ? Infinity : -Infinity);
      const lt = min ? "<" : ">";
      for (let i = 0; i < args.length; i++) {
        const x = this.asF64(cx, arg(i));
        const eq = `jsosc_bits_double(jsosc_double_bits(${r}) ${min ? "|" : "&"} jsosc_double_bits(${x}))`;
        r = fb.value("double", `${r} != ${r} || ${x} != ${x} ? ${r} + ${x} : ${r} ${lt} ${x} ? ${r} : ${x} ${lt} ${r} ? ${x} : ${eq}`);
      }
      break;
    }
    case "imul": {
      const a = this.asI32(cx, arg(0));
      const b = this.asI32(cx, arg(1));
      r = fb.value("double", `(double)(int32_t)((uint32_t)${a} * (uint32_t)${b})`);
      break;
    }
    case "clz32": {
      const a = this.asI32(cx, arg(0));
      r = fb.value("double", `${a} == 0 ? 32.0 : (double)__builtin_clz((uint32_t)${a})`);
      break;
    }
    default: {
      const n = MATH_LIBM.get(name);
      if (n === undefined) throw new Error(`Math.${name} isn't inline`);
      const xs: string[] = [];
      for (let i = 0; i < n; i++) xs.push(this.asF64(cx, arg(i)));
      // Arguments past the ones it takes were evaluated above, but aren't converted.
      if (this.sdk) {
        r = fb.value("double", `jsosc_math(${this.builtin("Math")}, ${this.stringConst(cx, name)}, ${n}, (double[]){${xs.join(", ")}})`);
        break;
      }
      r = fb.value("double", `jsos_libm_${name}(${xs.join(", ")})`);
    }
  }
  // In a loop's copy for a pristine Math (purity.ts), nothing in the loop
  // can change it: no guard.
  if (unguarded) return { k: "f64", v: r };
  fb.emit(`${out} = ${r};`);
  fb.br(done);

  fb.block(slow);
  const [argc, argv] = this.argv(cx, args.map((a) => this.boxVal(cx, a)));
  const notNumber = this.module.cstring(`Math.${name} was replaced by a function that returned a non-number (not supported)`);
  fb.emit(`${out} = jsos_math_replaced(${replaced}, ${argc}, ${argv}, ${this.calleeText(call.callee)}, ${notNumber});`);
  fb.br(done);
  fb.block(done);
  return { k: "f64", v: fb.value("double", out) };
};

proto.tryInline = function () {
  return null;
};
