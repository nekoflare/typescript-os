// Statements: control flow, try/catch/finally, loops (for-of and for-in
// included), switch, declarations, and destructuring (codegen.ts).
import { type Node } from "./ast.ts";
import { type CType } from "./cbuild.ts";
import {
  type Binding,
  type Exit,
  type FnCtx,
  Compiler,
  FIN_JUMP,
  FIN_NORMAL,
  FIN_RETURN,
  FIN_THROW,
  err,
  isLoop,
  writeBinding,
} from "./codegen.ts";
import * as constant from "./constant.ts";
import { patternIds } from "./scope.ts";
import { num } from "./value.ts";

/** How `bindPattern` finds the bindings it initialises: declared in the innermost scope, or a hoisted `var`. */
export type Bind = "lexical" | "var";

declare module "./codegen.ts" {
  interface Compiler {
    stmt(cx: FnCtx, s: Node): void;
    stmts(cx: FnCtx, list: Node[]): void;
    stmtAt(cx: FnCtx, s: Node): void;
    classDecl(cx: FnCtx, c: Node): void;
    tryCompleted(cx: FnCtx, fin: number | null, endL: string): void;
    finallyThrow(cx: FnCtx, fi: number, exc: string): void;
    tryStmt(cx: FnCtx, t: Node): void;
    tryAndCatch(cx: FnCtx, t: Node, fin: number | null, endL: string): void;
    catchClause(cx: FnCtx, handler: Node, exc: string): void;
    finallyDispatch(cx: FnCtx, fi: number, endL: string): void;
    forStmt(cx: FnCtx, s: Node): void;
    forAfterInit(cx: FnCtx, s: Node, perIteration: Binding[]): void;
    forRest(cx: FnCtx, s: Node, perIteration: Binding[]): void;
    forIn(cx: FnCtx, s: Node): void;
    forOf(cx: FnCtx, s: Node): void;
    loopBody(cx: FnCtx, body: Node, brk: string, cont: string): void;
    loopBodyAt(cx: FnCtx, body: Node, brk: string, cont: string, breakCleanups: number): void;
    switchStmt(cx: FnCtx, s: Node): void;
    switchCases(cx: FnCtx, s: Node, disc: string, endL: string): void;
    varDecl(cx: FnCtx, v: Node): void;
    initExpr(cx: FnCtx, e: Node, pattern: Node): string;
    defaultValue(cx: FnCtx, v: string, dflt: Node, name: string | null): string;
    bindPattern(cx: FnCtx, pat: Node, v: string, kind: Bind): void;
    patternIterStart(cx: FnCtx, v: string): PatternIter;
    patternStep(cx: FnCtx, pi: PatternIter): string;
    patternRest(cx: FnCtx, pi: PatternIter): string;
    patternIterFinish(cx: FnCtx, pi: PatternIter): void;
    objectRest(cx: FnCtx, v: string, keys: string[]): string;
    bindName(cx: FnCtx, name: string, v: string, kind: Bind): void;
    assignPattern(cx: FnCtx, t: Node, v: string): void;
    assignElement(cx: FnCtx, el: Node, obj: string, key: string): void;
    assignElementWith(cx: FnCtx, el: Node, get: () => string): void;
    varVarDecl(cx: FnCtx, v: Node): void;
    asmDestructure(cx: FnCtx, d: Node, kind: Bind): boolean;
    /** typed.ts: loops over pristine Math, counted loops. */
    mathPureLoop(cx: FnCtx, s: Node): boolean;
    countedLoop(cx: FnCtx, s: Node): unknown | null;
    countedFor(cx: FnCtx, s: Node, counted: unknown): void;
    switchTests(cx: FnCtx, s: Node, disc: string, bodies: string[], endL: string): void;
    inlineReturn(cx: FnCtx, r: Node): void;
  }
}

/** Whether `e` is a constant (constant.ts) and truthy, with `undefined` the global one only where no binding shadows it. */
export function knownTruthiness(cx: FnCtx, e: Node): boolean | null {
  return constant.truthiness(e, (n, at) => cx.resolve(n, at) === null);
}

/** For a switch whose discriminant and case tests are all constants, the case it enters (`default`'s when none match), or -1 when it enters none; null when not known. */
function knownSwitchEntry(cx: FnCtx, s: Node): number | null {
  const g = (n: string, at: number) => cx.resolve(n, at) === null;
  const disc = constant.value(s.discriminant, g);
  if (!disc) return null;
  const tests: (constant.Const | null)[] = [];
  for (const c of s.cases) {
    if (c.test) {
      const t = constant.value(c.test, g);
      if (!t) return null;
      tests.push(t);
    } else tests.push(null);
  }
  const hit = tests.findIndex((t) => t !== null && constant.strictEq(disc, t));
  if (hit >= 0) return hit;
  return tests.findIndex((t) => t === null);
}

/**
 * For a switch whose case tests are all int32 constants (what TypeScript's
 * const enums become), each case's value; null otherwise. A test of -0 is
 * left out (C would see 0, as === does, but it's rare enough not to bother).
 */
function int32Cases(cx: FnCtx, s: Node): (number | null)[] | null {
  const g = (n: string, at: number) => cx.resolve(n, at) === null;
  const out: (number | null)[] = [];
  let n = 0;
  for (const c of s.cases) {
    if (!c.test) {
      out.push(null);
      continue;
    }
    const t = constant.value(c.test, g);
    if (!t || t.k !== "number" || (t.v | 0) !== t.v || Object.is(t.v, -0)) return null;
    out.push(t.v);
    n++;
  }
  return n >= 2 ? out : null;
}

function isPattern(t: Node): boolean {
  return t.type === "ArrayPattern" || t.type === "ObjectPattern";
}

const proto = Compiler.prototype;

/**
 * A statement list, up to where control can't go on: what follows a
 * `return`, a `throw` or a jump, or an `if` whose test is known
 * (`if (__JSOS_ARCH__ !== "x86_64") return;`), never runs, and isn't
 * compiled (asm for another architecture included). Nothing jumps into a
 * statement list: its function declarations were made on entry.
 */
proto.stmts = function (cx, list) {
  for (const s of list) {
    if (cx.fb.isTerminated()) return;
    this.stmt(cx, s);
  }
};

proto.stmt = function (cx, stmt) {
  const before = this.debugAt(cx, stmt.start);
  // A loop's code is hot: the fast paths are inlined there.
  const hot = isLoop(stmt) ? 1 : 0;
  cx.fb.hot += hot;
  try {
    this.stmtAt(cx, stmt);
  } finally {
    cx.fb.hot -= hot;
    cx.fb.loc = before;
  }
};

proto.stmtAt = function (cx, stmt) {
  const fb = cx.fb;
  switch (stmt.type) {
    case "EmptyStatement":
      return;
    case "ExpressionStatement":
      // asm.global: file-scope asm, at the module's top level (asm.ts).
      if (cx.topLevel && cx.scopes.length === 1 && stmt.expression.type === "CallExpression" && this.asmGlobal(cx, stmt.expression)) return;
      this.expr(cx, stmt.expression);
      return;
    case "VariableDeclaration":
      this.varDecl(cx, stmt);
      return;
    case "BlockStatement":
      this.block(cx, stmt.body);
      return;
    case "DebuggerStatement":
      // No debugger is ever attached, so this is a no-op as in JS.
      return;
    case "ReturnStatement": {
      if (cx.inlining.length) {
        this.inlineReturn(cx, stmt);
        return;
      }
      let v = "JS_UNDEFINED";
      if (stmt.argument) {
        v = this.expr(cx, stmt.argument);
        // An async generator's `return x` awaits x.
        if (cx.coro?.kind === "asyncGenerator") v = this.awaitValue(cx, v, stmt);
      }
      this.exit(cx, 0, { k: "return", v });
      return;
    }
    case "ThrowStatement": {
      const v = this.expr(cx, stmt.argument);
      fb.emit(`jsos_throw(${v});`);
      fb.terminate("__builtin_unreachable();");
      return;
    }
    case "TryStatement":
      this.tryStmt(cx, stmt);
      return;
    case "IfStatement": {
      // Known at compile time: only the branch that runs is compiled.
      const known = knownTruthiness(cx, stmt.test);
      if (known !== null) {
        if (known) this.stmt(cx, stmt.consequent);
        else if (stmt.alternate) this.stmt(cx, stmt.alternate);
        return;
      }
      const thenL = fb.label("if_then");
      const elseL = fb.label("if_else");
      const endL = fb.label("if_end");
      const c = this.cond(cx, stmt.test);
      fb.cbr(c, thenL, stmt.alternate ? elseL : endL);
      fb.block(thenL);
      this.stmt(cx, stmt.consequent);
      if (stmt.alternate) {
        fb.br(endL);
        fb.block(elseL);
        this.stmt(cx, stmt.alternate);
      }
      fb.block(endL);
      return;
    }
    case "WhileStatement": {
      const condL = fb.label("while_cond");
      const bodyL = fb.label("while_body");
      const endL = fb.label("while_end");
      fb.block(condL);
      const c = this.cond(cx, stmt.test);
      fb.cbr(c, bodyL, endL);
      fb.block(bodyL);
      this.loopBody(cx, stmt.body, endL, condL);
      fb.br(condL);
      fb.block(endL);
      return;
    }
    case "DoWhileStatement": {
      const bodyL = fb.label("do_body");
      const condL = fb.label("do_cond");
      const endL = fb.label("do_end");
      fb.block(bodyL);
      this.loopBody(cx, stmt.body, endL, condL);
      fb.block(condL);
      const c = this.cond(cx, stmt.test);
      fb.cbr(c, bodyL, endL);
      fb.block(endL);
      return;
    }
    case "ForStatement":
      cx.scopes.push(new Map());
      try {
        this.forStmt(cx, stmt);
      } finally {
        cx.scopes.pop();
      }
      return;
    case "BreakStatement": {
      const label = stmt.label?.name ?? null;
      const target = [...cx.loops].reverse().find((l) => (label !== null ? l.labels.includes(label) : l.unlabeled));
      // The parser checks that every break has a target.
      if (!target) err(stmt, "internal error: no target for `break`");
      this.exit(cx, target.cleanups, { k: "label", label: target.breakLabel });
      return;
    }
    case "ContinueStatement": {
      const label = stmt.label?.name ?? null;
      const target = [...cx.loops].reverse().find((l) => l.continueLabel !== null && (label === null || l.labels.includes(label)));
      // The parser checks that every continue has a loop to go to.
      if (!target) err(stmt, "internal error: no target for `continue`");
      this.exit(cx, target.continueCleanups, { k: "label", label: target.continueLabel! });
      return;
    }
    case "LabeledStatement": {
      // The parser rejects duplicate labels.
      cx.pendingLabels.push(stmt.label.name);
      if (isLoop(stmt.body) || stmt.body.type === "LabeledStatement") {
        // The loop picks the labels up so `continue label` works.
        this.stmt(cx, stmt.body);
      } else {
        const endL = fb.label("label_end");
        const labels = cx.pendingLabels;
        cx.pendingLabels = [];
        const cleanups = cx.cleanups.length;
        cx.loops.push({ breakLabel: endL, continueLabel: null, labels, unlabeled: false, cleanups, continueCleanups: cleanups });
        try {
          this.stmt(cx, stmt.body);
        } finally {
          cx.loops.pop();
        }
        fb.block(endL);
      }
      return;
    }
    case "SwitchStatement":
      this.switchStmt(cx, stmt);
      return;
    case "ForInStatement":
      cx.scopes.push(new Map());
      try {
        this.forIn(cx, stmt);
      } finally {
        cx.scopes.pop();
      }
      return;
    case "ForOfStatement":
      cx.scopes.push(new Map());
      try {
        this.forOf(cx, stmt);
      } finally {
        cx.scopes.pop();
      }
      return;
    case "FunctionDeclaration":
      // Hoisted: created when its block was entered (`predeclare`).
      return;
    case "ClassDeclaration":
      this.classDecl(cx, stmt);
      return;
  }
  err(stmt, "unsupported statement");
};

/** `class C {}`: C was predeclared (in its TDZ) with the block's `let`s. */
proto.classDecl = function (cx, c) {
  const f = this.klass(cx, c, c.id.name);
  this.bindName(cx, c.id.name, f, "lexical");
};

// ---------------------------------------------------------------- try

/** Leave the try or catch block normally: on to the finally block or past the try statement. */
proto.tryCompleted = function (cx, fin, endL) {
  if (fin === null) {
    cx.fb.br(endL);
    return;
  }
  const f = cx.finallys[fin];
  cx.fb.emit(`${f.kind} = ${FIN_NORMAL};`);
  cx.fb.br(f.entry);
};

/** Go to finally block `fi` with exception `exc` in flight. */
proto.finallyThrow = function (cx, fi, exc) {
  const f = cx.finallys[fi];
  cx.fb.emit(`${f.kind} = ${FIN_THROW};`);
  cx.fb.emit(`${f.value} = ${exc};`);
  cx.fb.br(f.entry);
};

proto.tryStmt = function (cx, t) {
  const endL = cx.fb.label("try_end");
  const outside = cx.cleanups.length;
  let fin: number | null = null;
  if (t.finalizer) {
    cx.finallys.push({
      entry: cx.fb.label("finally"),
      kind: cx.fb.slot("finally_kind", "uint64_t"),
      value: cx.fb.slot("finally_value"),
      targets: [],
      hasReturn: false,
    });
    fin = cx.finallys.length - 1;
    cx.cleanups.push({ k: "finally", i: fin });
  }
  try {
    this.tryAndCatch(cx, t, fin, endL);
  } finally {
    cx.cleanups.length = outside;
  }
  if (fin !== null) {
    cx.fb.block(cx.finallys[fin].entry);
    this.block(cx, t.finalizer.body);
    this.finallyDispatch(cx, fin, endL);
  }
  cx.fb.block(endL);
};

proto.tryAndCatch = function (cx, t, fin, endL) {
  const [h, landingL] = this.enterTry(cx);
  cx.cleanups.push({ k: "handler", h, landing: landingL });
  try {
    this.block(cx, t.block.body);
  } finally {
    cx.cleanups.pop();
  }
  this.leaveTry(cx, h);
  this.tryCompleted(cx, fin, endL);

  cx.fb.block(landingL);
  const exc = cx.fb.value("jsval", "jsos_caught()");
  const handler = t.handler;
  if (!handler) {
    this.finallyThrow(cx, fin!, exc);
    return;
  }
  // With a finally block, the catch block has a handler too, so that the
  // finally block runs when the catch block throws.
  const catchTry = fin !== null ? this.enterTry(cx) : null;
  if (catchTry) cx.cleanups.push({ k: "handler", h: catchTry[0], landing: catchTry[1] });
  cx.scopes.push(new Map());
  try {
    this.catchClause(cx, handler, exc);
  } finally {
    cx.scopes.pop();
    if (catchTry) cx.cleanups.pop();
  }
  if (catchTry) {
    this.leaveTry(cx, catchTry[0]);
    this.tryCompleted(cx, fin, endL);
    cx.fb.block(catchTry[1]);
    const exc2 = cx.fb.value("jsval", "jsos_caught()");
    this.finallyThrow(cx, fin!, exc2);
  } else {
    this.tryCompleted(cx, null, endL);
  }
};

/** The catch parameter (in its own scope, made by the caller) and block. */
proto.catchClause = function (cx, handler, exc) {
  if (handler.param) {
    for (const id of patternIds(handler.param)) cx.declare(id, id.name, false, "no");
    this.bindPattern(cx, handler.param, exc, "lexical");
  }
  this.block(cx, handler.body.body);
};

/** After finally block `fi`: carry on with what led to it. */
proto.finallyDispatch = function (cx, fi, endL) {
  const f = cx.finallys[fi];
  const fb = cx.fb;
  const k = fb.value("uint64_t", f.kind);
  const throwL = fb.label("finally_throw");
  const returnL = fb.label("finally_return");
  const jumpLs = f.targets.map(() => fb.label("finally_jump"));
  let cases = `case ${FIN_THROW}: goto ${throwL};`;
  if (f.hasReturn) cases += ` case ${FIN_RETURN}: goto ${returnL};`;
  jumpLs.forEach((l, i) => (cases += ` case ${FIN_JUMP + i}: goto ${l};`));
  fb.terminate(`switch (${k}) { ${cases} default: goto ${endL}; }`);
  fb.block(throwL);
  const v = fb.value("jsval", f.value);
  fb.emit(`jsos_throw(${v});`);
  fb.terminate("__builtin_unreachable();");
  if (f.hasReturn) {
    fb.block(returnL);
    const rv = fb.value("jsval", f.value);
    this.exit(cx, 0, { k: "return", v: rv });
  }
  [...f.targets].forEach(([label, depth], i) => {
    fb.block(jumpLs[i]);
    this.exit(cx, depth, { k: "label", label } as Exit);
  });
};

// ---------------------------------------------------------------- loops

proto.forStmt = function (cx, s) {
  // `let` bindings of the head get a fresh copy per iteration
  // (CreatePerIterationEnvironment), which matters once closures capture them.
  let perIteration: Binding[] = [];
  if (s.init) {
    if (s.init.type === "VariableDeclaration") {
      this.varDecl(cx, s.init);
      if (s.init.kind === "let") perIteration = [...cx.top().values()].filter((b) => b.boxed);
    } else {
      this.expr(cx, s.init);
    }
  }
  // A pure loop calling inline Math: a copy without the guards, for when
  // Math is as the runtime made it (purity.ts). Not inside a rare copy of
  // another loop: copies of copies grow exponentially with depth.
  if (!cx.mathUnguarded && !cx.noLoopVersions && cx.pendingLabels.length === 0 && this.mathPureLoop(cx, s)) {
    const fb = cx.fb;
    const fast = fb.label("for_pristine");
    const slow = fb.label("for_guarded");
    const done = fb.label("for_after");
    fb.cbr("jsos_math_pristine != 0", fast, slow);
    fb.block(fast);
    // Only one copy runs: each gets the whole inlining budget.
    const budgetStart = cx.inlined;
    cx.mathUnguarded = true;
    try {
      this.forAfterInit(cx, s, perIteration);
    } finally {
      cx.mathUnguarded = false;
    }
    if (!fb.isTerminated()) fb.br(done);
    const budgetFast = cx.inlined;
    cx.inlined = budgetStart;
    fb.block(slow);
    // The rare copy (something changed Math): loops inside it, and this
    // one, aren't versioned again.
    const outer = cx.noLoopVersions;
    cx.noLoopVersions = true;
    try {
      this.forAfterInit(cx, s, perIteration);
    } finally {
      cx.noLoopVersions = outer;
    }
    cx.inlined = Math.max(cx.inlined, budgetFast);
    if (!fb.isTerminated()) fb.br(done);
    fb.block(done);
    return;
  }
  this.forAfterInit(cx, s, perIteration);
};

proto.forAfterInit = function (cx, s, perIteration) {
  if (perIteration.length === 0) {
    const counted = this.countedLoop(cx, s);
    if (counted !== null) {
      this.countedFor(cx, s, counted);
      return;
    }
  }
  this.forRest(cx, s, perIteration);
};

/** A `for` loop after its head's declarations. */
proto.forRest = function (cx, s, perIteration) {
  const fb = cx.fb;
  for (const b of perIteration) cx.rebox(b);
  const condL = fb.label("for_cond");
  const bodyL = fb.label("for_body");
  const updateL = fb.label("for_update");
  const endL = fb.label("for_end");
  fb.block(condL);
  if (s.test) {
    const c = this.cond(cx, s.test);
    fb.cbr(c, bodyL, endL);
  }
  fb.block(bodyL);
  this.loopBody(cx, s.body, endL, updateL);
  fb.block(updateL);
  for (const b of perIteration) cx.rebox(b);
  if (s.update) this.expr(cx, s.update);
  fb.br(condL);
  fb.block(endL);
};

/** `for (k in o)`: visits the keys `o` has when the loop starts. */
proto.forIn = function (cx, s) {
  const fb = cx.fb;
  // A `let`/`const` binding is in its TDZ while the object is evaluated.
  let lexical: [string, Binding] | null = null;
  if (s.left.type === "VariableDeclaration") {
    if (s.left.declarations.length !== 1) err(s.left, "a for-in declaration must declare one variable");
    const id = s.left.declarations[0].id;
    if (id.type !== "Identifier") err(s.left.declarations[0], "destructuring is not supported yet");
    if (s.left.kind !== "var") lexical = [id.name, cx.declare(id, id.name, s.left.kind === "const", "no")];
  }
  const obj = this.expr(cx, s.right);
  const keys = fb.value("jsval", `jsos_for_in_keys(${obj})`);
  const n = fb.value("uint64_t", `jsos_array_length_raw(${keys})`);
  const iSlot = fb.slot("forin_i", "uint64_t");
  fb.emit(`${iSlot} = 0;`);
  const condL = fb.label("forin_cond");
  const bodyL = fb.label("forin_body");
  const nextL = fb.label("forin_next");
  const endL = fb.label("forin_end");
  fb.block(condL);
  const i = fb.value("uint64_t", iSlot);
  fb.cbr(`${i} < ${n}`, bodyL, endL);
  fb.block(bodyL);
  const key = fb.value("jsval", `jsos_array_at_raw(${keys}, ${i})`);
  if (lexical) {
    const [name, b] = lexical;
    // A new binding per iteration.
    if (b.boxed) {
      const nb = fb.value("jsval", "jsos_box_new()");
      fb.emit(`${b.ptr} = ${nb};`);
    }
    writeBinding(fb, b, key);
    cx.top().get(name)!.init = "yes";
  } else if (s.left.type === "VariableDeclaration") {
    const id = s.left.declarations[0].id;
    this.storeIdent(cx, id.name, id.start, key);
  } else {
    const place = this.place(cx, s.left);
    this.storePlace(cx, place, key);
  }
  this.loopBody(cx, s.body, endL, nextL);
  fb.block(nextL);
  const i2 = fb.value("uint64_t", iSlot);
  fb.emit(`${iSlot} = ${i2} + 1;`);
  fb.br(condL);
  fb.block(endL);
};

/**
 * `for (x of iterable)`, by the iterator protocol. Leaving the loop early
 * (break, return, a jump further out, a throw from the body) closes the
 * iterator; running out or a throw from `next` doesn't. for...of, and for
 * await...of: the same loop, but the iterator from GetIterator(async) (an
 * async-from-sync one over a plain iterable), each step's result awaited,
 * and closing awaits return().
 */
proto.forOf = function (cx, s) {
  const fb = cx.fb;
  const isAwait = s.await;
  if (isAwait && !(cx.coro && cx.coro.kind !== "generator")) {
    err(s, "for await outside an async function (top-level await is not supported yet)");
  }
  if (isAwait && this.sdk) err(s, "`for await` is for the bundler to lower, for a driver (esbuild's `supported`)");
  // `let`/`const` bindings are in their TDZ while the iterable is evaluated.
  let decl: [string, Node] | null = null;
  if (s.left.type === "VariableDeclaration") {
    if (s.left.declarations.length !== 1) err(s.left, "a for-of declaration must declare one variable");
    decl = [s.left.kind, s.left.declarations[0]];
  }
  const lexical: Node[] = [];
  if (decl && decl[0] !== "var") {
    for (const id of patternIds(decl[1].id)) {
      lexical.push(id);
      cx.declare(id, id.name, decl[0] === "const", "no");
    }
  }
  const iterable = this.expr(cx, s.right);
  const what = this.calleeText(s.right);
  // Over an array, no iterator object: `it` is the array and `pos` the
  // position (see jsos_for_of_start).
  const pos = fb.slot("forof_pos", "uint64_t");
  const nextSlot = fb.slot("forof_nextfn");
  let it: string;
  let next: string;
  if (isAwait) {
    it = fb.value("jsval", `jsos_async_iterator(${iterable}, ${what})`);
    next = fb.value("jsval", `jsos_iterator_next_method(${it})`);
  } else {
    it = fb.value("jsval", `jsos_for_of_start(${iterable}, ${what}, &${pos}, &${nextSlot})`);
    next = fb.value("jsval", nextSlot);
  }

  // The iterator is closed when the body throws (`inBody` tells that from a
  // throw by `next`, which mustn't close it): by a handler around the loop,
  // or, outside coroutines (whose handlers are re-armed after each
  // suspension), by a record jsos_throw closes it by (jsos_closer), so that
  // the function has no jsos_setjmp for this, which would keep every
  // variable live across it in memory.
  const outside = cx.cleanups.length;
  cx.cleanups.push(isAwait ? { k: "asyncClose", it } : { k: "close", it, pos });
  // (The record is the runtime's, which a driver's file doesn't know: sdk.ts.)
  const byRecord = !isAwait && !cx.coro && !this.sdk;
  let inBody: string;
  let closer = "";
  let h = "";
  let landingL = "";
  if (byRecord) {
    closer = fb.slot("closer", "jsos_closer" as CType);
    fb.emit(`${closer}.it = ${it};`);
    fb.emit(`${closer}.pos = &${pos};`);
    fb.emit(`${closer}.handler = jsos_handler_top;`);
    fb.emit(`${closer}.prev = jsos_closer_top;`);
    fb.emit(`jsos_closer_top = &${closer};`);
    inBody = `${closer}.in_body`;
    cx.cleanups.push({ k: "closer", c: closer });
  } else {
    inBody = fb.slot("forof_in_body", "int", true);
    [h, landingL] = this.enterTry(cx);
    cx.cleanups.push({ k: "handler", h, landing: landingL });
  }
  const headL = fb.label("forof_next");
  const bodyL = fb.label("forof_body");
  const doneL = fb.label("forof_done");
  const endL = fb.label("forof_end");
  try {
    fb.block(headL);
    fb.emit(`${inBody} = 0;`);
    let v: string;
    if (isAwait) {
      const r = fb.value("jsval", `jsos_async_next_call(${it}, ${next})`);
      const aw = this.awaitValue(cx, r, s);
      v = fb.value("jsval", `jsos_async_iter_value(${aw})`);
    } else {
      v = fb.value("jsval", `jsosf_for_of_next(${it}, ${next}, &${pos})`);
    }
    fb.cbr(`${v} == JS_HOLE`, doneL, bodyL);
    fb.block(bodyL);
    fb.emit(`${inBody} = 1;`);
    if (decl && decl[0] !== "var") {
      // A new binding per iteration.
      for (const id of lexical) {
        const b = cx.top().get(id.name)!;
        if (b.boxed) {
          const nb = fb.value("jsval", "jsos_box_new()");
          fb.emit(`${b.ptr} = ${nb};`);
        }
      }
      this.bindPattern(cx, decl[1].id, v, "lexical");
    } else if (decl) {
      this.bindPattern(cx, decl[1].id, v, "var");
    } else {
      this.assignPattern(cx, s.left, v);
    }
    this.loopBodyAt(cx, s.body, endL, headL, outside);
  } finally {
    cx.cleanups.length = outside;
  }
  fb.br(headL);
  fb.block(doneL);
  if (byRecord) {
    fb.emit(`jsos_closer_top = ${closer}.prev;`);
    fb.block(endL);
    return;
  }
  this.leaveTry(cx, h);
  fb.br(endL);

  fb.block(landingL);
  const exc = fb.value("jsval", "jsos_caught()");
  const flag = fb.value("int", inBody);
  const closeL = fb.label("forof_close");
  const rethrowL = fb.label("forof_rethrow");
  fb.cbr(`${flag} != 0`, closeL, rethrowL);
  fb.block(closeL);
  if (isAwait) this.asyncCloseQuietly(cx, it);
  else fb.emit(`jsos_for_of_close_quietly(${it}, &${pos});`);
  fb.block(rethrowL);
  fb.emit(`jsos_throw(${exc});`);
  fb.terminate("__builtin_unreachable();");
  fb.block(endL);
};

proto.loopBody = function (cx, body, brk, cont) {
  this.loopBodyAt(cx, body, brk, cont, cx.cleanups.length);
};

/** A loop body; `break` leaves the cleanups down to `breakCleanups`. */
proto.loopBodyAt = function (cx, body, brk, cont, breakCleanups) {
  const labels = cx.pendingLabels;
  cx.pendingLabels = [];
  cx.loops.push({
    breakLabel: brk,
    continueLabel: cont,
    labels,
    unlabeled: true,
    cleanups: breakCleanups,
    continueCleanups: cx.cleanups.length,
  });
  try {
    this.stmt(cx, body);
  } finally {
    cx.loops.pop();
  }
};

proto.switchStmt = function (cx, s) {
  const disc = this.expr(cx, s.discriminant);
  const endL = cx.fb.label("switch_end");
  // The case tests and bodies share one lexical scope. Fall-through makes
  // the order its `let`s run in dynamic, so they are checked at run time.
  const labels = cx.pendingLabels;
  cx.pendingLabels = [];
  const cleanups = cx.cleanups.length;
  cx.loops.push({ breakLabel: endL, continueLabel: null, labels, unlabeled: true, cleanups, continueCleanups: cleanups });
  cx.scopes.push(new Map());
  try {
    this.switchCases(cx, s, disc, endL);
  } finally {
    cx.scopes.pop();
    cx.loops.pop();
  }
  cx.fb.block(endL);
};

proto.switchCases = function (cx, s, disc, endL) {
  const fb = cx.fb;
  const all: Node[] = s.cases.flatMap((c: Node) => c.consequent);
  this.predeclare(cx, all, "unknown");
  const bodies: string[] = s.cases.map(() => fb.label("switch_case"));

  // A constant discriminant and case tests: jump straight to the case that
  // matches, and skip the bodies before it (nothing reaches them).
  const entry = knownSwitchEntry(cx, s);
  if (entry !== null) {
    if (entry < 0) {
      fb.br(endL);
      return;
    }
    for (let i = entry; i < s.cases.length; i++) {
      fb.block(bodies[i]);
      this.stmts(cx, s.cases[i].consequent);
    }
    return;
  }

  // Integer cases: a C switch, which the C compiler makes a jump table, on
  // a discriminant that's a number of int32 value. Anything else matches
  // none (strict equality); -0 matches 0, as it does. The tests are
  // constants: evaluating them has no effects to keep.
  const ints = int32Cases(cx, s);
  if (ints !== null) {
    const dfltI = ints.indexOf(null);
    const dfltL = dfltI < 0 ? endL : bodies[dfltI];
    const numL = fb.label("switch_num");
    fb.cbr(`jsosc_number(${disc})`, numL, dfltL);
    fb.block(numL);
    const d = fb.value("double", `js_as_double(${disc})`);
    const intL = fb.label("switch_int");
    // In range before the conversion, which isn't defined outside it.
    fb.cbr(`${d} >= -2147483648.0 && ${d} <= 2147483647.0 && ${d} == (double)(int32_t)${d}`, intL, dfltL);
    fb.block(intL);
    const seen = new Set<number>();
    let cases = "";
    ints.forEach((v, i) => {
      // The first of equal tests is the one that matches.
      if (v === null || seen.has(v)) return;
      seen.add(v);
      cases += `case ${v}: goto ${bodies[i]}; `;
    });
    fb.terminate(`switch ((int32_t)${d}) { ${cases}default: goto ${dfltL}; }`);
  } else {
    this.switchTests(cx, s, disc, bodies, endL);
  }

  // Bodies fall through into each other.
  s.cases.forEach((c: Node, i: number) => {
    fb.block(bodies[i]);
    this.stmts(cx, c.consequent);
  });
};

/** A switch's tests, by strict equality, in source order: `default` is taken only when none match, wherever it appears. */
proto.switchTests = function (cx, s, disc, bodies, endL) {
  const fb = cx.fb;
  let dflt: number | null = null;
  s.cases.forEach((c: Node, i: number) => {
    if (!c.test) {
      dflt = i; // the parser rejects a second `default`
      return;
    }
    const v = this.expr(cx, c.test);
    const eq = fb.value("jsval", `jsosf_strict_eq(${disc}, ${v})`);
    const nextL = fb.label("switch_test");
    fb.cbr(`${eq} == JS_TRUE`, bodies[i], nextL);
    fb.block(nextL);
  });
  fb.br(dflt === null ? endL : bodies[dflt]);
};

// ---------------------------------------------------------------- declarations

proto.varDecl = function (cx, v) {
  let constant: boolean;
  switch (v.kind) {
    case "let":
      constant = false;
      break;
    case "const":
      constant = true;
      break;
    case "var":
      this.varVarDecl(cx, v);
      return;
    default:
      err(v, "`using` declarations are not supported yet");
  }
  for (const d of v.declarations) {
    // Predeclared by the enclosing block, except in a `for` head.
    for (const id of patternIds(d.id)) {
      const b = cx.top().get(id.name);
      if (!(b && b.init !== "yes")) cx.declare(id, id.name, constant, "no");
    }
    if (this.asmDestructure(cx, d, "lexical")) continue;
    // A numeric binding is initialised from the typed value, unboxed.
    if (d.id.type === "Identifier" && d.init) {
      const b = cx.top().get(d.id.name);
      if (b?.numeric && this.numericInit(cx, b, d.id, d.init, constant)) continue;
    }
    const init = d.init ? this.initExpr(cx, d.init, d.id) : "JS_UNDEFINED";
    this.bindPattern(cx, d.id, init, "lexical");
    // `const a = new Uint8Array(...)`: always that typed array.
    if (constant && d.id.type === "Identifier" && d.init) {
      const kind = this.typedArrayKind(cx, d.init);
      if (kind !== null) cx.top().get(d.id.name)!.view = this.viewLoad(cx, init, kind);
    }
  }
};

/** An initialiser for `pattern`, named after it if it is a plain name. */
proto.initExpr = function (cx, e, pattern) {
  return pattern.type === "Identifier" ? this.exprNamed(cx, e, pattern.name) : this.expr(cx, e);
};

/** `v` if it isn't undefined, else `dflt` (named `name` if it is an anonymous function). */
proto.defaultValue = function (cx, v, dflt, name) {
  const fb = cx.fb;
  const slot = fb.slot("default");
  fb.emit(`${slot} = ${v};`);
  const defaultL = fb.label("default");
  const nextL = fb.label("default_next");
  fb.cbr(`${v} == JS_UNDEFINED`, defaultL, nextL);
  fb.block(defaultL);
  const d = name !== null ? this.exprNamed(cx, dflt, name) : this.expr(cx, dflt);
  fb.emit(`${slot} = ${d};`);
  fb.block(nextL);
  return fb.value("jsval", slot);
};

/** Initialise the bindings of a declaration or parameter pattern from `v` (BindingInitialization). The names were declared beforehand. */
proto.bindPattern = function (cx, pat, v, kind) {
  const fb = cx.fb;
  switch (pat.type) {
    case "Identifier":
      this.bindName(cx, pat.name, v, kind);
      return;
    case "AssignmentPattern": {
      const dv = this.defaultValue(cx, v, pat.right, pat.left.type === "Identifier" ? pat.left.name : null);
      this.bindPattern(cx, pat.left, dv, kind);
      return;
    }
    case "ObjectPattern": {
      fb.emit(`jsos_destructure_check(${v});`);
      const keys: string[] = [];
      let rest: Node | null = null;
      for (const p of pat.properties) {
        if (p.type === "RestElement") {
          rest = p;
          continue;
        }
        const [key, units] = this.propKey(cx, p.key, p.computed);
        const pv = units !== null ? this.getNamed(cx, v, key) : fb.value("jsval", `jsos_get(${v}, ${key})`);
        keys.push(key);
        this.bindPattern(cx, p.value, pv, kind);
      }
      if (rest) {
        const r = this.objectRest(cx, v, keys);
        this.bindPattern(cx, rest.argument, r, kind);
      }
      return;
    }
    case "ArrayPattern": {
      const elements: (Node | null)[] = pat.elements.filter((e: Node | null) => e?.type !== "RestElement");
      const rest: Node | null = pat.elements.find((e: Node | null) => e?.type === "RestElement") ?? null;
      // Plain names from a plain array: read by index (see jsos_array_pattern_fast).
      const simple = elements.every((e) => !e || e.type === "Identifier") && (!rest || rest.argument.type === "Identifier");
      const endL = fb.label("pattern_end");
      if (simple) {
        const fastL = fb.label("pattern_fast");
        const slowL = fb.label("pattern_slow");
        fb.cbr(`jsos_array_pattern_fast(${v})`, fastL, slowL);
        fb.block(fastL);
        elements.forEach((p, i) => {
          if (!p) return;
          const ev = fb.value("jsval", `jsos_get(${v}, ${num(i)})`);
          this.bindPattern(cx, p, ev, kind);
        });
        if (rest) {
          const r = fb.value("jsval", `jsos_array_rest_from(${v}, ${elements.length})`);
          this.bindPattern(cx, rest.argument, r, kind);
        }
        fb.br(endL);
        fb.block(slowL);
      }
      const pi = this.patternIterStart(cx, v);
      try {
        for (const el of elements) {
          const ev = this.patternStep(cx, pi);
          if (el) this.bindPattern(cx, el, ev, kind);
        }
        if (rest) {
          const r = this.patternRest(cx, pi);
          this.bindPattern(cx, rest.argument, r, kind);
        }
      } finally {
        this.patternIterFinish(cx, pi);
      }
      fb.block(endL);
      return;
    }
  }
  err(pat, "unsupported pattern");
};

/**
 * `[...]` destructuring of `v`, through the iterator protocol (for...of's
 * machinery, with its fast path for arrays): the iterator is stepped once
 * per element, in order with the elements' own targets and defaults; the
 * rest takes what's left; at the end an iterator that isn't done is
 * closed, and if an element throws it is closed quietly (unless the throw
 * came from the iterator itself: `done` is set around each step, as
 * IteratorStep sets [[Done]]).
 */
proto.patternIterStart = function (cx, v) {
  const fb = cx.fb;
  const what = this.module.cstring("");
  const pos = fb.slot("pattern_pos", "uint64_t");
  const nextSlot = fb.slot("pattern_next");
  const done = fb.slot("pattern_done", "int", true);
  const it = fb.value("jsval", `jsos_for_of_start(${v}, ${what}, &${pos}, &${nextSlot})`);
  const next = fb.value("jsval", nextSlot);
  fb.emit(`${done} = 0;`);
  const [h, landing] = this.enterTry(cx);
  cx.cleanups.push({ k: "handler", h, landing });
  return { it, next, pos, done, handler: h, landing };
};

/** The next value from the iterator, or undefined once it's done. */
proto.patternStep = function (cx, pi) {
  const fb = cx.fb;
  const out = fb.slot("pattern_value");
  fb.emit(`${out} = JS_UNDEFINED;`);
  const stepL = fb.label("pattern_step");
  const gotL = fb.label("pattern_got");
  const joinL = fb.label("pattern_value");
  fb.cbr(`${pi.done} != 0`, joinL, stepL);
  fb.block(stepL);
  fb.emit(`${pi.done} = 1;`);
  const r = fb.value("jsval", `jsos_for_of_next(${pi.it}, ${pi.next}, &${pi.pos})`);
  fb.cbr(`${r} == JS_HOLE`, joinL, gotL);
  fb.block(gotL);
  fb.emit(`${pi.done} = 0;`);
  fb.emit(`${out} = ${r};`);
  fb.br(joinL);
  fb.block(joinL);
  return fb.value("jsval", out);
};

/** The rest element: an array of everything the iterator has left. */
proto.patternRest = function (cx, pi) {
  const fb = cx.fb;
  const arr = fb.value("jsval", "jsos_array_new(0)");
  const headL = fb.label("rest_next");
  const stepL = fb.label("rest_step");
  const bodyL = fb.label("rest_push");
  const endL = fb.label("rest_end");
  fb.br(headL);
  fb.block(headL);
  fb.cbr(`${pi.done} != 0`, endL, stepL);
  fb.block(stepL);
  fb.emit(`${pi.done} = 1;`);
  const r = fb.value("jsval", `jsos_for_of_next(${pi.it}, ${pi.next}, &${pi.pos})`);
  fb.cbr(`${r} == JS_HOLE`, endL, bodyL);
  fb.block(bodyL);
  fb.emit(`${pi.done} = 0;`);
  fb.emit(`jsos_array_push(${arr}, ${r});`);
  fb.br(headL);
  fb.block(endL);
  return arr;
};

/** After the elements: close the iterator if it isn't done; the landing closes it quietly and rethrows. */
proto.patternIterFinish = function (cx, pi) {
  const fb = cx.fb;
  cx.cleanups.pop();
  this.leaveTry(cx, pi.handler);
  const closeL = fb.label("pattern_close");
  const endL = fb.label("pattern_end");
  fb.cbr(`${pi.done} != 0`, endL, closeL);
  fb.block(closeL);
  fb.emit(`jsos_for_of_close(${pi.it}, &${pi.pos});`);
  fb.br(endL);
  fb.block(pi.landing);
  const exc = fb.value("jsval", "jsos_caught()");
  const quietL = fb.label("pattern_close_quietly");
  const rethrowL = fb.label("pattern_rethrow");
  fb.cbr(`${pi.done} != 0`, rethrowL, quietL);
  fb.block(quietL);
  fb.emit(`jsos_for_of_close_quietly(${pi.it}, &${pi.pos});`);
  fb.br(rethrowL);
  fb.block(rethrowL);
  fb.emit(`jsos_throw(${exc});`);
  fb.terminate("__builtin_unreachable();");
  fb.block(endL);
};

/** `{...rest}` of `v` without the keys already destructured. */
proto.objectRest = function (cx, v, keys) {
  const arr = cx.fb.value("jsval", `jsos_array_new(${keys.length})`);
  keys.forEach((k, i) => cx.fb.emit(`jsos_array_init(${arr}, ${i}, ${k});`));
  return cx.fb.value("jsval", `jsos_object_rest(${v}, ${arr})`);
};

/** Initialise binding `name`: a declared `let`/`const`/parameter/class in the innermost scope, or a hoisted `var`. */
proto.bindName = function (cx, name, v, kind) {
  let scope: number;
  if (kind === "lexical") scope = cx.scopes.length - 1;
  else {
    // A versioned body's copy has its `var`s in a scope of its own; a
    // parameter's name is in the function's.
    scope = cx.fnScope;
    for (let i = cx.fnScope; i >= 0; i--) {
      if (cx.scopes[i].has(name)) {
        scope = i;
        break;
      }
    }
  }
  const b = cx.scopes[scope].get(name);
  if (!b) throw new Error(`bindName: no binding ${name}`);
  if (b.init === "no") b.init = "yes";
  writeBinding(cx.fb, b, v);
};

/** Destructuring assignment `[a, o.x] = v` / `({a, b: c = 1} = v)`. */
proto.assignPattern = function (cx, t, v) {
  const fb = cx.fb;
  switch (t.type) {
    case "ObjectPattern": {
      fb.emit(`jsos_destructure_check(${v});`);
      const keys: string[] = [];
      let rest: Node | null = null;
      for (const p of t.properties) {
        if (p.type === "RestElement") {
          rest = p;
          continue;
        }
        if (p.shorthand && !p.computed) {
          // `{a}` / `{a = 1}`: the name is the key and the target.
          const target = p.value.type === "AssignmentPattern" ? p.value.left : p.value;
          const key = this.stringConst(cx, target.name);
          let pv = this.getNamed(cx, v, key);
          if (p.value.type === "AssignmentPattern") pv = this.defaultValue(cx, pv, p.value.right, target.name);
          this.storeIdent(cx, target.name, target.start, pv);
          keys.push(key);
        } else {
          const [key] = this.propKey(cx, p.key, p.computed);
          this.assignElement(cx, p.value, v, key);
          keys.push(key);
        }
      }
      if (rest) {
        const place = this.place(cx, rest.argument);
        const r = this.objectRest(cx, v, keys);
        this.storePlace(cx, place, r);
      }
      return;
    }
    case "ArrayPattern": {
      const elements: (Node | null)[] = t.elements.filter((e: Node | null) => e?.type !== "RestElement");
      const rest: Node | null = t.elements.find((e: Node | null) => e?.type === "RestElement") ?? null;
      // Plain variables from a plain array: read by index (see jsos_array_pattern_fast).
      const simple = elements.every((e) => !e || e.type === "Identifier") && (!rest || rest.argument.type === "Identifier");
      const endL = fb.label("pattern_end");
      if (simple) {
        const fastL = fb.label("pattern_fast");
        const slowL = fb.label("pattern_slow");
        fb.cbr(`jsos_array_pattern_fast(${v})`, fastL, slowL);
        fb.block(fastL);
        elements.forEach((el, i) => {
          if (el) this.assignElement(cx, el, v, num(i));
        });
        if (rest) {
          const place = this.place(cx, rest.argument);
          const r = fb.value("jsval", `jsos_array_rest_from(${v}, ${elements.length})`);
          this.storePlace(cx, place, r);
        }
        fb.br(endL);
        fb.block(slowL);
      }
      const pi = this.patternIterStart(cx, v);
      try {
        for (const el of elements) {
          if (el) this.assignElementWith(cx, el, () => this.patternStep(cx, pi));
          else this.patternStep(cx, pi);
        }
        if (rest) {
          if (isPattern(rest.argument)) {
            const r = this.patternRest(cx, pi);
            this.assignPattern(cx, rest.argument, r);
          } else {
            const place = this.place(cx, rest.argument);
            const r = this.patternRest(cx, pi);
            this.storePlace(cx, place, r);
          }
        }
      } finally {
        this.patternIterFinish(cx, pi);
      }
      fb.block(endL);
      return;
    }
  }
  const place = this.place(cx, t);
  this.storePlace(cx, place, v);
};

/** One element of an assignment pattern, taking `obj[key]`: the target reference is evaluated first, then the value is read, then the default. */
proto.assignElement = function (cx, el, obj, key) {
  this.assignElementWith(cx, el, () => cx.fb.value("jsval", `jsos_get(${obj}, ${key})`));
};

/** One element of an assignment pattern, its value from `get`, called after the target reference is evaluated and before the default. */
proto.assignElementWith = function (cx, el, get) {
  const target = el.type === "AssignmentPattern" ? el.left : el;
  const dflt = el.type === "AssignmentPattern" ? el.right : null;
  const place = isPattern(target) ? null : this.place(cx, target);
  let v = get();
  if (dflt) v = this.defaultValue(cx, v, dflt, place?.k === "var" ? place.name : null);
  if (place) this.storePlace(cx, place, v);
  else this.assignPattern(cx, target, v);
};

/** `var` names were hoisted into the function scope by `hoistVars`; here the declaration is just an assignment (or nothing, without initialiser). */
proto.varVarDecl = function (cx, v) {
  for (const d of v.declarations) {
    if (this.asmDestructure(cx, d, "var")) continue;
    // A numeric binding is given the typed value, unboxed.
    if (d.id.type === "Identifier" && d.init) {
      const b = cx.resolve(d.id.name, d.id.start);
      const sym = cx.symbols.symbol(d.id.start);
      if (b && b.numeric && b.sym === sym) {
        this.numericAssign(cx, b, d.init);
        continue;
      }
    }
    if (d.init) {
      const val = this.initExpr(cx, d.init, d.id);
      this.bindPattern(cx, d.id, val, "var");
    }
  }
};

/**
 * `const { a, b } = asm(...)`: the outputs bound as they are, with no
 * object (asm.ts). Whether `d` is that.
 */
proto.asmDestructure = function (cx, d, kind) {
  if (d.id.type !== "ObjectPattern" || !d.init) return false;
  if (!d.id.properties.every((p: Node) => p.type === "Property" && !p.computed)) return false;
  const variant = this.isAsmCall(cx, d.init);
  if (variant === null) return false;
  const outs = this.asmOutputs(cx, d.init, variant);
  for (const p of d.id.properties) {
    const key = p.key.type === "Identifier" ? p.key.name : String(p.key.value);
    this.bindPattern(cx, p.value, outs.get(key) ?? "JS_UNDEFINED", kind);
  }
  return true;
};

// The typed hooks, until typed.ts gives them.
declare module "./codegen.ts" {
  interface Compiler {
    /** `const`/`let` numeric binding `b` (of `id`) initialised from `e`: false if it can't be. */
    numericInit(cx: FnCtx, b: Binding, id: Node, e: Node, constant: boolean): boolean;
    /** A numeric `var` given `e`. */
    numericAssign(cx: FnCtx, b: Binding, e: Node): void;
    typedArrayKind(cx: FnCtx, e: Node): number | null;
    viewLoad(cx: FnCtx, obj: string, kind: number | null): import("./codegen.ts").View;
  }
}

proto.mathPureLoop = function () {
  return false;
};
proto.countedLoop = function () {
  return null;
};
proto.countedFor = function () {
  throw new Error("counted loops come with typed.ts");
};
proto.inlineReturn = function () {
  throw new Error("inlined returns come with inline.ts");
};
proto.numericInit = function () {
  return false;
};
proto.numericAssign = function (cx, b, e) {
  const v = this.expr(cx, e);
  writeBinding(cx.fb, b, v);
};
proto.typedArrayKind = function () {
  return null;
};
