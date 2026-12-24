// Lowers the AST to C (cbuild.ts).
//
// Every JS value is a `jsval` (NaN-boxed, see kernel/runtime/src/value.h).
// Operators are calls of compiled.h's fast paths, which compute on numbers
// in place and call the runtime for anything else.
//
// Functions. Every JS function compiles to
//   `jsval code(jsval callee, jsval self, uint64_t argc, const jsval *argv)`
// (natives in the runtime use the same convention) plus a static descriptor
// (`jsos_fn_desc`: code, name, source text, length, flags). A function value
// is a runtime object pointing at its descriptor and at its environment.
//
// Closures. A variable that a nested function mentions lives in a heap
// "box", a one-slot cell; the binding's slot holds the box. A closure's
// environment is a cell holding the boxes of the variables it captures,
// which it copies into its own slots on entry. Top-level bindings are
// globals that every function reads directly, so they are never boxed.
//
// The code generator is this file (functions, bindings, exceptions, async
// functions and generators, modules), stmt.ts (statements, patterns),
// expr.ts (expressions, classes), typed.ts (numbers unboxed, typed arrays),
// inline.ts (calls inlined), purity.ts (loops over pristine Math) and asm.ts
// (inline assembly): each adds its methods to Compiler.
import * as fs from "node:fs";
import * as path from "node:path";
import { type Node, strip, units, walk } from "./ast.ts";
import type { Arch } from "./arch.ts";
import { FN_PARAMS, FunctionBuilder, ModuleBuilder, P_ARGC, P_ARGV, P_CALLEE, P_SELF, mangle, type CType } from "./cbuild.ts";
import type { Loc, Locator } from "./debug.ts";
import type { MethodCandidate } from "./inline.ts";
import { type Interface, ofProgram, ofSource } from "./interface.ts";
import { type Links, lateRecord, linksOf } from "./late.ts";
import { type Sym, Symbols, patternIds } from "./scope.ts";
import { DRIVER_MODULE, Sdk, refusal } from "./sdk.ts";
import { HOLE, UNDEFINED, bits } from "./value.ts";

export class CompileError extends Error {
  readonly at: number;
  constructor(at: number, message: string) {
    super(message);
    this.at = at;
  }
}

export function err(at: Node | number, message: string): never {
  throw new CompileError(typeof at === "number" ? at : at.start, message);
}

/** Module specifier for compiler-provided hardware/host intrinsics. */
export const INTRINSICS_MODULE = "jsos:intrinsics";
/** (name, arity). Each is `jsval jsos_intrinsic_<name>(jsval x arity)`. */
export const INTRINSICS: ReadonlyMap<string, number> = new Map([
  ["print", 1],
  ["kernelLogged", 0],
  ["kernelLog", 2],
  ["gc", 0],
  ["fbWidth", 0],
  ["fbHeight", 0],
  // kernel/platform/font.c
  ["fontFile", 1],
  ["fbPresent", 0],
  ["fbAttach", 4],
  ["fbSetMode", 5],
  ["fbAddress", 0],
  ["fbEdid", 0],
  ["fbPalette", 1],
  ["fbScreenWidth", 0],
  ["fbMessage", 2],
  ["fbScreenHeight", 0],
  ["fbScale", 1],
  ["fbCursor", 2],
  ["fbCursorImage", 5],
  ["fbBackBuffer", 0],
  ["fbDirty", 0],
  ["fbFlushed", 0],
  ["fbHardwareCursor", 1],
  ["fbPanicKick", 6],
  ["fbPanicScreen", 1],
  ["fbIconFile", 1],
  // kernel/platform/wad.c
  ["doomWad", 0],
  // kernel/platform/images.c
  ["imageFile", 1],
  ["soundFile", 1],
  // kernel/platform/machine.c
  ["timeNow", 0],
  ["wallClock", 0],
  ["bootOption", 1],
  ["machineInfo", 0],
  ["gcStats", 0],
  // kernel/platform/hw.c: raw hardware for the TypeScript drivers
  ["mapPhys", 3],
  ["physRead", 2],
  ["physWrite", 3],
  ["physWrite64", 3],
  ["deviceMemory", 2],
  ["physCompareExchange", 3],
  ["acpiRsdp", 0],
  ["fdtAddress", 0],
  ["dmaAlloc", 3],
  // kernel/platform/exec.c
  ["rawMemory", 1],
  ["rawMemoryAt", 3],
  ["userBegin", 0],
  ["userRoot", 2],
  ["userForget", 2],
  ["userFlush", 1],
  ["userFlushAll", 0],
  ["userCode", 2],
  ["userRun", 5],
  ["irqController", 1],
  ["irqLevel", 3],
  // kernel/platform/x86_64/library.c
  ["libraryArea", 0],
  ["libraryImport", 1],
  ["libraryString", 1],
  ["libraryMap", 4],
  ["libraryRegister", 2],
  // kernel/platform/x86_64/sdk.c
  ["sdkSymbol", 1],
  ["sdkRegister", 3],
  ["sdkRun", 2],
  // kernel/platform/aarch64/gic.c
  ["gicInfo", 0],
  ["gicLine", 2],
  ["gicEnable", 2],
  ["gicPend", 1],
  // kernel/platform/loongarch64/eiointc.c
  ["eiointcInfo", 0],
  ["eiointcLine", 2],
  ["eiointcEnable", 2],
  ["irqEnable", 1],
  ["irqTake", 0],
  ["irqOwner", 2],
  ["irqDone", 1],
  ["irqWait", 1],
  ["agentSpawn", 3],
  ["agentAlive", 1],
  ["agentKill", 1],
  ["agentId", 0],
  ["agentParent", 0],
  ["agentLoop", 1],
  ["agentPost", 3],
  ["agentReceive", 0],
  ["agentMail", 0],
  ["agentWait", 1],
  ["agentsQuiet", 0],
  ["agentsBusy", 0],
  ["clockVirtual", 0],
  ["clockNow", 0],
  ["clockSet", 1],
  ["agentNextTimer", 1],
  ["agentsNextTimer", 0],
  ["sharedHandle", 1],
  ["sharedAdopt", 1],
  ["profileStart", 1],
  ["profileDump", 0],
  // kernel/runtime/src/promise.c: the job queue, for event loops
  ["runMicrotasks", 0],
  ["takeUnhandledRejections", 0],
  // kernel/runtime/src/global.c: what import() of no known module asks
  ["setImportHook", 1],
]);

/** `JSOS_FN_CONSTRUCTOR`: `new` makes an object and calls the function with it. */
export const FN_CONSTRUCTOR = 1;
/** `JSOS_FN_CLASS`: a class constructor, which can't be called without `new`. */
export const FN_CLASS = 2;
/** `JSOS_FN_DERIVED`: a class constructor with `extends`, which gets newTarget as `this` and makes no object (super() does). */
export const FN_DERIVED = 4;
/** `JSOS_FN_ASYNC`: an async function, whose prototype is %AsyncFunction.prototype%. */
export const FN_ASYNC = 8;
/** `JSOS_FN_GENERATOR`: a generator function (its prototype, and a `prototype` of its own). */
export const FN_GENERATOR = 16;
/** How a generator is resumed (kernel/runtime/src/generator.c). */
export const RESUME_THROW = 1;
export const RESUME_RETURN = 2;
/** What a step of yield* came to (jsos_yield_star_step). */
export const STAR_DONE = 1;
export const STAR_RETURN = 2;

/** Built-in globals, read from `jsos_global_<name>` (kernel/runtime/src/global.c) when the name isn't bound. */
export const BUILTIN_GLOBALS = new Set([
  "Object", "Function", "Array", "String", "Number", "Boolean", "Map",
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "EvalError", "URIError",
  "AggregateError", "Promise", "Symbol", "Set", "Math", "RegExp", "WeakMap", "WeakSet", "ArrayBuffer", "Int8Array", "Uint8Array",
  "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array", "Float32Array", "Float64Array", "DataView",
  "SharedArrayBuffer", "BigInt", "Date",
]);

/** `JSOS_ATTR_DEFAULT`: writable, enumerable, configurable. */
export const ATTR_DEFAULT = 7;
/** Class methods: writable and configurable, not enumerable. */
export const ATTR_METHOD = 5;
/** Accessors in object literals (enumerable, configurable) and classes (configurable). */
export const ATTR_ACCESSOR = 6;
export const ATTR_CLASS_ACCESSOR = 4;

// ---------------------------------------------------------------- functions in the AST

/** Hidden bindings in a class's scope: its prototype and the class itself (home objects for `super.x`). */
export const HOME_PROTO = "%proto";
export const HOME_CLASS = "%class";
/** Hidden bindings in a derived constructor: newTarget and the constructor itself (whose [[Prototype]] super() constructs). */
export const NEW_TARGET = "new.target";
export const ACTIVE_FN = "%fn";
/** A hidden binding in the scope of a class with private methods or accessors: its brand (a private name), which its instances get. */
export const BRAND = "%brand";

/**
 * The hidden bindings a class declares for its private name `#x` (each
 * where its kind of member has it): the private name of a field, a method
 * itself, an accessor's getter and setter, and what a method or accessor
 * is checked against (`BRAND`'s value, or the class for a static one).
 */
export function privateBindings(name: string): [string, string, string, string] {
  return [name, `get ${name}`, `set ${name}`, `${name} brand`];
}

/** What a class's private name `#x` is, at compile time (`Compiler.privates`). */
export interface Private {
  kind: "field" | "method" | "accessor";
  get: boolean;
  set: boolean;
  isStatic: boolean;
  /** The class's name as V8's messages have it ("anonymous"). */
  className: string;
}

export type FnBody = { k: "block"; body: Node } | { k: "expr"; e: Node } | { k: "fields"; fields: Node[] };

/** A function, arrow, method, accessor, class constructor or class field initialiser to compile. */
export interface FnSrc {
  /** Where it is (its start). */
  node: Node;
  start: number;
  end: number;
  /** The text `toString` returns (the whole class, for constructors). */
  source: [number, number];
  /** Its parameters (patterns, RestElement last), or null (field initialisers). */
  params: Node[] | null;
  body: FnBody | null;
  arrow: boolean;
  isAsync: boolean;
  generator: boolean;
  /** A named function expression's own name, bound inside it. */
  selfName: Node | null;
  /** Whether `new` may call it (ordinary functions and classes, not methods or arrows). */
  constructor: boolean;
  /** A class constructor: only `new` may call it. */
  isClass: boolean;
  /** A class constructor with `extends`. */
  derived: boolean;
  /** The hidden binding holding the home object `super.x` looks up from. Arrows use their parent's. */
  home: string | null;
  /** A class's instance initialiser that adds the class's brand to `this` before its fields. */
  brand: boolean;
}

export function fnSrcFunction(f: Node, method: boolean): FnSrc {
  const expression = f.type === "FunctionExpression";
  return {
    node: f,
    start: f.start,
    end: f.end,
    source: [f.start, f.end],
    params: f.params,
    body: f.body ? { k: "block", body: f.body } : null,
    arrow: false,
    isAsync: f.async,
    generator: f.generator,
    selfName: expression && !method ? f.id : null,
    constructor: !method && !f.async && !f.generator,
    isClass: false,
    derived: false,
    home: null,
    brand: false,
  };
}

/** A class's constructor (an empty one if it has none). */
export function fnSrcClassConstructor(c: Node, ctor: Node | null): FnSrc {
  return {
    node: ctor ?? c,
    start: ctor ? ctor.start : c.start,
    end: ctor ? ctor.end : c.end,
    source: [c.start, c.end],
    params: ctor ? ctor.params : null,
    body: ctor?.body ? { k: "block", body: ctor.body } : null,
    arrow: false,
    isAsync: false,
    generator: false,
    selfName: null,
    constructor: true,
    isClass: true,
    derived: c.superClass !== null && c.superClass !== undefined,
    home: HOME_PROTO,
    brand: false,
  };
}

/** A method-like function that defines these fields on `this`. */
export function fnSrcFields(c: Node, fields: Node[], home: string): FnSrc {
  return {
    node: c,
    start: c.start,
    end: c.end,
    source: [c.start, c.end],
    params: null,
    body: { k: "fields", fields },
    arrow: false,
    isAsync: false,
    generator: false,
    selfName: null,
    constructor: false,
    isClass: false,
    derived: false,
    home,
    brand: false,
  };
}

export function fnSrcArrow(a: Node): FnSrc {
  return {
    node: a,
    start: a.start,
    end: a.end,
    source: [a.start, a.end],
    params: a.params,
    body: a.expression ? { k: "expr", e: a.body } : { k: "block", body: a.body },
    arrow: true,
    isAsync: a.async,
    generator: false,
    selfName: null,
    constructor: false,
    isClass: false,
    derived: false,
    home: null,
    brand: false,
  };
}

/** Visits what a function's own code is: its parameters and body. */
export function fnSrcVisit(src: FnSrc, visit: (n: Node) => boolean | void): void {
  for (const p of src.params ?? []) walk(p, visit);
  const b = src.body;
  if (!b) return;
  if (b.k === "block") walk(b.body, visit);
  else if (b.k === "expr") walk(b.e, visit);
  else for (const f of b.fields) if (f.value) walk(f.value, visit);
}

/** The parameters before the rest one. */
export function paramItems(src: FnSrc): Node[] {
  return (src.params ?? []).filter((p: Node) => p.type !== "RestElement");
}

export function restParam(src: FnSrc): Node | null {
  return (src.params ?? []).find((p: Node) => p.type === "RestElement") ?? null;
}

/** The `length` property: parameters before the first default or rest. */
export function fnLength(src: FnSrc): number {
  let n = 0;
  for (const p of src.params ?? []) {
    if (p.type === "AssignmentPattern" || p.type === "RestElement") break;
    n++;
  }
  return n;
}

/**
 * The names a function mentions that may refer to bindings outside it:
 * every identifier anywhere inside (nested functions included), plus
 * `this` and `arguments` when the function is an arrow and they aren't
 * inside a nested non-arrow function (which has its own).
 */
export function freeNames(src: FnSrc): Set<string> {
  const names = new Set<string>();
  const visit = (depth: number) => (n: Node): boolean | void => {
    switch (n.type) {
      case "Identifier":
        if (n.name !== "arguments" || (src.arrow && depth === 0)) names.add(n.name);
        return;
      case "ThisExpression":
        if (src.arrow && depth === 0) names.add("this");
        return;
      case "Super":
        // `super` reads the home object from the class's scope, and in an
        // arrow also `this` and (for super()) the constructor's hidden bindings.
        if (depth === 0) {
          names.add(HOME_PROTO);
          names.add(HOME_CLASS);
          if (src.arrow) for (const x of ["this", NEW_TARGET, ACTIVE_FN]) names.add(x);
        }
        return;
      case "FunctionDeclaration":
      case "FunctionExpression":
        for (const c of n.params) walk(c, visit(depth + 1));
        if (n.id) walk(n.id, visit(depth + 1));
        if (n.body) walk(n.body, visit(depth + 1));
        return false;
      case "PrivateIdentifier":
        // A private name's bindings (whichever its class has).
        for (const b of privateBindings(`#${n.name}`)) names.add(b);
        return;
    }
  };
  fnSrcVisit(src, visit(0));
  if (src.body?.k === "fields") {
    // Private fields are defined with their names' bindings.
    for (const f of src.body.fields) {
      if (f.key.type === "PrivateIdentifier") for (const b of privateBindings(`#${f.key.name}`)) names.add(b);
    }
  }
  if (src.brand) names.add(BRAND);
  return names;
}

/**
 * Names that functions nested directly in some code mention (`freeNames`
 * of each): the code's bindings with these names must be boxed.
 */
export function nestedNames(visitCode: (visit: (n: Node) => boolean | void) => void): Set<string> {
  const out = new Set<string>();
  const visit = (n: Node): boolean | void => {
    switch (n.type) {
      case "FunctionDeclaration":
      case "FunctionExpression":
        for (const x of freeNames(fnSrcFunction(n, false))) out.add(x);
        return false;
      case "ArrowFunctionExpression":
        for (const x of freeNames(fnSrcArrow(n))) out.add(x);
        return false;
      case "PropertyDefinition":
        for (const x of freeNames(fnSrcFields(n, [n], HOME_PROTO))) out.add(x);
        // A computed key is evaluated by the code the class is in.
        if (n.computed) walk(n.key, visit);
        return false;
    }
  };
  visitCode(visit);
  return out;
}

export function nestedNamesFn(src: FnSrc): Set<string> {
  return nestedNames((v) => fnSrcVisit(src, v));
}

/**
 * Whether a function's own code (parameters and body, including arrow
 * functions but not nested `function`s, which have their own) mentions `arguments`.
 */
export function usesArguments(src: FnSrc): boolean {
  let found = false;
  fnSrcVisit(src, (n) => {
    if (n.type === "Identifier" && n.name === "arguments") found = true;
    if (n.type === "FunctionDeclaration" || n.type === "FunctionExpression") return false;
  });
  return found;
}

/** Whether `e` is an anonymous function or arrow, which takes its name from where it is defined (`const f = () => {}`). */
export function isAnonymousFunction(e: Node): boolean {
  e = strip(e);
  switch (e.type) {
    case "FunctionExpression":
    case "ClassExpression":
      return !e.id;
    case "ArrowFunctionExpression":
      return true;
  }
  return false;
}

// ---------------------------------------------------------------- bindings

/** An assignment target, with its object and key already evaluated. */
export type Place =
  | { k: "var"; name: string; at: number }
  /** `computed`: `o[k]` rather than `o.name`. */
  | { k: "member"; obj: string; key: string; computed: boolean }
  /** `o.#x`. */
  | { k: "private"; obj: string; name: string };

/** How a call to a binding can skip the generic path. */
export type Direct =
  /** A top-level function that is never reassigned: call its code. */
  | { k: "function"; code: string }
  /** An imported intrinsic: call it with plain arguments. */
  | { k: "intrinsic"; name: string; arity: number }
  /** `asm` from jsos:intrinsics: only ever called (asm.ts). */
  | { k: "asm" };

/** Whether a binding is known to be initialised at the code being compiled (the TDZ of `let`/`const`/parameters). */
export type Init = "yes" | "no" | "unknown";

export interface Binding {
  /** The slot or global holding the value, or the box if `boxed`. */
  ptr: string;
  constant: boolean;
  init: Init;
  boxed: boolean;
  direct: Direct | null;
  /**
   * Its slot is read and written as volatile: it is assigned in a `try`
   * block, after which a throw may resume the code at the `try` (a second
   * return from jsos_setjmp), where the value must come from memory and
   * not from a register saved before.
   */
  volatile: boolean;
  /** Always a number (numeric.ts): its slot is a `double`. */
  numeric: boolean;
  /** Always the same typed array: its data, length and kind (typed.ts). */
  view: View | null;
  /** The counter of a counted loop while it runs (typed.ts): an `int32_t` slot that holds its value instead of `ptr`. */
  intSlot: string | null;
  /** Its symbol, unless codegen made it up (`this`, ...). */
  sym: Sym | null;
  /** A numeric `const` initialised with an integer of these bounds (typed.ts): its slot holds an int64_t instead of a double. */
  intRange: [number, number] | null;
  /** An inlined call's parameter that holds a known function (`direct`), never assigned: that function's symbol, for inlining calls of it (inline.ts). */
  callee: Sym | null;
}

/** A typed array's data, length and kind, read once (typed.ts). */
export interface View {
  /** Slots (or values) holding the data pointer and the length. */
  data: string;
  len: string;
  /** Known kind, or the slot holding it. */
  kind: number | string;
  /**
   * A module's typed array (`Compiler.moduleViews`): its global and name.
   * What isn't an element goes the generic way, through the binding as it
   * is then (in its TDZ, or undefined, the view is empty).
   */
  module: { global: string; name: string } | null;
}

export function binding(ptr: string, fields: Partial<Binding> = {}): Binding {
  return {
    ptr,
    constant: false,
    init: "yes",
    boxed: false,
    direct: null,
    volatile: false,
    numeric: false,
    view: null,
    intSlot: null,
    sym: null,
    intRange: null,
    callee: null,
    ...fields,
  };
}

/** Whether it has a view that can be used here: it's initialised, or it's a module's typed array, whose view falls back to the binding. */
export function hasView(b: Binding): boolean {
  return b.view !== null && (b.init === "yes" || b.view.module !== null);
}

/** A `break`/`continue` target: a loop, a `switch`, or a labeled statement. */
export interface Loop {
  breakLabel: string;
  /** null for `switch` and labeled non-loop statements. */
  continueLabel: string | null;
  /** Labels attached to this statement (`a: b: while (...)`). */
  labels: string[];
  /** Whether an unlabeled `break` may target it (loops and `switch`, not labeled blocks). */
  unlabeled: boolean;
  /** `FnCtx.cleanups.length` outside it: breaking out leaves the ones above. */
  cleanups: number;
  /** The same at the point `continue` jumps to (more for for-of, whose iterator stays open). */
  continueCleanups: number;
}

/** Something to do when control leaves a region of code by `break`, `continue` or `return`. */
export type Cleanup =
  /** A `try` block (or a catch block with a finally): unregister its handler. Then the label a throw lands on, which an await's resume re-arms it with. */
  | { k: "handler"; h: string; landing: string }
  /** Run the finally block `FnCtx.finallys[i]` on the way out. */
  | { k: "finally"; i: number }
  /** Close this for-of iterator (IteratorClose): the iterator (or array) and its position slot. */
  | { k: "close"; it: string; pos: string }
  /** A for-of loop's record (jsos_closer, in place of a handler): pop it. */
  | { k: "closer"; c: string }
  /** Close this for-await iterator (AsyncIteratorClose: awaits return()). */
  | { k: "asyncClose"; it: string };

/**
 * A finally block. Code reaching it records why in `kind` (one of the
 * `FIN_*` values or `FIN_JUMP + i` for `targets[i]`) and, for a return or
 * throw, the value in `value`; after the block, code dispatches on `kind`.
 */
export interface Finally {
  entry: string;
  kind: string;
  value: string;
  /** The break/continue targets jumps through this block go on to: (label, `Loop.cleanups`). */
  targets: [string, number][];
  hasReturn: boolean;
}

export const FIN_NORMAL = 0;
export const FIN_THROW = 1;
export const FIN_RETURN = 2;
export const FIN_JUMP = 3;

/** Where an abrupt completion goes. */
export type Exit = { k: "label"; label: string } | { k: "return"; v: string };

export type CoroKind = "async" | "generator" | "asyncGenerator";

/** An async function's or generator's coroutine (see "async functions"). */
export interface Coro {
  kind: CoroKind;
  /** The coroutine handle: where the runtime (async.c, generator.c) finds the frame's header. */
  hdl: string;
  /** The label that returns from the body. */
  ret: string;
}

/** A `[...]` pattern's iterator (see `patternIterStart`). */
export interface PatternIter {
  it: string;
  next: string;
  /** for...of's position slot (arrays' fast path). */
  pos: string;
  /** Volatile: whether the iterator is done (or threw while stepping). */
  done: string;
  handler: string;
  landing: string;
}

/** The value slot `i` of the cell `v` points to, as an lvalue. */
export function cellSlot(v: string, i: number): string {
  return `JSOSC_SLOT(${v}, ${i})`;
}

export function readBinding(fb: FunctionBuilder, b: Binding): string {
  if (b.intRange) return fb.value("jsval", `jsosc_double_bits((double)${b.ptr})`);
  if (b.intSlot) return fb.value("jsval", `jsosc_double_bits((double)${b.intSlot})`);
  if (b.numeric) return fb.value("jsval", `jsosc_box(${b.ptr})`);
  const v = fb.value("jsval", b.volatile ? `*(volatile jsval *)&${b.ptr}` : b.ptr);
  if (!b.boxed) return v;
  return fb.value("jsval", cellSlot(v, 0));
}

export function writeBinding(fb: FunctionBuilder, b: Binding, v: string): void {
  if (b.intRange) {
    // Always an integer in range (numeric.ts), so this is exact.
    fb.emit(`${b.ptr} = (int64_t)jsosf_to_double(${v});`);
    return;
  }
  if (b.numeric) {
    // Always a number (numeric.ts), so this only unboxes it.
    fb.emit(`${b.ptr} = jsosf_to_double(${v});`);
    return;
  }
  if (b.boxed) {
    const bx = fb.value("jsval", b.volatile ? `*(volatile jsval *)&${b.ptr}` : b.ptr);
    fb.emit(`${cellSlot(bx, 0)} = ${v};`);
    // The box may be old (kernel/runtime/src/gc.h, the write barrier).
    fb.emit(`jsosc_wb(js_as_cell(${bx}), ${v});`);
    return;
  }
  fb.emit(b.volatile ? `*(volatile jsval *)&${b.ptr} = ${v};` : `${b.ptr} = ${v};`);
}

/** Argument `i` of the current function, or undefined if it wasn't passed. */
export function argValue(fb: FunctionBuilder, i: number): string {
  return fb.value("jsval", `${P_ARGC} > ${i} ? ${P_ARGV}[${i}] : JS_UNDEFINED`);
}

/** Per-function compilation state. */
export class FnCtx {
  fb: FunctionBuilder;
  scopes: Map<string, Binding>[];
  loops: Loop[] = [];
  /** Labels seen directly before the loop statement about to be compiled. */
  pendingLabels: string[] = [];
  /** Compiling a loop's copy for a pristine Math (purity.ts): inline Math calls need no guard. */
  mathUnguarded = false;
  /** Index of the scope that holds parameters and `var`s. */
  fnScope: number;
  /** In the module's body only: top-level names that live in globals. */
  moduleGlobals: Map<string, string>;
  /**
   * Names mentioned by nested functions: the bindings codegen makes up
   * (`this`, `arguments`, home objects) with these are boxed. Bindings
   * with symbols are boxed when their symbol is captured.
   */
  boxed: Set<string>;
  symbols: Symbols;
  /** Declarations (their binding identifiers' starts) of bindings that always hold numbers (numeric.ts): their slots are doubles. */
  numeric = new Set<number>();
  /** Declarations of numeric `let`s that always hold integers within these bounds: their slots are int64_ts. */
  intRanges = new Map<number, [number, number]>();
  /** Compiling the generic copy of a versioned loop: loops inside it aren't versioned again (typed.ts). */
  noLoopVersions = false;
  /** The unchecked copies of counted loops being compiled, innermost last (typed.ts). */
  unchecked: unknown[] = [];
  /** The calls being inlined, innermost last (inline.ts). */
  inlining: unknown[] = [];
  /** Source code units of callees inlined into this function so far (inline.ts). */
  inlined = 0;
  /** What leaving the code being compiled must do, innermost last. */
  cleanups: Cleanup[] = [];
  finallys: Finally[] = [];
  /** A derived class constructor: what it returns goes through `jsos_derived_return`. */
  derived = false;
  /** See `FnSrc.home`. */
  home: string | null = null;
  /** In an async function or generator: its coroutine. */
  coro: Coro | null = null;
  /**
   * The optional chains (`a?.b.c`) being compiled, innermost last: the slot
   * for the chain's value and the block after it, where a `?.` on null or
   * undefined goes with undefined in the slot.
   */
  chains: [string, string][] = [];
  /** The module's own top-level code. */
  topLevel = false;

  private constructor(fb: FunctionBuilder, scopes: Map<string, Binding>[], fnScope: number, moduleGlobals: Map<string, string>, boxed: Set<string>, symbols: Symbols) {
    this.fb = fb;
    this.scopes = scopes;
    this.fnScope = fnScope;
    this.moduleGlobals = moduleGlobals;
    this.boxed = boxed;
    this.symbols = symbols;
  }

  /** Top-level code. Declarations in its outermost scope become globals. */
  static main(fb: FunctionBuilder, moduleGlobals: Map<string, string>, boxed: Set<string>, symbols: Symbols): FnCtx {
    const cx = new FnCtx(fb, [new Map()], 0, moduleGlobals, boxed, symbols);
    cx.topLevel = true;
    return cx;
  }

  /**
   * A function body, which sees the module's top-level bindings. Its scopes
   * are [module, captured variables, parameters and vars, ...].
   */
  static func(fb: FunctionBuilder, module: Map<string, Binding>, boxed: Set<string>, symbols: Symbols): FnCtx {
    const own = new Map<string, Binding>();
    for (const [n, b] of module) own.set(n, { ...b, volatile: b.sym !== null && b.sym.volatile });
    return new FnCtx(fb, [own, new Map()], 2, new Map(), boxed, symbols);
  }

  /**
   * Storage for a new binding in the innermost scope: a global at the top
   * level of the module, else a slot (holding a fresh box, if a nested
   * function may capture it). `decl`: its declaration's binding identifier, if any.
   */
  newBinding(name: string, constant: boolean, init: Init, numeric: boolean, decl: Node | null): Binding {
    const sym = decl ? this.symbols.symbol(decl.start) : null;
    const volatile = sym !== null && sym.volatile;
    const g = this.moduleGlobals.get(name);
    if (g !== undefined && this.scopes.length === 1) return binding(g, { constant, init, volatile, sym });
    const boxed = sym ? sym.captured : this.boxed.has(name);
    if (numeric && !boxed && !volatile && init !== "unknown") {
      const range = decl ? this.intRanges.get(decl.start) : undefined;
      if (range) return binding(this.fb.slot(name, "int64_t"), { constant, init, numeric: true, sym, intRange: range });
      return binding(this.fb.slot(name, "double"), { constant, init, numeric: true, sym });
    }
    const ptr = this.fb.slot(name, "jsval", volatile);
    if (boxed) {
      const b = this.fb.value("jsval", "jsos_box_new()");
      this.fb.emit(`${ptr} = ${b};`);
    }
    return binding(ptr, { constant, init, boxed, volatile, sym });
  }

  /**
   * Give a boxed binding a fresh box holding its current value (a new
   * binding per loop iteration, so closures from different iterations
   * don't share it).
   */
  rebox(b: Binding): void {
    if (!b.boxed) return;
    const v = readBinding(this.fb, b);
    const nb = this.fb.value("jsval", "jsos_box_new()");
    this.fb.emit(`${b.ptr} = ${nb};`);
    writeBinding(this.fb, b, v);
  }

  /** The binding `name` means here, by name and scope: for the bindings codegen makes up, and for names it has just declared. */
  lookup(name: string): Binding | null {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const b = this.scopes[i].get(name);
      if (b) return b;
    }
    return null;
  }

  /**
   * The binding the identifier reference `name` at `at` refers to: the one
   * with its symbol, or none if nothing declares it (a global object
   * property) unless codegen made it up (`arguments`).
   */
  resolve(name: string, at: number): Binding | null {
    const r = this.symbols.reference(at);
    if (r === undefined) return this.lookup(name);
    if (r === null) {
      const b = this.lookup(name);
      return b && b.sym === null ? b : null;
    }
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const b = this.scopes[i].get(name);
      if (b && b.sym === r) return b;
    }
    return this.lookup(name);
  }

  declare(at: Node, name: string, constant: boolean, init: Init): Binding {
    // The parser rejects real redeclarations; what is left here is legal
    // but not supported (two function declarations of one name in a body,
    // where the last should win).
    const scope = this.scopes[this.scopes.length - 1];
    if (scope.has(name)) err(at, `declaring \`${name}\` twice in one scope is not supported yet`);
    const id = at.type === "Identifier" ? at : null;
    const b = this.newBinding(name, constant, init, id !== null && this.numeric.has(id.start), id);
    scope.set(name, b);
    return b;
  }

  top(): Map<string, Binding> {
    return this.scopes[this.scopes.length - 1];
  }
}

/** The functions inlining their fast paths throughout (`Compiler.hot`). */
interface Hot {
  /** `NAME|FILE` of each. */
  names: Set<string>;
  /** Base names of the input's files, by `Loc.file`. */
  files: string[];
  locator: Locator;
}

/** Where to read the types the input had before they were taken away (`Compiler.saidType`). */
interface Types {
  /** The input's files, by `Loc.file`, and their lines once they're read. */
  files: string[];
  lines: (string[] | null)[];
  locator: Locator;
}

/** What compiling a module gives besides its C: its interface, and the modules whose interfaces it used (for make). */
export interface Compiled {
  c: string;
  /** The C as files of about `size` bytes of functions each (ModuleBuilder.finishParts). */
  parts(size: number): string[];
  interface: Interface;
  deps: string[];
}

export class Compiler {
  readonly module = new ModuleBuilder();
  readonly source: string;
  readonly program: Node;
  readonly arch: Arch;
  symbols!: Symbols;
  /** Top-level bindings (functions, imports, `let`/`const`/`var`), stored in globals so that every function can see them. */
  moduleBindings = new Map<string, Binding>();
  /** Names of top-level functions and imports. */
  moduleFunctions = new Set<string>();
  /**
   * Top-level bindings that only ever hold one typed array, once
   * initialised (`const t = new Int8Array(...)`, or a `var` nothing
   * reassigns), and its kind: functions index them through views.
   */
  moduleViews = new Map<Sym, number>();
  /** C names chosen before they're compiled, by the function's start: a top-level `const`'s function, called directly (registerModuleBindings). */
  presetCode = new Map<number, string>();
  /** Top-level `const`s of functions that `inlinable` has: a call checks the binding is initialized before it's compiled in place. */
  constFns = new Set<Sym>();
  /**
   * Top-level functions (never reassigned, of the shape inlining needs)
   * whose every return gives a number when their parameters are numbers,
   * and how many parameters they have (numeric.ts's `isNum`).
   */
  numFns = new Map<Sym, number>();
  /** Top-level functions calls may be inlined to (inline.ts), by symbol. */
  inlinable = new Map<Sym, Node>();
  /** Top-level functions of that shape, whatever their size (purity.ts). */
  simpleFunctions = new Map<Sym, Node>();
  /** Methods of top-level classes that calls by their name may inline (inline.ts), by name. */
  inlinableMethods = new Map<string, MethodCandidate[]>();
  /** Getters of top-level classes that reads by their name may inline (inline.ts), by name. */
  inlinableGetters = new Map<string, MethodCandidate[]>();
  /** The global each of those methods' and getters' function object is kept in, by its function. */
  methodGlobals = new Map<Node, string>();
  /** Descriptor of each intrinsic's wrapper function, made on first import. */
  intrinsicDescs = new Map<string, string>();
  /** Intrinsics declared so far. */
  intrinsicsDeclared = new Set<string>();
  nextFn = 0;
  /** Inline caches made so far (one per `o.name` site). */
  nextIc = 0;
  /** Constant tables of array and object literals. */
  nextElems = 0;
  /**
   * Tagged templates' sites made so far (by where their template starts in
   * the source: a body compiled more than once, inlined or in versions,
   * still has one strings array per site).
   */
  templateSites = new Set<number>();
  /** Compiling one module of several (see "modules"): its ID, and whether it's the entry. null: a whole program. */
  moduleId: string | null = null;
  /** `import()` may evaluate this module (`asModule`). */
  dynamic = false;
  entry = false;
  /** Exported names of each exported top-level binding (by local name). */
  exports = new Map<string, string[]>();
  /** Modules this one imports, in the order it imports them. */
  deps: string[] = [];
  /** The variables of outward bindings (`links`) that are `undefined` before the module runs. */
  outwardVars: string[] = [];
  /** Imported bindings' globals declared so far. */
  importedGlobals = new Set<string>();
  /** Where the program's modules are (`ID.js` each), for their interfaces. */
  moduleRoot = ".";
  /** This module's interface, and those of the modules it imports. */
  interface: Interface = new Map();
  depInterfaces = new Map<string, Interface>();
  /** What's in other libraries of the modules it imports, and what others import of it from outside its own (late.ts). */
  links: Links = { late: [], outward: [] };
  /** Debug information (`-g`): where the input's offsets came from. */
  debug: Locator | null = null;
  /** Compiling a driver for the SDK (sdk.ts): what its file has. */
  sdk: Sdk | null = null;
  /** The functions a profile found hot (`--hot`). */
  hot: Hot | null = null;
  private types: Types | null = null;
  /** The classes and functions being compiled, outermost first: what a function's name is qualified with. */
  debugNames: string[] = [];
  /** The private names of the classes being compiled, innermost last. */
  privates: Map<string, Private>[] = [];

  constructor(source: string, program: Node, arch: Arch) {
    this.source = source;
    this.program = program;
    this.arch = arch;
  }

  /** Emit debug information: `locator` says where offsets of the input came from, `files` names them. */
  withDebug(locator: Locator, files: string[]): this {
    this.debug = locator;
    this.module.files = files;
    return this;
  }

  /**
   * Inline the fast paths in the functions `list` names (one a line,
   * `NAME|FILE`: a function as debug information names it, qualified by
   * what encloses it, and the base name of the file it's in; `#` starts a
   * comment), as well as in loops.
   */
  withHot(list: string, files: string[], locator: Locator): this {
    const names = new Set(
      list
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l && !l.startsWith("#")),
    );
    this.hot = { names, files: files.map((f) => f.split("/").pop() ?? f), locator };
    return this;
  }

  /** Compile a driver that's made with the driver SDK (sdk.ts). */
  forSdk(): this {
    this.sdk = new Sdk();
    return this;
  }

  /** A built-in read directly, as a value. */
  builtin(name: string): string {
    return this.sdk ? this.sdk.global(name) : `jsos_global_${name}`;
  }

  /** Take hints from the types in the files the input was made of (TypeScript's, by its source map). */
  withTypes(files: string[], locator: Locator): this {
    this.types = { files, lines: [], locator };
    return this;
  }

  /**
   * The type the parameter `id` has where it comes from (`px: Uint32Array`,
   * `x: number`), if it's one name. Only a hint: types aren't checked when
   * the code runs, so whoever uses it checks.
   */
  saidType(id: Node): string | null {
    const t = this.types;
    const at = t?.locator.locate(id.start);
    if (!t || !at) return null;
    let lines = t.lines[at.file];
    if (lines === undefined) {
      try {
        lines = fs.readFileSync(t.files[at.file], "utf8").split("\n");
      } catch {
        lines = null;
      }
      t.lines[at.file] = lines;
    }
    // (Its name may be another here: esbuild renames what would clash.)
    return /^[\w$]+\s*:\s*(\w+)(?:<\w+>)?\s*(?:[,)]|$)/.exec(lines?.[at.line - 1]?.slice(at.col - 1) ?? "")?.[1] ?? null;
  }

  /**
   * Compile as module `id` of a program of several (`entry`: the one
   * jsos_main starts), instead of as a whole program. `dynamic`: `import()`
   * may evaluate it ("modules", below).
   */
  asModule(id: string, entry: boolean, root: string, dynamic: boolean): this {
    this.moduleId = id;
    this.dynamic = dynamic;
    this.entry = entry;
    this.moduleRoot = root;
    this.links = linksOf(this.source);
    return this;
  }

  /** The qualified name of a function at `name`, as debug information names it. */
  qualified(name: string): string {
    const own = name || "<anonymous>";
    const parts = [...this.debugNames];
    if (parts[parts.length - 1] !== own) parts.push(own);
    return parts.join(".");
  }

  /** Whether the function `name` at `offset` is on the hot list. */
  listedHot(name: string, offset: number): boolean {
    if (!this.hot) return false;
    const at = this.hot.locator.locate(offset);
    if (!at) return false;
    return this.hot.names.has(`${this.qualified(name)}|${this.hot.files[at.file]}`);
  }

  /** Code emitted from now on comes from `offset`; returns where it came from before. */
  debugAt(cx: FnCtx, offset: number): Loc | null {
    const before = cx.fb.loc;
    if (this.debug) {
      const at = this.debug.locate(offset);
      if (at) cx.fb.loc = at;
    }
    return before;
  }

  newFunction(name: string, ret: string, params: string): FunctionBuilder {
    return new FunctionBuilder(name, ret, params, this.module.files);
  }

  /** The C name of top-level function `name`'s code: one other modules call directly (interface.ts), or the module's own. */
  functionCode(name: string): string {
    if (this.moduleId !== null && [...this.interface.values()].includes(name)) return mangle("jsf", this.moduleId, name);
    return mangle("js", name);
  }

  /** Bindings that can't live in numeric slots: boxed or volatile ones. */
  excluded(sym: Sym): boolean {
    return sym.captured || sym.volatile;
  }

  compile(): Compiled {
    const program = this.program;
    this.symbols = new Symbols(program);
    if (this.moduleId !== null) {
      this.collectExports(program);
      this.interface = ofProgram(program, this.symbols);
    }

    // Pass 1: imports and (hoisted) top-level function declarations. Each
    // gets a global holding its function object, made at start-up.
    const startup: [string, string][] = []; // (global, descriptor)
    for (const stmt of program.body) {
      if (stmt.type === "ImportDeclaration") {
        this.registerImport(stmt);
        continue;
      }
      const f = topLevelFunction(stmt);
      if (!f) continue;
      this.registerFunction(f);
      const sym = this.symbols.symbol(f.id.start)!;
      if (this.isInlinable(f)) this.inlinable.set(sym, f);
      if (this.isSimple(f)) this.simpleFunctions.set(sym, f);
    }
    this.registerModuleBindings(program);
    this.findInlinableMethods(program);
    this.findModuleViews(program);
    this.findNumFns();
    for (const [local, names] of this.exports) {
      const b = this.moduleBindings.get(local);
      if (!b || !b.ptr.startsWith("jsx_")) {
        err(program, `export \`${names[0]}\`: re-exporting an import, or exporting nothing declared here, is unsupported`);
      }
    }

    // Pass 2: top-level function bodies.
    for (const stmt of program.body) {
      const f = topLevelFunction(stmt);
      if (!f) continue;
      const name = f.id.name;
      const code = this.functionCode(name);
      const desc = this.compileFn(null, fnSrcFunction(f, false), name, code)[0];
      startup.push([this.moduleBindings.get(name)!.ptr, desc]);
    }

    // Pass 3: the remaining top-level code: the module's body (jsos_main).
    const boxed = nestedNames((v) => {
      for (const s of program.body) walk(s, v);
    });
    const bodyName = this.sdk ? "jsosc_body" : this.moduleId !== null ? mangle("jsbody", this.moduleId) : "jsos_main";
    const fb = this.newFunction(bodyName, "void", "void");
    const moduleGlobals = new Map([...this.moduleBindings].map(([n, b]) => [n, b.ptr]));
    const cx = FnCtx.main(fb, moduleGlobals, boxed, this.symbols);
    const first = program.body.find((s: Node) => !topLevelFunction(s));
    if (first) this.debugAt(cx, first.start);
    // Top-level bindings are globals, never numeric slots.
    const n = this.numericBindings(
      (v) => v.statements(program.body),
      (sym) => this.excluded(sym) || this.symbols.isTopLevel(sym),
      new Set(),
      new Set(),
    );
    cx.numeric = n.decls;
    cx.intRanges = n.ranges;
    for (const name of this.moduleFunctions) {
      const b = this.moduleBindings.get(name)!;
      cx.scopes[0].set(name, { ...b, volatile: b.sym !== null && b.sym.volatile });
    }
    if (this.moduleId === null && !this.sdk) {
      fb.external = true;
      // The program's literals are interned before the runtime's own
      // strings, so `o.push` finds the property by the literal's address.
      fb.emit("jsos_intern_literals(jsos_literals);");
      fb.emit("jsos_runtime_init();");
      for (const [global, desc] of startup) fb.emit(`${global} = jsos_closure_new(&${desc}, JS_UNDEFINED);`);
    }
    hoistVars(cx, program.body);
    const rest = program.body.filter((s: Node) => !topLevelFunction(s));
    this.predeclare(cx, rest, "no");
    // (The module's `const` functions are called directly here too.)
    for (const [name, b] of cx.top()) {
      const m = this.moduleBindings.get(name);
      if (m?.direct?.k === "function" && m.ptr === b.ptr) b.direct = m.direct;
    }
    for (const stmt of program.body) {
      // Once nothing after can run, nothing more is compiled.
      if (fb.isTerminated()) break;
      if (stmt.type === "ImportDeclaration") continue;
      if (topLevelFunction(stmt)) continue;
      if (stmt.type === "ExportNamedDeclaration") {
        const d = stmt.declaration;
        if (!d) continue;
        if (d.type === "VariableDeclaration") this.varDecl(cx, d);
        else if (d.type === "ClassDeclaration") this.classDecl(cx, d);
        else err(d, "unsupported export");
        continue;
      }
      this.stmt(cx, stmt);
    }
    if (this.moduleId === null && !this.sdk) {
      // As node does after the main module: the jobs it queued run, and a
      // rejection nobody handled ends the program.
      fb.emit("jsos_run_jobs_at_exit();");
    }
    this.module.prototype(`${fb.external ? "" : "static "}void ${bodyName}(void);`);
    this.module.addFunction(fb.finish("return;"));
    if (this.sdk) {
      const c = this.sdk.finish(this.module, startup, bodyName);
      return { c, parts: () => [c], interface: this.interface, deps: [] };
    }
    const trailer = this.moduleId !== null ? this.moduleFunctionsOf(startup) : [];
    const deps = this.deps.filter((d) => this.depInterfaces.has(d));
    return {
      c: this.module.finish(trailer),
      parts: (size) => this.module.finishParts(trailer, size),
      interface: this.interface,
      deps,
    };
  }

  // ------------------------------------------------------------ modules
  //
  // A program compiled one module at a time (`asModule`): ES modules as a
  // bundler leaves them, importing and exporting bindings between each
  // other. An exported top-level binding's global is `jsx_Z<ID>_Z<NAME>`
  // (more names: aliases of it), and an importing module reads that global
  // directly: a live binding, `HOLE` until the exporter's declaration runs.
  // Each module defines
  //
  // - `jsinst_Z<ID>`: makes its top-level functions' objects (so they are
  //   hoisted across modules, as module instantiation does);
  // - `jsinit_Z<ID>`: evaluates it, once: the modules it imports first, in
  //   order, then its body (`jsbody_Z<ID>`);
  // - a record in the `jsos_modules` section: its literals and those two,
  //   for jsos_modules_start (kernel/runtime/src/global.c), which the
  //   entry's `jsos_main` calls before evaluating the entry.
  //
  // `import("./m.js")` of a module of the program refers to m's jsinit; any
  // other import() is the runtime's to resolve, by the program's hook
  // (global.c, "import()"). What import() may evaluate (the modules it's
  // asked for, and all they import) is compiled with `dynamic`
  // (`--dynamic`), which only the build knows. Such a module has besides:
  //
  // - a jsinit that remembers what evaluating it threw (jsos_module_evaluate);
  // - a record in the `jsos_namespaces` section: the names it exports, and
  //   where their bindings are, for its namespace object. An import it
  //   exports again is one of them too (the bundler's entry points are made
  //   of those); modules can't import that from it by name.
  //
  // Modules in a library that's linked in later, and their importers outside
  // it, are late.ts's: an exporter's variables are defined elsewhere then,
  // and an importer has it evaluated through its record, and calls its
  // functions by their values.

  /** The exported names of each local binding: `export { a, b as c }` and `export` declarations. */
  collectExports(program: Node): void {
    const add = (local: string, exported: string) => {
      const list = this.exports.get(local) ?? [];
      list.push(exported);
      this.exports.set(local, list);
    };
    for (const stmt of program.body) {
      switch (stmt.type) {
        case "ExportNamedDeclaration":
          if (stmt.source) err(stmt, "`export ... from` is unsupported (the bundler leaves none)");
          if (stmt.declaration) {
            const d = stmt.declaration;
            if (d.type === "VariableDeclaration") for (const dd of d.declarations) for (const id of patternIds(dd.id)) add(id.name, id.name);
            else if (d.id) add(d.id.name, d.id.name);
          } else {
            for (const s of stmt.specifiers) add(s.local.name ?? s.local.value, s.exported.name ?? s.exported.value);
          }
          break;
        case "ExportDefaultDeclaration":
          err(stmt, "default exports are unsupported (the bundler leaves none)");
          break;
        case "ExportAllDeclaration":
          err(stmt, "`export *` is unsupported (the bundler leaves none)");
          break;
      }
    }
  }

  /** `jsinst_Z<ID>`, `jsinit_Z<ID>`, the module's record and, for the entry, `jsos_main`. */
  moduleFunctionsOf(startup: [string, string][]): string[] {
    const id = this.moduleId!;
    const inst = mangle("jsinst", id);
    let f = `static void ${inst}(void) {\n`;
    // (Where the program has them, they start as HOLE, a `let`'s or `const`'s value.)
    for (const global of this.outwardVars) f += `  ${global} = JS_UNDEFINED;\n`;
    for (const [global, desc] of startup) f += `  ${global} = jsos_closure_new(&${desc}, JS_UNDEFINED);\n`;
    if (this.dynamic) {
      // An exported intrinsic is there from the start, not from its first use.
      for (const local of this.exports.keys()) {
        const b = this.moduleBindings.get(local)!;
        if (b.direct?.k !== "intrinsic") continue;
        f += `  ${b.ptr} = jsos_closure_new(&${this.intrinsicWrapper(b.direct.name, b.direct.arity)}, JS_UNDEFINED);\n`;
      }
    }
    this.module.addFunction(f + "}");

    const done = mangle("jsinitdone", id);
    const init = mangle("jsinit", id);
    const body = mangle("jsbody", id);
    const deps = this.deps.filter((dep) => dep !== id).map((dep) => (this.links.late.includes(dep) ? this.lateInit(dep) : mangle("jsinit", dep)));
    for (const dep of deps) this.module.prototype(`${dep.startsWith("jslateinit") ? "static " : ""}void ${dep}(void);`);
    if (this.dynamic) {
      this.module.addGlobal(`static _Thread_local struct jsos_evaluation ${done} JSOSC_TLS;`);
      f = `void ${init}(void) {\n`;
      if (deps.length) f += `  static void (*const imports[])(void) = {${deps.join(", ")}};\n`;
      f += `  jsos_module_evaluate(&${done}, ${deps.length ? "imports" : "0"}, ${deps.length}, ${body});\n}`;
    } else {
      this.module.addGlobal(`static _Thread_local _Bool ${done} JSOSC_TLS;`);
      f = `void ${init}(void) {\n  if (${done}) return;\n  ${done} = 1;\n`;
      for (const dep of deps) f += `  ${dep}();\n`;
      f += `  ${body}();\n}`;
    }
    this.module.prototype(`void ${init}(void);`);
    this.module.addFunction(f);

    const out = [
      `static const char jsmod_id[] = "${id.replace(/[\\"]/g, (c) => "\\" + c)}";`,
      `static const struct { const uint64_t *literals; void (*instantiate)(void); void (*init)(void); const char *id; } ` +
        `jsmod __attribute__((section("jsos_modules"), used, aligned(8))) = { jsos_literals, ${inst}, ${init}, jsmod_id };`,
    ];
    if (this.dynamic) out.push(...this.namespaceOf(init));
    if (this.entry) {
      // As node does after the main module: the jobs it queued run, and a
      // rejection nobody handled ends the program.
      out.push(`void jsos_main(void) {\n  jsos_modules_start();\n  ${init}();\n  jsos_run_jobs_at_exit();\n}`);
    }
    return out;
  }

  /** The module's record in `jsos_namespaces` (kernel/runtime/src/library.h, struct jsos_namespace), and what it refers to. */
  namespaceOf(init: string): string[] {
    // (Sorted by code units, as the namespace object's keys are.)
    const names: [string, string][] = [];
    for (const [local, exported] of this.exports) for (const name of exported) names.push([name, this.moduleBindings.get(local)!.ptr]);
    names.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const made = mangle("jsnsobj", this.moduleId!);
    this.module.addGlobal(`static _Thread_local jsval ${made} JSOSC_TLS;`);
    const at = mangle("jsnsat", this.moduleId!);
    let f = `static jsval *${at}(uint32_t i) {\n  switch (i) {\n`;
    names.forEach(([, ptr], i) => (f += `  case ${i}: return &${ptr};\n`));
    this.module.addFunction(f + `  }\n  return &${made};\n}`);
    this.module.prototype(`static jsval *${at}(uint32_t i);`);
    const cells = names.map(([name]) => `, (uint64_t)(uintptr_t)&${this.module.jsString(units(name))}`);
    return [
      `static const uint64_t jsns_names[${names.length + 1}] __attribute__((aligned(8))) = {${names.length}${cells.join("")}};`,
      `static const struct { void (*init)(void); const uint64_t *names; jsval *(*binding)(uint32_t i); } ` +
        `jsns __attribute__((section("jsos_namespaces"), used, aligned(8))) = { ${init}, jsns_names, ${at} };`,
    ];
  }

  /** The call that `import(specifier)` of a module of this program is, or null: it names none (there's no file). */
  dynamicImport(specifier: string): string | null {
    const dep = this.moduleId === null ? null : resolveModule(this.moduleId, specifier);
    if (dep === null || !fs.existsSync(path.join(this.moduleRoot, `${dep}.js`))) return null;
    if (this.links.late.includes(dep)) return `jsos_import_late(&${this.lateRecord(dep)}, `;
    const init = mangle("jsinit", dep);
    this.module.prototype(`void ${init}(void);`);
    return `jsos_import_module(${init}, `;
  }

  /** The record of another library's module, declared. */
  lateRecord(dep: string): string {
    const record = lateRecord(dep);
    if (!this.importedGlobals.has(record)) {
      this.importedGlobals.add(record);
      this.module.prototype(`extern struct jsos_late ${record};`);
    }
    return record;
  }

  /** A function that evaluates another library's module, as its jsinit does the program's. */
  lateInit(dep: string): string {
    const f = mangle("jslateinit", dep);
    this.module.addFunction(`static void ${f}(void) { jsos_library_evaluate(&${this.lateRecord(dep)}); }`);
    return f;
  }

  /** Global storage for a top-level name. */
  moduleGlobal(name: string, value: bigint): string {
    const names = this.moduleId !== null ? this.exports.get(name) : undefined;
    if (names) {
      const g = mangle("jsx", this.moduleId!, names[0]);
      this.module.prototype(`extern _Thread_local jsval ${g} JSOSC_TLS;`);
      if (names.some((n) => this.links.outward.includes(n))) {
        // The program has it, for those outside the library.
        if (names.length > 1) err(this.program, `export \`${names[0]}\`: more than one name for what other libraries import is unsupported`);
        if (value !== HOLE) this.outwardVars.push(g);
        return g;
      }
      this.module.addGlobal(`_Thread_local jsval ${g} JSOSC_TLS __attribute__((aligned(8))) = ${bits(value)};`);
      for (const extra of names.slice(1)) {
        this.module.addGlobal(`extern _Thread_local jsval ${mangle("jsx", this.moduleId!, extra)} JSOSC_TLS __attribute__((alias("${g}")));`);
      }
      return g;
    }
    // Per agent, like all of a program's state: thread-local, in the block
    // the GC scans (kernel/runtime/src/gc.c). Defined where the prototypes
    // are, once: GCC takes no second declaration of a static thread-local
    // variable (as it takes none for a tentative definition of one).
    const g = mangle("jsv", name);
    this.module.prototype(`static _Thread_local jsval ${g} JSOSC_TLS __attribute__((aligned(8))) = ${bits(value)};`);
    return g;
  }

  /**
   * Bind each imported intrinsic. Its global holds the function object
   * wrapping it once code uses it as a value (`loadIdent`), so an import
   * that is only called, or not at all, references nothing but what the
   * calls do: an intrinsic another architecture lacks can be imported.
   */
  registerImport(imp: Node): void {
    if (this.sdk) {
      this.registerDriverImport(imp, this.sdk);
      return;
    }
    if (imp.source.value !== INTRINSICS_MODULE) {
      this.registerModuleImport(imp);
      return;
    }
    for (const spec of imp.specifiers) {
      if (spec.type !== "ImportSpecifier") err(spec, "only named imports are supported for intrinsics");
      const imported = spec.imported.name ?? spec.imported.value;
      const local = spec.local.name;
      const sym = this.symbols.symbol(spec.local.start);
      if (imported === "asm") {
        this.moduleBindings.set(local, binding("0", { constant: true, direct: { k: "asm" }, sym }));
        this.moduleFunctions.add(local);
        continue;
      }
      const arity = INTRINSICS.get(imported);
      if (arity === undefined) err(spec, `unknown intrinsic \`${imported}\``);
      const ptr = this.moduleGlobal(local, UNDEFINED);
      this.moduleBindings.set(local, binding(ptr, { constant: true, direct: { k: "intrinsic", name: imported, arity }, sym }));
      this.moduleFunctions.add(local);
    }
  }

  /** `import { log } from "tsos:driver"`: a variable that's there before the module runs (sdk.ts). */
  registerDriverImport(imp: Node, sdk: Sdk): void {
    if (imp.source.value !== DRIVER_MODULE) err(imp.source, refusal(imp.source.value));
    for (const spec of imp.specifiers) {
      if (spec.type !== "ImportSpecifier") err(spec, `only named imports of "${DRIVER_MODULE}" are supported: \`import { log } from "${DRIVER_MODULE}"\``);
      const local = spec.local.name;
      const sym = this.symbols.symbol(spec.local.start);
      this.moduleBindings.set(local, binding(sdk.import(spec.imported.name ?? spec.imported.value), { constant: true, sym }));
      this.moduleFunctions.add(local);
    }
  }

  /** `import { a, b as c } from "./m.js"` (or just `import "./m.js"`): module m is evaluated first, and `c` reads m's global for `b`. */
  registerModuleImport(imp: Node): void {
    if (this.moduleId === null) err(imp, `imports other than "${INTRINSICS_MODULE}" must be resolved by the bundler`);
    const specifier: string = imp.source.value;
    const dep = resolveModule(this.moduleId, specifier);
    if (dep === null) err(imp.source, `cannot resolve \`${specifier}\`: only relative paths to .js modules`);
    if (!this.deps.includes(dep)) this.deps.push(dep);
    for (const spec of imp.specifiers) {
      if (spec.type !== "ImportSpecifier") err(spec, "only named imports are supported between modules");
      const imported: string = spec.imported.name ?? spec.imported.value;
      const ptr = mangle("jsx", dep, imported);
      if (!this.importedGlobals.has(ptr)) {
        this.importedGlobals.add(ptr);
        this.module.prototype(`extern _Thread_local jsval ${ptr} JSOSC_TLS;`);
      }
      const local = spec.local.name;
      const sym = this.symbols.symbol(spec.local.start);
      // A function the exporter never reassigns: called directly, and there
      // before any module runs. Anything else is `HOLE` until the
      // exporter's declaration has run (an import cycle).
      // (Of another library's nothing is known here, and it isn't asked.)
      const f = this.links.late.includes(dep) ? undefined : this.depInterface(dep).get(imported);
      let direct: Direct | null = null;
      let init: Init = "unknown";
      if (f !== undefined) {
        const code = mangle("jsf", dep, f);
        if (!this.importedGlobals.has(code)) {
          this.importedGlobals.add(code);
          this.module.prototype(`jsval ${code}(${FN_PARAMS});`);
        }
        direct = { k: "function", code };
        init = "yes";
      }
      this.moduleBindings.set(local, binding(ptr, { constant: true, init, direct, sym }));
      this.moduleFunctions.add(local);
    }
  }

  depInterface(dep: string): Interface {
    let i = this.depInterfaces.get(dep);
    if (!i) {
      const file = path.join(this.moduleRoot, `${dep}.js`);
      try {
        i = ofSource(file, fs.readFileSync(file, "utf8"));
      } catch {
        i = new Map();
      }
      this.depInterfaces.set(dep, i);
    }
    return i;
  }

  /** `jsval jsos_intrinsic_<name>(...)`, declared once. */
  declareIntrinsic(name: string, arity: number): string {
    const f = `jsos_intrinsic_${name}`;
    if (!this.intrinsicsDeclared.has(name)) {
      this.intrinsicsDeclared.add(name);
      this.module.prototype(`jsval ${f}(${arity ? Array(arity).fill("jsval").join(", ") : "void"});`);
    }
    return f;
  }

  /** An imported intrinsic as a value: the function object in its global, made on first use (the global starts undefined). */
  intrinsicValue(cx: FnCtx, global: string, name: string, arity: number): string {
    const desc = this.intrinsicWrapper(name, arity);
    cx.fb.emit(`if (${global} == JS_UNDEFINED) ${global} = jsos_closure_new(&${desc}, JS_UNDEFINED);`);
    return cx.fb.value("jsval", global);
  }

  /** A function wrapping intrinsic `name`, for using it as a value. */
  intrinsicWrapper(name: string, arity: number): string {
    const have = this.intrinsicDescs.get(name);
    if (have) return have;
    const code = mangle("jsi", name);
    const fb = this.newFunction(code, "jsval", FN_PARAMS);
    const args: string[] = [];
    for (let i = 0; i < arity; i++) args.push(argValue(fb, i));
    const f = this.declareIntrinsic(name, arity);
    const r = fb.value("jsval", `${f}(${args.join(", ")})`);
    this.module.prototype(`static jsval ${code}(${FN_PARAMS});`);
    this.module.addFunction(fb.finish(`return ${r};`));
    const desc = this.fnDescriptor(code, name, null, arity, 0);
    this.intrinsicDescs.set(name, desc);
    return desc;
  }

  registerFunction(f: Node): void {
    const name: string = f.id.name;
    const ptr = this.moduleGlobal(name, UNDEFINED);
    const sym = this.symbols.symbol(f.id.start)!;
    const direct: Direct | null = sym.mutated ? null : { k: "function", code: this.functionCode(name) };
    this.moduleBindings.set(name, binding(ptr, { direct, sym }));
    this.moduleFunctions.add(name);
  }

  /** Top-level `const t = new Int8Array(...)` and the like (`moduleViews`). */
  findModuleViews(program: Node): void {
    const vars = new Map<string, number>();
    for (const [, name] of varNames(program.body)) vars.set(name, (vars.get(name) ?? 0) + 1);
    for (const stmt of program.body) {
      const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
      if (decl?.type !== "VariableDeclaration") continue;
      for (const d of decl.declarations) {
        if (d.id.type !== "Identifier" || d.init?.type !== "NewExpression") continue;
        const ctor = d.init.callee;
        if (ctor.type !== "Identifier") continue;
        const unshadowed = this.symbols.reference(ctor.start) === null;
        const kind = TA_NAMES.indexOf(ctor.name);
        if (kind < 0 || !unshadowed) continue;
        const sym = this.symbols.symbol(d.id.start)!;
        const once = decl.kind === "const" || (decl.kind === "var" && vars.get(d.id.name) === 1 && !sym.mutated);
        if (once) this.moduleViews.set(sym, kind);
      }
    }
  }

  registerModuleBindings(program: Node): void {
    // (id, name, constant, lexical)
    const names: [Node, string, boolean, boolean][] = [];
    for (const stmt of program.body) for (const [id, name, constant] of lexicalNames(stmt)) names.push([id, name, constant, true]);
    for (const [id, name] of varNames(program.body)) names.push([id, name, false, false]);
    // A `const` that is a function (not a class) is called directly, as a
    // function declaration is: what it holds once it holds anything is
    // that function. The call loads it first all the same, so a call
    // before the declaration has run throws, and a closure has its
    // environment.
    const constFns = new Map<number, Node>();
    for (const stmt of program.body) {
      const decl = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
      if (decl?.type !== "VariableDeclaration" || decl.kind !== "const") continue;
      for (const d of decl.declarations) {
        const init = d.init && strip(d.init);
        if (d.id.type === "Identifier" && (init?.type === "ArrowFunctionExpression" || init?.type === "FunctionExpression")) constFns.set(d.id.start, init);
      }
    }
    for (const [id, name, constant, lexical] of names) {
      if (this.moduleBindings.has(name)) continue; // `var` twice (the parser rejects the other clashes)
      // Functions may run before a top-level `let` does, so they check for
      // `HOLE` at run time.
      const ptr = this.moduleGlobal(name, lexical ? HOLE : UNDEFINED);
      const sym = this.symbols.symbol(id.start);
      const fn = constFns.get(id.start);
      let direct: Direct | null = null;
      if (fn) {
        const code = mangle("js", name, String(this.nextFn++));
        this.presetCode.set(fn.start, code);
        direct = { k: "function", code };
        // Inlined as a function declaration is, seen as one: an arrow's
        // expression body is a `return` of it. (Not a named function
        // expression, whose name is a binding of its own inside it.)
        if (sym && !fn.id && !fn.async && !fn.generator) {
          const body = fn.expression
            ? { type: "BlockStatement", start: fn.body.start, end: fn.body.end, body: [{ type: "ReturnStatement", start: fn.body.start, end: fn.body.end, argument: fn.body }] }
            : fn.body;
          const asDecl = { ...fn, type: "FunctionExpression", expression: false, body };
          if (this.isInlinable(asDecl)) {
            this.inlinable.set(sym, asDecl);
            this.constFns.add(sym);
          }
        }
      }
      this.moduleBindings.set(name, binding(ptr, { constant, init: lexical ? "unknown" : "yes", sym, direct }));
    }
  }

  /** A static descriptor for function code `code`: its name. */
  fnDescriptor(code: string, name: string, source: [number, number] | null, length: number, flags: number): string {
    if (this.sdk) {
      if ((flags & (FN_ASYNC | FN_GENERATOR)) === (FN_ASYNC | FN_GENERATOR)) err(source?.[0] ?? 0, "async generators are for the bundler to lower, for a driver (esbuild's `supported`)");
      return this.sdk.function(code, unitsOf(name), unitsOf(source ? this.source.slice(source[0], source[1]) : ""), length, flags);
    }
    const n = this.nextFn++;
    const nameG = this.module.jsString(unitsOf(name));
    const src = source ? `&${this.module.jsString(unitsOf(this.source.slice(source[0], source[1])))}.header` : "0";
    const desc = `jsfd_${n}`;
    this.module.addGlobal(
      `static const jsos_fn_desc ${desc} = { ${code}, 0, &${nameG}.header, ${src}, ${length}, ${flags} };`,
    );
    return desc;
  }

  /**
   * Compile a function. `parent` is the code it is nested in (null for
   * top-level functions). Returns its descriptor and the parent bindings it
   * captures, in environment order.
   */
  compileFn(parent: FnCtx | null, src: FnSrc, name: string, codeName: string | null = null): [string, Binding[]] {
    const qualified = this.qualified(name);
    const preset = this.presetCode.get(src.start);
    this.presetCode.delete(src.start);  // (compiled again, it's another function)
    const code = codeName ?? preset ?? mangle("js", qualified, String(this.nextFn++));
    const fb = this.newFunction(code, "jsval", FN_PARAMS);
    const cx = FnCtx.func(fb, this.moduleBindings, nestedNamesFn(src), this.symbols);
    // Called directly from other modules (interface.ts).
    fb.external = code.startsWith("jsf_");
    this.debugAt(cx, src.start);
    fb.hot = this.listedHot(name, src.start) ? 1 : 0;
    const coroutine = src.generator || src.isAsync;
    if (!coroutine) this.stackCheck(cx);
    this.debugNames.push(name || "<anonymous>");
    const views = coroutine ? new Set<Sym>() : this.attachModuleViews(cx, src);
    const n = this.numericFn(src, new Set(), views);
    cx.numeric = n.decls;
    cx.intRanges = n.ranges;
    cx.derived = src.derived;
    cx.home = src.arrow ? (parent?.home ?? null) : src.home;
    if (src.generator) this.coroBegin(cx, src.isAsync ? "asyncGenerator" : "generator");
    else if (src.isAsync) this.asyncPrologue(cx);

    // Captured variables: their boxes come from the environment.
    let captured: Binding[] = [];
    if (parent) {
      const caps: [string, Binding][] = [];
      for (const n of [...freeNames(src)].sort()) {
        const b = parent.lookup(n);
        if (b && b.boxed) caps.push([n, b]);
      }
      if (caps.length) {
        const env = fb.value("jsval", `jsos_closure_env(${P_CALLEE})`);
        caps.forEach(([n, b], i) => {
          const bx = fb.value("jsval", cellSlot(env, i));
          const ptr = fb.slot(n);
          fb.emit(`${ptr} = ${bx};`);
          const init: Init = b.init === "yes" ? "yes" : "unknown";
          cx.scopes[1].set(n, binding(ptr, { constant: b.constant, init, boxed: true, sym: b.sym }));
        });
      }
      captured = caps.map(([, b]) => b);
    }
    // A named function expression sees its own name (read-only).
    if (src.selfName) {
      const b = cx.declare(src.selfName, src.selfName.name, true, "yes");
      writeBinding(fb, b, P_CALLEE);
    }
    cx.scopes.push(new Map());

    if (src.derived) {
      // No `this` until super() binds it; newTarget came as `this`.
      writeBinding(fb, cx.declare(src.node, "this", true, "unknown"), "JS_HOLE");
      writeBinding(fb, cx.declare(src.node, NEW_TARGET, true, "yes"), P_SELF);
      writeBinding(fb, cx.declare(src.node, ACTIVE_FN, true, "yes"), P_CALLEE);
    }
    if (src.arrow) {
      // `this` and `arguments` are the enclosing function's.
    } else {
      if (!src.derived) writeBinding(fb, cx.declare(src.node, "this", true, "yes"), P_SELF);
      if (usesArguments(src)) {
        // Strict mode: parameters can't be named `arguments`, and it isn't mapped to them.
        const b = cx.declare(src.node, "arguments", false, "yes");
        writeBinding(fb, b, fb.value("jsval", `jsos_arguments_new(${P_ARGC}, ${P_ARGV})`));
      }
    }

    // All parameters are in the TDZ until initialised left to right, so a
    // default can use earlier parameters but not later ones.
    const items = paramItems(src);
    const rest = restParam(src);
    for (const p of src.params ?? []) for (const id of patternIds(p)) cx.declare(id, id.name, false, "no");
    items.forEach((p, i) => {
      let v = argValue(fb, i);
      let pat = p;
      if (p.type === "AssignmentPattern") {
        v = this.defaultValue(cx, v, p.right, p.left.type === "Identifier" ? p.left.name : null);
        pat = p.left;
      }
      this.bindPattern(cx, pat, v, "lexical");
    });
    if (rest) {
      const a = fb.value("jsval", `jsos_rest_array(${P_ARGC}, ${P_ARGV}, ${items.length})`);
      this.bindPattern(cx, rest.argument, a, "lexical");
    }

    if (src.generator) this.generatorStart(cx);
    const body = src.body;
    if (body?.k === "block") {
      // Body `var`s are declared after the defaults run, which therefore
      // cannot see them (they resolve to outer bindings, as in JS).
      const stmts: Node[] = body.body.body;
      hoistVars(cx, stmts);
      const [vviews, nums] = this.versionParams(src, body.body);
      if (vviews.length === 0 && nums.length === 0) {
        this.predeclare(cx, stmts, "no");
        this.stmts(cx, stmts);
      } else {
        // A copy of a body for each of seven kinds: small bodies indexing a
        // view in a loop, and tiny ones (a kind switch at every access costs
        // more than the copies).
        const size = body.body.end - body.body.start;
        const small = (size <= 4000 && this.indexesInLoop(body.body, vviews)) || size <= 1200;
        this.versionedBody(cx, src, vviews, nums, stmts, small);
      }
    } else if (body?.k === "expr") {
      const v = this.expr(cx, body.e);
      if (cx.coro) this.exit(cx, 0, { k: "return", v });
      else fb.terminate(`return ${v};`);
    } else if (body?.k === "fields") {
      // The brand first (private methods and accessors), then
      // CreateDataPropertyOrThrow on `this`, in order.
      if (src.brand) {
        const brand = this.privateBinding(cx, BRAND);
        fb.emit(`jsos_private_brand_add(${P_SELF}, ${brand});`);
      }
      for (const f of body.fields) {
        if (f.key.type === "PrivateIdentifier") {
          const pname = `#${f.key.name}`;
          const v = f.value ? this.exprNamed(cx, f.value, pname) : "JS_UNDEFINED";
          const key = this.privateBinding(cx, pname);
          fb.emit(`jsos_private_define(${P_SELF}, ${key}, ${v});`);
          continue;
        }
        const [key, units] = this.propKey(cx, f.key, f.computed);
        const fname = units ? String.fromCharCode(...units) : "";
        const v = f.value ? this.exprNamed(cx, f.value, fname) : "JS_UNDEFINED";
        this.define(cx, P_SELF, key, units !== null, v, ATTR_DEFAULT);
      }
    } else if (src.derived) {
      // The default derived constructor: `constructor(...args) { super(...args) }`,
      // passing the arguments on as they came.
      const r = this.superConstruct(cx, P_ARGC, P_ARGV);
      this.exit(cx, 0, { k: "return", v: r });
    }
    // Falling off the end returns `this` (if super() ran).
    if (cx.derived) this.exit(cx, 0, { k: "return", v: "JS_UNDEFINED" });
    if (cx.coro) this.asyncEpilogue(cx);
    fb.coroutine = cx.coro !== null;
    this.module.prototype(`${fb.external ? "" : "static "}jsval ${code}(${FN_PARAMS});`);
    this.module.addFunction(fb.finish("return JS_UNDEFINED;", "  jsos_stack_check();\n"));
    this.debugNames.pop();
    let flags = 0;
    if (src.isClass) flags = src.derived ? FN_CONSTRUCTOR | FN_CLASS | FN_DERIVED : FN_CONSTRUCTOR | FN_CLASS;
    else if (src.constructor) flags = FN_CONSTRUCTOR;
    if (src.isAsync) flags |= FN_ASYNC;
    if (src.generator) flags |= FN_GENERATOR;
    const desc = this.fnDescriptor(code, name, src.source, fnLength(src), flags);
    return [desc, captured];
  }

  /** Make a closure for a function nested in `cx`. */
  closure(cx: FnCtx, src: FnSrc, name: string): string {
    const [desc, env] = this.closureParts(cx, src, name);
    return cx.fb.value("jsval", `jsos_closure_new(&${desc}, ${env})`);
  }

  /** Compile a function nested in `cx` and build its environment: (descriptor, env). */
  closureParts(cx: FnCtx, src: FnSrc, name: string): [string, string] {
    const [desc, captured] = this.compileFn(cx, src, name);
    if (captured.length === 0) return [desc, "JS_UNDEFINED"];
    const env = cx.fb.value("jsval", `jsos_env_new(${captured.length})`);
    captured.forEach((b, i) => {
      const bx = cx.fb.value("jsval", b.ptr);
      cx.fb.emit(`${cellSlot(env, i)} = ${bx};`);
    });
    if (this.sdk) cx.fb.emit(`tsos_wrote(${env});`);
    return [desc, env];
  }

  /**
   * Declare the `let`/`const` names of a statement list up front, so that
   * uses before the declaration see the TDZ binding and not an outer one,
   * then create its function declarations (hoisted to the top). With
   * "unknown" the slots are filled with `HOLE` (for `switch`, where
   * fall-through makes the order of cases dynamic).
   */
  predeclare(cx: FnCtx, stmts: Node[], init: Init): void {
    for (const stmt of stmts) {
      for (const [id, name, constant] of lexicalNames(stmt)) {
        const b = cx.declare(id, name, constant, init);
        if (init === "unknown") writeBinding(cx.fb, b, "JS_HOLE");
      }
    }
    const all = stmts.filter((s) => s.type === "FunctionDeclaration");
    // Of several declarations of one name the last wins (making the others
    // has no effect anyone can see), and a function declaration takes over
    // a `var` or parameter of its name in this scope.
    const functions = all.filter((f, i) => !all.slice(i + 1).some((g) => g.id.name === f.id.name));
    for (const f of functions) if (!cx.top().has(f.id.name)) cx.declare(f.id, f.id.name, false, "yes");
    for (const f of functions) {
      const v = this.closure(cx, fnSrcFunction(f, false), f.id.name);
      writeBinding(cx.fb, cx.lookup(f.id.name)!, v);
    }
  }

  trap(cx: FnCtx, msg: string): void {
    const s = this.module.cstring(msg);
    cx.fb.emit(`jsos_trap(${s});`);
    cx.fb.terminate("__builtin_unreachable();");
  }

  /** Throw a new error from "TypeError: message" (`jsos_throw_message`). */
  throwMessage(cx: FnCtx, msg: string): void {
    const s = this.module.cstring(msg);
    cx.fb.emit(`jsos_throw_message(${s});`);
    cx.fb.terminate("__builtin_unreachable();");
  }

  /** A block: its own scope, with its declarations hoisted. */
  block(cx: FnCtx, body: Node[]): void {
    cx.scopes.push(new Map());
    try {
      this.predeclare(cx, body, "no");
      this.stmts(cx, body);
    } finally {
      cx.scopes.pop();
    }
  }

  /**
   * Where a function starts: below the agent's stack limit, a RangeError
   * (kernel/runtime/src/exception.h, jsos_stack_overflow) instead of running
   * off the end of the stack. A coroutine checks in its ramp only: its
   * resumptions come through the runtime, from frames that checked.
   */
  stackCheck(cx: FnCtx): void {
    cx.fb.emit("jsos_stack_check();");
  }

  // ---------------------------------------------------------------- exceptions
  //
  // A try block registers a handler (kernel/runtime/src/exception.c): a
  // record in the frame, pushed on the runtime's handler stack, that
  // jsos_setjmp fills with the registers to resume with. A throw pops the
  // innermost handler and jumps back into its jsos_setjmp, which returns
  // nonzero; the code after it branches to the catch block. Every other way
  // out of the try block pops the handler itself (the "handler" cleanup).
  //
  // A finally block is compiled once. Everything that leaves the try and
  // catch blocks goes through it: falling off their end, a throw (the
  // landing code of a handler that covers both), and break, continue and
  // return, which record where they were going (`Finally.kind`) for the
  // dispatch at the end of the finally block to carry on.
  //
  // A throw resumes the code at the try with the callee-saved registers as
  // jsos_setjmp saved them: so variables assigned in try blocks are
  // volatile (scope.ts), as C requires around setjmp.

  /**
   * Register a handler: returns the handler's slot and the label where a
   * throw lands (after it was popped). The try code continues in a new block.
   */
  enterTry(cx: FnCtx): [string, string] {
    const h = cx.fb.slot("handler", "jsos_handler" as CType);
    const threw = this.armTry(cx, h);
    const body = cx.fb.label("try_body");
    const landing = cx.fb.label("try_landing");
    cx.fb.cbr(threw, landing, body);
    cx.fb.block(body);
    return [h, landing];
  }

  /** Registers handler `h`: the condition that something threw, which is evaluated again when it did. */
  armTry(cx: FnCtx, h: string): string {
    if (this.sdk) return `tsos_try(${h}.words)`;
    cx.fb.emit(`${h}.prev = jsos_handler_top;`);
    cx.fb.emit(`jsos_handler_top = &${h};`);
    return `jsos_setjmp(&${h})`;
  }

  /** Unregister handler `h` (the innermost one), or it and all within it. */
  leaveTry(cx: FnCtx, h: string): void {
    cx.fb.emit(this.sdk ? `tsos_try_end(${h}.words);` : `jsos_handler_top = ${h}.prev;`);
  }

  /**
   * Jump out of the code being compiled to a `break`/`continue` target whose
   * `Loop.cleanups` is `depth` (0 for return), doing the cleanups on the
   * way: unregistering handlers, and going through finally blocks, whose
   * dispatch continues the jump.
   */
  exit(cx: FnCtx, depth: number, exit: Exit): void {
    for (let i = cx.cleanups.length - 1; i >= depth; i--) {
      const c = cx.cleanups[i];
      switch (c.k) {
        case "handler":
          this.leaveTry(cx, c.h);
          break;
        case "closer":
          cx.fb.emit(`jsos_closer_top = ${c.c}.prev;`);
          break;
        case "close":
          cx.fb.emit(`jsos_for_of_close(${c.it}, &${c.pos});`);
          break;
        case "asyncClose": {
          // The handlers inside were left already: an await here re-arms only those outside.
          const inside = cx.cleanups.splice(i);
          this.asyncClose(cx, c.it);
          cx.cleanups.push(...inside);
          break;
        }
        case "finally": {
          const f = cx.finallys[c.i];
          let kind: number;
          if (exit.k === "return") {
            cx.fb.emit(`${f.value} = ${exit.v};`);
            f.hasReturn = true;
            kind = FIN_RETURN;
          } else {
            let t = f.targets.findIndex(([l]) => l === exit.label);
            if (t < 0) {
              f.targets.push([exit.label, depth]);
              t = f.targets.length - 1;
            }
            kind = FIN_JUMP + t;
          }
          cx.fb.emit(`${f.kind} = ${kind};`);
          cx.fb.br(f.entry);
          return;
        }
      }
    }
    if (exit.k === "label") {
      cx.fb.br(exit.label);
      return;
    }
    if (cx.derived) {
      const self = readBinding(cx.fb, cx.lookup("this")!);
      const r = cx.fb.value("jsval", `jsos_derived_return(${exit.v}, ${self})`);
      cx.fb.terminate(`return ${r};`);
      return;
    }
    const coro = cx.coro;
    if (coro) {
      // The handlers (the body's own included) are unlinked by now.
      const f = coro.kind === "generator" ? "jsos_generator_return" : coro.kind === "asyncGenerator" ? "jsos_async_generator_complete" : "jsos_async_resolve";
      cx.fb.emit(`${f}(${coro.hdl}, ${exit.v});`);
      cx.fb.br(coro.ret);
      return;
    }
    cx.fb.terminate(`return ${exit.v};`);
  }

  // ---------------------------------------------------------------- async functions
  //
  // An async function is a coroutine (cbuild.ts): its ramp runs from the
  // call to the first await and returns the promise, and kernel/runtime/
  // src/async.c resumes its body when an awaited promise settles. Whatever
  // lives across an await (values, and slots: variables, try handler
  // records) is in the coroutine's frame, a GC cell the runtime allocates
  // and scans conservatively.
  //
  // The body, parameters included, runs in an implicit try whose landing
  // rejects the promise; returning resolves it. A try handler is a record
  // holding a stack pointer and a resume address, which mean nothing once
  // the code that set it has suspended: so an await unlinks the function's
  // handlers before suspending, and after resuming re-arms each one,
  // outermost first, with a fresh jsos_setjmp that lands where the
  // original did.

  // ---------------------------------------------------------------- async generators
  //
  // Both: awaits as async functions do; yields as generators do, but each
  // request (next/return/throw) comes with a promise and waits in a queue
  // (kernel/runtime/src/asyncgen.c). `yield v` awaits v, settles the oldest
  // request, and suspends only if no other is waiting. Resumed with return,
  // it awaits the value first; `return x` awaits x.

  asyncYield(cx: FnCtx, coro: Coro, v: string, at: Node): string {
    const aw = this.awaitValue(cx, v, at);
    this.asyncYieldRaw(cx, coro, aw);
    const mode = cx.fb.value("uint64_t", `jsos_resume_mode(${coro.hdl})`);
    const rv = cx.fb.value("jsval", `jsos_resume_value(${coro.hdl})`);
    const throwL = cx.fb.label("resume_throw");
    const returnL = cx.fb.label("resume_return");
    const nextL = cx.fb.label("resume_next");
    cx.fb.terminate(`switch (${mode}) { case ${RESUME_THROW}: goto ${throwL}; case ${RESUME_RETURN}: goto ${returnL}; default: goto ${nextL}; }`);
    cx.fb.block(throwL);
    cx.fb.emit(`jsos_throw(${rv});`);
    cx.fb.terminate("__builtin_unreachable();");
    cx.fb.block(returnL);
    const awaited = this.awaitValue(cx, rv, at);
    this.exit(cx, 0, { k: "return", v: awaited });
    cx.fb.block(nextL);
    return rv;
  }

  /** AsyncGeneratorYield of v (awaited already): suspends unless a request is waiting. */
  asyncYieldRaw(cx: FnCtx, coro: Coro, v: string): void {
    const s = cx.fb.value("int32_t", `jsos_async_generator_yield(${coro.hdl}, ${v})`);
    const suspendL = cx.fb.label("ayield_suspend");
    const readyL = cx.fb.label("ayield_ready");
    cx.fb.cbr(`${s} != 0`, suspendL, readyL);
    cx.fb.block(suspendL);
    this.suspend(cx);
    cx.fb.br(readyL);
    cx.fb.block(readyL);
  }

  /**
   * Async `yield*`: as yield*, but through the async iterator protocol, each
   * inner result awaited, the inner values yielded without another await (14.4.14).
   */
  asyncYieldStar(cx: FnCtx, coro: Coro, iterable: string, at: Node): string {
    const fb = cx.fb;
    const hdl = coro.hdl;
    const what = this.module.cstring("");
    const it = fb.value("jsval", `jsos_async_iterator(${iterable}, ${what})`);
    const next = fb.value("jsval", `jsos_iterator_next_method(${it})`);
    const mode = fb.slot("astar_mode", "uint64_t");
    const received = fb.slot("astar_received");
    const result = fb.slot("astar_result");
    fb.emit(`${mode} = 0;`);
    fb.emit(`${received} = JS_UNDEFINED;`);
    const stepL = fb.label("astar_step");
    const missingL = fb.label("astar_missing");
    const calledL = fb.label("astar_called");
    const noThrowL = fb.label("astar_no_throw");
    const noReturnL = fb.label("astar_no_return");
    const endL = fb.label("astar_end");
    fb.block(stepL);
    const m = fb.value("uint64_t", mode);
    const r = fb.value("jsval", received);
    const res = fb.value("jsval", `jsos_async_star_call(${it}, ${next}, ${m}, ${r})`);
    fb.cbr(`${res} == JS_HOLE`, missingL, calledL);
    // No throw (close the inner iterator, then a TypeError) or no return (return from here).
    fb.block(missingL);
    fb.cbr(`${m} == ${RESUME_THROW}`, noThrowL, noReturnL);
    fb.block(noThrowL);
    this.asyncClose(cx, it);
    fb.emit("jsos_throw_no_throw_method();");
    fb.terminate("__builtin_unreachable();");
    fb.block(noReturnL);
    const rv = this.awaitValue(cx, r, at);
    this.exit(cx, 0, { k: "return", v: rv });
    // The inner result, awaited.
    fb.block(calledL);
    const inner = this.awaitValue(cx, res, at);
    const done = fb.value("int32_t", `jsos_iter_result_done(${inner})`);
    const val = fb.value("jsval", `jsos_iter_result_value(${inner})`);
    const doneL = fb.label("astar_done");
    const yieldL = fb.label("astar_yield");
    fb.cbr(`${done} != 0`, doneL, yieldL);
    fb.block(doneL);
    const m2 = fb.value("uint64_t", mode);
    const doneReturnL = fb.label("astar_done_return");
    const doneValueL = fb.label("astar_done_value");
    fb.cbr(`${m2} == ${RESUME_RETURN}`, doneReturnL, doneValueL);
    fb.block(doneReturnL);
    const rv2 = this.awaitValue(cx, val, at);
    this.exit(cx, 0, { k: "return", v: rv2 });
    fb.block(doneValueL);
    fb.emit(`${result} = ${val};`);
    fb.br(endL);
    // Not done: yield its value, and go round with how the generator is resumed.
    fb.block(yieldL);
    this.asyncYieldRaw(cx, coro, val);
    const m3 = fb.value("uint64_t", `jsos_resume_mode(${hdl})`);
    const v3 = fb.value("jsval", `jsos_resume_value(${hdl})`);
    fb.emit(`${mode} = ${m3};`);
    fb.emit(`${received} = ${v3};`);
    const unwrapL = fb.label("astar_unwrap");
    fb.cbr(`${m3} == ${RESUME_RETURN}`, unwrapL, stepL);
    // A return resumption awaits its value; if that rejects, it's a throw resumption.
    fb.block(unwrapL);
    const [h, landing] = this.enterTry(cx);
    cx.cleanups.push({ k: "handler", h, landing });
    let aw: string;
    try {
      aw = this.awaitValue(cx, v3, at);
    } finally {
      cx.cleanups.pop();
    }
    this.leaveTry(cx, h);
    fb.emit(`${received} = ${aw};`);
    fb.br(stepL);
    fb.block(landing);
    const e = fb.value("jsval", "jsos_caught()");
    fb.emit(`${mode} = ${RESUME_THROW};`);
    fb.emit(`${received} = ${e};`);
    fb.br(stepL);
    fb.block(endL);
    return fb.value("jsval", result);
  }

  /** AsyncIteratorClose for a normal completion: return() called and its result awaited (throws go on). */
  asyncClose(cx: FnCtx, it: string): void {
    const r = cx.fb.value("jsval", `jsos_async_close_start(${it})`);
    const awaitL = cx.fb.label("aclose_await");
    const endL = cx.fb.label("aclose_end");
    cx.fb.cbr(`${r} == JS_HOLE`, endL, awaitL);
    cx.fb.block(awaitL);
    const aw = this.awaitValue(cx, r, null);
    cx.fb.emit(`jsos_async_close_check(${aw});`);
    cx.fb.br(endL);
    cx.fb.block(endL);
  }

  /** AsyncIteratorClose for a throw completion: whatever return() or its awaited result throws is dropped. */
  asyncCloseQuietly(cx: FnCtx, it: string): void {
    const r = cx.fb.value("jsval", `jsos_async_close_quietly_start(${it})`);
    const awaitL = cx.fb.label("aclose_await");
    const endL = cx.fb.label("aclose_end");
    cx.fb.cbr(`${r} == JS_HOLE`, endL, awaitL);
    cx.fb.block(awaitL);
    const [h, landing] = this.enterTry(cx);
    cx.cleanups.push({ k: "handler", h, landing });
    try {
      this.awaitValue(cx, r, null);
    } finally {
      cx.cleanups.pop();
    }
    this.leaveTry(cx, h);
    cx.fb.br(endL);
    cx.fb.block(landing);
    cx.fb.emit("jsos_caught();");
    cx.fb.br(endL);
    cx.fb.block(endL);
  }

  /** The coroutine's frame and handle: the first thing such a function does. */
  coroBegin(cx: FnCtx, kind: CoroKind): void {
    cx.fb.coroutine = true;
    cx.coro = { kind, hdl: "F", ret: cx.fb.label("coro_ret") };
  }

  /** The body's own handler, around everything after this. */
  bodyHandler(cx: FnCtx): void {
    const [h, landing] = this.enterTry(cx);
    cx.cleanups.push({ k: "handler", h, landing });
  }

  asyncPrologue(cx: FnCtx): void {
    this.coroBegin(cx, "async");
    cx.fb.emit(`F->result = jsos_async_start(F);`);
    this.bodyHandler(cx);
  }

  // ---------------------------------------------------------------- generators
  //
  // A generator function is a coroutine too. Its parameters run when it's
  // called (a throw there is the call's), then it makes the generator object
  // and suspends; the ramp returns the object. next/return/throw
  // (kernel/runtime/src/generator.c) resume it, into the body, which has its
  // own handler (a throw out of the body marks the generator done and goes
  // on out of next()). A yield suspends, and on resuming reads how: with
  // throw, it throws there; with return, it returns from there, through the
  // finally blocks around it, which may yield again.

  generatorStart(cx: FnCtx): void {
    const coro = cx.coro!;
    const start = coro.kind === "asyncGenerator" ? "jsos_async_generator_start" : "jsos_generator_start";
    cx.fb.emit(`F->result = ${start}(F, ${P_CALLEE});`);
    cx.fb.suspend();
    this.bodyHandler(cx);
  }

  /**
   * Suspends the coroutine (whatever it's waiting for is set up), with the
   * function's handlers unlinked, and re-arms them once it's resumed.
   */
  suspend(cx: FnCtx): void {
    const handlers = cx.cleanups.filter((c): c is { k: "handler"; h: string; landing: string } => c.k === "handler");
    // Unlink them all: the top goes back to what it was below the outermost.
    this.leaveTry(cx, handlers[0].h);
    cx.fb.suspend();
    for (const { h, landing } of handlers) {
      const threw = this.armTry(cx, h);
      const next = cx.fb.label("rearmed");
      cx.fb.cbr(threw, landing, next);
      cx.fb.block(next);
    }
  }

  /** `yield v`: what next() is called with next, or a throw or return there. */
  yieldValue(cx: FnCtx, v: string, at: Node): string {
    const coro = cx.coro;
    if (coro?.kind === "asyncGenerator") return this.asyncYield(cx, coro, v, at);
    if (coro?.kind !== "generator") err(at, "yield outside a generator");
    cx.fb.emit(`jsos_yield(${coro.hdl}, ${v});`);
    this.suspend(cx);
    return this.resumption(cx, coro.hdl);
  }

  /** After a generator resumes at a yield: throw or return there, or the value it was given. */
  resumption(cx: FnCtx, hdl: string): string {
    const mode = cx.fb.value("uint64_t", `jsos_resume_mode(${hdl})`);
    const v = cx.fb.value("jsval", `jsos_resume_value(${hdl})`);
    const throwL = cx.fb.label("resume_throw");
    const returnL = cx.fb.label("resume_return");
    const nextL = cx.fb.label("resume_next");
    cx.fb.terminate(`switch (${mode}) { case ${RESUME_THROW}: goto ${throwL}; case ${RESUME_RETURN}: goto ${returnL}; default: goto ${nextL}; }`);
    cx.fb.block(throwL);
    cx.fb.emit(`jsos_throw(${v});`);
    cx.fb.terminate("__builtin_unreachable();");
    cx.fb.block(returnL);
    this.exit(cx, 0, { k: "return", v });
    cx.fb.block(nextL);
    return v;
  }

  /**
   * `yield* iterable`: the inner iterator's steps go out as the generator's
   * own, next/throw/return passed on (jsos_yield_star_step); its final value
   * is the expression's.
   */
  yieldStar(cx: FnCtx, iterable: string, at: Node): string {
    const coro = cx.coro;
    if (coro?.kind === "asyncGenerator") return this.asyncYieldStar(cx, coro, iterable, at);
    if (coro?.kind !== "generator") err(at, "yield outside a generator");
    const fb = cx.fb;
    const hdl = coro.hdl;
    const it = fb.value("jsval", `jsos_yield_star_iterator(${iterable})`);
    const next = fb.value("jsval", `jsos_iterator_next_method(${it})`);
    const mode = fb.slot("star_mode", "uint64_t");
    const received = fb.slot("star_received");
    fb.emit(`${mode} = 0;`);
    fb.emit(`${received} = JS_UNDEFINED;`);
    const stepL = fb.label("star_step");
    const yieldL = fb.label("star_yield");
    const doneL = fb.label("star_done");
    const returnL = fb.label("star_return");
    fb.block(stepL);
    const m = fb.value("uint64_t", mode);
    const r = fb.value("jsval", received);
    const outcome = fb.value("uint64_t", `jsos_yield_star_step(${hdl}, ${it}, ${next}, ${m}, ${r})`);
    fb.terminate(`switch (${outcome}) { case ${STAR_DONE}: goto ${doneL}; case ${STAR_RETURN}: goto ${returnL}; default: goto ${yieldL}; }`);
    fb.block(yieldL);
    this.suspend(cx);
    const m2 = fb.value("uint64_t", `jsos_resume_mode(${hdl})`);
    const r2 = fb.value("jsval", `jsos_resume_value(${hdl})`);
    fb.emit(`${mode} = ${m2};`);
    fb.emit(`${received} = ${r2};`);
    fb.br(stepL);
    fb.block(returnL);
    const v = fb.value("jsval", `jsos_resume_value(${hdl})`);
    this.exit(cx, 0, { k: "return", v });
    fb.block(doneL);
    return fb.value("jsval", `jsos_resume_value(${hdl})`);
  }

  asyncEpilogue(cx: FnCtx): void {
    // Falling off the end resolves the promise with undefined.
    this.exit(cx, 0, { k: "return", v: "JS_UNDEFINED" });
    const coro = cx.coro!;
    const first = cx.cleanups[0];
    if (first?.k !== "handler") throw new Error("the body's own handler is the first cleanup");
    cx.cleanups = [];
    // A throw nothing in the body caught rejects the promise, or, in a
    // generator, finishes it and goes on out.
    cx.fb.block(first.landing);
    const e = cx.fb.value("jsval", "jsos_caught()");
    if (coro.kind === "generator") {
      cx.fb.emit(`jsos_generator_throw(${coro.hdl}, ${e});`);
      cx.fb.terminate("__builtin_unreachable();");
    } else if (coro.kind === "asyncGenerator") {
      cx.fb.emit(`jsos_async_generator_fail(${coro.hdl}, ${e});`);
      cx.fb.br(coro.ret);
    } else {
      cx.fb.emit(`jsos_async_reject(${coro.hdl}, ${e});`);
      cx.fb.br(coro.ret);
    }
    cx.fb.block(coro.ret);
    cx.fb.emit("F->state = 0;");
    cx.fb.terminate("return;");
  }

  /** `await v`: what the promise v resolves to fulfils with, or a throw of what it rejects with. */
  awaitValue(cx: FnCtx, v: string, at: Node | null): string {
    const coro = cx.coro;
    if (!coro) err(at ?? 0, "top-level await is not supported yet");
    if (coro.kind === "generator") err(at ?? 0, "await in a generator");
    cx.fb.emit(`jsos_await(${coro.hdl}, ${v});`);
    this.suspend(cx);
    return cx.fb.value("jsval", `jsos_await_result(${coro.hdl})`);
  }

  /** super(...) with these arguments, in a derived constructor or an arrow in one: construct the parent, then bind `this` and run the fields. */
  superConstruct(cx: FnCtx, argc: string, argv: string): string {
    const [cls, nt] = this.superCallBindings(cx);
    const obj = cx.fb.value("jsval", `jsos_super_construct(${cls}, ${nt}, ${argc}, ${argv})`);
    return this.superBind(cx, cls, obj);
  }

  superCallBindings(cx: FnCtx): [string, string] {
    const cls = cx.lookup(ACTIVE_FN);
    const nt = cx.lookup(NEW_TARGET);
    if (!cls || !nt) throw new Error("super() outside a derived constructor");
    return [readBinding(cx.fb, cls), readBinding(cx.fb, nt)];
  }

  superBind(cx: FnCtx, cls: string, obj: string): string {
    const self = cx.lookup("this")!;
    const old = readBinding(cx.fb, self);
    const bound = cx.fb.value("jsval", `jsos_super_bind(${cls}, ${obj}, ${old})`);
    writeBinding(cx.fb, self, bound);
    return bound;
  }

  /** `this`, checked in derived constructors (and arrows in them), where it isn't bound before super(). */
  thisValue(cx: FnCtx): string {
    const b = cx.lookup("this");
    if (!b) return "JS_UNDEFINED"; // top-level code of a module
    const v = readBinding(cx.fb, b);
    if (b.init === "unknown") this.checkHole(cx, v, "this");
    return v;
  }

  // ---------------------------------------------------------------- hooks
  // Filled in by typed.ts, numeric.ts, inline.ts and purity.ts.

  numericBindings(
    _visit: (v: NumericVisitor) => void,
    _excluded: (sym: Sym) => boolean,
    _assumed: Set<Sym>,
    _views: Set<Sym>,
  ): NumericResult {
    return { decls: new Set(), ranges: new Map(), params: new Set() };
  }

  /** The names of a function that always hold numbers (numeric.ts). */
  numericFn(src: FnSrc, assumed: Set<Sym>, views: Set<Sym>): NumericResult {
    return this.numericBindings(
      (v) => {
        if (src.params) v.params(src.params);
        const b = src.body;
        if (b?.k === "block") v.body(b.body);
        else if (b?.k === "expr") v.expression(b.e);
        else if (b?.k === "fields") for (const f of b.fields) if (f.value) v.expression(f.value);
      },
      (sym) => this.excluded(sym),
      assumed,
      views,
    );
  }

  findNumFns(): void {}
  isInlinable(_f: Node): boolean {
    return false;
  }
  isSimple(_f: Node): boolean {
    return false;
  }
  attachModuleViews(_cx: FnCtx, _src: FnSrc): Set<Sym> {
    return new Set();
  }
  versionParams(_src: FnSrc, _body: Node): [string[], string[]] {
    return [[], []];
  }
  indexesInLoop(_body: Node, _views: string[]): boolean {
    return false;
  }
  versionedBody(_cx: FnCtx, _src: FnSrc, _views: string[], _nums: string[], _stmts: Node[], _small: boolean): void {
    throw new Error("versioned bodies come with typed.ts");
  }
}

/** How numeric.ts walks a function's own code. */
export interface NumericVisitor {
  statements(stmts: Node[]): void;
  params(p: Node[]): void;
  body(b: Node): void;
  expression(e: Node): void;
}

/** What numeric.ts finds. */
export interface NumericResult {
  /** The declarations (binding identifiers' starts) of the numeric bindings. */
  decls: Set<number>;
  /** For the numeric `let`s whose values are always integers within known bounds, those bounds. */
  ranges: Map<number, [number, number]>;
  /** The assumed parameters every assignment keeps numbers. */
  params: Set<Sym>;
}

/** The typed array constructors, by `jsos_ta_kind` (kernel/runtime/src/object.h). */
export const TA_NAMES = [
  "Int8Array", "Uint8Array", "Uint8ClampedArray", "Int16Array", "Uint16Array", "Int32Array", "Uint32Array",
  "Float32Array", "Float64Array",
];

export function unitsOf(s: string): number[] {
  const out: number[] = new Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export function topLevelFunction(stmt: Node): Node | null {
  if (stmt.type === "FunctionDeclaration") return stmt;
  if (stmt.type === "ExportNamedDeclaration" && stmt.declaration?.type === "FunctionDeclaration") return stmt.declaration;
  return null;
}

/**
 * `let`/`const` names declared directly by `stmt` (also via `export`),
 * with whether each is `const`. Classes are mutable bindings, like `let`.
 */
export function lexicalNames(stmt: Node): [Node, string, boolean][] {
  const d = stmt.type === "ExportNamedDeclaration" ? stmt.declaration : stmt;
  if (!d) return [];
  if (d.type === "ClassDeclaration" && d.id) return [[d.id, d.id.name, false]];
  if (d.type !== "VariableDeclaration" || d.kind === "var") return [];
  const constant = d.kind === "const";
  const out: [Node, string, boolean][] = [];
  for (const dd of d.declarations) for (const id of patternIds(dd.id)) out.push([id, id.name, constant]);
  return out;
}

/** Declare every `var` in `stmts` (not inside nested functions) in the function scope, initialised to `undefined`. Parameters keep their value. */
export function hoistVars(cx: FnCtx, stmts: Node[], except: Set<string> = new Set()): void {
  for (const [id, name] of varNames(stmts)) {
    if (except.has(name)) continue;
    const scope = cx.scopes[cx.fnScope];
    if (scope.has(name)) continue;
    // Declared into the function scope, which is innermost here. A numeric
    // one is never read before it's given a number (numeric.ts), so its
    // slot needn't hold undefined.
    const numeric = cx.numeric.has(id.start);
    const b = cx.newBinding(name, false, "yes", numeric, id);
    if (!b.numeric) writeBinding(cx.fb, b, "JS_UNDEFINED");
    scope.set(name, b);
  }
}

/** Names declared with `var` anywhere in `stmts`, not inside nested functions. */
export function varNames(stmts: Node[]): [Node, string][] {
  const out: [Node, string][] = [];
  const decl = (v: Node | null) => {
    if (v?.type !== "VariableDeclaration" || v.kind !== "var") return;
    for (const d of v.declarations) for (const id of patternIds(d.id)) out.push([id, id.name]);
  };
  const go = (s: Node | null): void => {
    if (!s) return;
    switch (s.type) {
      case "VariableDeclaration":
        decl(s);
        break;
      case "ExportNamedDeclaration":
        decl(s.declaration);
        break;
      case "BlockStatement":
        s.body.forEach(go);
        break;
      case "IfStatement":
        go(s.consequent);
        go(s.alternate);
        break;
      case "WhileStatement":
      case "DoWhileStatement":
      case "LabeledStatement":
        go(s.body);
        break;
      case "ForStatement":
        decl(s.init);
        go(s.body);
        break;
      case "ForInStatement":
      case "ForOfStatement":
        decl(s.left);
        go(s.body);
        break;
      case "SwitchStatement":
        for (const c of s.cases) c.consequent.forEach(go);
        break;
      case "TryStatement":
        s.block.body.forEach(go);
        if (s.handler) s.handler.body.body.forEach(go);
        if (s.finalizer) s.finalizer.body.forEach(go);
        break;
    }
  };
  stmts.forEach(go);
  return out;
}

export function isLoop(stmt: Node): boolean {
  switch (stmt.type) {
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
      return true;
  }
  return false;
}

/**
 * The module `specifier` (relative, `.js`) names, imported by module
 * `from`: module IDs are paths without `.js`, relative to the program's root.
 */
export function resolveModule(from: string, specifier: string): string | null {
  if (!(specifier.startsWith("./") || specifier.startsWith("../"))) return null;
  if (!specifier.endsWith(".js")) return null;
  const parts = from.split("/");
  parts.pop(); // the importing module's own name
  for (const p of specifier.slice(0, -3).split("/")) {
    if (p === "." || p === "") continue;
    if (p === "..") {
      if (parts.length === 0) return null;
      parts.pop();
    } else parts.push(p);
  }
  return parts.join("/");
}
