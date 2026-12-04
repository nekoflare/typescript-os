// Scopes, symbols and references: what each identifier in a module means.
//
// Every declaration of a name (a binding identifier) belongs to a symbol,
// and every identifier reference resolves to the symbol it means, or to
// nothing (a global object property, or `arguments`). Codegen asks by
// position: a binding identifier's or a reference's `start`, which is
// unique among them.
//
// Besides, per symbol, what codegen decides by:
//
// - captured: some nested function (or class field initialiser) refers to
//   it, so it lives in a heap box the closure can share;
// - volatile: a `try` or `catch` block of the function it belongs to
//   assigns it (or it's a `var` declared there), so its slot must be read
//   from memory after a throw resumes the code at the `try` (codegen's
//   `tryStmt`);
// - mutated: something assigns it (a top-level function nothing assigns is
//   called directly).
//
// Modules are strict: no `with`, no sloppy-mode function hoisting out of
// blocks. The early errors (redeclarations and the like) are the parser's.
import type { Node } from "./ast.ts";

export type SymKind = "var" | "let" | "const" | "function" | "class" | "param" | "catch" | "import";

export class Sym {
  readonly id: number;
  readonly name: string;
  readonly kind: SymKind;
  readonly scope: Scope;
  /** The function it's declared in (0: top-level code), as codegen compiles them. */
  home = -1;
  /** Its references, in source order. */
  readonly refs: Ref[] = [];
  /** Its declarations' binding identifiers (a `var` may have several). */
  readonly decls: Node[] = [];
  captured = false;
  volatile = false;
  mutated = false;
  constructor(id: number, name: string, kind: SymKind, scope: Scope) {
    this.id = id;
    this.name = name;
    this.kind = kind;
    this.scope = scope;
  }
}

export interface Ref {
  node: Node;
  sym: Sym | null;
  read: boolean;
  write: boolean;
}

export class Scope {
  readonly parent: Scope | null;
  /** Functions' (and the module's) scopes hold their `var`s. */
  readonly varScope: boolean;
  readonly names = new Map<string, Sym>();
  constructor(parent: Scope | null, varScope: boolean) {
    this.parent = parent;
    this.varScope = varScope;
  }
  lookup(name: string): Sym | null {
    for (let s: Scope | null = this; s; s = s.parent) {
      const sym = s.names.get(name);
      if (sym) return sym;
    }
    return null;
  }
}

export class Symbols {
  readonly root: Scope;
  /** By a binding identifier's start. */
  private readonly declared = new Map<number, Sym>();
  /** By a reference's start. */
  private readonly references = new Map<number, Ref>();
  readonly all: Sym[] = [];

  constructor(program: Node) {
    this.root = new Scope(null, true);
    new Resolver(this).program(program);
    for (const sym of this.all) {
      for (const r of sym.refs) {
        if (r.write) sym.mutated = true;
      }
    }
  }

  /** @internal */ addSym(sym: Sym): void {
    this.all.push(sym);
  }
  /** @internal */ addDecl(id: Node, sym: Sym): void {
    this.declared.set(id.start, sym);
    sym.decls.push(id);
  }
  /** @internal */ addRef(r: Ref): void {
    this.references.set(r.node.start, r);
    r.sym?.refs.push(r);
  }

  /** The symbol a declaration (its binding identifier's start) declares. */
  symbol(declStart: number): Sym | null {
    return this.declared.get(declStart) ?? null;
  }

  /** What the reference at `start` refers to: null if nothing declares it,
   * undefined if there is no reference there. */
  reference(start: number): Sym | null | undefined {
    const r = this.references.get(start);
    return r === undefined ? undefined : r.sym;
  }

  ref(start: number): Ref | undefined {
    return this.references.get(start);
  }

  /** Whether `sym` is declared in the module's own scope. */
  isTopLevel(sym: Sym): boolean {
    return sym.scope === this.root;
  }
}

/** The names a binding pattern declares, with their identifiers. */
export function patternIds(p: Node | null, out: Node[] = []): Node[] {
  if (!p) return out;
  switch (p.type) {
    case "Identifier":
      out.push(p);
      break;
    case "AssignmentPattern":
      patternIds(p.left, out);
      break;
    case "RestElement":
      patternIds(p.argument, out);
      break;
    case "ObjectPattern":
      for (const prop of p.properties) patternIds(prop.type === "RestElement" ? prop.argument : prop.value, out);
      break;
    case "ArrayPattern":
      for (const e of p.elements) if (e) patternIds(e, out);
      break;
    case "TSParameterProperty":
      patternIds(p.parameter, out);
      break;
  }
  return out;
}

const SKIP = new Set(["type", "start", "end", "parent", "range", "loc"]);
const TS_ONLY = new Set([
  "typeAnnotation",
  "returnType",
  "typeParameters",
  "typeArguments",
  "superTypeArguments",
  "implements",
  "decorators",
]);

class Resolver {
  private readonly out: Symbols;
  private scope: Scope;
  private nextSym = 0;
  /** The function being walked (0: top-level code), as codegen compiles them. */
  private fn = 0;
  private nextFn = 1;
  /** `try`/`catch` nesting, per enclosing function. */
  private tries: number[] = [0];

  constructor(out: Symbols) {
    this.out = out;
    this.scope = out.root;
  }

  private inTry(): boolean {
    return this.tries[this.tries.length - 1] > 0;
  }

  private declareSym(id: Node, kind: SymKind, scope: Scope, home = this.fn): Sym {
    let sym = scope.names.get(id.name);
    // A `var` twice, or a `var` of a parameter's name: one binding. (The
    // other clashes are early errors.)
    if (!sym) {
      sym = new Sym(this.nextSym++, id.name, kind, scope);
      sym.home = home;
      scope.names.set(id.name, sym);
      this.out.addSym(sym);
    }
    this.out.addDecl(id, sym);
    return sym;
  }

  /** A binding identifier being initialised where it's declared. */
  private binding(id: Node, isVar = false): void {
    const sym = this.out.symbol(id.start);
    // `var`s belong to the function, so they outlive the try block.
    if (sym && isVar && this.inTry()) sym.volatile = true;
  }

  private reference(id: Node, read: boolean, write: boolean): void {
    const sym = this.scope.lookup(id.name);
    this.out.addRef({ node: id, sym, read, write });
    if (sym) {
      if (sym.home !== this.fn) sym.captured = true;
      if (write && this.inTry()) sym.volatile = true;
    }
  }

  // ------------------------------------------------------------ hoisting

  /** Declares the `var`s of `stmts` (not inside nested functions) in `scope`. */
  private hoistVars(stmts: Node[], scope: Scope): void {
    const walk = (s: Node | null): void => {
      if (!s) return;
      switch (s.type) {
        case "VariableDeclaration":
          if (s.kind === "var") for (const d of s.declarations) for (const id of patternIds(d.id)) this.declareSym(id, "var", scope);
          break;
        case "ExportNamedDeclaration":
          walk(s.declaration);
          break;
        case "BlockStatement":
        case "StaticBlock":
          s.body.forEach(walk);
          break;
        case "IfStatement":
          walk(s.consequent);
          walk(s.alternate);
          break;
        case "WhileStatement":
        case "DoWhileStatement":
        case "LabeledStatement":
          walk(s.body);
          break;
        case "ForStatement":
          walk(s.init);
          walk(s.body);
          break;
        case "ForInStatement":
        case "ForOfStatement":
          walk(s.left);
          walk(s.body);
          break;
        case "SwitchStatement":
          for (const c of s.cases) c.consequent.forEach(walk);
          break;
        case "TryStatement":
          walk(s.block);
          if (s.handler) walk(s.handler.body);
          walk(s.finalizer);
          break;
      }
    };
    stmts.forEach(walk);
  }

  /** Declares the lexical declarations directly in `stmts` in `scope`. */
  private hoistLexical(stmts: Node[], scope: Scope): void {
    for (let s of stmts) {
      if (s.type === "ExportNamedDeclaration") {
        if (!s.declaration) continue;
        s = s.declaration;
      } else if (s.type === "ExportDefaultDeclaration") {
        s = s.declaration;
      }
      switch (s.type) {
        case "VariableDeclaration":
          if (s.kind !== "var") {
            const kind = s.kind === "const" ? "const" : "let";
            for (const d of s.declarations) for (const id of patternIds(d.id)) this.declareSym(id, kind, scope);
          }
          break;
        case "FunctionDeclaration":
          if (s.id) this.declareSym(s.id, "function", scope);
          break;
        case "ClassDeclaration":
          if (s.id) this.declareSym(s.id, "class", scope);
          break;
        case "ImportDeclaration":
          for (const spec of s.specifiers) this.declareSym(spec.local, "import", scope);
          break;
      }
    }
  }

  private withScope(varScope: boolean, f: () => void): Scope {
    const outer = this.scope;
    this.scope = new Scope(outer, varScope);
    try {
      f();
      return this.scope;
    } finally {
      this.scope = outer;
    }
  }

  /** Walks `f` as a function of its own. */
  private asFunction(f: () => void): void {
    const outer = this.fn;
    this.fn = this.nextFn++;
    this.tries.push(0);
    try {
      f();
    } finally {
      this.tries.pop();
      this.fn = outer;
    }
  }

  // ------------------------------------------------------------ walking

  program(p: Node): void {
    this.hoistVars(p.body, this.scope);
    this.hoistLexical(p.body, this.scope);
    for (const s of p.body) this.node(s);
  }

  private statements(stmts: Node[]): void {
    this.hoistLexical(stmts, this.scope);
    for (const s of stmts) this.node(s);
  }

  private func(f: Node): void {
    // A declaration's name belongs to the enclosing code (declared when its
    // scope was entered); an expression's to the function itself.
    if (f.id && f.type === "FunctionDeclaration") this.binding(f.id);
    this.asFunction(() =>
      this.withScope(true, () => {
        if (f.id && f.type !== "FunctionDeclaration") this.declareSym(f.id, "function", this.scope);
        // Parameters, then the body's `var`s and lexical declarations, in
        // one scope (the parser rejects the clashes).
        for (const p of f.params) for (const id of patternIds(p)) this.declareSym(id, "param", this.scope);
        const body = f.body;
        if (body && body.type === "BlockStatement") this.hoistVars(body.body, this.scope);
        for (const p of f.params) this.pattern(p, "binding");
        if (body) {
          if (body.type === "BlockStatement") this.statements(body.body);
          else this.node(body);
        }
      }),
    );
  }

  private klass(c: Node): void {
    if (c.id && c.type === "ClassDeclaration") this.binding(c.id);
    for (const d of c.decorators ?? []) this.node(d);
    // The heritage is evaluated in the class's scope (its name in its TDZ).
    this.withScope(false, () => {
      if (c.id && c.type !== "ClassDeclaration") this.declareSym(c.id, "class", this.scope);
      if (c.superClass) this.node(c.superClass);
      for (const el of c.body.body) {
        if (el.computed) this.node(el.key);
        switch (el.type) {
          case "MethodDefinition":
          case "TSAbstractMethodDefinition":
            this.func(el.value);
            break;
          case "PropertyDefinition":
          case "AccessorProperty":
            // The value is the class's field initialiser function's.
            if (el.value) this.asFunction(() => this.node(el.value));
            break;
          case "StaticBlock":
            this.asFunction(() =>
              this.withScope(true, () => {
                this.hoistVars(el.body, this.scope);
                this.statements(el.body);
              }),
            );
            break;
        }
      }
    });
  }

  /**
   * A pattern: "binding" where it declares (the names are declared
   * already), "write" where it's an assignment's target.
   */
  private pattern(p: Node | null, mode: "binding" | "write", isVar = false): void {
    if (!p) return;
    switch (p.type) {
      case "Identifier":
        if (mode === "binding") this.binding(p, isVar);
        else this.reference(p, false, true);
        return;
      case "AssignmentPattern":
        this.pattern(p.left, mode, isVar);
        this.node(p.right);
        return;
      case "RestElement":
        this.pattern(p.argument, mode, isVar);
        return;
      case "ObjectPattern":
        for (const prop of p.properties) {
          if (prop.type === "RestElement") this.pattern(prop.argument, mode, isVar);
          else {
            if (prop.computed) this.node(prop.key);
            this.pattern(prop.value, mode, isVar);
          }
        }
        return;
      case "ArrayPattern":
        for (const e of p.elements) this.pattern(e, mode, isVar);
        return;
      case "TSParameterProperty":
        this.pattern(p.parameter, mode, isVar);
        return;
      case "MemberExpression":
        // An assignment target: its object and key are evaluated.
        this.node(p);
        return;
      default:
        // `(a) = 1` and TS's wrappers: what's inside is the target.
        if (p.expression) this.pattern(p.expression, mode, isVar);
        else this.node(p);
    }
  }

  private node(n: Node | null): void {
    if (!n || typeof n !== "object") return;
    switch (n.type) {
      case "Identifier":
        this.reference(n, true, false);
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
      case "ArrowFunctionExpression":
        this.func(n);
        return;
      case "ClassDeclaration":
      case "ClassExpression":
        this.klass(n);
        return;
      case "VariableDeclaration": {
        const isVar = n.kind === "var";
        for (const d of n.declarations) {
          this.pattern(d.id, "binding", isVar);
          this.node(d.init);
        }
        return;
      }
      case "BlockStatement":
        this.withScope(false, () => this.statements(n.body));
        return;
      case "StaticBlock":
        return;
      case "ForStatement":
        this.withScope(false, () => {
          if (n.init?.type === "VariableDeclaration") this.hoistLexical([n.init], this.scope);
          this.node(n.init);
          this.node(n.test);
          this.node(n.update);
          this.node(n.body);
        });
        return;
      case "ForInStatement":
      case "ForOfStatement":
        this.withScope(false, () => {
          if (n.left.type === "VariableDeclaration") {
            this.hoistLexical([n.left], this.scope);
            this.node(n.left);
          } else {
            this.pattern(n.left, "write");
          }
          this.node(n.right);
          this.node(n.body);
        });
        return;
      case "SwitchStatement":
        this.node(n.discriminant);
        this.withScope(false, () => {
          this.hoistLexical(
            n.cases.flatMap((c: Node) => c.consequent),
            this.scope,
          );
          for (const c of n.cases) {
            this.node(c.test);
            for (const s of c.consequent) this.node(s);
          }
        });
        return;
      case "TryStatement":
        this.tries[this.tries.length - 1]++;
        this.node(n.block);
        if (n.handler) {
          this.withScope(false, () => {
            if (n.handler.param) {
              for (const id of patternIds(n.handler.param)) this.declareSym(id, "catch", this.scope);
              this.pattern(n.handler.param, "binding");
            }
            this.node(n.handler.body);
          });
        }
        this.tries[this.tries.length - 1]--;
        this.node(n.finalizer);
        return;
      case "AssignmentExpression":
        if (n.left.type === "Identifier") this.reference(n.left, n.operator !== "=", true);
        else this.pattern(n.left, "write");
        this.node(n.right);
        return;
      case "UpdateExpression":
        if (n.argument.type === "Identifier") this.reference(n.argument, true, true);
        else this.node(n.argument);
        return;
      case "MemberExpression":
        this.node(n.object);
        if (n.computed) this.node(n.property);
        return;
      case "Property":
        if (n.computed) this.node(n.key);
        this.node(n.value);
        return;
      case "PropertyDefinition":
      case "MethodDefinition":
        return; // classes walk their own elements
      case "LabeledStatement":
        this.node(n.body);
        return;
      case "BreakStatement":
      case "ContinueStatement":
      case "PrivateIdentifier":
      case "MetaProperty":
      case "Super":
      case "ThisExpression":
      case "Literal":
      case "TemplateElement":
        return;
      case "ImportDeclaration":
        for (const spec of n.specifiers) this.binding(spec.local);
        return;
      case "ExportNamedDeclaration":
        if (n.declaration) this.node(n.declaration);
        else if (!n.source) for (const s of n.specifiers) if (s.local.type === "Identifier") this.reference(s.local, true, false);
        return;
      case "ExportDefaultDeclaration":
        this.node(n.declaration);
        return;
      case "ExportAllDeclaration":
        return;
      case "CatchClause":
        return; // in TryStatement
    }
    for (const key in n) {
      if (SKIP.has(key) || TS_ONLY.has(key)) continue;
      const v = n[key];
      if (Array.isArray(v)) {
        for (const c of v) if (c && typeof c === "object" && typeof c.type === "string") this.node(c);
      } else if (v && typeof v === "object" && typeof v.type === "string") {
        this.node(v);
      }
    }
  }
}
