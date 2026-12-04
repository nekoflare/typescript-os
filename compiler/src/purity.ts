// Loops that can't run user code, so Math stays as it is while they run.
//
// Inline `Math.*` calls are guarded by `jsos_math_pristine` (cleared when
// anything changes the Math object), with a generic call for when it isn't.
// Those guards keep pixel loops from being vectorised: a call in the loop,
// even one never taken, and the flag reloaded every iteration. A loop that
// evaluates nothing that could run JavaScript (no getters, no `valueOf`, no
// calls but inline Math and top-level functions that are pure too) can't
// change Math, so checking the flag once before it is enough: it is
// compiled twice, and the copy for a pristine Math has no guards
// (`FnCtx.mathUnguarded`).
//
// Pure here means: literals; reading and writing locals; operators whose
// operands are primitives (an object operand could run `valueOf`), where a
// primitive is a literal, a binding the numeric analysis found holds
// numbers, a typed array element, or what an operator gives; typed array
// views indexed by primitives (stores of primitives); `Math.*` calls of
// primitives; and calls of top-level functions (never reassigned, of the
// shape inlining needs) whose bodies are pure with the parameters given
// primitives taken as numbers.
import { type Node, literalKind, strip, walk } from "./ast.ts";
import { Compiler, fnSrcFunction, hasView } from "./codegen.ts";
import { mathCall } from "./numeric.ts";
import type { Sym } from "./scope.ts";

/** How deep the calls of pure functions are followed. */
const MAX_DEPTH = 3;

class Purity {
  /** Bindings known to hold primitives. */
  num: (id: Node) => boolean;
  /** Bindings holding a typed array with a view (indexing is pure). */
  view: (id: Node) => boolean;
  /** `Math` is the global one. */
  global: (id: Node) => boolean;
  /** Whether a call of something other than Math is pure. */
  call: (c: Node, p: Purity) => boolean;
  /** Whether such a call gives a primitive. */
  callPrim: (c: Node, p: Purity) => boolean;
  /** An inline Math call was seen. */
  math = false;
  /** The binding a reference is to. */
  sym: (id: Node) => Sym | null;
  /** Locals of the loop taken to hold primitives (see `mathPureLoop`), and those found to get something else. */
  cands: Set<Sym>;
  bad = new Set<Sym>();

  constructor(o: {
    num: (id: Node) => boolean;
    view: (id: Node) => boolean;
    global: (id: Node) => boolean;
    call: (c: Node, p: Purity) => boolean;
    callPrim: (c: Node, p: Purity) => boolean;
    sym: (id: Node) => Sym | null;
    cands: Set<Sym>;
  }) {
    this.num = o.num;
    this.view = o.view;
    this.global = o.global;
    this.call = o.call;
    this.callPrim = o.callPrim;
    this.sym = o.sym;
    this.cands = o.cands;
  }

  identPrim(id: Node): boolean {
    const s = this.sym(id);
    return this.num(id) || (!!s && this.cands.has(s));
  }

  viewIndex(m: Node): boolean {
    return m.object.type === "Identifier" && this.view(m.object) && this.expr(m.property) && this.prim(m.property);
  }

  /** e gives a primitive (assuming it is pure). */
  prim(e: Node): boolean {
    e = strip(e);
    switch (e.type) {
      case "Literal": {
        const k = literalKind(e);
        return k === "number" || k === "string" || k === "boolean" || k === "null";
      }
      case "Identifier": {
        const s = this.sym(e);
        return this.num(e) || e.name === "undefined" || (!!s && this.cands.has(s));
      }
      case "MemberExpression":
        return e.computed && e.object.type === "Identifier" && this.view(e.object);
      case "UnaryExpression":
        return e.operator !== "delete";
      case "BinaryExpression":
        return e.operator !== "+" || (this.prim(e.left) && this.prim(e.right));
      case "LogicalExpression":
        return this.prim(e.left) && this.prim(e.right);
      case "ConditionalExpression":
        return this.prim(e.consequent) && this.prim(e.alternate);
      case "UpdateExpression":
        return true;
      case "AssignmentExpression":
        return e.operator !== "=" || this.prim(e.right);
      case "SequenceExpression":
        return this.prim(e.expressions[e.expressions.length - 1]);
      case "CallExpression": {
        const m = mathCall(e);
        return (!!m && this.global(m[0])) || this.callPrim(e, this);
      }
    }
    return false;
  }

  /** Every `return` in the statements gives a primitive (falling off the end gives undefined, one too). */
  returnsPrim(s: Node): boolean {
    switch (s.type) {
      case "ReturnStatement":
        return !s.argument || this.prim(s.argument);
      case "BlockStatement":
        return s.body.every((x: Node) => this.returnsPrim(x));
      case "IfStatement":
        return this.returnsPrim(s.consequent) && (!s.alternate || this.returnsPrim(s.alternate));
      case "ForStatement":
      case "WhileStatement":
        return this.returnsPrim(s.body);
    }
    return true;
  }

  /** Evaluating e runs no JavaScript. */
  expr(e: Node): boolean {
    e = strip(e);
    switch (e.type) {
      case "Literal": {
        const k = literalKind(e);
        return k === "number" || k === "string" || k === "boolean" || k === "null";
      }
      case "Identifier":
        return true;
      case "UnaryExpression":
        if (!this.expr(e.argument)) return false;
        if (e.operator === "!" || e.operator === "void" || e.operator === "typeof") return true;
        if (e.operator === "delete") return false;
        return this.prim(e.argument);
      case "BinaryExpression":
        if (e.left.type === "PrivateIdentifier") return false;
        if (!this.expr(e.left) || !this.expr(e.right)) return false;
        if (e.operator === "===" || e.operator === "!==") return true;
        if (e.operator === "in" || e.operator === "instanceof") return false;
        return this.prim(e.left) && this.prim(e.right);
      case "LogicalExpression":
        return this.expr(e.left) && this.expr(e.right);
      case "ConditionalExpression":
        return this.expr(e.test) && this.expr(e.consequent) && this.expr(e.alternate);
      case "SequenceExpression":
        return e.expressions.every((x: Node) => this.expr(x));
      case "MemberExpression":
        return e.computed && this.viewIndex(e);
      case "UpdateExpression": {
        const a = e.argument;
        if (a.type === "Identifier") return this.identPrim(a);
        if (a.type === "MemberExpression" && a.computed) return this.viewIndex(a);
        return false;
      }
      case "AssignmentExpression": {
        const simple = e.operator === "=" || e.operator === "&&=" || e.operator === "||=" || e.operator === "??=";
        const left = e.left;
        if (left.type === "Identifier") {
          const s = this.sym(left);
          if (s && this.cands.has(s) && e.operator === "=" && !this.prim(e.right)) this.bad.add(s);
        }
        if (!this.expr(e.right)) return false;
        if (left.type === "Identifier") return simple || (this.identPrim(left) && this.prim(e.right));
        // Typed array stores convert the value with ToNumber.
        if (left.type === "MemberExpression" && left.computed) return this.viewIndex(left) && this.prim(e.right);
        return false;
      }
      case "CallExpression": {
        if (e.optional || e.arguments.some((a: Node) => a.type === "SpreadElement")) return false;
        const m = mathCall(e);
        if (m && this.global(m[0])) {
          this.math = true;
          return e.arguments.every((a: Node) => this.expr(a) && this.prim(a));
        }
        return e.arguments.every((a: Node) => this.expr(a)) && this.call(e, this);
      }
    }
    return false;
  }

  decl(v: Node): boolean {
    if (v.kind === "var") return false;
    return v.declarations.every((d: Node) => {
      if (d.id.type !== "Identifier") return false;
      if (d.init) {
        const s = this.sym(d.id) ?? null;
        if (s && this.cands.has(s) && !this.prim(d.init)) this.bad.add(s);
      }
      return !d.init || this.expr(d.init);
    });
  }

  stmt(s: Node): boolean {
    switch (s.type) {
      case "ExpressionStatement":
        return this.expr(s.expression);
      case "BlockStatement":
        return s.body.every((x: Node) => this.stmt(x));
      case "IfStatement":
        return this.expr(s.test) && this.stmt(s.consequent) && (!s.alternate || this.stmt(s.alternate));
      case "VariableDeclaration":
        return this.decl(s);
      case "ForStatement":
        return this.forParts(s) && (!s.init || (s.init.type === "VariableDeclaration" ? this.decl(s.init) : this.expr(s.init)));
      case "WhileStatement":
        return this.expr(s.test) && this.stmt(s.body);
      case "BreakStatement":
      case "ContinueStatement":
      case "EmptyStatement":
        return true;
      case "ReturnStatement":
        return !s.argument || this.expr(s.argument);
    }
    return false;
  }

  /** A `for` loop's test, update and body (its head's declarations ran already). */
  forParts(f: Node): boolean {
    return (!f.test || this.expr(f.test)) && (!f.update || this.expr(f.update)) && this.stmt(f.body);
  }
}

declare module "./codegen.ts" {
  interface Compiler {
    pureCallee(c: Node, outer: Purity, depth: number, ask: (p: Purity, body: Node) => boolean): boolean;
  }
}

const proto = Compiler.prototype;

/** Whether `for` loop `s` (after its head's declarations) is pure and calls inline Math, so a copy without Math guards is worth having. */
proto.mathPureLoop = function (cx, s) {
  const symbols = this.symbols;
  const syms = new Set<Sym>();
  for (const d of cx.numeric) {
    const x = symbols.symbol(d);
    if (x) syms.add(x);
  }
  // Bindings, as declarations of them have them (a local's own identifier is
  // a binding, not a reference).
  const symOf = (id: Node): Sym | null => symbols.reference(id.start) ?? symbols.symbol(id.start) ?? null;
  const num = (id: Node) => {
    const x = symbols.reference(id.start);
    if (x && syms.has(x)) return true;
    const b = cx.resolve(id.name, id.start);
    return !!b && b.numeric && b.init === "yes";
  };
  const view = (id: Node) => {
    const b = cx.resolve(id.name, id.start);
    return !!b && hasView(b);
  };
  const global = (id: Node) => symbols.reference(id.start) === null;
  const call = (c: Node, outer: Purity) => this.pureCallee(c, outer, 1, (p, body) => body.body.every((x: Node) => p.stmt(x)));
  const callPrim = (c: Node, outer: Purity) => this.pureCallee(c, outer, 1, (p, body) => body.body.every((x: Node) => p.returnsPrim(x)));
  // The loop's own locals hold primitives unless one is given something
  // else: assume they all do, drop those that don't, again until none is dropped.
  const cands = new Set<Sym>();
  walk(s.body, (n) => {
    if (n.type === "Identifier" && symbols.reference(n.start) === undefined) {
      const x = symbols.symbol(n.start);
      if (x) cands.add(x);
    }
  });
  for (;;) {
    const p = new Purity({ num, view, global, call, callPrim, sym: symOf, cands: new Set(cands) });
    const pure = p.forParts(s);
    if (p.bad.size === 0) return pure && p.math;
    for (const b of p.bad) cands.delete(b);
  }
};

/**
 * `ask` about the body of `c`'s callee, if it is an inlinable top-level
 * function: its parameters given primitives taken as numbers, those given
 * views as views (false otherwise, or too deep).
 */
proto.pureCallee = function (c, outer, depth, ask) {
  if (depth > MAX_DEPTH) return false;
  if (c.callee.type !== "Identifier") return false;
  const symbols = this.symbols;
  const sym = symbols.reference(c.callee.start);
  // A top-level function nothing reassigns: the call reaches it, inlined or not.
  if (!sym || sym.mutated) return false;
  const f = this.simpleFunctions.get(sym);
  if (!f?.body) return false;
  const primParams = new Set<Sym>();
  const viewParams = new Set<Sym>();
  for (let i = 0; i < f.params.length; i++) {
    const p = f.params[i];
    if (p.type !== "Identifier") return false;
    const arg = c.arguments[i];
    if (!arg) continue;
    const ps = symbols.symbol(p.start)!;
    if (ps.mutated) continue;
    if (outer.prim(arg)) primParams.add(ps);
    else if (arg.type === "Identifier" && outer.view(arg)) viewParams.add(ps);
  }
  const numeric = this.numericFn(fnSrcFunction(f, false), primParams, new Set());
  const syms = new Set<Sym>();
  for (const d of numeric.decls) {
    const x = symbols.symbol(d);
    if (x) syms.add(x);
  }
  const symOf = (id: Node): Sym | null => symbols.reference(id.start) ?? symbols.symbol(id.start) ?? null;
  const inner = new Purity({
    num: (id) => {
      const x = symbols.reference(id.start);
      return !!x && (primParams.has(x) || syms.has(x));
    },
    view: (id) => {
      const x = symbols.reference(id.start);
      return !!x && viewParams.has(x);
    },
    global: (id) => symbols.reference(id.start) === null,
    call: (cc, p) => this.pureCallee(cc, p, depth + 1, (q, body) => body.body.every((x: Node) => q.stmt(x))),
    callPrim: (cc, p) => this.pureCallee(cc, p, depth + 1, (q, body) => body.body.every((x: Node) => q.returnsPrim(x))),
    sym: symOf,
    cands: new Set(),
  });
  const answer = ask(inner, f.body);
  if (inner.math) outer.math = true;
  return answer;
};
