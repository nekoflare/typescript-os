// Inline assembly: `asm` from "jsos:intrinsics", which compiles to GNU C's
// extended asm (and file-scope asm), so that what takes an instruction
// needs no C of its own.
//
//   asm(template, { out, in, inout, clobber })          GNU's `asm`
//   asm.volatile(template, { out, in, inout, clobber }) `asm volatile`
//   asm.goto(template, { in, clobber, labels })         `asm goto`
//   asm.global(template)                                file-scope asm
//
// Operands are named (`%[name]` in the template, modifiers as GNU has them:
// `%b[v]`, `%w[p]`, `%l[label]`): `out: { name: [constraint, type] }`,
// `in: { name: [constraint, type, value] }`, `inout: { name: [constraint,
// type, value] }` (`+` constraints, read and written). Constraints pass
// through to the C as they are, early clobbers and matching ones included;
// `{reg}` (`=&{x0}`, `+{r10}`) puts the operand in that register, as GNU's
// explicit register variables do.
// The call gives the outputs, by name, in an object (`asm(...).name` and
// `const { a, b } = asm(...)` take them without one); asm.goto gives the
// label it went to, or undefined if it fell through.
//
// Types are C's: u8 u16 u32 u64 i8 i16 i32 i64 (from numbers, modulo 2^n
// after truncation; to numbers, exact below 2^53), f32 f64, and ptr (a
// number, or an ArrayBuffer's, a SharedArrayBuffer's or a view's data; to
// a number). Templates, constraints, types, clobbers and labels are
// literals: what's known when compiling.
import { type Node, literalKind, strip } from "./ast.ts";
import { cString } from "./cbuild.ts";
import type { Arch } from "./arch.ts";
import { type FnCtx, Compiler, err } from "./codegen.ts";

declare module "./codegen.ts" {
  interface Compiler {
    /** `asm.x(...)` as a statement at the module's top level: file-scope asm (asm.global). */
    asmGlobal(cx: FnCtx, call: Node): boolean;
    /** `asm(...)`'s outputs as C values (no object), by name. */
    asmOutputs(cx: FnCtx, call: Node, variant: string): Map<string, string>;
    /** Whether `e` is a call of asm (or asm.volatile) with outputs. */
    isAsmCall(cx: FnCtx, e: Node): string | null;
  }
}

const TYPES: Record<string, { c: string; float?: boolean; signed?: boolean; ptr?: boolean }> = {
  u8: { c: "uint8_t" },
  u16: { c: "uint16_t" },
  u32: { c: "uint32_t" },
  u64: { c: "uint64_t" },
  i8: { c: "int8_t", signed: true },
  i16: { c: "int16_t", signed: true },
  i32: { c: "int32_t", signed: true },
  i64: { c: "int64_t", signed: true },
  f32: { c: "float", float: true },
  f64: { c: "double", float: true },
  ptr: { c: "void *", ptr: true },
};

/** A string known when compiling: a literal, a template without substitutions, or `+` of them. */
function literalString(e: Node): string | null {
  e = strip(e);
  if (literalKind(e) === "string") return e.value;
  if (e.type === "TemplateLiteral" && e.expressions.length === 0) return e.quasis[0].value.cooked;
  if (e.type === "BinaryExpression" && e.operator === "+") {
    const l = literalString(e.left);
    const r = literalString(e.right);
    return l !== null && r !== null ? l + r : null;
  }
  return null;
}

function mustString(e: Node, what: string): string {
  const s = literalString(e);
  if (s === null) err(e, `asm: ${what} must be a string literal`);
  return s;
}

/** The key of a property of an operand object, as a C identifier (GNU's symbolic names). */
function operandName(p: Node): string {
  if (p.type !== "Property" || p.kind !== "init" || p.method || p.computed) err(p, "asm: operands are `name: [...]` properties");
  const name = p.key.type === "Identifier" ? p.key.name : literalKind(p.key) === "string" ? p.key.value : null;
  if (name === null || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) err(p.key, "asm: an operand's name is a C identifier");
  return name;
}

interface Operand {
  name: string;
  constraint: string;
  type: string;
  value: Node | null;
}

interface Spec {
  template: string;
  outs: Operand[];
  ins: Operand[];
  inouts: Operand[];
  clobbers: string[];
  labels: string[];
  /** The operands with values, in source order (how they're evaluated). */
  order: Operand[];
}

function parseSpec(call: Node, variant: string): Spec {
  const args: Node[] = call.arguments;
  if (args.length < 1 || args.length > 2 || args.some((a) => a.type === "SpreadElement")) {
    err(call, "asm: (template, operands) is what it takes");
  }
  const spec: Spec = { template: mustString(args[0], "the template"), outs: [], ins: [], inouts: [], clobbers: [], labels: [], order: [] };
  const ops = args[1] ? strip(args[1]) : null;
  if (!ops) return spec;
  if (ops.type !== "ObjectExpression") err(ops, "asm: the operands are an object literal");
  for (const part of ops.properties) {
    if (part.type !== "Property" || part.computed || part.kind !== "init" || part.method) err(part, "asm: the operands are `out`, `in`, `inout`, `clobber` and `labels`");
    const key = part.key.type === "Identifier" ? part.key.name : literalKind(part.key) === "string" ? part.key.value : null;
    const v = strip(part.value);
    switch (key) {
      case "out":
      case "in":
      case "inout": {
        if (v.type !== "ObjectExpression") err(v, `asm: \`${key}\` is an object literal of operands`);
        for (const p of v.properties) {
          const name = operandName(p);
          const a = strip(p.value);
          const n = key === "out" ? 2 : 3;
          if (a.type !== "ArrayExpression" || a.elements.length !== n || a.elements.some((e: Node | null) => !e || e.type === "SpreadElement")) {
            err(p.value, key === "out" ? "asm: an output is [constraint, type]" : "asm: an input is [constraint, type, value]");
          }
          const constraint = mustString(a.elements[0], "a constraint");
          const type = mustString(a.elements[1], "a type");
          if (!TYPES[type]) err(a.elements[1], `asm: no type \`${type}\` (there are ${Object.keys(TYPES).join(", ")})`);
          const op: Operand = { name, constraint, type, value: n === 3 ? a.elements[2] : null };
          if (key === "out") {
            if (!constraint.startsWith("=")) err(a.elements[0], "asm: an output's constraint starts with `=` (`+` ones are `inout`)");
            spec.outs.push(op);
          } else if (key === "in") {
            if (constraint.startsWith("=") || constraint.startsWith("+")) err(a.elements[0], "asm: an input's constraint has no `=` or `+`");
            spec.ins.push(op);
          } else {
            if (!constraint.startsWith("+")) err(a.elements[0], "asm: an inout's constraint starts with `+`");
            spec.inouts.push(op);
          }
          if (op.value) spec.order.push(op);
        }
        break;
      }
      case "clobber":
      case "labels": {
        if (v.type !== "ArrayExpression") err(v, `asm: \`${key}\` is an array of strings`);
        const list = v.elements.map((e: Node | null) => {
          if (!e || e.type === "SpreadElement") err(v, `asm: \`${key}\` is an array of strings`);
          return mustString(e, key === "labels" ? "a label" : "a clobber");
        });
        if (key === "clobber") spec.clobbers = list;
        else {
          for (const l of list) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(l)) err(v, `asm: label \`${l}\` isn't a C identifier`);
          spec.labels = list;
        }
        break;
      }
      default:
        err(part.key, "asm: the operands are `out`, `in`, `inout`, `clobber` and `labels`");
    }
  }
  const names = [...spec.outs, ...spec.ins, ...spec.inouts].map((o) => o.name);
  const dup = names.find((n, i) => names.indexOf(n) !== i);
  if (dup) err(ops, `asm: operand \`${dup}\` is named twice`);
  if (variant === "goto") {
    if (spec.outs.length || spec.inouts.length) err(ops, "asm.goto: no outputs (it gives the label it went to)");
    if (!spec.labels.length) err(ops, "asm.goto: `labels` names where it can go");
  } else if (spec.labels.length) {
    err(ops, "asm: `labels` are asm.goto's");
  }
  return spec;
}

/** A JS value as an operand of `type`. */
function toC(type: string, v: string): string {
  const t = TYPES[type];
  if (t.ptr) return `jsosc_asm_ptr(${v})`;
  if (t.float) return `(${t.c})jsosf_to_double(${v})`;
  return `(${t.c})jsosc_asm_int(${v})`;
}

/** An operand of `type` as a JS value. */
function fromC(type: string, v: string): string {
  const t = TYPES[type];
  if (t.ptr) return `jsosc_box((double)(uintptr_t)${v})`;
  return `jsosc_box((double)${v})`;
}

const proto = Compiler.prototype;

/** A constraint naming one register, `{x0}` (GNU's explicit register variables): its modifiers and the register. */
function explicitRegister(constraint: string): [string, string] | null {
  const m = /^([=+&]*)\{([A-Za-z0-9_$.]+)\}$/.exec(constraint);
  return m ? [m[1], m[2]] : null;
}

/** The constraint of a register variable of `type` on `arch`: a general register's or a floating-point one's. */
function registerClass(arch: Arch, type: string): string {
  if (!TYPES[type].float) return "r";
  return arch === "x86_64" ? "x" : arch === "aarch64" ? "w" : "f";
}

/** The C of one asm statement (the operands' values in `values`, outputs in `outs`), and its labels. */
function emitAsm(cx: FnCtx, arch: Arch, spec: Spec, variant: string, values: Map<string, string>, outs: Map<string, string>): Map<string, string> {
  const fb = cx.fb;
  // Operands in a register of their own are register variables, in a
  // block around the statement: in before, out after.
  const before: string[] = [];
  const after: string[] = [];
  const operand = (o: Operand, value: string, output: boolean) => {
    const reg = explicitRegister(o.constraint);
    if (!reg) return `[${o.name}] "${cString(o.constraint)}"(${value})`;
    const v = `asm_${o.name}`;
    const init = output && !o.constraint.startsWith("+") ? "" : ` = ${value}`;
    before.push(`register ${TYPES[o.type].c} ${v} __asm__("${cString(reg[1])}")${init};`);
    if (output) after.push(`${value} = ${v};`);
    return `[${o.name}] "${reg[0]}${registerClass(arch, o.type)}"(${v})`;
  };
  const outputs = [...spec.outs, ...spec.inouts].map((o) => operand(o, outs.get(o.name)!, true));
  const inputs = spec.ins.map((o) => operand(o, values.get(o.name)!, false));
  const clobbers = spec.clobbers.map((c) => `"${cString(c)}"`);
  // The labels are the function's own, so `%l[name]` names them.
  const labels = new Map(spec.labels.map((l) => [l, fb.label(`asm_${l}`)]));
  let template = spec.template;
  for (const [l, c] of labels) template = template.replaceAll(`%l[${l}]`, `%l[${c}]`);
  const q = variant === "volatile" ? " volatile" : variant === "goto" ? " goto" : "";
  let text = `__asm__${q}("${cString(template)}" : ${outputs.join(", ")} : ${inputs.join(", ")} : ${clobbers.join(", ")}`;
  if (variant === "goto") text += ` : ${[...labels.values()].join(", ")}`;
  text += ");";
  fb.emit(before.length ? `{ ${before.join(" ")} ${text} ${after.join(" ")} }` : text);
  return labels;
}

/** Evaluates the operands' values, in source order, as their C types. */
function operandValues(g: Compiler, cx: FnCtx, spec: Spec): Map<string, string> {
  const values = new Map<string, string>();
  for (const o of spec.order) {
    const v = g.expr(cx, o.value);
    values.set(o.name, cx.fb.value(TYPES[o.type].c as never, toC(o.type, v)));
  }
  return values;
}

proto.asmOutputs = function (cx, call, variant) {
  if (variant !== "" && variant !== "volatile") err(call, `asm.${variant} gives no outputs`);
  const spec = parseSpec(call, variant);
  const values = operandValues(this, cx, spec);
  const outs = new Map<string, string>();
  for (const o of [...spec.outs, ...spec.inouts]) {
    const slot = cx.fb.slot(`asm_${o.name}`, TYPES[o.type].c as never);
    if (o.value) cx.fb.emit(`${slot} = ${values.get(o.name)};`);
    outs.set(o.name, slot);
  }
  emitAsm(cx, this.arch, spec, variant, values, outs);
  const result = new Map<string, string>();
  for (const o of [...spec.outs, ...spec.inouts]) result.set(o.name, cx.fb.value("jsval", fromC(o.type, outs.get(o.name)!)));
  return result;
};

proto.asmCall = function (cx, call, variant) {
  const fb = cx.fb;
  switch (variant) {
    case "":
    case "volatile": {
      const outs = this.asmOutputs(cx, call, variant);
      if (outs.size === 0) return "JS_UNDEFINED";
      // The outputs by name.
      const obj = fb.value("jsval", "jsos_object_new()");
      for (const [name, v] of outs) this.define(cx, obj, this.stringConst(cx, name), true, v, 7);
      return obj;
    }
    case "goto": {
      const spec = parseSpec(call, variant);
      const values = operandValues(this, cx, spec);
      const slot = fb.slot("asm_label");
      fb.emit(`${slot} = JS_UNDEFINED;`);
      const labels = emitAsm(cx, this.arch, spec, variant, values, new Map());
      const done = fb.label("asm_done");
      fb.br(done);
      for (const [l, c] of labels) {
        fb.block(c);
        const s = this.stringConst(cx, l);
        fb.emit(`${slot} = ${s};`);
        fb.br(done);
      }
      fb.block(done);
      return fb.value("jsval", slot);
    }
    case "global":
      err(call, "asm.global: only as a statement at a module's top level");
      break;
  }
  err(call, `asm: no asm.${variant} (there are asm, asm.volatile, asm.goto and asm.global)`);
};

proto.asmGlobal = function (cx, call) {
  const callee = call.callee;
  if (
    callee.type !== "MemberExpression" ||
    callee.computed ||
    callee.property.name !== "global" ||
    callee.object.type !== "Identifier" ||
    cx.resolve(callee.object.name, callee.object.start)?.direct?.k !== "asm"
  ) {
    return false;
  }
  if (call.arguments.length !== 1) err(call, "asm.global: (template) is what it takes");
  const template = mustString(call.arguments[0], "the template");
  this.module.addGlobal(`__asm__("${cString(template)}");`);
  return true;
};

proto.isAsmCall = function (cx, e) {
  e = strip(e);
  if (e.type !== "CallExpression" || e.optional) return null;
  const c = e.callee;
  if (c.type === "Identifier" && cx.resolve(c.name, c.start)?.direct?.k === "asm") return "";
  if (
    c.type === "MemberExpression" &&
    !c.computed &&
    c.property.type === "Identifier" &&
    c.object.type === "Identifier" &&
    cx.resolve(c.object.name, c.object.start)?.direct?.k === "asm" &&
    c.property.name === "volatile"
  ) {
    return "volatile";
  }
  return null;
};
