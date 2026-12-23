// Inlining calls to small top-level functions.
//
// A direct call (a top-level function nothing assigns, or a top-level
// `const` of an anonymous function, so the callee is known) to a small function with plain parameters and nothing that needs a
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
import { Compiler, type FnCtx, fnSrcFunction, hasView, hoistVars, writeBinding } from "./codegen.ts";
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
  /** The callee: a top-level function's symbol, or a method's function node. */
  key: unknown;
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

/**
 * Whether `f` has the shape inlining needs, whatever its size: plain
 * parameters, nothing needing a frame of its own. A method (`method`) may
 * use `this`, which the call gives it, but no private names, `super` or
 * `new.target`, which are its class's.
 */
export function simple(f: Node, method = false): boolean {
  if (!f.body || f.async || f.generator) return false;
  if (!f.params.every((p: Node) => p.type === "Identifier")) return false;
  let ok = true;
  walk(f.body, (n) => {
    if (!ok) return false;
    switch (n.type) {
      case "ThisExpression":
        if (method) break;
        ok = false;
        return false;
      // A closure in it would capture the inlined `this` and parameters,
      // which are bindings of the caller's frame it doesn't see.
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
      case "ClassDeclaration":
      case "ClassExpression":
      case "Super":
      case "PrivateIdentifier":
      case "MetaProperty":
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
    mayInline(cx: FnCtx, f: Node, key: unknown, call: Node): boolean;
    inlineBody(cx: FnCtx, f: Node, key: unknown, args: Val[], argNodes: Node[], self: string | null): Val;
    findInlinableMethods(program: Node): void;
    tryInlineMethod(cx: FnCtx, call: Node): string | null;
    tryInlineGetter(cx: FnCtx, m: Node): string | null;
    inlineCandidate(cx: FnCtx, candidates: MethodCandidate[] | undefined, object: Node, at: number): MethodCandidate | null;
  }
}

/** A method that calls by its name may be compiled in place (`Compiler.inlinableMethods`). */
export interface MethodCandidate {
  /** Its class, whose source range says which `this.name()` calls are its own. */
  cls: Node;
  /** Its function. */
  f: Node;
  /** The thread-local global its function object is kept in once defined: what a call checks it's calling. */
  global: string;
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
  const sym = b.callee ?? b.sym;
  const f = this.inlinable.get(sym);
  if (!f) return null;
  if (!this.mayInline(cx, f, sym, call)) return null;
  // A `const`'s function: a ReferenceError before its declaration has run.
  // (A parameter that holds it was given it initialized.)
  if (!b.callee && this.constFns.has(sym)) this.loadIdent(cx, callee.name, callee.start);
  const args: Val[] = call.arguments.map((a: Node) => this.texpr(cx, a));
  return this.inlineBody(cx, f, sym, args, call.arguments, null);
};

/**
 * Whether `call` may be compiled in place as a call of `f` (`key`, its
 * frame's): not too deep, recursive or big, and with what `f`'s versioned
 * bodies would assume. Counts it in the budget if so.
 */
proto.mayInline = function (cx, f, key, call) {
  // (In a copy that hardly ever runs, it's called.)
  if (cx.noLoopVersions) return false;
  const inlining = cx.inlining as Frame[];
  if (inlining.length >= MAX_DEPTH || inlining.some((fr) => fr.key === key)) return false;
  const body = f.body;
  const size = body.end - body.start;
  if (cx.inlined + size > BUDGET) return false;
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
    return false;
  }
  cx.inlined += size;
  return true;
};

/**
 * `f`'s body compiled in place, given the arguments (`args`, evaluated in
 * order, extra ones too; `argNodes` their expressions) and, for a method,
 * `this` (`self`): the parameters become fresh bindings holding them.
 */
proto.inlineBody = function (cx, f, key, args, argNodes, self) {
  const params: Node[] = f.params;
  const body = f.body;
  const src = fnSrcFunction(f, false);
  const inlining = cx.inlining as Frame[];
  const withView = (e: Node | null) => {
    if (e?.type !== "Identifier") return false;
    const ab = cx.resolve(e.name, e.start);
    return !!ab && hasView(ab);
  };
  const numericArg = (v: Val | undefined) => v !== undefined && v.k !== "boxed";
  const psyms = params.map((p) => this.symbols.symbol(p.start)!);
  const assumed = new Set<Sym>(psyms.filter((s, i) => numericArg(args[i]) && !s.mutated));
  this.attachModuleViews(cx, src);
  const viewsIn = new Set<Sym>();
  for (const vb of cx.scopes[0].values()) if (vb.view?.module && vb.sym) viewsIn.add(vb.sym);
  // Parameters given a typed array with a view keep it (below).
  params.forEach((p, i) => {
    const a = argNodes[i];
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
  const frame: Frame = { key, end, numeric, slot, ints, allInt: true, lo: Infinity, hi: -Infinity };
  try {
    if (self !== null) writeBinding(fb, cx.declare(f, "this", true, "yes"), self);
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
        // A typed array with a view keeps it; a function called directly
        // is called so here too (and inlined, if it may be).
        const a = argNodes[i];
        if (neverAssigned && a?.type === "Identifier") {
          const ab = cx.resolve(a.name, a.start);
          pb.view = ab && hasView(ab) ? ab.view : null;
          if (ab?.direct?.k === "function") {
            pb.direct = ab.direct;
            pb.callee = ab.callee ?? ab.sym;
          }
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

/**
 * The methods and getters of the module's top-level classes (`class C {}`,
 * `var C = class {}`, exported or not, never reassigned) that calls and
 * reads by their name may compile in place: small, simple ones (`simple`, with `this`). Only
 * top-level classes', so the names in them are the module's, which a call
 * anywhere in it reaches too.
 */
proto.findInlinableMethods = function (program) {
  const classOf = (stmt: Node): [Node, Node] | null => {
    if (stmt.type === "ExportNamedDeclaration" || stmt.type === "ExportDefaultDeclaration") stmt = stmt.declaration;
    if (stmt?.type === "ClassDeclaration" && stmt.id) return [stmt, stmt.id];
    if (stmt?.type === "VariableDeclaration" && stmt.declarations.length === 1) {
      const d = stmt.declarations[0];
      if (d.id.type === "Identifier" && d.init?.type === "ClassExpression") return [d.init, d.id];
    }
    return null;
  };
  for (const stmt of program.body) {
    const found = classOf(stmt);
    if (!found) continue;
    const [cls, id] = found;
    const clsSym = this.symbols.symbol(id.start);
    if (!clsSym || clsSym.mutated) continue;
    // Whether the names in `n` are the module's or `own`'s (declared in
    // it), not the class's (a class expression's own name, `class _Node`),
    // which code elsewhere doesn't see.
    const namesSeen = (n: Node, own: Node): boolean => {
      let ok = true;
      walk(n, (x) => {
        if (!ok) return false;
        if (x.type !== "Identifier") return;
        const r = this.symbols.reference(x.start);
        if (!r || r.scope === clsSym.scope) return;
        if (!r.decls.every((d) => d.start >= own.start && d.end <= own.end)) ok = false;
      });
      return ok;
    };
    for (const m of cls.body.body) {
      if (m.type !== "MethodDefinition" || (m.kind !== "method" && m.kind !== "get")) continue;
      if (m.static || m.computed || m.key.type !== "Identifier") continue;
      const f = m.value;
      if (!f.body || f.body.end - f.body.start > MAX_BODY || !simple(f, true)) continue;
      if (!namesSeen(f.body, f)) continue;
      const global = `jsmth_${this.methodGlobals.size}`;
      this.module.addGlobal(`static _Thread_local jsval ${global} JSOSC_TLS = JS_HOLE;`);
      this.methodGlobals.set(f, global);
      const byName = m.kind === "get" ? this.inlinableGetters : this.inlinableMethods;
      const list = byName.get(m.key.name) ?? [];
      list.push({ cls, f, global });
      byName.set(m.key.name, list);
    }
  }
};

/**
 * `o.name(...)` compiled in place, in hot code, if `name` is an inlinable method's (the
 * only one of that name, or the calling method's class's for `this.name()`):
 * the property is read as for a call, the arguments evaluated, and then
 * the method's body runs with `this` as o if the property is that method's
 * function, or it's called if not (another class's, or replaced).
 */
proto.tryInlineMethod = function (cx, call) {
  // Where fast paths are inlined (in loops, and in hot.txt's functions):
  // elsewhere code that runs once stays small.
  if (cx.fb.hot === 0) return null;
  const callee = call.callee;
  if (callee.type !== "MemberExpression" || callee.computed || callee.optional || call.optional) return null;
  if (callee.property.type !== "Identifier" || callee.object.type === "Super") return null;
  if (call.arguments.some((a: Node) => a.type === "SpreadElement")) return null;
  const m = this.inlineCandidate(cx, this.inlinableMethods.get(callee.property.name), callee.object, call.start);
  if (!m || !this.mayInline(cx, m.f, m.f, call)) return null;

  const fb = cx.fb;
  const obj = this.expr(cx, callee.object);
  const key = this.stringConst(cx, callee.property.name);
  const ic = this.icGlobal(true);
  const fn = fb.value("jsval", `jsosf_get_ic(${obj}, ${key}, ${ic})`);
  const args: Val[] = call.arguments.map((a: Node) => this.texpr(cx, a));
  const result = fb.slot("method_ret", "jsval");
  const inlineL = fb.label("method_inline");
  const callL = fb.label("method_call");
  const doneL = fb.label("method_done");
  fb.cbr(`${fn} == ${m.global}`, inlineL, callL);

  fb.block(callL);
  const [argc, argv] = this.argv(cx, args.map((a) => this.boxVal(cx, a)));
  if (this.sdk) fb.emit(`${result} = ${this.invoke(cx, fn, obj, argc, argv, this.calleeText(callee))};`);
  else {
    const code = fb.value("jsos_code", `jsosf_callee_ic(${fn}, ${ic}, ${this.calleeText(callee)})`);
    fb.emit(`${result} = ${code}(${fn}, ${obj}, ${argc}, ${argv});`);
  }
  fb.br(doneL);

  fb.block(inlineL);
  const v = this.inlineBody(cx, m.f, m.f, args, call.arguments, obj);
  fb.emit(`${result} = ${this.boxVal(cx, v)};`);
  fb.br(doneL);

  fb.block(doneL);
  return fb.value("jsval", result);
};

/**
 * Which of `candidates` (of one name) `object.name` inlines, if any: for
 * `this.name`, in a class's method, that class's; else the only one.
 */
proto.inlineCandidate = function (cx, candidates, object, at) {
  if (!candidates) return null;
  if (object.type === "ThisExpression") {
    const own = candidates.find((c) => c.cls.start <= at && at < c.cls.end);
    if (own) return own;
  }
  return candidates.length === 1 ? candidates[0] : null;
};

/**
 * `o.name` compiled in place, in hot code, if `name` is an inlinable
 * getter's: if o's inline cache says the read would call that getter, its
 * body runs with `this` as o; otherwise it's read through the cache (which
 * the first read fills).
 */
proto.tryInlineGetter = function (cx, m) {
  // (What its cache says is the kernel's, which a driver's code can't ask: sdk.ts.)
  if (cx.fb.hot === 0 || this.sdk || m.computed || m.optional || m.property.type !== "Identifier" || m.object.type === "Super") return null;
  const g = this.inlineCandidate(cx, this.inlinableGetters.get(m.property.name), m.object, m.start);
  if (!g || !this.mayInline(cx, g.f, g.f, { arguments: [] })) return null;

  const fb = cx.fb;
  const obj = this.expr(cx, m.object);
  const key = this.stringConst(cx, m.property.name);
  const ic = this.icGlobal();
  const getter = fb.value("jsval", `jsosc_ic_getter(${obj}, ${ic})`);
  const result = fb.slot("getter_ret", "jsval");
  const inlineL = fb.label("getter_inline");
  const getL = fb.label("getter_get");
  const doneL = fb.label("getter_done");
  fb.cbr(`${getter} == ${g.global}`, inlineL, getL);

  fb.block(getL);
  fb.emit(`${result} = jsosf_get_ic(${obj}, ${key}, ${ic});`);
  fb.br(doneL);

  fb.block(inlineL);
  const v = this.inlineBody(cx, g.f, g.f, [], [], obj);
  fb.emit(`${result} = ${this.boxVal(cx, v)};`);
  fb.br(doneL);

  fb.block(doneL);
  return fb.value("jsval", result);
};
