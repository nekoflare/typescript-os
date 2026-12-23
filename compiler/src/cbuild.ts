// Builders of the C jsosc writes: a module (its data, its functions) and
// the functions in it, as straight-line code with labels and gotos, the way
// codegen thinks of it (blocks, branches, values computed once each).
//
// Values are locals (`_tN`) assigned once, slots are locals (`_sN_name`)
// read and written; both are declared at the top of the function. An async
// function or generator (a coroutine) keeps its slots, and the values that
// live from one block into another, in its frame on the heap instead
// (`F->...`), which the collector scans conservatively: a suspension
// returns from the function, and a resumption jumps back to where it left
// off (`goto *F->state`), with nothing on the stack but its own frame.
import type { Loc } from "./debug.ts";
import { CELL_BIGINT, CELL_STATIC, CELL_STR16, CELL_STR8 } from "./value.ts";

/** `s` as the body of a C string literal (its UTF-8 bytes). */
export function cString(s: string): string {
  let out = "";
  for (const b of new TextEncoder().encode(s)) {
    if (b >= 0x20 && b < 0x7f && b !== 0x22 && b !== 0x5c && b !== 0x3f) out += String.fromCharCode(b);
    else out += "\\" + b.toString(8).padStart(3, "0");
  }
  return out;
}

/**
 * A name made of parts, as a C identifier: letters and digits stay, `_` is
 * `__`, anything else `_` and the four hex digits of its code unit; the
 * parts are separated by `_Z` (which none of that makes, read left to
 * right). tools/hot.py reads them back.
 */
export function mangle(prefix: string, ...parts: string[]): string {
  let out = prefix;
  for (const p of parts) {
    out += "_Z";
    for (let i = 0; i < p.length; i++) {
      const c = p.charCodeAt(i);
      if ((c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a)) out += p[i];
      else if (c === 0x5f) out += "__";
      else out += "_" + c.toString(16).padStart(4, "0");
    }
  }
  return out;
}

/** FNV-1a over the code units' bytes, 64 bits: names string literals by their contents. */
function fnv1a64(units: number[]): string {
  let h = 0xcbf29ce484222325n;
  for (const u of units) {
    for (const b of [u & 0xff, u >> 8]) h = ((h ^ BigInt(b)) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h.toString(16).padStart(16, "0");
}

/** What was `static` in a module split into files (finishParts). */
const HIDDEN = '__attribute__((visibility("hidden")))';

export class ModuleBuilder {
  private readonly data: string[] = [];
  private readonly prototypes: string[] = [];
  private readonly globals: string[] = [];
  private readonly functions: string[] = [];
  private readonly cstrings = new Map<string, string>();
  private readonly jsStrings = new Map<string, string>();
  /** The string literals' cells, in the order they were made. */
  private readonly jsStringNames: string[] = [];
  private readonly bigints = new Map<string, string>();
  /** The files `#line` names, by Loc.file (`-g`). */
  files: string[] | null = null;

  /** A NUL-terminated C string constant: its name. */
  cstring(s: string): string {
    let name = this.cstrings.get(s);
    if (!name) {
      name = `jss_${this.cstrings.size}`;
      this.data.push(`static const char ${name}[] = "${cString(s)}";`);
      this.cstrings.set(s, name);
    }
    return name;
  }

  /**
   * A JS string constant: a static string cell (kernel/runtime/src/jsstring.c)
   * holding these code units; its name. Writable: the runtime may flag it as
   * the interned string for its contents.
   *
   * Named by its contents and weak, so every module with the same literal
   * links to one cell: literals are interned by address
   * (jsos_intern_literals), and a second cell with the same contents would
   * not be the canonical string.
   */
  jsString(units: number[]): string {
    const key = units.join(",");
    let name = this.jsStrings.get(key);
    if (name) return name;
    name = `jsstr_${units.length}_${fnv1a64(units)}`;
    // Latin-1 when every unit fits: the runtime relies on this (jsstring.c).
    const latin1 = units.every((u) => u <= 0xff);
    const ty = latin1 ? "uint8_t" : "uint16_t";
    const kind = latin1 ? CELL_STR8 : CELL_STR16;
    const items = units.length ? `{${units.join(",")}}` : "{}";
    this.data.push(
      `__attribute__((weak, aligned(16))) struct { jsos_cell header; ${ty} units[${units.length}]; } ${name} = ` +
        `{{${kind}, ${CELL_STATIC}, ${units.length}}, ${items}};`,
    );
    this.jsStrings.set(key, name);
    this.jsStringNames.push(name);
    return name;
  }

  /**
   * A BigInt constant: a static cell (kernel/runtime/src/bigint.h) of this
   * magnitude (32-bit limbs, least significant first, no zero on top).
   * BigInts are compared by value, so each module may have its own.
   */
  jsBigint(limbs: number[]): string {
    const key = limbs.join(",");
    let name = this.bigints.get(key);
    if (name) return name;
    name = `jsbig_${this.bigints.size}`;
    const n = limbs.length;
    this.data.push(
      `static const struct { jsos_cell header; uint32_t neg, len; uint32_t limbs[${n}]; } __attribute__((aligned(16))) ${name} = ` +
        `{{${CELL_BIGINT}, ${CELL_STATIC}, ${8 + 4 * n}}, 0, ${n}, {${limbs.map((l) => `${l >>> 0}u`).join(",")}}};`,
    );
    this.bigints.set(key, name);
    return name;
  }

  /** A declaration all of the module's code sees (functions, globals defined later). */
  prototype(text: string): void {
    this.prototypes.push(text);
  }

  addGlobal(text: string): void {
    this.globals.push(text);
  }

  addFunction(text: string): void {
    this.functions.push(text);
  }

  /**
   * The module's C as several files, for compilers that can't take it in
   * one (GCC's memory, on a module of megabytes): each about `size` bytes
   * of functions. What was `static` is hidden instead, so the files see
   * each other's; the first defines the module's data and globals (and its
   * trailer), the rest declare them. Built as one object (`ld -r` of the
   * files' objects, then `objcopy --localize-hidden`), it has the names one
   * file's object would have. One file is `finish()`'s.
   */
  finishParts(trailer: string[], size: number): string[] {
    const total = this.functions.reduce((n, f) => n + f.length, 0);
    if (total <= size) return [this.finish(trailer)];
    // Every top-level `static` of a text (a coroutine's text defines its
    // body and its ramp), but `static inline`'s: hidden, an inline
    // definition would have no external one.
    const hidden = (text: string) => text.replace(/^static (?!inline )/gm, `${HIDDEN} `);
    // A definition's declaration: its declarator, `extern` (an alias's
    // too: an alias is a definition).
    const declaration = (text: string) => {
      const eq = text.indexOf(" = ");
      let declarator = (eq < 0 ? text.replace(/;\s*$/, "") : text.slice(0, eq)).trim();
      declarator = declarator.replace(/ __attribute__\(\(alias\("[^"]*"\)\)\)/, "").replace(/^extern /, "");
      return `extern ${hidden(declarator)};`;
    };
    // Prototypes are declarations, but for the variables defined with them
    // (a top-level binding's global, defined before any function uses it).
    const defines = (text: string) => text.includes(" = ");
    // Every function's prototype (a text may define more than one: a
    // coroutine's body and its ramp), as files call each other's.
    const prototypes: string[] = [];
    for (const f of this.functions)
      for (const line of f.split("\n"))
        if (/^\S.*\) \{$/.test(line) && !line.startsWith("static inline")) prototypes.push(`${hidden(line.slice(0, -2))};`);
    const literals = this.literalsTable();
    const head = `// Generated by jsosc.\n#include "compiled.h"\n\n`;
    const shared = [...this.prototypes.filter((p) => !defines(p)).map(hidden), ...prototypes].join("\n");

    let first = head;
    for (const d of this.data) first += hidden(d) + "\n";
    for (const p of this.prototypes) if (defines(p)) first += hidden(p) + "\n";
    first += "\n" + shared + "\n\n";
    for (const g of this.globals) first += hidden(g) + "\n";
    first += "\n" + hidden(literals) + "\n\n";
    for (const t of trailer) first += hidden(t) + "\n";
    let rest = head;
    for (const d of this.data) rest += declaration(d) + "\n";
    for (const p of this.prototypes) if (defines(p)) rest += declaration(p) + "\n";
    rest += "\n" + shared + "\n\n";
    for (const g of this.globals) rest += declaration(g) + "\n";
    rest += "\n" + declaration(literals) + "\n\n";

    const files = [first];
    let part: string[] = [];
    let at = 0;
    for (const f of this.functions) {
      part.push(hidden(f));
      at += f.length;
      if (at >= size) {
        files.push(rest + part.join("\n\n") + "\n");
        part = [];
        at = 0;
      }
    }
    if (part.length) files.push(rest + part.join("\n\n") + "\n");
    return files;
  }

  /** Every string literal, for jsos_intern_literals: the count, then the cells. */
  private literalsTable(): string {
    const n = this.jsStringNames.length;
    let out = `static const uint64_t jsos_literals[${n + 1}] __attribute__((aligned(8))) = {${n}`;
    for (const s of this.jsStringNames) out += `, (uint64_t)(uintptr_t)&${s}`;
    return out + "};";
  }

  finish(trailer: string[] = []): string {
    let out = "// Generated by jsosc.\n#include \"compiled.h\"\n\n";
    for (const d of this.data) out += d + "\n";
    out += "\n";
    for (const p of this.prototypes) out += p + "\n";
    out += "\n";
    for (const g of this.globals) out += g + "\n";
    out += `\n${this.literalsTable()}\n\n`;
    out += this.functions.join("\n\n");
    out += "\n";
    for (const t of trailer) out += t + "\n";
    return out;
  }

  /** The module's C as a driver's (sdk.ts): `tables` are what its functions use, `run` comes after them. */
  finishSdk(tables: string, run: string): string {
    const lines = (l: string[]): string => l.map((x) => x + "\n").join("");
    return `// Generated by jsosc.\n#include "tsos.h"\n\n${lines(this.data)}\n${tables}\n${lines(this.prototypes)}\n${lines(this.globals)}\n${this.functions.join("\n\n")}\n\n${run}`;
  }
}

/** A line of a function's body, and the block it's in. */
interface Line {
  text: string;
  block: number;
  /** `#line`: no names in it to put in the frame. */
  directive?: boolean;
}

/** A C type values and slots can have. */
export type CType =
  | "jsval"
  | "double"
  | "float"
  | "int"
  | "int8_t"
  | "uint8_t"
  | "int16_t"
  | "uint16_t"
  | "int32_t"
  | "uint32_t"
  | "int64_t"
  | "uint64_t"
  | "void *"
  | "jsos_code";

/** What a function's parameters are called in its body. */
export const P_CALLEE = "p_callee";
export const P_SELF = "p_self";
export const P_ARGC = "p_argc";
export const P_ARGV = "p_argv";
export const FN_PARAMS = `jsval ${P_CALLEE}, jsval ${P_SELF}, uint64_t ${P_ARGC}, const jsval *${P_ARGV}`;

export class FunctionBuilder {
  /** The function's C name. */
  readonly name: string;
  /** What comes before the name: `static jsval`, `void`, ... */
  private readonly ret: string;
  private readonly params: string;
  /**
   * An async function or generator: its body is `void NAME_co(void *)` over
   * a frame, and NAME, the ramp, makes the frame and runs it to the first
   * suspension (cbuild's comment at the top).
   */
  coroutine = false;
  /** Visible outside the module (`jsos_main`, a module's evaluation function). */
  external = false;
  private readonly decls = new Map<string, { type: string; volatile: boolean; dims?: number }>();
  /** Values: their type, and the block that computes them. */
  private readonly values = new Map<string, { type: string; block: number }>();
  private readonly prelude_: Line[] = [];
  private readonly body: Line[] = [];
  private nextId = 0;
  private terminated = false;
  private blockIndex = 0;
  private suspensions = 0;
  /** How many loops what's emitted now is in: there the fast paths are inlined (hot code), elsewhere called. */
  hot = 0;
  /** Where what's emitted now comes from (`-g`). */
  loc: Loc | null = null;
  private lastLoc: string | null = null;
  private readonly files: string[] | null;

  constructor(name: string, ret: string, params: string, files: string[] | null) {
    this.name = name;
    this.ret = ret;
    this.params = params;
    this.files = files;
  }

  private id(): number {
    return this.nextId++;
  }

  label(hint: string): string {
    return `L${this.id()}_${hint.replace(/[^A-Za-z0-9_]/g, "_")}`;
  }

  /** A slot: a variable of the function, its own each call. */
  slot(hint: string, type: CType = "jsval", vol = false): string {
    const name = `_s${this.id()}_${hint.replace(/[^A-Za-z0-9]/g, "_").slice(0, 24)}`;
    this.decls.set(name, { type, volatile: vol });
    return name;
  }

  /** An array of `n` jsvals (call arguments): its name, which is its address. */
  array(hint: string, n: number, type: CType = "jsval"): string {
    const name = `_a${this.id()}_${hint.replace(/[^A-Za-z0-9]/g, "_")}`;
    this.decls.set(name, { type, volatile: false, dims: n });
    return name;
  }

  private dbg(into: Line[]): void {
    if (!this.files || !this.loc) return;
    const key = `${this.loc.file}:${this.loc.line}`;
    if (key === this.lastLoc) return;
    this.lastLoc = key;
    const file = this.files[this.loc.file] ?? "?";
    into.push({ text: `#line ${this.loc.line} "${cString(file)}"`, block: this.blockIndex, directive: true });
  }

  /** `tN = expr` at the start of the function, where it runs once per call. */
  prelude(type: CType, expr: string): string {
    const t = `_t${this.id()}`;
    this.values.set(t, { type, block: -1 });
    this.prelude_.push({ text: `${t} = ${expr};`, block: -1 });
    return t;
  }

  /** A statement (`;` included). */
  emit(stmt: string): void {
    // Code after a terminator is unreachable, but it's a block of its own.
    if (this.terminated) this.block(this.label("dead"));
    this.dbg(this.body);
    // The fast paths are inlined in hot code, called elsewhere (compiled.h).
    if (this.hot === 0) stmt = stmt.replace(/\bjsosf_/g, "jsosn_");
    this.body.push({ text: stmt, block: this.blockIndex });
  }

  /** `tN = expr;`: tN. */
  value(type: CType, expr: string): string {
    const t = `_t${this.id()}`;
    this.emit(`${t} = ${expr};`);
    this.values.set(t, { type, block: this.blockIndex });
    return t;
  }

  isTerminated(): boolean {
    return this.terminated;
  }

  terminate(stmt: string): void {
    this.emit(stmt);
    this.terminated = true;
  }

  /** `goto label` (the current block's end). */
  br(label: string): void {
    this.terminate(`goto ${label};`);
  }

  /** `if (cond) goto t; else goto f;`. */
  cbr(cond: string, t: string, f: string): void {
    this.terminate(`if (${cond}) goto ${t}; else goto ${f};`);
  }

  /** Starts a new block, falling through from the current one if it is open. */
  block(label: string): void {
    this.blockIndex++;
    this.body.push({ text: `${label}: __attribute__((unused));`, block: this.blockIndex });
    this.terminated = false;
  }

  /**
   * Suspends a coroutine: returns from the body, to be resumed after this
   * point (`goto *F->state`).
   */
  suspend(): void {
    const resume = this.label("resume");
    this.emit(`F->state = &&${resume};`);
    this.terminate("return;");
    this.block(resume);
    this.suspensions++;
  }

  /**
   * The function's C: with `tail` as the last statement if the code didn't
   * end. A coroutine's ramp runs `ramp` (its stack check) first; its result
   * is the frame's `result`, which the body sets.
   */
  finish(tail: string, ramp = ""): string {
    if (!this.terminated) {
      this.dbg(this.body);
      this.body.push({ text: tail, block: this.blockIndex });
    }
    const linkage = this.external ? "" : "static ";
    const line = (l: Line): string => (l.directive ? l.text : "  " + l.text);
    if (!this.coroutine) {
      let out = `${linkage}JSOSC_FN ${this.ret} ${this.name}(${this.params}) {\n`;
      out += this.declarations(this.decls, this.values);
      for (const l of this.prelude_) out += line(l) + "\n";
      for (const l of this.body) out += line(l) + "\n";
      return out + "}";
    }
    // Which values live from one block into another: those go in the frame.
    const crossing = new Set<string>();
    for (const l of [...this.prelude_, ...this.body]) {
      if (l.directive) continue;
      for (const m of l.text.matchAll(/\b_t\d+\b/g)) {
        const v = this.values.get(m[0]);
        if (v && v.block !== l.block) crossing.add(m[0]);
      }
    }
    const frameValues = new Map([...this.values].filter(([n]) => crossing.has(n)));
    const localValues = new Map([...this.values].filter(([n]) => !crossing.has(n)));
    const inFrame = new Set<string>([...this.decls.keys(), ...frameValues.keys(), P_CALLEE, P_SELF, P_ARGC, P_ARGV]);
    const rewrite = (l: Line): string =>
      l.directive ? l.text : "  " + l.text.replace(/\b(_[tsa]\d+\w*|p_callee|p_self|p_argc|p_argv)\b/g, (n) => (inFrame.has(n) ? `F->${n}` : n));
    const frame = `struct ${this.name}_frame`;
    let out = `${frame} {\n  void (*resume)(void *);\n  void *state;\n  jsval result;\n`;
    out += `  jsval ${P_CALLEE}, ${P_SELF};\n  uint64_t ${P_ARGC};\n  const jsval *${P_ARGV};\n`;
    out += this.declarations(this.decls, frameValues).replace(/^ {2}/gm, "  ");
    out += "};\n";
    out += `static JSOSC_FN void ${this.name}_co(void *hdl) {\n  ${frame} *F = hdl;\n`;
    out += this.declarations(new Map(), localValues);
    if (this.suspensions) out += "  if (F->state) goto *F->state;\n";
    for (const l of this.prelude_) out += rewrite(l) + "\n";
    for (const l of this.body) out += rewrite(l) + "\n";
    out += "}\n";
    out += `${linkage}${this.ret} ${this.name}(${this.params}) {\n${ramp}`;
    out += `  ${frame} *F = jsos_coro_alloc(sizeof *F);\n  F->resume = ${this.name}_co;\n`;
    out += `  F->${P_CALLEE} = ${P_CALLEE};\n  F->${P_SELF} = ${P_SELF};\n  F->${P_ARGC} = ${P_ARGC};\n  F->${P_ARGV} = ${P_ARGV};\n`;
    out += `  ${this.name}_co(F);\n  return F->result;\n}`;
    return out;
  }

  private declarations(
    decls: Map<string, { type: string; volatile: boolean; dims?: number }>,
    values: Map<string, { type: string }>,
  ): string {
    let out = "";
    for (const [n, d] of decls) out += `  ${d.volatile ? "volatile " : ""}${d.type} ${n}${d.dims !== undefined ? `[${d.dims}]` : ""};\n`;
    const byType = new Map<string, string[]>();
    for (const [n, v] of values) {
      const list = byType.get(v.type) ?? [];
      list.push(n);
      byType.set(v.type, list);
    }
    for (const [ty, names] of byType) {
      for (let i = 0; i < names.length; i += 16) {
        const chunk = names.slice(i, i + 16);
        out += `  ${ty} ${chunk.map((n) => (ty.endsWith("*") ? "*" + n : n)).join(", ").replace(/^\*/, "")};\n`;
      }
    }
    return out;
  }
}
