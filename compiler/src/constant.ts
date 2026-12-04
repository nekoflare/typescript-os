// Conditions known at compile time, so codegen compiles only the branch
// that can run (`if`, `?:`, `&&`/`||`/`??`, `switch`). Nothing in the other
// one is referenced, which is what lets code for another architecture sit
// behind `if (__JSOS_ARCH__ === "...")`: esbuild's `--define` turns the
// test into `"x86_64" === "aarch64"`, and its intrinsics need not exist.
//
// Only expressions without side effects that are constant by themselves:
// literals, `undefined`, and `!`, `void`, `typeof`, `-`, `===`/`!==`,
// `==`/`!=` (when no conversion is involved), `&&`/`||`/`??` of them.
// Not bindings: a `var` (what esbuild makes of a module's `const`) reads
// as undefined until its initialiser has run, which code may see.
import { type Node, literalKind } from "./ast.ts";

export type Const =
  | { k: "undefined" }
  | { k: "null" }
  | { k: "bool"; v: boolean }
  | { k: "number"; v: number }
  | { k: "string"; v: string };

export function truthy(c: Const): boolean {
  switch (c.k) {
    case "undefined":
    case "null":
      return false;
    case "bool":
      return c.v;
    case "number":
      return c.v !== 0 && !Number.isNaN(c.v);
    case "string":
      return c.v.length > 0;
  }
}

function nullish(c: Const): boolean {
  return c.k === "undefined" || c.k === "null";
}

function typeOf(c: Const): string {
  switch (c.k) {
    case "undefined":
      return "undefined";
    case "null":
      return "object";
    case "bool":
      return "boolean";
    case "number":
      return "number";
    case "string":
      return "string";
  }
}

/** `===` (numbers compare as doubles: NaN is unequal, -0 equals 0). */
export function strictEq(a: Const, b: Const): boolean {
  if (a.k !== b.k) return false;
  if (a.k === "undefined" || a.k === "null") return true;
  return (a as { v: unknown }).v === (b as { v: unknown }).v;
}

/** `==`, when it needs no conversion: values of one type, or null/undefined against anything. */
function looseEq(a: Const, b: Const): boolean | null {
  if (nullish(a) || nullish(b)) return nullish(a) && nullish(b);
  return a.k === b.k ? strictEq(a, b) : null;
}

/**
 * The value of `e`, if it is a constant. `isGlobal(name, start)` says
 * whether a reference to `name` there is the global object's (so
 * `undefined` isn't a local of that name).
 */
export function value(e: Node, isGlobal: (name: string, start: number) => boolean): Const | null {
  switch (e.type) {
    case "Literal":
      switch (literalKind(e)) {
        case "boolean":
          return { k: "bool", v: e.value };
        case "null":
          return { k: "null" };
        case "number":
          return { k: "number", v: e.value };
        case "string":
          return { k: "string", v: e.value };
      }
      return null;
    case "TemplateLiteral":
      if (e.expressions.length === 0 && e.quasis[0].value.cooked !== null) return { k: "string", v: e.quasis[0].value.cooked };
      return null;
    case "Identifier":
      return e.name === "undefined" && isGlobal("undefined", e.start) ? { k: "undefined" } : null;
    case "ParenthesizedExpression":
      return value(e.expression, isGlobal);
    case "UnaryExpression": {
      const v = value(e.argument, isGlobal);
      if (!v) return null;
      switch (e.operator) {
        case "!":
          return { k: "bool", v: !truthy(v) };
        case "void":
          return { k: "undefined" };
        case "typeof":
          return { k: "string", v: typeOf(v) };
        case "-":
          return v.k === "number" ? { k: "number", v: -v.v } : null;
      }
      return null;
    }
    case "BinaryExpression": {
      const l = value(e.left, isGlobal);
      if (!l) return null;
      const r = value(e.right, isGlobal);
      if (!r) return null;
      switch (e.operator) {
        case "===":
          return { k: "bool", v: strictEq(l, r) };
        case "!==":
          return { k: "bool", v: !strictEq(l, r) };
        case "==": {
          const q = looseEq(l, r);
          return q === null ? null : { k: "bool", v: q };
        }
        case "!=": {
          const q = looseEq(l, r);
          return q === null ? null : { k: "bool", v: !q };
        }
      }
      return null;
    }
    case "LogicalExpression": {
      const left = value(e.left, isGlobal);
      if (!left) return null;
      return takesLeft(e.operator, left) ? left : value(e.right, isGlobal);
    }
  }
  return null;
}

/**
 * Whether `e` is a constant, and if so whether it is truthy. Also when only
 * the left side of `&&`/`||` is constant but decides (`false && f()`).
 */
export function truthiness(e: Node, isGlobal: (name: string, start: number) => boolean): boolean | null {
  switch (e.type) {
    case "ParenthesizedExpression":
      return truthiness(e.expression, isGlobal);
    case "LogicalExpression":
      if (e.operator !== "??") {
        const left = value(e.left, isGlobal);
        if (!left) return null;
        return takesLeft(e.operator, left) ? truthy(left) : truthiness(e.right, isGlobal);
      }
      break;
    case "UnaryExpression":
      if (e.operator === "!") {
        const t = truthiness(e.argument, isGlobal);
        return t === null ? null : !t;
      }
      break;
  }
  const v = value(e, isGlobal);
  return v ? truthy(v) : null;
}

/** Whether `left op right` is `left` (without evaluating `right`). */
export function takesLeft(op: string, left: Const): boolean {
  switch (op) {
    case "||":
      return truthy(left);
    case "&&":
      return !truthy(left);
    default:
      return !nullish(left);
  }
}
