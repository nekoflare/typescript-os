// Which local variables of a function always hold numbers.
//
// Such a variable lives in a `double` slot instead of a boxed value, and
// expressions built from numbers compute in doubles and int32s without
// boxing in between (typed.ts's `texpr`). Bindings are told apart by their
// symbols (scope.ts). A binding qualifies when, in the function's own code:
//
// - it is a `let`/`const` of a plain identifier with an initialiser, or a
//   `var` that is never read before it's given a value (`VarDefs`: every
//   read comes later in a statement list than a definition there), not a
//   parameter, a function, a class, a catch parameter, a destructured name,
//   a `for-in`/`for-of` head or `let x;`;
// - it isn't assigned by destructuring or as a `for-in`/`for-of` target;
// - no nested function refers to it and no `try` block assigns it (the
//   caller passes those as `excluded`: codegen boxes them, or makes them
//   volatile);
// - every initialiser and assignment is a numeric expression (`isNum`),
//   assuming the same of the other candidates: the largest such set is
//   found by removing bindings until nothing changes. One may also be a
//   typed array's element (undefined out of range: `neverBig`) if every
//   read of the binding is somewhere undefined and NaN act the same
//   (`LooseUses`): the slot then holds NaN for undefined.
//
// `-`, `*`, `/`, `%`, `**`, the bitwise operators, unary `-`/`~` and
// `++`/`--` give BigInts for BigInts, so they are numbers only when an
// operand is known not to be one (`neverBig`: a number, or an element of a
// typed array, which are never BigInt64Arrays): the other then can't be a
// BigInt either, or the operator throws. Unary `+` and `>>>` always give
// numbers (or throw).
import { type Node, children, literalKind, strip } from "./ast.ts";
import { type NumericResult, type NumericVisitor, Compiler, TA_NAMES } from "./codegen.ts";
import type { Sym, Symbols } from "./scope.ts";

/** How `isNum` sees identifiers. */
export interface Names {
  /** The numeric bindings. */
  num(id: Node): boolean;
  /** The references nothing declares (global object properties). */
  global(id: Node): boolean;
  /** Bindings that always hold a typed array (codegen's views). */
  view(id: Node): boolean;
  /** Top-level functions that return a number when given numbers for their parameters: how many parameters. */
  call(id: Node): number | null;
}

/** The Math functions compiled inline (typed.ts), which always give numbers (if Math is changed, a replacement that doesn't traps). */
export const MATH_INLINE = new Set([
  "sqrt", "floor", "ceil", "trunc", "round", "abs", "min", "max", "sign", "fround", "imul", "clz32", "sin", "cos", "tan",
  "asin", "acos", "atan", "atan2", "sinh", "cosh", "tanh", "asinh", "acosh", "atanh", "exp", "expm1", "log", "log1p",
  "log2", "log10", "cbrt",
]);

/** The Math functions that are `double jsos_libm_<name>(double...)` in the runtime, and how many arguments they take. */
export const MATH_LIBM = new Map([
  ["sin", 1], ["cos", 1], ["tan", 1], ["asin", 1], ["acos", 1], ["atan", 1], ["atan2", 2], ["sinh", 1], ["cosh", 1],
  ["tanh", 1], ["asinh", 1], ["acosh", 1], ["atanh", 1], ["exp", 1], ["expm1", 1], ["log", 1], ["log1p", 1],
  ["log2", 1], ["log10", 1], ["cbrt", 1],
]);

/** `Math.name(...)` with one of MATH_INLINE and no spread: the `Math` reference and the name. */
export function mathCall(c: Node): [Node, string] | null {
  const m = c.callee;
  if (m.type !== "MemberExpression" || m.computed || m.property.type !== "Identifier" || m.object.type !== "Identifier") return null;
  const name: string = m.property.name;
  const plain = !c.optional && !m.optional && !c.arguments.some((a: Node) => a.type === "SpreadElement");
  return m.object.name === "Math" && plain && MATH_INLINE.has(name) ? [m.object, name] : null;
}

/** Whether `e` is never a BigInt: a number, or `view[k]` with a numeric key (an element, or undefined out of range). */
export function neverBig(e: Node, names: Names): boolean {
  e = strip(e);
  if (e.type === "MemberExpression" && e.computed) {
    return !e.optional && e.object.type === "Identifier" && names.view(e.object) && isNum(e.property, names);
  }
  return isNum(e, names);
}

/** Whether assigning target `t` reads a number before `op=`: a numeric binding or a typed array element. */
function numTarget(t: Node, names: Names): boolean {
  if (t.type === "Identifier") return names.num(t);
  if (t.type === "MemberExpression" && t.computed) return t.object.type === "Identifier" && names.view(t.object) && isNum(t.property, names);
  return false;
}

/** Binary operators whose result is a number unless both operands are BigInts. */
export function alwaysNumber(op: string): boolean {
  switch (op) {
    case "-":
    case "*":
    case "/":
    case "%":
    case "**":
    case "&":
    case "|":
    case "^":
    case "<<":
    case ">>":
    case ">>>":
      return true;
  }
  return false;
}

/** Whether `e` always evaluates to a number when the identifiers `names.num` accepts do. */
export function isNum(e: Node, names: Names): boolean {
  e = strip(e);
  switch (e.type) {
    case "Literal":
      return literalKind(e) === "number";
    case "Identifier":
      return names.num(e);
    case "UnaryExpression":
      if (e.operator === "+") return true;
      if (e.operator === "-" || e.operator === "~") return neverBig(e.argument, names);
      return false;
    case "BinaryExpression":
      if (e.left.type === "PrivateIdentifier") return false;
      // Numbers and typed array elements (undefined out of range): never a
      // string, so the sum is a number (NaN with undefined).
      if (e.operator === "+") return neverBig(e.left, names) && neverBig(e.right, names);
      if (e.operator === ">>>") return true;
      return alwaysNumber(e.operator) && (neverBig(e.left, names) || neverBig(e.right, names));
    case "UpdateExpression":
      return numTarget(e.argument, names);
    case "AssignmentExpression":
      switch (e.operator) {
        case "=":
        case "&&=":
        case "||=":
        case "??=":
          return isNum(e.right, names);
        case "+=":
          return e.left.type === "Identifier" && names.num(e.left) && neverBig(e.right, names);
        case ">>>=":
          return true;
      }
      return neverBig(e.right, names) || numTarget(e.left, names);
    case "SequenceExpression":
      return isNum(e.expressions[e.expressions.length - 1], names);
    case "ConditionalExpression":
      return isNum(e.consequent, names) && isNum(e.alternate, names);
    case "CallExpression": {
      const m = mathCall(e);
      if (m && names.global(m[0])) return true;
      const f = e.callee;
      if (f.type !== "Identifier" || e.optional) return false;
      const n = names.call(f);
      return n !== null && e.arguments.length >= n && e.arguments.every((a: Node) => a.type !== "SpreadElement" && isNum(a, names));
    }
  }
  return false;
}

// ---------------------------------------------------------------- walking
//
// What the analyses walk: a function's own code (nested functions are
// their own), with a hook per kind of node; `node` goes on into the
// children.

type Hook = (n: Node, go: () => void) => void;

/** Walks `n` (not into nested functions), calling `hooks[n.type]` with a way to go on into its children. */
function walkOwn(n: Node | null, hooks: Record<string, Hook>, onFunction?: (f: Node) => void): void {
  if (!n || typeof n !== "object") return;
  if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") {
    onFunction?.(n);
    return;
  }
  if (n.type === "ArrowFunctionExpression") return;
  const go = () => {
    for (const c of children(n)) walkOwn(c, hooks, onFunction);
  };
  const h = hooks[n.type];
  if (h) h(n, go);
  else go();
}

/** A NumericVisitor that walks with `walk`. */
function visitor(walk: (n: Node) => void, list?: (stmts: Node[], end: number) => void): NumericVisitor {
  return {
    statements(stmts) {
      list?.(stmts, stmts.length ? stmts[stmts.length - 1].end : 0);
      stmts.forEach(walk);
    },
    params(p) {
      p.forEach(walk);
    },
    body(b) {
      walk(b);
    },
    expression(e) {
      walk(e);
    },
  };
}

/** The identifiers an assignment target pattern assigns (destructuring, for-in/of heads). */
function targetIds(t: Node, out: Node[] = []): Node[] {
  t = strip(t);
  switch (t.type) {
    case "Identifier":
      out.push(t);
      break;
    case "AssignmentPattern":
      targetIds(t.left, out);
      break;
    case "RestElement":
      targetIds(t.argument, out);
      break;
    case "ObjectPattern":
      for (const p of t.properties) targetIds(p.type === "RestElement" ? p.argument : p.value, out);
      break;
    case "ArrayPattern":
      for (const e of t.elements) if (e) targetIds(e, out);
      break;
  }
  return out;
}

// ---------------------------------------------------------------- the analysis

const proto = Compiler.prototype;

proto.numericBindings = function (visit, excluded, assumed, views) {
  const symbols = this.symbols;
  const numFns = this.numFns;
  // Pass 1: candidates, and bindings some other form rules out.
  const scan = new Scan(symbols, null, assumed, new Set(views), numFns);
  visit(scan.visitor());
  const viewSet = scan.views;
  const declared = scan.declared;
  // `var`s read where they may still be undefined.
  const vars = new Set([...scan.vars].filter((s) => !assumed.has(s)));
  if (vars.size) {
    const defs = new VarDefs(symbols, vars);
    visit(defs.visitor());
    for (const [sym, at] of defs.reads) {
      if (!defs.regions.get(sym)?.some(([a, b]) => at >= a && at < b)) scan.bad.add(sym);
    }
  }
  const num = new Set<Sym>([...[...declared.keys()].filter((s) => !scan.bad.has(s) && !excluded(s)), ...assumed]);
  // Pass 2..: drop bindings with a non-numeric initialiser or assignment.
  for (;;) {
    const check = new Scan(symbols, new Set(num), assumed, new Set(viewSet), numFns);
    visit(check.visitor());
    const before = num.size;
    for (const s of check.bad) num.delete(s);
    // Those that may hold NaN for undefined: only where it's the same.
    const loose = new Set([...check.loose].filter((s) => num.has(s)));
    if (loose.size) {
      const uses = new LooseUses(symbols, num, viewSet, loose, numFns);
      visit(uses.visitor());
      for (const [s, at] of uses.reads) if (!uses.ok.has(at)) num.delete(s);
    }
    if (num.size === before) break;
  }
  const ranges = new Map<number, [number, number]>();
  for (const [sym, r] of intRanges(visit, symbols, num, new Set([...scan.lets, ...scan.vars]))) {
    const d = declared.get(sym);
    if (d !== undefined) ranges.set(d, r);
  }
  const params = new Set([...assumed].filter((s) => num.has(s)));
  const decls = new Set<number>();
  for (const s of num) {
    const d = declared.get(s);
    if (d !== undefined) decls.add(d);
  }
  return { decls, ranges, params } satisfies NumericResult;
};

function namesFor(symbols: Symbols, num: Set<Sym>, views: Set<Sym>, numFns: Map<Sym, number>): Names {
  return {
    num: (id) => {
      const s = symbols.reference(id.start);
      return !!s && num.has(s);
    },
    global: (id) => symbols.reference(id.start) === null,
    view: (id) => {
      const s = symbols.reference(id.start);
      return !!s && views.has(s);
    },
    call: (id) => {
      const s = symbols.reference(id.start);
      return s ? (numFns.get(s) ?? null) : null;
    },
  };
}

class Scan {
  readonly symbols: Symbols;
  /** null: collecting; else checking these. */
  readonly checking: Set<Sym> | null;
  /** Candidate bindings and their declarations (binding identifiers' starts). */
  readonly declared = new Map<Sym, number>();
  /** Bindings ruled out. */
  readonly bad = new Set<Sym>();
  readonly assumed: Set<Sym>;
  /** The candidates declared with `let`. */
  readonly lets = new Set<Sym>();
  /** The candidates declared with `var`. */
  readonly vars = new Set<Sym>();
  /** Candidates given a typed array element somewhere (`LooseUses`). */
  readonly loose = new Set<Sym>();
  /** Bindings that always hold a typed array: `const a = new Uint8Array(...)` (found while collecting), and the parameters codegen made views. */
  readonly views: Set<Sym>;
  readonly numFns: Map<Sym, number>;
  private readonly hooks: Record<string, Hook>;

  constructor(symbols: Symbols, checking: Set<Sym> | null, assumed: Set<Sym>, views: Set<Sym>, numFns: Map<Sym, number>) {
    this.symbols = symbols;
    this.checking = checking;
    this.assumed = assumed;
    this.views = views;
    this.numFns = numFns;
    this.hooks = {
      VariableDeclaration: (d, go) => this.declaration(d, go),
      VariableDeclarator: (d, go) => this.declarator(d, go),
      Identifier: (id) => this.identifier(id),
      AssignmentExpression: (a, go) => this.assignment(a, go),
      UpdateExpression: (u, go) => {
        if (u.argument.type !== "Identifier") go();
      },
      ForInStatement: (s) => this.forHead(s),
      ForOfStatement: (s) => this.forHead(s),
      Property: (p, go) => {
        if (p.computed) this.walk(p.key);
        this.walk(p.value);
        void go;
      },
      MemberExpression: (m) => {
        this.walk(m.object);
        if (m.computed) this.walk(m.property);
      },
      LabeledStatement: (s) => this.walk(s.body),
      BreakStatement: () => {},
      ContinueStatement: () => {},
      MethodDefinition: (m) => {
        if (m.computed) this.walk(m.key);
        this.walk(m.value);
      },
      PropertyDefinition: (p) => {
        if (p.computed) this.walk(p.key);
        this.walk(p.value);
      },
    };
  }

  walk = (n: Node | null): void => {
    walkOwn(n, this.hooks, (f) => {
      // Nested functions have their own bindings; what they refer to of
      // ours is boxed (excluded).
      if (f.id) {
        const s = this.symbols.symbol(f.id.start);
        if (s) this.bad.add(s);
      }
    });
  };

  visitor(): NumericVisitor {
    return visitor(this.walk);
  }

  private sym(id: Node): Sym | null {
    return this.symbols.reference(id.start) ?? null;
  }

  private names(num: Set<Sym>): Names {
    return namesFor(this.symbols, num, this.views, this.numFns);
  }

  /** In the check phase, rule out `sym` unless `ok` holds. */
  private require(sym: Sym | null, ok: (names: Names) => boolean): void {
    const num = this.checking;
    if (!num || !sym) return;
    if (num.has(sym) && !ok(this.names(num))) this.bad.add(sym);
  }

  /** In the check phase, rule out `sym` unless `e` is a number, or a typed array's element (which makes it loose). */
  private requireValue(sym: Sym | null, e: Node): void {
    const num = this.checking;
    if (!num || !sym || !num.has(sym)) return;
    const names = this.names(num);
    if (isNum(e, names)) return;
    if (neverBig(e, names)) this.loose.add(sym);
    else this.bad.add(sym);
  }

  private ruleOut(id: Node): void {
    const s = this.sym(id);
    if (s) this.bad.add(s);
  }

  /** An identifier: a binding (declared some other way than tested for) is ruled out; references are nothing to do. */
  private identifier(id: Node): void {
    const s = this.symbols.symbol(id.start);
    if (s && this.symbols.reference(id.start) === undefined && !this.assumed.has(s)) this.bad.add(s);
  }

  /** `var`s start out undefined (hoisted): `VarDefs` checks they're never read before a definition. `var x;` changes nothing. */
  private declaration(d: Node, go: () => void): void {
    if (d.kind === "var") {
      for (const decl of d.declarations) {
        if (decl.id.type === "Identifier") {
          const s = this.symbols.symbol(decl.id.start);
          if (s && !this.checking) {
            // The first declaration is the one codegen hoists.
            if (!this.declared.has(s)) this.declared.set(s, decl.id.start);
            this.vars.add(s);
          }
          if (decl.init) this.declarator(decl, () => {});
        } else {
          this.walk(decl);
        }
      }
      return;
    }
    if (!this.checking) {
      for (const decl of d.declarations) {
        if (decl.id.type !== "Identifier") continue;
        const s = this.symbols.symbol(decl.id.start);
        if (!s) continue;
        if (d.kind === "let") this.lets.add(s);
        const init = decl.init;
        if (d.kind === "const" && init?.type === "NewExpression" && init.callee.type === "Identifier") {
          if (TA_NAMES.includes(init.callee.name) && this.symbols.reference(init.callee.start) === null) this.views.add(s);
        }
      }
    }
    go();
  }

  private declarator(d: Node, go: () => void): void {
    if (d.id.type === "Identifier" && d.init) {
      const s = this.symbols.symbol(d.id.start);
      if (s && !this.checking && !this.declared.has(s)) this.declared.set(s, d.id.start);
      this.requireValue(s, d.init);
      this.walk(d.init);
      return;
    }
    go();
  }

  private assignment(a: Node, go: () => void): void {
    if (a.left.type === "Identifier") {
      const s = this.sym(a.left);
      const right = a.right;
      if (a.operator === "=") {
        this.requireValue(s, right);
        this.walk(right);
        return;
      }
      this.require(s, (num) => {
        switch (a.operator) {
          case "+=":
            return neverBig(right, num);
          case "&&=":
          case "||=":
          case "??=":
            return isNum(right, num);
        }
        return true;
      });
      this.walk(right);
      return;
    }
    // Identifiers assigned some other way: destructuring.
    if (a.left.type === "ObjectPattern" || a.left.type === "ArrayPattern") for (const id of targetIds(a.left)) this.ruleOut(id);
    go();
  }

  /** `for (x in/of ...)`: not numbers. */
  private forHead(s: Node): void {
    if (s.left.type === "VariableDeclaration") {
      // Their bindings, by the identifier hook.
      for (const d of s.left.declarations) this.walk(d.id);
    } else {
      for (const id of targetIds(s.left)) this.ruleOut(id);
      if (s.left.type !== "Identifier") this.walk(s.left);
    }
    this.walk(s.right);
    this.walk(s.body);
  }
}

// ---------------------------------------------------------------- vars defined before use
//
// A `var` holds undefined until it's first given a value, which a numeric
// slot can't hold. A read is safe when it comes after a definition in the
// same statement list (a block, a function body, a `case`): the list's
// statements run in order, so each time the read runs, the definition ran
// before it in the same pass through the list (jumps only leave
// statements; they never land inside one). A definition is a declarator
// with an initialiser, `x = e;` as a statement, or either as a `for` head's
// init; it covers the rest of its own statement too (a later declarator,
// the `for`'s test, update and body). Reads anywhere else rule the `var` out.

class VarDefs {
  readonly symbols: Symbols;
  readonly vars: Set<Sym>;
  /** Where each var is known to be defined: [from, to) source offsets. */
  readonly regions = new Map<Sym, [number, number][]>();
  /** Every read: the var and the reference's offset. */
  readonly reads: [Sym, number][] = [];
  private readonly hooks: Record<string, Hook>;

  constructor(symbols: Symbols, vars: Set<Sym>) {
    this.symbols = symbols;
    this.vars = vars;
    this.hooks = {
      BlockStatement: (b, go) => {
        this.list(b.body, b.end);
        go();
      },
      SwitchCase: (c, go) => {
        this.list(c.consequent, c.end);
        go();
      },
      Identifier: (id) => {
        const r = this.symbols.ref(id.start);
        if (r?.sym && this.vars.has(r.sym) && r.read) this.reads.push([r.sym, id.start]);
      },
    };
  }

  walk = (n: Node | null): void => walkOwn(n, this.hooks);

  visitor(): NumericVisitor {
    return visitor(this.walk, (stmts, end) => this.list(stmts, end));
  }

  private list(stmts: Node[], end: number): void {
    for (const st of stmts) {
      if (st.type === "VariableDeclaration") this.declaration(st, end);
      else if (st.type === "ExpressionStatement") this.assignments(st.expression, end);
      else if (st.type === "ForStatement" && st.init) {
        if (st.init.type === "VariableDeclaration") this.declaration(st.init, end);
        else this.assignments(st.init, end);
      }
    }
  }

  private declaration(v: Node, end: number): void {
    if (v.kind !== "var") return;
    for (const d of v.declarations) {
      if (d.id.type === "Identifier" && d.init) {
        const s = this.symbols.symbol(d.id.start);
        if (s) this.define(s, d.end, end);
      }
    }
  }

  /** `x = e` and `x = e, y = f`. */
  private assignments(e: Node, end: number): void {
    e = strip(e);
    if (e.type === "AssignmentExpression" && e.operator === "=" && e.left.type === "Identifier") {
      const s = this.symbols.reference(e.left.start);
      if (s) this.define(s, e.end, end);
    } else if (e.type === "SequenceExpression") {
      for (const x of e.expressions) this.assignments(x, end);
    }
  }

  private define(sym: Sym, from: number, to: number): void {
    if (!this.vars.has(sym)) return;
    const list = this.regions.get(sym) ?? [];
    list.push([from, to]);
    this.regions.set(sym, list);
  }
}

// ---------------------------------------------------------------- loose bindings
//
// A binding given a typed array's element (`v[k]`, undefined when k isn't an
// element) holds NaN instead of undefined. That's only right if nothing can
// tell them apart: every read must be an operand of an arithmetic, bitwise
// or relational operator (`+` with a number or another element on the
// other side), of `===`/`!==`/`==`/`!=` with a number literal, of unary
// `-`/`+`/`~`/`!`, `++`/`--`, a compound assignment that isn't logical, a
// Math function's argument, a value stored into a typed array, or a test
// (`if`, loops, `?:`): undefined and NaN are both falsy and become NaN
// everywhere else.

class LooseUses {
  readonly symbols: Symbols;
  readonly num: Set<Sym>;
  readonly views: Set<Sym>;
  readonly loose: Set<Sym>;
  readonly numFns: Map<Sym, number>;
  /** Every read of a loose binding, by start. */
  readonly reads: [Sym, number][] = [];
  /** The reads in places where NaN does for undefined. */
  readonly ok = new Set<number>();
  private readonly hooks: Record<string, Hook>;

  constructor(symbols: Symbols, num: Set<Sym>, views: Set<Sym>, loose: Set<Sym>, numFns: Map<Sym, number>) {
    this.symbols = symbols;
    this.num = num;
    this.views = views;
    this.loose = loose;
    this.numFns = numFns;
    const numericLiteral = (e: Node) => literalKind(strip(e)) === "number";
    const logical = (op: string) => op === "&&=" || op === "||=" || op === "??=";
    this.hooks = {
      Identifier: (id) => {
        const r = this.symbols.ref(id.start);
        if (r?.sym && this.loose.has(r.sym) && r.read) this.reads.push([r.sym, id.start]);
      },
      BinaryExpression: (b, go) => {
        const op: string = b.operator;
        if (alwaysNumber(op) || op === "<" || op === ">" || op === "<=" || op === ">=") {
          this.mark(b.left);
          this.mark(b.right);
        } else if (op === "+") {
          if (this.neverBig(b.right)) this.mark(b.left);
          if (this.neverBig(b.left)) this.mark(b.right);
        } else if (op === "===" || op === "!==" || op === "==" || op === "!=") {
          if (numericLiteral(b.right)) this.mark(b.left);
          if (numericLiteral(b.left)) this.mark(b.right);
        }
        go();
      },
      UnaryExpression: (u, go) => {
        if (u.operator === "-" || u.operator === "+" || u.operator === "~" || u.operator === "!") this.mark(u.argument);
        go();
      },
      UpdateExpression: (u, go) => {
        if (u.argument.type === "Identifier") this.ok.add(u.argument.start);
        go();
      },
      AssignmentExpression: (a, go) => {
        const op: string = a.operator;
        if (a.left.type === "Identifier" && op !== "=") {
          const fine = logical(op) ? false : op === "+=" ? this.neverBig(a.right) : true;
          if (fine) this.ok.add(a.left.start);
          // `x += r` adds numbers if x is one; the other operators always do.
          const s = this.symbols.reference(a.left.start);
          const xNum = !!s && this.num.has(s);
          if ((op === "+=" && xNum) || !(logical(op) || op === "+=")) this.mark(a.right);
        } else if (a.left.type === "MemberExpression" && a.left.computed && this.isView(a.left.object)) {
          // An element of a typed array: ToNumber.
          if (!logical(op)) this.mark(a.right);
        }
        go();
      },
      CallExpression: (c, go) => {
        if (mathCall(c)) for (const a of c.arguments) this.mark(a);
        go();
      },
      IfStatement: (s, go) => {
        this.mark(s.test);
        go();
      },
      WhileStatement: (s, go) => {
        this.mark(s.test);
        go();
      },
      DoWhileStatement: (s, go) => {
        this.mark(s.test);
        go();
      },
      ForStatement: (s, go) => {
        if (s.test) this.mark(s.test);
        go();
      },
      ConditionalExpression: (c, go) => {
        this.mark(c.test);
        go();
      },
      MemberExpression: (m) => {
        this.walk(m.object);
        if (m.computed) this.walk(m.property);
      },
      Property: (p) => {
        if (p.computed) this.walk(p.key);
        this.walk(p.value);
      },
      LabeledStatement: (s) => this.walk(s.body),
      BreakStatement: () => {},
      ContinueStatement: () => {},
    };
  }

  walk = (n: Node | null): void => walkOwn(n, this.hooks);

  visitor(): NumericVisitor {
    return visitor(this.walk);
  }

  /** `e` is used as a number (or a truth value). */
  private mark(e: Node): void {
    e = strip(e);
    if (e.type === "Identifier") this.ok.add(e.start);
  }

  private neverBig(e: Node): boolean {
    return neverBig(e, namesFor(this.symbols, this.num, this.views, this.numFns));
  }

  private isView(e: Node): boolean {
    e = strip(e);
    if (e.type !== "Identifier") return false;
    const s = this.symbols.reference(e.start);
    return !!s && this.views.has(s);
  }
}

// ---------------------------------------------------------------- integer ranges
//
// Bounds for numeric `let`s that only ever hold integers (SpiderMonkey's
// range analysis, in small): every initialiser, assignment, `x op= e`, `x++`
// and `x--` is evaluated over ranges, starting from no values at all, until
// nothing changes. A binding whose range has grown 8 times (a counter in an
// open loop) gets none: without deoptimisation nothing may assume it stops.
// Ranges stay within ±2^53 and never include -0, so an integer in them is
// exactly the double JS computes.

/** No values yet, integers within bounds, or anything (or not an integer). */
type R = { k: "bot" } | { k: "int"; lo: bigint; hi: bigint } | { k: "top" };

const BOT: R = { k: "bot" };
const TOP: R = { k: "top" };
const EXACT = 1n << 53n;
const I32_MIN = -(1n << 31n);
const I32_MAX = (1n << 31n) - 1n;
const I32: R = { k: "int", lo: I32_MIN, hi: I32_MAX };

function int(lo: bigint, hi: bigint): R {
  return { k: "int", lo, hi };
}

function join(a: R, b: R): R {
  if (a.k === "bot") return b;
  if (b.k === "bot") return a;
  if (a.k === "int" && b.k === "int") return int(a.lo < b.lo ? a.lo : b.lo, a.hi > b.hi ? a.hi : b.hi);
  return TOP;
}

function same(a: R, b: R): boolean {
  if (a.k !== b.k) return false;
  return a.k !== "int" || (a.lo === (b as typeof a).lo && a.hi === (b as typeof a).hi);
}

function exact(lo: bigint, hi: bigint): R {
  return lo >= -EXACT && hi <= EXACT ? int(lo, hi) : TOP;
}

function both(l: R, r: R, f: (a: bigint, b: bigint, c: bigint, d: bigint) => R): R {
  if (l.k === "top" || r.k === "top") return TOP;
  if (l.k === "bot" || r.k === "bot") return BOT;
  return f(l.lo, l.hi, r.lo, r.hi);
}

const min = (...xs: bigint[]) => xs.reduce((a, b) => (a < b ? a : b));
const max = (...xs: bigint[]) => xs.reduce((a, b) => (a > b ? a : b));

/** `l op r` over ranges, where `right` is r's expression. */
function binaryRange(op: string, l: R, r: R, right: Node): R {
  const rs = strip(right);
  const count = literalKind(rs) === "number" && Number.isInteger(rs.value) ? Number(BigInt.asIntN(64, BigInt(rs.value)) & 31n) : null;
  switch (op) {
    case "+":
      return both(l, r, (a, b, c, d) => exact(a + c, b + d));
    case "-":
      return both(l, r, (a, b, c, d) => exact(a - d, b - c));
    case "*":
      return both(l, r, (a, b, c, d) => {
        // 0 times a negative number is -0.
        if ((a <= 0n && b >= 0n && c < 0n) || (c <= 0n && d >= 0n && a < 0n)) return TOP;
        const p = [a * c, a * d, b * c, b * d];
        return exact(min(...p), max(...p));
      });
    case "%":
      return both(l, r, (a, b, c, d) => (a >= 0n && c > 0n ? int(0n, min(b, d - 1n)) : TOP));
    case "&": {
      const bound = (x: R) => (x.k === "int" && x.lo >= 0n && x.hi <= I32_MAX ? x.hi : null);
      const a = bound(l);
      const b = bound(r);
      if (a !== null && b !== null) return int(0n, min(a, b));
      if (a !== null) return int(0n, a);
      if (b !== null) return int(0n, b);
      return I32;
    }
    case "|":
    case "^":
    case "<<":
      return I32;
    case ">>":
      return count === null ? I32 : int(BigInt((-(2 ** 31)) >> count), BigInt((2 ** 31 - 1) >> count));
    case ">>>":
      return int(0n, BigInt(0xffffffff >>> (count ?? 0)));
  }
  return TOP;
}

/** The range of `e`'s values, with `env` for the bindings being bounded. */
function range(e: Node, env: (id: Node) => R): R {
  e = strip(e);
  switch (e.type) {
    case "Literal": {
      if (literalKind(e) !== "number") return TOP;
      const x: number = e.value;
      if (Number.isInteger(x) && Math.abs(x) <= 2 ** 53 && !Object.is(x, -0)) return int(BigInt(x), BigInt(x));
      return TOP;
    }
    case "Identifier":
      return env(e);
    case "SequenceExpression":
      return range(e.expressions[e.expressions.length - 1], env);
    case "ConditionalExpression":
      return join(range(e.consequent, env), range(e.alternate, env));
    case "UnaryExpression":
      switch (e.operator) {
        case "+":
          return range(e.argument, env);
        case "~":
          return I32;
        case "-": {
          // -x is -0 when x can be 0.
          const r = range(e.argument, env);
          if (r.k === "int" && (r.lo > 0n || r.hi < 0n)) return int(-r.hi, -r.lo);
          return r.k === "bot" ? BOT : TOP;
        }
      }
      return TOP;
    case "BinaryExpression":
      if (e.left.type === "PrivateIdentifier") return TOP;
      return binaryRange(e.operator, range(e.left, env), range(e.right, env), e.right);
    case "CallExpression": {
      const m = mathCall(e);
      if (m?.[1] === "imul") return I32;
      if (m?.[1] === "clz32") return int(0n, 32n);
      return TOP;
    }
  }
  return TOP;
}

/** Bounds for the numeric bindings `num` that are `let`s or `var`s (`lets`). */
function intRanges(visit: (v: NumericVisitor) => void, symbols: Symbols, num: Set<Sym>, lets: Set<Sym>): Map<Sym, [number, number]> {
  const targets = [...lets].filter((s) => num.has(s));
  if (targets.length === 0) return new Map();
  // Consts bound too (their single value), as lets read them.
  const env = new Map<Sym, R>([...num].map((s) => [s, BOT]));
  const changes = new Map<Sym, number>();
  for (let round = 0; round < 20; round++) {
    const fresh = new Map<Sym, R>();
    const lookup = (id: Node): R => {
      const s = symbols.reference(id.start);
      return (s && env.get(s)) ?? TOP;
    };
    const define = (s: Sym, r: R) => fresh.set(s, join(fresh.get(s) ?? BOT, r));
    const numSym = (id: Node): Sym | null => {
      const s = symbols.reference(id.start);
      return s && num.has(s) ? s : null;
    };
    const hooks: Record<string, Hook> = {
      VariableDeclarator: (d, go) => {
        if (d.id.type === "Identifier" && d.init) {
          const s = symbols.symbol(d.id.start);
          if (s && num.has(s)) define(s, range(d.init, lookup));
        }
        go();
      },
      AssignmentExpression: (a, go) => {
        if (a.left.type === "Identifier") {
          const s = numSym(a.left);
          if (s) {
            const rhs = range(a.right, lookup);
            const old = lookup(a.left);
            let r: R;
            if (a.operator === "=") r = rhs;
            else if (a.operator === "&&=" || a.operator === "||=" || a.operator === "??=") r = join(old, rhs);
            // x op= e is x op e, with x as it is.
            else r = binaryRange(a.operator.slice(0, -1), old, rhs, a.right);
            define(s, r);
          }
        }
        go();
      },
      UpdateExpression: (u, go) => {
        if (u.argument.type === "Identifier") {
          const s = numSym(u.argument);
          if (s) {
            const d = u.operator === "++" ? 1n : -1n;
            const old = lookup(u.argument);
            define(s, old.k === "int" ? exact(old.lo + d, old.hi + d) : old);
          }
        }
        go();
      },
    };
    const walk = (n: Node | null) => walkOwn(n, hooks);
    visit(visitor(walk));
    let changed = false;
    for (const [s, old] of env) {
      let r = fresh.get(s) ?? TOP;
      if (!same(r, old)) {
        const n = (changes.get(s) ?? 0) + 1;
        changes.set(s, n);
        // Still growing: no bound it can be trusted to keep.
        if (n > 8) r = TOP;
        if (!same(r, old)) {
          env.set(s, r);
          changed = true;
        }
      }
    }
    if (!changed) break;
  }
  const out = new Map<Sym, [number, number]>();
  for (const s of targets) {
    const r = env.get(s);
    if (r?.k === "int") out.set(s, [Number(r.lo), Number(r.hi)]);
  }
  return out;
}
