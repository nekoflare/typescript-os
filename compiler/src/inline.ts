// Inlining calls to small top-level functions.
//
// A direct call (a top-level function nothing assigns, so the callee is
// known) to a small function with plain parameters and nothing that needs a
// frame of its own (no `this`, `arguments`, nested functions, `try`,
// `yield` or `await`) is compiled in place: the arguments are evaluated in
// order, the parameters become fresh bindings holding them (undefined when
// missing), its `var`s are hoisted into its own scope (undefined again at
// each call), and `return` stores into a result slot and jumps past the
// body. The callee's numeric analysis is redone assuming the parameters that
// receive numbers (and that it never assigns), so its locals stay unboxed; a
// parameter given a typed array with a view keeps it; and a callee whose
// returns all give numbers gives a typed value, a bounded integer if every
// return is one. Recursion is inlined once.
import { type Node, walk } from "./ast.ts";
import { Compiler, fnSrcFunction, hasView, hoistVars, writeBinding } from "./codegen.ts";
import { type Names, isNum } from "./numeric.ts";
import type { Sym } from "./scope.ts";
import type { Val } from "./typed.ts";

/** Callees larger than this (source code units of the body) are called. Big enough for a pixel blend (fb.ts's mix). */
const MAX_BODY = 600;
/** How deep inlined calls may nest. */
const MAX_DEPTH = 3;
/** How much callee source one function may inline in all, so code size stays bounded (engines budget inlining the same way). */
const BUDGET = 3000;

/** A call being inlined (FnCtx.inlining). */
interface Frame {
  sym: Sym;
  end: string;
  /** The result: a double slot when every return gives a number, else a boxed one. */
  numeric: boolean;
  slot: string;
  /** An int64_t slot the integer returns also store into, and their bounds. */
  ints: string;
  allInt: boolean;
  lo: number;
  hi: number;
}

/** Whether `f` has the shape inlining needs, whatever its size: plain parameters, nothing needing a frame of its own. */
export function simple(f: Node): boolean {
  if (!f.body || f.async || f.generator) return false;
  if (!f.params.every((p: Node) => p.type === "Identifier")) return false;
  let ok = true;
  walk(f.body, (n) => {
    if (!ok) return false;
    switch (n.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
      case "ThisExpression":
      case "Super":
      case "TryStatement":
      case "YieldExpression":
      case "AwaitExpression":
        ok = false;
        return false;
      case "Identifier":
        if (n.name === "arguments") ok = false;
        break;
    }
  });
  return ok;
}

/** The returns in `body` (not in nested functions: there are none). */
export function returns(body: Node): Node[] {
  const out: Node[] = [];
  walk(body, (n) => {
    if (n.type === "ReturnStatement") out.push(n);
  });
  return out;
}

declare module "./codegen.ts" {
  interface Compiler {
    returnsNumbers(f: Node, views: Set<Sym>): boolean;
  }
}

const proto = Compiler.prototype;

/** Whether `f` may be inlined (its calls are known to reach it). */
proto.isInlinable = function (f) {
  return !!f.body && f.body.end - f.body.start <= MAX_BODY && simple(f);
};

proto.isSimple = function (f) {
  return simple(f);
};

/** `numFns`: the largest set of the module's simple functions whose returns are all numbers, assuming its own calls give numbers too. */
proto.findNumFns = function () {
  const views = new Set(this.moduleViews.keys());
  const fns = [...this.simpleFunctions].filter(([sym, f]) => !sym.mutated && f.body && f.body.end - f.body.start <= 2000);
  fns.sort(([a], [b]) => a.id - b.id);
  this.numFns = new Map(fns.map(([s, f]) => [s, f.params.length]));
  for (;;) {
    const out = fns.filter(([sym, f]) => this.numFns.has(sym) && !this.returnsNumbers(f, views)).map(([s]) => s);
    if (out.length === 0) break;
    for (const s of out) this.numFns.delete(s);
  }
};

/** Whether every return of `f` gives a number (and it doesn't fall off its end) when its parameters are numbers. */
proto.returnsNumbers = function (f, views) {
  const body = f.body;
  if (!body) return false;
  const last = body.body[body.body.length - 1];
  if (last?.type !== "ReturnStatement" || !last.argument) return false;
  const params = new Set<Sym>();
  for (const p of f.params) {
    const s = p.type === "Identifier" ? this.symbols.symbol(p.start) : null;
    if (s) params.add(s);
  }
  const n = this.numericFn(fnSrcFunction(f, false), params, views);
  const syms = new Set<Sym>();
  for (const d of n.decls) {
    const s = this.symbols.symbol(d);
    if (s) syms.add(s);
  }
  const names: Names = {
    num: (r) => {
      const s = this.symbols.reference(r.start);
      return !!s && (n.params.has(s) || syms.has(s));
    },
    global: (r) => this.symbols.reference(r.start) === null,
    view: (r) => {
      const s = this.symbols.reference(r.start);
      return !!s && views.has(s);
    },
    call: (r) => {
      const s = this.symbols.reference(r.start);
      return s ? (this.numFns.get(s) ?? null) : null;
    },
  };
  return returns(body).every((r) => r.argument && isNum(r.argument, names));
};

/** `call` compiled in place, if it calls an inlinable function. */
proto.tryInline = function (cx, call) {
  const callee = call.callee;
  if (callee.type !== "Identifier" || call.optional || call.arguments.some((a: Node) => a.type === "SpreadElement")) return null;
  const b = cx.resolve(callee.name, callee.start);
  if (!b || !b.sym || b.direct?.k !== "function") return null;
  const sym = b.sym;
  const f = this.inlinable.get(sym);
  if (!f) return null;
  const inlining = cx.inlining as Frame[];
  if (inlining.length >= MAX_DEPTH || inlining.some((fr) => fr.sym === sym)) return null;
  const body = f.body;
  const size = body.end - body.start;
  if (cx.inlined + size > BUDGET) return null;
  // A callee compiled with versioned bodies (a copy per typed array kind,
  // with numeric parameters) is better called than inlined without what
  // those copies assume: a view for each indexed parameter, a number for
  // each numeric one.
  const src = fnSrcFunction(f, false);
  const [views, nums] = this.versionParams(src, body);
  const params: Node[] = f.params;
  const argFor = (name: string): Node | null => {
    const i = params.findIndex((p) => p.name === name);
    return i < 0 ? null : (call.arguments[i] ?? null);
  };
  const withView = (e: Node | null) => {
    if (e?.type !== "Identifier") return false;
    const ab = cx.resolve(e.name, e.start);
    return !!ab && hasView(ab);
  };
  if (!views.every((v) => withView(argFor(v))) || !nums.every((n) => {
    const a = argFor(n);
    return a !== null && this.isNum(cx, a);
  })) {
    return null;
  }
  cx.inlined += size;

  // The arguments, in order (extra ones too), then the parameters.
  const args: Val[] = call.arguments.map((a: Node) => this.texpr(cx, a));
  const numericArg = (v: Val | undefined) => v !== undefined && v.k !== "boxed";
  const psyms = params.map((p) => this.symbols.symbol(p.start)!);
  const assumed = new Set<Sym>(psyms.filter((s, i) => numericArg(args[i]) && !s.mutated));
  this.attachModuleViews(cx, src);
  const viewsIn = new Set<Sym>();
  for (const vb of cx.scopes[0].values()) if (vb.view?.module && vb.sym) viewsIn.add(vb.sym);
  // Parameters given a typed array with a view keep it (below).
  params.forEach((p, i) => {
    const a = call.arguments[i];
    if (!psyms[i].mutated && withView(a ?? null)) viewsIn.add(psyms[i]);
  });
  const calleeNumeric = this.numericFn(src, assumed, viewsIn);
  const numericSyms = new Set<Sym>();
  for (const d of calleeNumeric.decls) {
    const s = this.symbols.symbol(d);
    if (s) numericSyms.add(s);
  }

  // A numeric result if the last statement returns and every return gives a number.
  const rets = returns(body);
  const names: Names = {
    num: (r) => {
      const s = this.symbols.reference(r.start);
      return !!s && (assumed.has(s) || numericSyms.has(s));
    },
    global: (r) => this.symbols.reference(r.start) === null,
    view: () => false,
    call: (r) => {
      const s = this.symbols.reference(r.start);
      return s ? (this.numFns.get(s) ?? null) : null;
    },
  };
  const last = body.body[body.body.length - 1];
  const endsInReturn = last?.type === "ReturnStatement" && !!last.argument;
  const numeric = endsInReturn && rets.every((r) => r.argument && isNum(r.argument, names));

  const fb = cx.fb;
  const end = fb.label("inline_end");
  const slot = fb.slot("ret", numeric ? "double" : "jsval");
  const ints = fb.slot("ret_int", "int64_t");
  const savedNumeric = cx.numeric;
  const savedRanges = cx.intRanges;
  cx.numeric = new Set([...savedNumeric, ...calleeNumeric.decls]);
  cx.intRanges = new Map([...savedRanges, ...calleeNumeric.ranges]);
  const savedFnScope = cx.fnScope;
  cx.scopes.push(new Map());
  cx.fnScope = cx.scopes.length - 1;
  const labels = cx.pendingLabels;
  cx.pendingLabels = [];
  const frame: Frame = { sym, end, numeric, slot, ints, allInt: true, lo: Infinity, hi: -Infinity };
  try {
    params.forEach((p, i) => {
      const v: Val = args[i] ?? { k: "boxed", v: "JS_UNDEFINED" };
      const pb = cx.declare(p, p.name, false, "no");
      const neverAssigned = !psyms[i].mutated;
      if (assumed.has(psyms[i]) && !pb.boxed) {
        if (v.k === "int" && neverAssigned) {
          const ptr = fb.slot(p.name, "int64_t");
          fb.emit(`${ptr} = ${v.v};`);
          pb.ptr = ptr;
          pb.intRange = [v.lo, v.hi];
        } else {
          const ptr = fb.slot(p.name, "double");
          fb.emit(`${ptr} = ${this.asF64(cx, v)};`);
          pb.ptr = ptr;
          pb.intRange = null;
        }
        pb.numeric = true;
      } else {
        writeBinding(fb, pb, this.boxVal(cx, v));
        // A typed array with a view keeps it.
        const a = call.arguments[i];
        if (neverAssigned && a?.type === "Identifier") {
          const ab = cx.resolve(a.name, a.start);
          pb.view = ab && hasView(ab) ? ab.view : null;
        }
      }
      pb.init = "yes";
    });

    // Its `var`s, undefined again at each call (but where never read so).
    hoistVars(cx, body.body);
    inlining.push(frame);
    try {
      this.predeclare(cx, body.body, "no");
      this.stmts(cx, body.body);
    } finally {
      inlining.pop();
    }
  } finally {
    cx.scopes.pop();
    cx.fnScope = savedFnScope;
    cx.numeric = savedNumeric;
    cx.intRanges = savedRanges;
    cx.pendingLabels = labels;
  }
  // Falling off the end returns undefined (never for a numeric result).
  if (!fb.isTerminated()) {
    if (!numeric) fb.emit(`${slot} = JS_UNDEFINED;`);
    fb.br(end);
  }
  fb.block(end);
  if (!numeric) return { k: "boxed", v: fb.value("jsval", slot) };
  if (frame.allInt && frame.lo <= frame.hi) return { k: "int", v: fb.value("int64_t", ints), lo: frame.lo, hi: frame.hi };
  return { k: "f64", v: fb.value("double", slot) };
};

/** `return` inside an inlined call: into its result, then past its body. */
proto.inlineReturn = function (cx, r) {
  const v: Val = r.argument ? this.texpr(cx, r.argument) : { k: "boxed", v: "JS_UNDEFINED" };
  const inlining = cx.inlining as Frame[];
  const fr = inlining[inlining.length - 1];
  if (fr.numeric) {
    if (v.k === "int") {
      cx.fb.emit(`${fr.ints} = ${v.v};`);
      fr.lo = Math.min(fr.lo, v.lo);
      fr.hi = Math.max(fr.hi, v.hi);
    } else {
      fr.allInt = false;
    }
    cx.fb.emit(`${fr.slot} = ${this.asF64(cx, v)};`);
  } else {
    cx.fb.emit(`${fr.slot} = ${this.boxVal(cx, v)};`);
  }
  cx.fb.br(fr.end);
};
