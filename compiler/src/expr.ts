// Expressions: operators, calls, property access, literals, templates,
// classes and their private names, identifiers (codegen.ts).
import { type Node, literalKind, strip } from "./ast.ts";
import {
  type Binding,
  type Place,
  type Private,
  ACTIVE_FN,
  ATTR_ACCESSOR,
  ATTR_CLASS_ACCESSOR,
  ATTR_DEFAULT,
  ATTR_METHOD,
  BRAND,
  BUILTIN_GLOBALS,
  Compiler,
  HOME_CLASS,
  HOME_PROTO,
  err,
  fnSrcArrow,
  fnSrcClassConstructor,
  fnSrcFields,
  fnSrcFunction,
  isAnonymousFunction,
  privateBindings,
  readBinding,
  unitsOf,
  writeBinding,
} from "./codegen.ts";
import * as constant from "./constant.ts";
import { FALSE, HOLE, NULL, TRUE, UNDEFINED, bits, num, numberBits } from "./value.ts";

declare module "./codegen.ts" {
  interface Compiler {
    cond(cx: FnCtx, e: Node): string;
    truthy(cx: FnCtx, v: string): string;
    exprNamed(cx: FnCtx, e: Node, name: string): string;
    expr(cx: FnCtx, e: Node): string;
    exprAt(cx: FnCtx, e: Node): string;
    stringConst(cx: FnCtx, s: string | number[]): string;
    stringTable(name: string, strings: (number[] | null)[]): void;
    template(cx: FnCtx, t: Node): string;
    staticTypeof(cx: FnCtx, e: Node): string | null;
    unboundName(cx: FnCtx, e: Node): string | null;
    logical(cx: FnCtx, l: Node): string;
    logicalAssign(cx: FnCtx, place: Place, op: string, right: Node): string;
    calleeText(callee: Node): string;
    calleeSource(e: Node): string;
    chain(cx: FnCtx, ch: Node): string;
    memberGet(cx: FnCtx, m: Node): string;
    optionalCheck(cx: FnCtx, v: string, at: Node): void;
    call(cx: FnCtx, call: Node): string;
    invoke(cx: FnCtx, f: string, self: string, argc: string, argv: string, what: string, ic?: string): string;
    memberCallee(cx: FnCtx, m: Node): [string, string, string?];
    taggedTemplate(cx: FnCtx, t: Node): string;
    args(cx: FnCtx, args: Node[]): string[];
    spreadArgs(cx: FnCtx, args: Node[]): string;
    argv(cx: FnCtx, args: string[]): [string, string];
    icGlobal(call?: boolean): string;
    define(cx: FnCtx, obj: string, key: string, staticKey: boolean, value: string, attrs: number): void;
    getNamed(cx: FnCtx, obj: string, key: string): string;
    memberParts(cx: FnCtx, m: Node): [string, string];
    memberPlace(cx: FnCtx, m: Node): Place;
    place(cx: FnCtx, t: Node): Place;
    loadPlace(cx: FnCtx, p: Place): string;
    storePlace(cx: FnCtx, p: Place, v: string): void;
    objectLiteral(cx: FnCtx, o: Node): string;
    objectLiteralTable(cx: FnCtx, o: Node): string | null;
    propKey(cx: FnCtx, key: Node, computed: boolean): [string, number[] | null];
    private(name: string): Private;
    privateBinding(cx: FnCtx, name: string): string;
    privateObject(cx: FnCtx, m: Node): string;
    privateCheck(cx: FnCtx, obj: string, name: string, p: Private): void;
    privateGet(cx: FnCtx, obj: string, name: string): string;
    privateSet(cx: FnCtx, obj: string, name: string, v: string): void;
    klass(cx: FnCtx, c: Node, name: string): string;
    classEval(cx: FnCtx, c: Node, name: string): string;
    classBody(cx: FnCtx, c: Node, name: string, ctor: Node | null, fields: Node[], staticFields: Node[], privates: Map<string, Private>): string;
    arrayLiteral(cx: FnCtx, a: Node): string;
    loadIdent(cx: FnCtx, name: string, at: number): string;
    storeIdent(cx: FnCtx, name: string, at: number, v: string): void;
    tdzError(cx: FnCtx, name: string): void;
    checkHole(cx: FnCtx, v: string, name: string): void;
    superMember(cx: FnCtx, m: Node): [string, string] | null;
    // typed.ts, inline.ts, asm.ts
    tryNumCompare(cx: FnCtx, e: Node): string | null;
    isNum(cx: FnCtx, e: Node): boolean;
    texprF64(cx: FnCtx, e: Node): string;
    tryTexprBoxed(cx: FnCtx, e: Node): string | null;
    viewReadBoxed(cx: FnCtx, m: Node): string | null;
    asmCall(cx: FnCtx, call: Node, variant: string): string;
  }
}

/** Binary operators, by the fast path or runtime function that does them. */
export const BINARY: Record<string, string> = {
  "+": "add",
  "-": "sub",
  "*": "mul",
  "/": "div",
  "%": "mod",
  "<": "lt",
  ">": "gt",
  "<=": "le",
  ">=": "ge",
  "===": "strict_eq",
  "!==": "strict_ne",
  "==": "loose_eq",
  "!=": "loose_ne",
  "**": "exp",
  "&": "bit_and",
  "|": "bit_or",
  "^": "bit_xor",
  "<<": "shl",
  ">>": "sar",
  ">>>": "shr",
  in: "in",
  instanceof: "instanceof",
};
/** Operators with a fast path (compiled.h), by name. */
const FAST = new Set([
  "add", "sub", "mul", "div", "mod", "lt", "gt", "le", "ge", "strict_eq", "strict_ne", "loose_eq", "loose_ne",
  "bit_and", "bit_or", "bit_xor", "shl", "sar", "shr",
  "neg", "to_number", "to_numeric", "inc", "dec", "bit_not", "not",
]);

/** The function to call for a runtime operator: its fast path if it has one. */
export function opFn(op: string): string {
  return FAST.has(op) ? `jsosf_${op}` : `jsos_${op}`;
}

/** The code units of an identifier or string property key. */
export function staticKey(key: Node, computed: boolean): number[] | null {
  if (key.type === "Identifier" && !computed) return unitsOf(key.name);
  if (literalKind(key) === "string") return unitsOf(key.value);
  return null;
}

export function hasSpread(args: Node[]): boolean {
  return args.some((a) => a.type === "SpreadElement");
}

/** What kind of member expression `m` is. */
export function memberKind(m: Node): "static" | "computed" | "private" {
  if (m.property.type === "PrivateIdentifier") return "private";
  return m.computed ? "computed" : "static";
}

const proto = Compiler.prototype;

/** Evaluate `e` for its truthiness, as a C condition. */
proto.cond = function (cx, e) {
  const t = this.tryNumCompare(cx, e);
  if (t !== null) return t;
  if (this.isNum(cx, e)) {
    const d = this.texprF64(cx, e);
    return cx.fb.value("int", `${d} < 0 || ${d} > 0`);
  }
  const v = this.expr(cx, e);
  return this.truthy(cx, v);
};

proto.truthy = function (cx, v) {
  return cx.fb.value("int", `jsosf_truthy(${v})`);
};

/** `e`, naming it `name` if it is an anonymous function. */
proto.exprNamed = function (cx, e, name) {
  if (isAnonymousFunction(e)) {
    e = strip(e);
    switch (e.type) {
      case "FunctionExpression":
        return this.closure(cx, fnSrcFunction(e, false), name);
      case "ArrowFunctionExpression":
        return this.closure(cx, fnSrcArrow(e), name);
      case "ClassExpression":
        return this.klass(cx, e, name);
    }
  }
  return this.expr(cx, e);
};

proto.expr = function (cx, e) {
  const before = this.debugAt(cx, e.start);
  try {
    return this.exprAt(cx, e);
  } finally {
    cx.fb.loc = before;
  }
};

proto.exprAt = function (cx, e) {
  const fb = cx.fb;
  // Numbers stay unboxed inside typed expressions (typed.ts).
  if (!(e.type === "Identifier" || literalKind(e) === "number")) {
    if (e.type === "MemberExpression" && e.computed && !e.optional) {
      const v = this.viewReadBoxed(cx, e);
      if (v !== null) return v;
    }
    const t = this.tryNumCompare(cx, e);
    if (t !== null) return fb.value("jsval", `${t} ? JS_TRUE : JS_FALSE`);
    const v = this.tryTexprBoxed(cx, e);
    if (v !== null) return v;
  }
  switch (e.type) {
    case "Literal":
      switch (literalKind(e)) {
        case "number":
          return num(e.value);
        case "boolean":
          return bits(e.value ? TRUE : FALSE);
        case "null":
          return bits(NULL);
        case "string":
          return this.stringConst(cx, e.value);
        case "bigint": {
          // The magnitude (literals are never negative), 32 bits a limb.
          let v = BigInt(e.bigint ?? e.value);
          const limbs: number[] = [];
          while (v > 0n) {
            limbs.push(Number(v & 0xffffffffn));
            v >>= 32n;
          }
          if (this.sdk) return fb.value("jsval", this.sdk.bigint(String(BigInt(e.bigint ?? e.value))));
          const g = this.module.jsBigint(limbs);
          return fb.value("jsval", `js_from_cell((jsos_cell *)&${g})`);
        }
        case "regexp": {
          // A new object each time it is evaluated: /source/flags.
          const source = this.stringConst(cx, e.regex.pattern);
          const flags = this.stringConst(cx, e.regex.flags);
          return fb.value("jsval", `jsos_regexp_new(${source}, ${flags})`);
        }
      }
      break;
    case "TemplateLiteral":
      return this.template(cx, e);
    case "TaggedTemplateExpression":
      return this.taggedTemplate(cx, e);
    case "ParenthesizedExpression":
      return this.expr(cx, e.expression);
    case "Identifier":
      return this.loadIdent(cx, e.name, e.start);
    case "ThisExpression":
      return this.thisValue(cx);
    case "FunctionExpression":
      return this.closure(cx, fnSrcFunction(e, false), e.id?.name ?? "");
    case "ArrowFunctionExpression":
      return this.closure(cx, fnSrcArrow(e), "");
    case "ClassExpression":
      return this.klass(cx, e, e.id?.name ?? "");
    case "MemberExpression":
      return this.memberGet(cx, e);
    case "ChainExpression":
      return this.chain(cx, e);
    case "ObjectExpression":
      return this.objectLiteral(cx, e);
    case "ArrayExpression":
      return this.arrayLiteral(cx, e);
    case "SequenceExpression": {
      let last = "JS_UNDEFINED";
      for (const x of e.expressions) last = this.expr(cx, x);
      return last;
    }
    case "BinaryExpression": {
      if (e.left.type === "PrivateIdentifier") {
        // `#x in o`.
        const name = `#${e.left.name}`;
        const o = this.expr(cx, e.right);
        const what = this.stringConst(cx, name);
        const key = this.private(name).kind === "field" ? this.privateBinding(cx, name) : this.privateBinding(cx, `${name} brand`);
        return fb.value("jsval", `jsos_private_in(${key}, ${o}, ${what})`);
      }
      const l = this.expr(cx, e.left);
      const r = this.expr(cx, e.right);
      const op = BINARY[e.operator];
      if (!op) err(e, `operator \`${e.operator}\` is not supported yet`);
      return fb.value("jsval", `${opFn(op)}(${l}, ${r})`);
    }
    case "UnaryExpression": {
      switch (e.operator) {
        case "typeof": {
          const known = this.staticTypeof(cx, e.argument);
          if (known !== null) return this.stringConst(cx, known);
          const name = this.unboundName(cx, e.argument);
          if (name !== null) {
            const key = this.stringConst(cx, name);
            return fb.value("jsval", `jsos_global_typeof(${key})`);
          }
          const v = this.expr(cx, e.argument);
          return fb.value("jsval", `jsos_typeof(${v})`);
        }
        case "delete": {
          const arg = strip(e.argument);
          if (arg.type === "MemberExpression") {
            const [obj, key] = this.memberParts(cx, arg);
            return fb.value("jsval", `jsos_delete(${obj}, ${key})`);
          }
          this.expr(cx, arg);
          return "JS_TRUE";
        }
        case "void":
          this.expr(cx, e.argument);
          return "JS_UNDEFINED";
      }
      const v = this.expr(cx, e.argument);
      const f = { "-": "neg", "+": "to_number", "!": "not", "~": "bit_not" }[e.operator as string];
      if (!f) err(e, `operator \`${e.operator}\` is not supported yet`);
      return fb.value("jsval", `${opFn(f)}(${v})`);
    }
    case "LogicalExpression":
      return this.logical(cx, e);
    case "ConditionalExpression": {
      const known = constant.truthiness(e.test, (n, at) => cx.resolve(n, at) === null);
      if (known !== null) return this.expr(cx, known ? e.consequent : e.alternate);
      const slot = fb.slot("cond");
      const thenL = fb.label("cond_then");
      const elseL = fb.label("cond_else");
      const endL = fb.label("cond_end");
      const t = this.cond(cx, e.test);
      fb.cbr(t, thenL, elseL);
      fb.block(thenL);
      const a = this.expr(cx, e.consequent);
      fb.emit(`${slot} = ${a};`);
      fb.br(endL);
      fb.block(elseL);
      const b = this.expr(cx, e.alternate);
      fb.emit(`${slot} = ${b};`);
      fb.block(endL);
      return fb.value("jsval", slot);
    }
    case "AssignmentExpression": {
      if (e.left.type === "ArrayPattern" || e.left.type === "ObjectPattern") {
        const v = this.expr(cx, e.right);
        this.assignPattern(cx, e.left, v);
        return v;
      }
      const place = this.place(cx, e.left);
      if (e.operator === "||=" || e.operator === "&&=" || e.operator === "??=") {
        return this.logicalAssign(cx, place, e.operator.slice(0, 2), e.right);
      }
      let value: string;
      if (e.operator === "=") {
        value = place.k === "var" ? this.exprNamed(cx, e.right, place.name) : this.expr(cx, e.right);
      } else {
        const op = BINARY[e.operator.slice(0, -1)];
        if (!op) err(e, `operator \`${e.operator}\` is not supported yet`);
        const old = this.loadPlace(cx, place);
        const r = this.expr(cx, e.right);
        value = fb.value("jsval", `${opFn(op)}(${old}, ${r})`);
      }
      this.storePlace(cx, place, value);
      return value;
    }
    case "UpdateExpression": {
      const arg = e.argument;
      let place: Place;
      if (arg.type === "Identifier") place = { k: "var", name: arg.name, at: arg.start };
      else if (arg.type === "MemberExpression") place = this.memberPlace(cx, arg);
      else err(e, "unsupported update target");
      const old0 = this.loadPlace(cx, place);
      // ToNumeric, then +1 or +1n.
      const old = fb.value("jsval", `jsosf_to_numeric(${old0})`);
      const nw = fb.value("jsval", `${e.operator === "++" ? "jsosf_inc" : "jsosf_dec"}(${old})`);
      this.storePlace(cx, place, nw);
      return e.prefix ? nw : old;
    }
    case "CallExpression":
      return this.call(cx, e);
    case "NewExpression": {
      if (this.sdk && this.unboundName(cx, e.callee) === "Worker") err(e, "a driver has no workers");
      const f = this.expr(cx, e.callee);
      if (hasSpread(e.arguments)) {
        const arr = this.spreadArgs(cx, e.arguments);
        const what = this.calleeText(e.callee);
        return fb.value("jsval", `jsos_construct_spread(${f}, ${arr}, ${what})`);
      }
      const args = this.args(cx, e.arguments);
      const [argc, argv] = this.argv(cx, args);
      const what = this.calleeText(e.callee);
      return fb.value("jsval", `jsos_construct(${f}, ${argc}, ${argv}, ${what})`);
    }
    case "AwaitExpression": {
      const v = this.expr(cx, e.argument);
      return this.awaitValue(cx, v, e);
    }
    case "ImportExpression": {
      if (e.phase) err(e, `\`import.${e.phase}\` is not supported yet`);
      if (this.sdk) err(e, "import() isn't there for a driver, which is one file");
      // A module of the program by its name, or whatever the runtime finds.
      const src = strip(e.source);
      const name = literalKind(src) === "string" ? src.value : src.type === "TemplateLiteral" && !src.expressions.length ? src.quasis[0].value.cooked : null;
      const init = name === null ? null : this.dynamicImport(name);
      const specifier = init === null ? this.expr(cx, e.source) : null;
      const options = e.options ? this.expr(cx, e.options) : "JS_UNDEFINED";
      return fb.value("jsval", init !== null ? `${init}${options})` : `jsos_import(${specifier}, ${options})`);
    }
    case "YieldExpression": {
      const v = e.argument ? this.expr(cx, e.argument) : "JS_UNDEFINED";
      return e.delegate ? this.yieldStar(cx, v, e) : this.yieldValue(cx, v, e);
    }
  }
  err(e, "unsupported expression");
};

/** A NaN-boxed pointer to a static string cell with these code units. */
proto.stringConst = function (cx, s) {
  if (this.sdk) return cx.fb.value("jsval", this.sdk.string(typeof s === "string" ? unitsOf(s) : s));
  const g = this.module.jsString(typeof s === "string" ? unitsOf(s) : s);
  return cx.fb.value("jsval", `js_from_cell(&${g}.header)`);
};

/** The module's array `name` of string constants' cells (null: none), as jsos_template_object and jsos_object_literal take it. */
proto.stringTable = function (name, strings) {
  if (this.sdk) {
    this.sdk.stringTable(name, strings);
    return;
  }
  const cells = strings.map((s) => (s === null ? "0" : `(jsos_cell *)&${this.module.jsString(s)}`));
  this.module.addGlobal(`static jsos_cell *const ${name}[${strings.length}] = {${cells.join(", ")}};`);
};

/** `a${x}b`: each substitution is evaluated and converted with ToString in order, then everything is concatenated. */
proto.template = function (cx, t) {
  // `cooked` is only missing for invalid escapes, which the parser rejects
  // in untagged templates.
  const quasi = (i: number): string => t.quasis[i].value.cooked ?? "";
  let acc = this.stringConst(cx, quasi(0));
  t.expressions.forEach((e: Node, i: number) => {
    const v = this.expr(cx, e);
    const s = cx.fb.value("jsval", `jsos_to_string(${v})`);
    acc = cx.fb.value("jsval", `jsos_string_concat(${acc}, ${s})`);
    const q = quasi(i + 1);
    if (q.length) {
      const qs = this.stringConst(cx, q);
      acc = cx.fb.value("jsval", `jsos_string_concat(${acc}, ${qs})`);
    }
  });
  return acc;
};

/** `typeof` of a name that isn't bound: "undefined" (no ReferenceError), except for globals that exist. */
proto.staticTypeof = function (cx, e) {
  e = strip(e);
  if (e.type !== "Identifier" || cx.resolve(e.name, e.start)) return null;
  return e.name === "Promise" ? "function" : null;
};

/** `name` when `e` is an identifier no scope binds that isn't read specially (`undefined`, the built-in constructors): a global object property. */
proto.unboundName = function (cx, e) {
  e = strip(e);
  if (e.type !== "Identifier") return null;
  const name: string = e.name;
  if (cx.resolve(name, e.start) || BUILTIN_GLOBALS.has(name)) return null;
  if (name === "undefined" || name === "NaN" || name === "Infinity") return null;
  return name;
};

proto.logical = function (cx, l) {
  const fb = cx.fb;
  // A constant left side (which has no side effects) decides which side it is.
  const left0 = constant.value(l.left, (n, at) => cx.resolve(n, at) === null);
  if (left0) return this.expr(cx, constant.takesLeft(l.operator, left0) ? l.left : l.right);
  const slot = fb.slot("logical");
  const rhsL = fb.label("logical_rhs");
  const endL = fb.label("logical_end");
  const left = this.expr(cx, l.left);
  fb.emit(`${slot} = ${left};`);
  // `a || b`: keep a when truthy.  `a && b`: keep a when falsy.
  const takeLeft = l.operator === "??" ? fb.value("int", `!jsos_is_nullish(${left})`) : this.truthy(cx, left);
  if (l.operator === "&&") fb.cbr(takeLeft, rhsL, endL);
  else fb.cbr(takeLeft, endL, rhsL);
  fb.block(rhsL);
  const right = this.expr(cx, l.right);
  fb.emit(`${slot} = ${right};`);
  fb.block(endL);
  return fb.value("jsval", slot);
};

/** `x ||= y`, `x &&= y`, `x ??= y`: only assigns when the right side is evaluated. */
proto.logicalAssign = function (cx, place, op, right) {
  const fb = cx.fb;
  const slot = fb.slot("logical");
  const rhsL = fb.label("lassign_rhs");
  const endL = fb.label("lassign_end");
  const old = this.loadPlace(cx, place);
  fb.emit(`${slot} = ${old};`);
  let keep: string;
  if (op === "||") keep = this.truthy(cx, old);
  else if (op === "&&") keep = fb.value("int", `!${this.truthy(cx, old)}`);
  else keep = fb.value("int", `!jsos_is_nullish(${old})`);
  fb.cbr(keep, endL, rhsL);
  fb.block(rhsL);
  const v = place.k === "var" ? this.exprNamed(cx, right, place.name) : this.expr(cx, right);
  this.storePlace(cx, place, v);
  fb.emit(`${slot} = ${v};`);
  fb.block(endL);
  return fb.value("jsval", slot);
};

/** The callee's source text for "x is not a function" messages, as V8 does. */
proto.calleeText = function (callee) {
  const text = this.calleeSource(callee);
  return this.module.cstring(text.length <= 60 && !text.includes("\n") ? text : "expression");
};

/** The callee as V8 prints it: its source, but `o["k"]` as `o.k`. */
proto.calleeSource = function (e) {
  const source = (n: Node) => this.source.slice(n.start, n.end);
  if (e.type === "MemberExpression") {
    switch (memberKind(e)) {
      case "static":
        return `${this.calleeSource(e.object)}.${e.property.name}`;
      case "private":
        return `${this.calleeSource(e.object)}[#${e.property.name}]`;
      case "computed": {
        const k = e.property;
        if (literalKind(k) === "string") return `${this.calleeSource(e.object)}.${k.value}`;
        if (k.type === "TemplateLiteral" && k.expressions.length === 0) return `${this.calleeSource(e.object)}.${k.quasis[0].value.cooked ?? ""}`;
        return `${this.calleeSource(e.object)}[${source(k)}]`;
      }
    }
  }
  return source(e);
};

/**
 * `a?.b`, `a?.[k]`, `f?.()` and what follows them in the chain: each `?.`
 * (see `optionalCheck`) skips the rest of the chain, which is then undefined.
 */
proto.chain = function (cx, ch) {
  const slot = cx.fb.slot("chain");
  const end = cx.fb.label("chain_end");
  cx.chains.push([slot, end]);
  let v: string;
  try {
    const x = ch.expression;
    if (x.type === "CallExpression") v = this.call(cx, x);
    else if (x.type === "MemberExpression") v = this.memberGet(cx, x);
    else v = this.expr(cx, x);
  } finally {
    cx.chains.pop();
  }
  cx.fb.emit(`${slot} = ${v};`);
  cx.fb.block(end);
  return cx.fb.value("jsval", slot);
};

/** The value of `o.name`, `o[k]` or `super.x`. */
proto.memberGet = function (cx, m) {
  const sup = this.superMember(cx, m);
  if (sup) return sup[0];
  // `asm(...).name`: the output itself, with no object (asm.ts).
  if (memberKind(m) === "static" && !m.optional) {
    const variant = this.isAsmCall(cx, m.object);
    if (variant !== null) return this.asmOutputs(cx, strip(m.object), variant).get(m.property.name) ?? "JS_UNDEFINED";
  }
  if (memberKind(m) === "private") {
    const obj = this.privateObject(cx, m);
    return this.privateGet(cx, obj, `#${m.property.name}`);
  }
  if (memberKind(m) === "static") {
    const inlined = this.tryInlineGetter(cx, m);
    if (inlined !== null) return inlined;
  }
  const [obj, key] = this.memberParts(cx, m);
  // An array's or a typed array's length isn't a property of its shape, so
  // a cache of `length` never matches theirs: jsosf_get_length reads them.
  if (memberKind(m) === "static" && m.property.name === "length") return cx.fb.value("jsval", `jsosf_get_length(${obj}, ${key}, ${this.icGlobal()})`);
  if (memberKind(m) === "static") return this.getNamed(cx, obj, key);
  return cx.fb.value("jsval", `jsosf_get_elem(${obj}, ${key})`);
};

/** At a `?.`: if `v` is null or undefined, the innermost chain is undefined and nothing more of it runs. */
proto.optionalCheck = function (cx, v, at) {
  const c = cx.chains[cx.chains.length - 1];
  if (!c) err(at, "`?.` outside an optional chain");
  const [slot, end] = c;
  const goOn = cx.fb.label("chain_go");
  // The slot is undefined unless the chain gets to its end, which stores its value.
  cx.fb.emit(`${slot} = JS_UNDEFINED;`);
  cx.fb.cbr(`jsos_is_nullish(${v})`, end, goOn);
  cx.fb.block(goOn);
};

/** `super.x` / `super[k]`: (the value, `this`). The key is evaluated after `this` is checked, as GetSuperBase does. */
proto.superMember = function (cx, m) {
  if (m.object.type !== "Super") return null;
  const homeB = cx.home ? cx.lookup(cx.home) : null;
  if (!homeB) err(m, "`super` in object literal methods is not supported yet");
  const self = this.thisValue(cx);
  let key: string;
  switch (memberKind(m)) {
    case "static":
      key = this.stringConst(cx, m.property.name);
      break;
    case "computed":
      key = this.expr(cx, m.property);
      break;
    default:
      err(m, "private fields are not supported yet");
  }
  const home = readBinding(cx.fb, homeB);
  const v = cx.fb.value("jsval", `jsos_super_get(${home}, ${key}, ${self})`);
  return [v, self];
};

proto.call = function (cx, call) {
  const fb = cx.fb;
  let direct: string | null = null;
  let f: string;
  let self = "JS_UNDEFINED";
  const callee = call.callee;
  // `asm(...)`, `asm.volatile(...)`, ... (asm.ts).
  if (callee.type === "Identifier" && cx.resolve(callee.name, callee.start)?.direct?.k === "asm") return this.asmCall(cx, call, "");
  if (
    callee.type === "MemberExpression" &&
    memberKind(callee) === "static" &&
    callee.object.type === "Identifier" &&
    cx.resolve(callee.object.name, callee.object.start)?.direct?.k === "asm"
  ) {
    return this.asmCall(cx, call, callee.property.name);
  }
  let callIc: string | undefined;
  const inlined = this.tryInlineMethod(cx, call);
  if (inlined !== null) return inlined;
  if (callee.type === "MemberExpression") {
    [f, self, callIc] = this.memberCallee(cx, callee);
  } else if (callee.type === "Identifier") {
    const b = cx.resolve(callee.name, callee.start);
    const d = b?.direct;
    if (d?.k === "intrinsic" && !hasSpread(call.arguments)) {
      // Evaluate all arguments left to right, then pad or drop.
      const args = this.args(cx, call.arguments);
      while (args.length < d.arity) args.push("JS_UNDEFINED");
      const fn = this.declareIntrinsic(d.name, d.arity);
      return fb.value("jsval", `${fn}(${args.slice(0, d.arity).join(", ")})`);
    }
    // With spread, intrinsics are called through their wrapper.
    if (d?.k === "function") direct = d.code;
    f = this.loadIdent(cx, callee.name, callee.start);
  } else if (callee.type === "Super") {
    if (!cx.lookup(ACTIVE_FN)) err(callee, "super() outside a derived constructor");
    if (hasSpread(call.arguments)) {
      const arr = this.spreadArgs(cx, call.arguments);
      const [cls, nt] = this.superCallBindings(cx);
      const obj = fb.value("jsval", `jsos_super_construct_spread(${cls}, ${nt}, ${arr})`);
      return this.superBind(cx, cls, obj);
    }
    const args = this.args(cx, call.arguments);
    const [argc, argv] = this.argv(cx, args);
    return this.superConstruct(cx, argc, argv);
  } else {
    f = this.expr(cx, callee);
  }
  if (call.optional) {
    // `f?.()`: a direct call's function is never nullish.
    direct = null;
    callIc = undefined;
    this.optionalCheck(cx, f, call);
  }
  if (hasSpread(call.arguments)) {
    const arr = this.spreadArgs(cx, call.arguments);
    const what = this.calleeText(callee);
    return fb.value("jsval", `jsos_call_spread(${f}, ${self}, ${arr}, ${what})`);
  }
  const args = this.args(cx, call.arguments);
  const what = this.calleeText(callee);
  // `o.push(v)`: an array's append in place (compiled.h).
  if (callIc && !this.sdk && args.length === 1 && callee.type === "MemberExpression" && memberKind(callee) === "static" && callee.property.name === "push")
    return fb.value("jsval", `jsosf_push1(${f}, ${self}, ${args[0]}, ${callIc}, ${what})`);
  const [argc, argv] = this.argv(cx, args);
  if (direct) return fb.value("jsval", `${direct}(${f}, ${self}, ${argc}, ${argv})`);
  return this.invoke(cx, f, self, argc, argv, what, callIc);
};

/** Calls the value `f`, which `what` names in the TypeError if it's no function (`ic`: through a method call's cache). */
proto.invoke = function (cx, f, self, argc, argv, what, ic) {
  if (this.sdk) return cx.fb.value("jsval", `tsos_invoke(${f}, ${self}, ${argc}, ${argv}, ${what})`);
  const code = cx.fb.value("jsos_code", ic ? `jsosf_callee_ic(${f}, ${ic}, ${what})` : `jsos_callee_code(${f}, ${what})`);
  return cx.fb.value("jsval", `${code}(${f}, ${self}, ${argc}, ${argv})`);
};

/** The function and `this` of a call to `o.f`, `o[k]`, `o.#f` or `super.f`. */
proto.memberCallee = function (cx, m) {
  const sup = this.superMember(cx, m);
  if (sup) return sup;
  if (memberKind(m) === "private") {
    const obj = this.privateObject(cx, m);
    return [this.privateGet(cx, obj, `#${m.property.name}`), obj];
  }
  const [obj, key] = this.memberParts(cx, m);
  if (memberKind(m) !== "static") return [cx.fb.value("jsval", `jsos_get(${obj}, ${key})`), obj];
  const ic = this.icGlobal(true);
  return [cx.fb.value("jsval", `jsosf_get_ic(${obj}, ${key}, ${ic})`), obj, ic];
};

/**
 * tag`a${x}b`: the tag is called (with `this` as for a call) with the site's
 * strings array (`jsos_template_object`: the same object each time this
 * site runs, in this agent) and the substitutions, unconverted.
 */
proto.taggedTemplate = function (cx, t) {
  let f: string;
  let self = "JS_UNDEFINED";
  if (t.tag.type === "MemberExpression") [f, self] = this.memberCallee(cx, t.tag);
  else f = this.expr(cx, t.tag);
  const quasis: Node[] = t.quasi.quasis;
  const n = quasis.length;
  // The template's start, not the tag's: tag`a``b` has two sites.
  const id = t.quasi.start;
  if (!this.templateSites.has(id)) {
    this.templateSites.add(id);
    const cooked = quasis.map((q) => (q.value.cooked === null ? null : unitsOf(q.value.cooked)));
    // The raw text with each CR LF and lone CR read as LF (TRV).
    const raw = quasis.map((q) => unitsOf(q.value.raw.replace(/\r\n?/g, "\n")));
    this.stringTable(`jstplc_${id}`, cooked);
    this.stringTable(`jstplr_${id}`, raw);
    // Per agent, like inline caches: thread-local, in the block the GC scans.
    this.module.addGlobal(`static _Thread_local jsval jstpl_${id} JSOSC_TLS __attribute__((aligned(8))) = JS_UNDEFINED;`);
  }
  const strings = cx.fb.value("jsval", `${this.sdk ? "tsos" : "jsos"}_template_object(&jstpl_${id}, jstplc_${id}, jstplr_${id}, ${n})`);
  const args = [strings, ...t.quasi.expressions.map((e: Node) => this.expr(cx, e))];
  const [argc, argv] = this.argv(cx, args);
  const what = this.calleeText(t.tag);
  return this.invoke(cx, f, self, argc, argv, what);
};

/** Arguments without spread (see `spreadArgs`). */
proto.args = function (cx, args) {
  return args.map((a) => this.expr(cx, a));
};

/** Arguments with spread, collected into a new array. */
proto.spreadArgs = function (cx, args) {
  const arr = cx.fb.value("jsval", "jsos_array_new(0)");
  for (const a of args) {
    if (a.type === "SpreadElement") {
      const v = this.expr(cx, a.argument);
      cx.fb.emit(`jsos_spread_into(${arr}, ${v}, 0);`);
    } else {
      const v = this.expr(cx, a);
      cx.fb.emit(`jsos_array_push(${arr}, ${v});`);
    }
  }
  return arr;
};

/** Store evaluated arguments in an array: (argc, argv). */
proto.argv = function (cx, args) {
  if (args.length === 0) return ["0", "0"];
  const arr = cx.fb.array("argv", args.length);
  args.forEach((a, i) => cx.fb.emit(`${arr}[${i}] = ${a};`));
  return [String(args.length), arr];
};

/**
 * A new inline cache (kernel/runtime/src/object.h): per agent
 * (thread-local), in the block the GC scans, so the shapes and prototype
 * it holds stay alive. Shapes start as undefined, which no object's
 * OBJ_SHAPE ever is. A method call's (`call`) also remembers the function
 * it called and its code, so calling it again doesn't read the function.
 */
proto.icGlobal = function (call = false) {
  if (this.sdk) return this.sdk.cache();
  const name = `jsic_${this.nextIc++}`;
  if (call) this.module.addGlobal(`static _Thread_local jsval ${name}[8] JSOSC_CALL_IC = {JS_UNDEFINED, 0, JS_UNDEFINED, 0, 0, 0, JSOS_IC_NO_FN, 0};`);
  else this.module.addGlobal(`static _Thread_local jsval ${name}[6] JSOSC_IC = {JS_UNDEFINED, 0, JS_UNDEFINED, 0, 0, 0};`);
  return name;
};

/** jsos_define(obj, key, value, attrs), through a transition cache when the key is a string literal (object literals, class members). */
proto.define = function (cx, obj, key, staticKey, value, attrs) {
  if (staticKey) cx.fb.emit(`jsos_define_ic(${obj}, ${key}, ${value}, ${attrs}, ${this.icGlobal()});`);
  else cx.fb.emit(`jsos_define(${obj}, ${key}, ${value}, ${attrs});`);
};

/** `obj.name` (`key` the name's string constant), through an inline cache. */
proto.getNamed = function (cx, obj, key) {
  return cx.fb.value("jsval", `jsosf_get_ic(${obj}, ${key}, ${this.icGlobal()})`);
};

/** The object and key of `o.x` / `o[k]`, evaluated in that order. */
proto.memberParts = function (cx, m) {
  if (m.object.type === "Super") err(m.object, "assigning to or deleting `super` properties is not supported yet");
  switch (memberKind(m)) {
    case "static": {
      const obj = this.expr(cx, m.object);
      if (m.optional) this.optionalCheck(cx, obj, m);
      return [obj, this.stringConst(cx, m.property.name)];
    }
    case "computed": {
      const obj = this.expr(cx, m.object);
      if (m.optional) this.optionalCheck(cx, obj, m);
      return [obj, this.expr(cx, m.property)];
    }
  }
  err(m, "private fields are not supported yet");
};

proto.memberPlace = function (cx, m) {
  if (memberKind(m) === "private") return { k: "private", obj: this.privateObject(cx, m), name: `#${m.property.name}` };
  const [obj, key] = this.memberParts(cx, m);
  return { k: "member", obj, key, computed: memberKind(m) === "computed" };
};

/** Resolve an assignment target. A member's object and key are evaluated now; a variable is only looked up when it is read or written. */
proto.place = function (cx, t) {
  t = strip(t);
  if (t.type === "Identifier") return { k: "var", name: t.name, at: t.start };
  if (t.type === "MemberExpression") return this.memberPlace(cx, t);
  err(t, "unsupported assignment target");
};

proto.loadPlace = function (cx, p) {
  switch (p.k) {
    case "var":
      return this.loadIdent(cx, p.name, p.at);
    case "member":
      return p.computed ? cx.fb.value("jsval", `jsosf_get_elem(${p.obj}, ${p.key})`) : this.getNamed(cx, p.obj, p.key);
    case "private":
      return this.privateGet(cx, p.obj, p.name);
  }
};

proto.storePlace = function (cx, p, v) {
  switch (p.k) {
    case "var":
      this.storeIdent(cx, p.name, p.at, v);
      return;
    case "member":
      if (p.computed) cx.fb.emit(`jsosf_set_elem(${p.obj}, ${p.key}, ${v});`);
      else cx.fb.emit(`jsosf_set_ic(${p.obj}, ${p.key}, ${v}, ${this.icGlobal()});`);
      return;
    case "private":
      this.privateSet(cx, p.obj, p.name, v);
      return;
  }
};

proto.objectLiteral = function (cx, o) {
  const table = this.objectLiteralTable(cx, o);
  if (table !== null) return table;
  const fb = cx.fb;
  const obj = fb.value("jsval", "jsos_object_new()");
  for (const p of o.properties) {
    if (p.type === "SpreadElement") {
      const v = this.expr(cx, p.argument);
      fb.emit(`jsos_object_spread(${obj}, ${v});`);
      continue;
    }
    const sk = staticKey(p.key, p.computed);
    if (!p.computed && sk && String.fromCharCode(...sk) === "__proto__" && !p.shorthand && !p.method && p.kind === "init") {
      // `__proto__: v` sets the prototype (if v is an object or null).
      const v = this.expr(cx, p.value);
      fb.emit(`jsos_object_literal_proto(${obj}, ${v});`);
      continue;
    }
    const [key, units] = this.propKey(cx, p.key, p.computed);
    // TODO: names for functions under computed keys.
    const name = units ? String.fromCharCode(...units) : "";
    let value: string;
    if (p.value.type === "FunctionExpression" && (p.method || p.kind !== "init")) {
      const prefix = p.kind === "get" ? "get " : p.kind === "set" ? "set " : "";
      value = this.closure(cx, fnSrcFunction(p.value, true), `${prefix}${name}`);
    } else {
      value = this.exprNamed(cx, p.value, name);
    }
    if (p.kind === "init") this.define(cx, obj, key, units !== null, value, ATTR_DEFAULT);
    else fb.emit(`jsos_define_${p.kind === "get" ? "getter" : "setter"}(${obj}, ${key}, ${value}, ${ATTR_ACCESSOR});`);
  }
  return obj;
};

/**
 * An object literal of plain `key: value` properties with static keys (a
 * few at least): the values are evaluated in order into an array (or are a
 * constant table), and one call defines them all, from a table of the
 * keys, each through a transition cache of its own. Doom's tables of
 * thousands of records were a call and a key per property.
 */
proto.objectLiteralTable = function (cx, o) {
  const props: [number[], Node][] = [];
  for (const p of o.properties) {
    if (p.type !== "Property" || p.method || p.kind !== "init") return null;
    const units = staticKey(p.key, p.computed);
    if (!units || String.fromCharCode(...units) === "__proto__") return null;
    props.push([units, p.value]);
  }
  // A value array live across a suspension isn't worth the trouble.
  if (props.length < 4 || cx.coro) return null;
  const n = props.length;
  const id = this.nextElems++;
  this.stringTable(`jskeys_${id}`, props.map(([units]) => units));
  if (!this.sdk) {
    const ic = "{JS_UNDEFINED, 0, JS_UNDEFINED, 0, 0, 0}";
    this.module.addGlobal(`static _Thread_local jsval jsics_${id}[${n}][6] JSOSC_IC = {${Array(n).fill(ic).join(", ")}};`);
  }
  const isGlobal = (name: string, at: number) => cx.resolve(name, at) === null;
  const consts: bigint[] = [];
  for (const [, v] of props) {
    const c = constant.value(v, isGlobal);
    const b = c ? constBits(c) : null;
    if (b === null) break;
    consts.push(b);
  }
  let vals: string;
  if (consts.length === n) {
    vals = `jsvals_${id}`;
    this.module.addGlobal(`static const jsval ${vals}[${n}] = {${consts.map(bits).join(", ")}};`);
  } else {
    vals = cx.fb.array("props", n);
    props.forEach(([units, v], i) => {
      const x = this.exprNamed(cx, v, String.fromCharCode(...units));
      cx.fb.emit(`${vals}[${i}] = ${x};`);
    });
  }
  if (this.sdk) return cx.fb.value("jsval", `tsos_object_literal(jskeys_${id}, ${vals}, ${n})`);
  return cx.fb.value("jsval", `jsos_object_literal(jskeys_${id}, ${vals}, ${n}, &jsics_${id}[0][0])`);
};

/** A constant's bits, unless it's a string. */
function constBits(c: constant.Const): bigint | null {
  switch (c.k) {
    case "number":
      return numberBits(c.v);
    case "bool":
      return c.v ? TRUE : FALSE;
    case "null":
      return NULL;
    case "undefined":
      return UNDEFINED;
    default:
      return null;
  }
}

/** Evaluate a property key: (value, its code units if it is static). */
proto.propKey = function (cx, key, computed) {
  const units = staticKey(key, computed);
  if (units) return [this.stringConst(cx, units), units];
  // The runtime turns the number into its canonical string.
  if (literalKind(key) === "number") return [num(key.value), null];
  if (key.type === "PrivateIdentifier") err(key, "private class members are not supported yet");
  return [this.expr(cx, key), null];
};

/** What the private name `name` (`#x`) is here: the innermost class's that declares it (the parser rejects names no class declares). */
proto.private = function (name) {
  for (let i = this.privates.length - 1; i >= 0; i--) {
    const p = this.privates[i].get(name);
    if (p) return p;
  }
  throw new Error(`undeclared private name ${name}`);
};

/** The value of a class's hidden binding for a private name (`privateBindings`). */
proto.privateBinding = function (cx, name) {
  const b = cx.lookup(name);
  if (!b) throw new Error(`no binding for ${name}`);
  return readBinding(cx.fb, b);
};

/** The object of `o.#x` or `o?.#x`. */
proto.privateObject = function (cx, m) {
  const obj = this.expr(cx, m.object);
  if (m.optional) this.optionalCheck(cx, obj, m);
  return obj;
};

/** That `obj` has private method or accessor `name`: it's branded by the class, or it's the class for a static one. */
proto.privateCheck = function (cx, obj, name, p) {
  const brand = this.privateBinding(cx, `${name} brand`);
  if (p.isStatic) {
    const className = this.stringConst(cx, p.className);
    cx.fb.emit(`jsos_private_static_check(${obj}, ${brand}, ${className});`);
  } else {
    cx.fb.emit(`jsos_private_brand_check(${obj}, ${brand});`);
  }
};

/** `obj.#x`. */
proto.privateGet = function (cx, obj, name) {
  const p = this.private(name);
  switch (p.kind) {
    case "field": {
      const key = this.privateBinding(cx, name);
      return cx.fb.value("jsval", `jsos_private_get(${obj}, ${key})`);
    }
    case "method":
      this.privateCheck(cx, obj, name, p);
      return this.privateBinding(cx, name);
    case "accessor": {
      this.privateCheck(cx, obj, name, p);
      if (!p.get) {
        this.throwMessage(cx, `TypeError: '${name}' was defined without a getter`);
        return "JS_UNDEFINED";
      }
      const getter = this.privateBinding(cx, `get ${name}`);
      return cx.fb.value("jsval", `jsos_call(${getter}, ${obj}, 0, 0)`);
    }
  }
};

/** `obj.#x = v`. */
proto.privateSet = function (cx, obj, name, v) {
  const p = this.private(name);
  switch (p.kind) {
    case "field": {
      const key = this.privateBinding(cx, name);
      cx.fb.emit(`jsos_private_set(${obj}, ${key}, ${v});`);
      return;
    }
    case "method":
      this.privateCheck(cx, obj, name, p);
      this.throwMessage(cx, `TypeError: Private method '${name}' is not writable`);
      return;
    case "accessor": {
      this.privateCheck(cx, obj, name, p);
      if (!p.set) {
        this.throwMessage(cx, `TypeError: '${name}' was defined without a setter`);
        return;
      }
      const setter = this.privateBinding(cx, `set ${name}`);
      const [argc, argv] = this.argv(cx, [v]);
      cx.fb.emit(`jsos_call(${setter}, ${obj}, ${argc}, ${argv});`);
      return;
    }
  }
};

/** ClassDefinitionEvaluation (no static blocks yet). */
proto.klass = function (cx, c, name) {
  this.debugNames.push(name || "<class>");
  try {
    return this.classEval(cx, c, name);
  } finally {
    this.debugNames.pop();
  }
};

proto.classEval = function (cx, c, name) {
  let ctor: Node | null = null;
  const fields: Node[] = [];
  const staticFields: Node[] = [];
  const privates = new Map<string, Private>();
  const className = c.id?.name ?? "anonymous";
  for (const el of c.body.body) {
    switch (el.type) {
      case "MethodDefinition":
        if (el.kind === "constructor") {
          ctor = el.value;
          break;
        }
        if (el.key.type === "PrivateIdentifier") {
          const get = el.kind === "get";
          const set = el.kind === "set";
          const pname = `#${el.key.name}`;
          let p = privates.get(pname);
          if (!p) {
            p = { kind: get || set ? "accessor" : "method", get: false, set: false, isStatic: el.static, className };
            privates.set(pname, p);
          }
          if (p.kind === "accessor") {
            p.get ||= get;
            p.set ||= set;
          }
        }
        break;
      case "TSAbstractMethodDefinition":
      case "TSIndexSignature":
        break;
      case "PropertyDefinition":
        if (el.declare) break;
        if (el.key.type === "PrivateIdentifier") {
          privates.set(`#${el.key.name}`, { kind: "field", get: false, set: false, isStatic: el.static, className });
        } else if (!staticKey(el.key, el.computed) && literalKind(el.key) !== "number") {
          err(el.key, "computed class field names are not supported yet");
        }
        (el.static ? staticFields : fields).push(el);
        break;
      case "TSAbstractPropertyDefinition":
        break;
      case "StaticBlock":
        err(el, "static blocks are not supported yet");
        break;
      case "AccessorProperty":
      case "TSAbstractAccessorProperty":
        err(el, "`accessor` fields are not supported yet");
        break;
    }
  }
  // The class's own name is a constant binding inside it, in its TDZ until
  // the methods are defined.
  cx.scopes.push(new Map());
  try {
    return this.classBody(cx, c, name, ctor, fields, staticFields, privates);
  } finally {
    cx.scopes.pop();
  }
};

proto.classBody = function (cx, c, name, ctor, fields, staticFields, privates) {
  const fb = cx.fb;
  if (c.id) cx.declare(c.id, c.id.name, true, "no");
  // Evaluated with the class's name in its TDZ.
  const parent = c.superClass ? this.expr(cx, c.superClass) : null;
  // The home objects, set once they exist (the methods capture their boxes).
  const homeProto = cx.declare(c, HOME_PROTO, true, "yes");
  const homeClass = cx.declare(c, HOME_CLASS, true, "yes");
  // Private names (after the heritage, which sees the outer class's): the
  // bindings of each, boxed for the members to capture, and the brand,
  // made now; methods and accessors are bound as they're made.
  const brand = [...privates.values()].some((p) => p.kind !== "field" && !p.isStatic);
  const sorted = [...privates].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const declareHidden = (n: string): Binding => {
    cx.boxed.add(n);
    return cx.declare(c, n, true, "yes");
  };
  let brandValue: string | null = null;
  if (brand) {
    const b = declareHidden(BRAND);
    const cn = this.stringConst(cx, [...privates.values()][0].className);
    brandValue = fb.value("jsval", `jsos_private_name(${cn})`);
    writeBinding(fb, b, brandValue);
  }
  const staticBrands: Binding[] = [];
  for (const [pname, p] of sorted) {
    const [field, get, set, branded] = privateBindings(pname);
    if (p.kind === "field") {
      const b = declareHidden(field);
      const description = this.stringConst(cx, pname);
      const v = fb.value("jsval", `jsos_private_name(${description})`);
      writeBinding(fb, b, v);
      continue;
    }
    if (p.kind === "method") declareHidden(field);
    else {
      if (p.get) declareHidden(get);
      if (p.set) declareHidden(set);
    }
    const b = declareHidden(branded);
    if (brandValue !== null && !p.isStatic) writeBinding(fb, b, brandValue);
    else staticBrands.push(b);
  }
  this.privates.push(privates);
  try {
    let fieldsFn = "JS_UNDEFINED";
    if (fields.length || brand) {
      const src = fnSrcFields(c, fields, HOME_PROTO);
      src.brand = brand;
      fieldsFn = this.closure(cx, src, "<instance_members_initializer>");
    }
    const [desc, env] = this.closureParts(cx, fnSrcClassConstructor(c, ctor), name);
    const f = fb.value("jsval", `jsos_class_new(&${desc}, ${env}, ${fieldsFn})`);
    const protoObj = fb.value("jsval", "jsos_object_new()");
    if (parent !== null) fb.emit(`jsos_class_extend(${f}, ${protoObj}, ${parent});`);
    writeBinding(fb, homeProto, protoObj);
    writeBinding(fb, homeClass, f);
    for (const b of staticBrands) writeBinding(fb, b, f);
    const prototype = this.stringConst(cx, "prototype");
    const constructorS = this.stringConst(cx, "constructor");
    fb.emit(`jsos_define(${f}, ${prototype}, ${protoObj}, 0);`);
    fb.emit(`jsos_define(${protoObj}, ${constructorS}, ${f}, ${ATTR_METHOD});`);

    for (const m of c.body.body) {
      if (m.type !== "MethodDefinition" || m.kind === "constructor") continue;
      const target = m.static ? f : protoObj;
      const home = m.static ? HOME_CLASS : HOME_PROTO;
      const prefix = m.kind === "get" ? "get " : m.kind === "set" ? "set " : "";
      if (m.key.type === "PrivateIdentifier") {
        const pname = `#${m.key.name}`;
        const src = fnSrcFunction(m.value, true);
        src.home = home;
        const method = this.closure(cx, src, `${prefix}${pname}`);
        writeBinding(fb, cx.lookup(`${prefix}${pname}`)!, method);
        continue;
      }
      const [key, units] = this.propKey(cx, m.key, m.computed);
      const base = units ? String.fromCharCode(...units) : "";
      const src = fnSrcFunction(m.value, true);
      src.home = home;
      const method = this.closure(cx, src, `${prefix}${base}`);
      // What calls that inline it check they'd call (inline.ts).
      const global = this.methodGlobals.get(m.value);
      if (global) fb.emit(`${global} = ${method};`);
      if (m.kind === "method") this.define(cx, target, key, units !== null, method, ATTR_METHOD);
      else fb.emit(`jsos_define_${m.kind === "get" ? "getter" : "setter"}(${target}, ${key}, ${method}, ${ATTR_CLASS_ACCESSOR});`);
    }
    if (c.id) this.bindName(cx, c.id.name, f, "lexical");
    // Static fields are defined on the class once it is bound.
    if (staticFields.length) {
      const init = this.closure(cx, fnSrcFields(c, staticFields, HOME_CLASS), "<static_initializer>");
      fb.emit(`jsos_call(${init}, ${f}, 0, 0);`);
    }
    return f;
  } finally {
    this.privates.pop();
  }
};

proto.arrayLiteral = function (cx, a) {
  const fb = cx.fb;
  const elements: (Node | null)[] = a.elements;
  if (elements.some((e) => e?.type === "SpreadElement")) {
    // Positions are only known at run time: append everything.
    const arr = fb.value("jsval", "jsos_array_new(0)");
    for (const el of elements) {
      if (!el) fb.emit(`jsos_array_push_hole(${arr});`);
      else if (el.type === "SpreadElement") {
        const v = this.expr(cx, el.argument);
        const what = this.calleeText(el.argument);
        fb.emit(`jsos_spread_into(${arr}, ${v}, ${what});`);
      } else {
        const v = this.expr(cx, el);
        fb.emit(`jsos_array_push(${arr}, ${v});`);
      }
    }
    return arr;
  }
  // Elements known at compile time (numbers, booleans, null, undefined) come
  // from a constant table: a lookup table of thousands of numbers is data,
  // not a call per element. The others are holes in it until they are
  // stored, in order, below.
  const isGlobal = (n: string, at: number) => cx.resolve(n, at) === null;
  const consts: (bigint | null)[] = elements.map((el) => {
    if (!el) return HOLE;
    const c = constant.value(el, isGlobal);
    return c ? constBits(c) : null;
  });
  const tabled = consts.filter((c) => c !== null).length >= 4;
  let arr: string;
  if (tabled) {
    const name = `jselems_${this.nextElems++}`;
    this.module.addGlobal(`static const jsval ${name}[${elements.length}] = {${consts.map((c) => bits(c ?? HOLE)).join(", ")}};`);
    arr = fb.value("jsval", `jsos_array_from(${name}, ${elements.length})`);
  } else {
    arr = fb.value("jsval", `jsos_array_new(${elements.length})`);
  }
  elements.forEach((el, i) => {
    if (tabled && consts[i] !== null) return;
    if (!el) return; // a hole
    const v = this.expr(cx, el);
    fb.emit(`jsos_array_init(${arr}, ${i}, ${v});`);
  });
  return arr;
};

proto.loadIdent = function (cx, name, at) {
  const b = cx.resolve(name, at);
  if (b) {
    if (b.init === "no") {
      this.tdzError(cx, name);
      return "JS_UNDEFINED";
    }
    if (b.direct?.k === "intrinsic") return this.intrinsicValue(cx, b.ptr, b.direct.name, b.direct.arity);
    if (b.direct?.k === "asm") err(at, "`asm` can only be called");
    const v = readBinding(cx.fb, b);
    if (b.init === "unknown") this.checkHole(cx, v, name);
    return v;
  }
  switch (name) {
    case "undefined":
      return "JS_UNDEFINED";
    case "NaN":
      return num(NaN);
    case "Infinity":
      return num(Infinity);
  }
  if (BUILTIN_GLOBALS.has(name)) return cx.fb.value("jsval", this.builtin(name));
  // A property of the global object (kernel/runtime/src/global.c), or a
  // ReferenceError when this code runs.
  const key = this.stringConst(cx, name);
  const msg = this.module.cstring(`ReferenceError: ${name} is not defined`);
  return cx.fb.value("jsval", `jsos_global_get(${key}, ${msg})`);
};

proto.storeIdent = function (cx, name, at, v) {
  const b = cx.resolve(name, at);
  if (!b) {
    // An existing global object property; strict mode has no implicit
    // globals, so anything else throws.
    const key = this.stringConst(cx, name);
    const msg = this.module.cstring(`ReferenceError: ${name} is not defined`);
    cx.fb.emit(`jsos_global_set(${key}, ${v}, ${msg});`);
    return;
  }
  switch (b.init) {
    case "no":
      this.tdzError(cx, name);
      return;
    case "unknown": {
      const old = readBinding(cx.fb, b);
      this.checkHole(cx, old, name);
      break;
    }
  }
  // Only an error if this code runs, and after the TDZ check.
  if (b.constant) {
    this.throwMessage(cx, "TypeError: Assignment to constant variable.");
    return;
  }
  writeBinding(cx.fb, b, v);
};

proto.tdzError = function (cx, name) {
  if (name === "this") {
    this.throwMessage(
      cx,
      "ReferenceError: Must call super constructor in derived class before accessing 'this' or returning from derived constructor",
    );
    return;
  }
  this.throwMessage(cx, `ReferenceError: Cannot access '${name}' before initialization`);
};

/** Throw a ReferenceError if the value loaded from a binding is `HOLE`. */
proto.checkHole = function (cx, v, name) {
  const tdzL = cx.fb.label("tdz");
  const okL = cx.fb.label("tdz_ok");
  cx.fb.cbr(`${v} == JS_HOLE`, tdzL, okL);
  cx.fb.block(tdzL);
  this.tdzError(cx, name);
  cx.fb.block(okL);
};

// The typed hooks, until typed.ts gives them.
proto.tryNumCompare = function () {
  return null;
};
proto.isNum = function () {
  return false;
};
proto.texprF64 = function () {
  throw new Error("typed expressions come with typed.ts");
};
proto.tryTexprBoxed = function () {
  return null;
};
proto.viewReadBoxed = function () {
  return null;
};
