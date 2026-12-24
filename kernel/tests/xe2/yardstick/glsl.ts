// WGSL as GLSL, for Mesa's compilers to be compared with ours (../YARDSTICK.md):
// an entry point and what it needs, from the checked tree the kernel's own
// compilers begin with (src/gfx/virgl/wgsl-check.ts), so that all of them
// were told the same. For glslang, by Vulkan's rules. Only what our shaders
// have is known; anything else is an error, not a guess.
//
// Clip space stays as WebGPU has it (y goes up): a viewport of negative
// height is what turns it over, as the state for our own code does.
import { check } from "../../../src/gfx/virgl/wgsl-check";
import type {
  Checked,
  Expr,
  Func,
  Statement,
  Variable,
  Wire,
} from "../../../src/gfx/virgl/wgsl-check";
import { isComparison } from "../../../src/gfx/virgl/wgsl-types";
import type { Scalar, Type } from "../../../src/gfx/virgl/wgsl-types";

const SCALARS: Record<Scalar, string> = {
  bool: "bool",
  i32: "int",
  u32: "uint",
  f32: "float",
  int: "int",
  float: "float",
};
const VECTORS: Record<Scalar, string> = {
  bool: "bvec",
  i32: "ivec",
  u32: "uvec",
  f32: "vec",
  int: "ivec",
  float: "vec",
};
/** Those that have another name in GLSL. */
const NAMES: Record<string, string> = {
  atan2: "atan",
  inverseSqrt: "inversesqrt",
  round: "roundEven",
  dpdx: "dFdx",
  dpdy: "dFdy",
  reverseBits: "bitfieldReverse",
  countOneBits: "bitCount",
  unpack4x8unorm: "unpackUnorm4x8",
  pack4x8unorm: "packUnorm4x8",
};
const SAME = new Set(
  (
    "abs acos all any asin atan ceil clamp cos cross degrees distance dot exp exp2 " +
    "floor fract fwidth length log log2 max min mix normalize pow radians reflect " +
    "sign sin smoothstep sqrt step tan trunc"
  ).split(" "),
);
const COMPARISONS: Record<string, string> = {
  "==": "equal",
  "!=": "notEqual",
  "<": "lessThan",
  "<=": "lessThanEqual",
  ">": "greaterThan",
  ">=": "greaterThanEqual",
};

export type Resource = {
  name: string;
  kind: string;
  group: number;
  binding: number;
};
export type Glsl = {
  stage: "vert" | "frag";
  code: string;
  resources: Resource[];
};

class Writer {
  private readonly structs: string[] = [];
  private readonly structNames = new Map<Type, string>();
  private readonly functions: string[] = [];
  private readonly written = new Set<Func>();
  private readonly globals = new Map<Variable, string>();
  private readonly declared: string[] = [];
  readonly resources: Resource[] = [];

  /** `turns`: how many a shader may do of all its loops, or null: nobody counts. */
  constructor(
    private readonly checked: Checked,
    private readonly turns: number | null,
  ) {}

  entry(name: string): Glsl {
    const f = this.checked.functions.get(name);
    if (f === undefined || f.stage === "") throw new Error(`no entry ${name}`);
    this.function(f);
    const vertex = f.stage === "vertex";
    const wires: string[] = [];
    const before: string[] = [];
    const args = f.params.map((p, i) => {
      if (p.type.kind !== "struct")
        return this.input(vertex, p.type, f.paramWires[i]!, wires);
      const parts = this.checked.wires.get(p.type)!;
      const members = p.type.members.map((m, j) =>
        this.input(vertex, m.type, parts[j]!, wires),
      );
      return `${this.type(p.type)}(${members.join(", ")})`;
    });
    const after: string[] = [];
    const call = `f_${f.name}(${args.join(", ")})`;
    if (f.result === null) before.push(`${call};`);
    else {
      before.push(`${this.type(f.result)} result = ${call};`);
      if (f.result.kind !== "struct")
        this.output(vertex, f.result, f.resultWire!, "result", wires, after);
      else {
        const parts = this.checked.wires.get(f.result)!;
        f.result.members.forEach((m, j) =>
          this.output(
            vertex,
            m.type,
            parts[j]!,
            `result.m_${m.name}`,
            wires,
            after,
          ),
        );
      }
    }
    const code = [
      "#version 460",
      "#extension GL_EXT_samplerless_texture_functions : require",
      ...(vertex
        ? []
        : ["#extension GL_EXT_demote_to_helper_invocation : require"]),
      ...this.structs,
      ...this.declared,
      ...wires,
      "int rem(int a, int b) { return a - a / b * b; }",
      ...(this.turns === null ? [] : [`uint turns = ${this.turns}u;`]),
      ...this.functions,
      `void main() {\n  ${[...before, ...after].join("\n  ")}\n}`,
      "",
    ].join("\n");
    return { stage: vertex ? "vert" : "frag", code, resources: this.resources };
  }

  // ---------------------------------------------------------------- the pipeline

  private how(w: Wire, type: Type): string {
    if (w.interpolate === "flat" || type.scalar !== "f32") return "flat ";
    if (w.interpolate === "linear") return "noperspective ";
    return "";
  }
  private input(vertex: boolean, type: Type, w: Wire, wires: string[]): string {
    switch (w.builtin) {
      case "vertex_index":
        return "uint(gl_VertexIndex)";
      case "instance_index":
        return "uint(gl_InstanceIndex)";
      case "position":
        return "gl_FragCoord";
      case "":
        break;
      default:
        throw new Error(`no builtin ${w.builtin}`);
    }
    const how = vertex ? "" : this.how(w, type);
    wires.push(
      `layout(location = ${w.location}) ${how}in ${this.type(type)} in_${w.location};`,
    );
    return `in_${w.location}`;
  }
  private output(
    vertex: boolean,
    type: Type,
    w: Wire,
    value: string,
    wires: string[],
    after: string[],
  ): void {
    if (w.builtin === "position") after.push(`gl_Position = ${value};`);
    else if (w.builtin === "sample_mask")
      after.push(`gl_SampleMask[0] = int(${value});`);
    else if (w.builtin !== "") throw new Error(`no builtin ${w.builtin}`);
    else {
      const how = vertex ? this.how(w, type) : "";
      wires.push(
        `layout(location = ${w.location}) ${how}out ${this.type(type)} out_${w.location};`,
      );
      after.push(`out_${w.location} = ${value};`);
    }
  }

  // ---------------------------------------------------------------- types

  private type(t: Type): string {
    switch (t.kind) {
      case "scalar":
        return SCALARS[t.scalar];
      case "vector":
        return VECTORS[t.scalar] + t.n;
      case "matrix":
        return `mat${t.columns}x${t.n}`;
      case "array":
        return `${this.type(t.of!)}[${t.count === 0 ? "" : t.count}]`;
      case "struct": {
        let name = this.structNames.get(t);
        if (name === undefined) {
          const members = t.members.map(
            (m) => `${this.type(m.type)} m_${m.name};`,
          );
          name = `S_${t.name.replace("#", "_")}`;
          this.structNames.set(t, name);
          this.structs.push(`struct ${name} { ${members.join(" ")} };`);
        }
        return name;
      }
    }
    throw new Error(`no type ${t.name}`);
  }
  private number(s: Scalar, x: number): string {
    if (s === "bool") return x !== 0 ? "true" : "false";
    if (s === "u32") return `${x}u`;
    if (s === "i32" || s === "int")
      return x === -2147483648 ? "int(0x80000000u)" : x < 0 ? `(${x})` : `${x}`;
    if (!Number.isFinite(x)) throw new Error(`no constant ${x}`);
    let text = `${Object.is(x, -0) ? "-0.0" : x}`;
    if (!/[.e]/.test(text)) text += ".0";
    return x < 0 || Object.is(x, -0) ? `(${text})` : text;
  }
  /** One of these leaves' values, from the front. */
  private constant(t: Type, values: number[]): string {
    if (t.kind === "scalar") return this.number(t.scalar, values.shift()!);
    const parts: string[] = [];
    if (t.kind === "vector")
      for (let i = 0; i < t.n; i++)
        parts.push(this.number(t.scalar, values.shift()!));
    else if (t.kind === "struct")
      for (const m of t.members) parts.push(this.constant(m.type, values));
    else
      for (let i = 0; i < (t.kind === "matrix" ? t.columns : t.count); i++)
        parts.push(this.constant(t.of!, values));
    return `${this.type(t)}(${parts.join(", ")})`;
  }

  // ---------------------------------------------------------------- variables

  private variable(v: Variable): string {
    if (v.kind === "let" || v.kind === "param" || v.kind === "var")
      return `${v.name}_${v.index}`;
    const known = this.globals.get(v);
    if (known !== undefined) return known;
    const name = `g_${v.name}`;
    this.globals.set(
      v,
      v.kind === "uniform" || v.kind === "storage" ? `b_${v.name}.at` : name,
    );
    const where = `set = ${v.group}, binding = ${v.binding}`;
    switch (v.kind) {
      case "private":
        this.declared.push(
          `${this.type(v.type)} ${name} = ${v.init === null ? this.zero(v.type) : this.expression(v.init)};`,
        );
        return name;
      case "uniform":
        this.declared.push(
          `layout(std140, ${where}) uniform U_${v.name} { ${this.type(v.type)} at; } b_${v.name};`,
        );
        break;
      case "storage":
        this.declared.push(
          `layout(std430, ${where}) readonly buffer B_${v.name} { ${this.type(v.type)} at; } b_${v.name};`,
        );
        break;
      case "texture": {
        const of =
          v.type.scalar === "f32" ? "" : v.type.scalar === "u32" ? "u" : "i";
        const kind = v.type.target === "2D" ? "texture2D" : "texture2DMS";
        this.declared.push(`layout(${where}) uniform ${of}${kind} ${name};`);
        break;
      }
      case "sampler":
        this.declared.push(`layout(${where}) uniform sampler ${name};`);
    }
    this.resources.push({
      name: v.name,
      kind: v.kind,
      group: v.group,
      binding: v.binding,
    });
    return this.globals.get(v)!;
  }
  private zero(t: Type): string {
    let n = 0;
    for (const l of t.leaves) n += l.n;
    return this.constant(t, new Array<number>(n).fill(0));
  }

  // ---------------------------------------------------------------- functions

  private function(f: Func): void {
    if (this.written.has(f)) return;
    this.written.add(f);
    const params = f.params.map((p) =>
      p.type.kind === "pointer"
        ? `inout ${this.type(p.type.of!)} ${this.variable(p)}`
        : `${this.type(p.type)} ${this.variable(p)}`,
    );
    const body = this.statements(f.body, "  ");
    const result = f.result === null ? "void" : this.type(f.result);
    this.functions.push(
      `${result} f_${f.name}(${params.join(", ")}) {\n${body}}`,
    );
  }
  private statements(list: Statement[], indent: string): string {
    return list.map((s) => this.statement(s, indent)).join("");
  }
  /** (Without its semicolon, for a loop's head.) */
  private simple(s: Statement): string {
    switch (s.k) {
      case "declare":
        return `${this.type(s.v.type)} ${this.variable(s.v)} = ${this.expression(s.v.init!)}`;
      case "assign": {
        const to = this.expression(s.to);
        return `${to} = ${s.op === "" ? this.expression(s.value) : this.binary(s.op, s.to, s.value, s.to.type)}`;
      }
      case "evaluate":
        return this.expression(s.value);
    }
    throw new Error(`line ${s.line}: ${s.k} where there's none in GLSL`);
  }
  private statement(s: Statement, indent: string): string {
    const more = `${indent}  `;
    switch (s.k) {
      case "if": {
        const no =
          s.else.length === 0
            ? ""
            : ` else {\n${this.statements(s.else, more)}${indent}}`;
        return `${indent}if (${this.expression(s.test)}) {\n${this.statements(s.then, more)}${indent}}${no}\n`;
      }
      case "loop": {
        if (s.until !== null) throw new Error(`line ${s.line}: break if`);
        const init = s.init === null ? "" : this.simple(s.init);
        const test = s.test === null ? "" : this.expression(s.test);
        const next = s.next.map((n) => this.simple(n)).join(", ");
        // (As `turns` of the compiler's: then it leaves every loop it's in.)
        const count =
          this.turns === null
            ? ""
            : `${more}if (turns == 0u) break;\n${more}turns--;\n`;
        return `${indent}for (${init}; ${test}; ${next}) {\n${count}${this.statements(s.body, more)}${indent}}\n`;
      }
      case "block":
        return s.body.length === 0
          ? ""
          : `${indent}{\n${this.statements(s.body, more)}${indent}}\n`;
      case "return":
        return `${indent}return${s.value === null ? "" : ` ${this.expression(s.value)}`};\n`;
      case "break":
      case "continue":
        return `${indent}${s.k};\n`;
      case "discard":
        // (What's after it still runs.)
        return `${indent}demote;\n`;
    }
    return `${indent}${this.simple(s)};\n`;
  }

  // ---------------------------------------------------------------- expressions

  private binary(op: string, a: Expr, b: Expr, type: Type): string {
    const [x, y] = [this.expression(a), this.expression(b)];
    if (isComparison(op) && a.type.kind === "vector")
      return `${COMPARISONS[op]}(${x}, ${y})`;
    if (a.type.scalar === "bool" && (op === "&" || op === "|")) {
      if (type.n > 1) throw new Error(`${op} of vectors of bools`);
      return `(${x} ${op}${op} ${y})`;
    }
    if (op === "%") {
      if (type.scalar === "f32") return `(${x} - ${y} * trunc(${x} / ${y}))`;
      // (GLSL's isn't settled for numbers below 0.)
      if (type.scalar !== "u32") {
        if (type.n > 1) throw new Error("% of vectors");
        return `rem(${x}, ${y})`;
      }
    }
    return `(${x} ${op} ${y})`;
  }

  private expression(e: Expr): string {
    switch (e.k) {
      case "constant":
        return this.constant(e.type, e.values.slice());
      case "variable":
        return this.variable(e.of);
      case "member":
        return `${this.expression(e.a)}.m_${e.a.type.members[e.index].name}`;
      case "swizzle": {
        const comps = e.comps.map((c) => "xyzw"[c]).join("");
        return `${this.expression(e.a)}.${comps}`;
      }
      case "index":
        return `${this.expression(e.a)}[${this.expression(e.index)}]`;
      case "unary":
        if (e.op === "!" && e.type.n > 1) return `not(${this.expression(e.a)})`;
        return `(${e.op}${this.expression(e.a)})`;
      case "binary":
        return this.binary(e.op, e.a, e.b, e.type);
      case "logical":
        return `(${this.expression(e.a)} ${e.and ? "&&" : "||"} ${this.expression(e.b)})`;
      case "convert":
        return `${this.type(e.type)}(${this.expression(e.a)})`;
      case "bitcast": {
        const [from, to] = [e.a.type.scalar, e.type.scalar];
        const x = this.expression(e.a);
        if (from === "f32")
          return `floatBitsTo${to === "i32" ? "Int" : "Uint"}(${x})`;
        if (to === "f32")
          return `${from === "i32" ? "int" : "uint"}BitsToFloat(${x})`;
        return `${this.type(e.type)}(${x})`;
      }
      case "make":
        return `${this.type(e.type)}(${e.args.map((a) => this.expression(a)).join(", ")})`;
      case "call":
        this.function(e.f);
        return `f_${e.f.name}(${e.args.map((a) => this.expression(a)).join(", ")})`;
      case "address":
      case "follow":
        return this.expression(e.a);
      case "builtin":
        return this.builtin(e.name, e.args, e.type);
    }
  }

  private builtin(name: string, args: Expr[], type: Type): string {
    const list = args.map((a) => this.expression(a));
    switch (name) {
      case "select": {
        // (GLSL's takes a bool for each component.)
        const each =
          type.n > args[2].type.n ? `bvec${type.n}(${list[2]})` : list[2];
        return `mix(${list[0]}, ${list[1]}, ${each})`;
      }
      case "saturate":
        return `clamp(${list[0]}, 0.0, 1.0)`;
      case "textureSample":
        return `texture(sampler2D(${list[0]}, ${list[1]}), ${list[2]})`;
      case "textureSampleLevel":
        return `textureLod(sampler2D(${list[0]}, ${list[1]}), ${list[2]}, ${list[3]})`;
      case "textureLoad":
        return `texelFetch(${list[0]}, ivec2(${list[1]}), int(${list[2]}))`;
      case "textureDimensions": {
        const level = args[0].type.target === "2D" ? `, ${list[1] ?? "0"}` : "";
        return `uvec2(textureSize(${list[0]}${level}))`;
      }
    }
    if (name === "reverseBits")
      return `${this.type(type)}(bitfieldReverse(${list[0]}))`;
    if (name in NAMES) return `${NAMES[name]}(${list.join(", ")})`;
    if (SAME.has(name)) return `${name}(${list.join(", ")})`;
    throw new Error(`there's no ${name} here`);
  }
}

/** A module's entry points, by name. */
export const entries = (source: string): string[] =>
  [...check(source).functions.values()]
    .filter((f) => f.stage !== "")
    .map((f) => f.name);

/** `turns`: its loops count, all together, and are left after so many (compile.ts' option of that name). */
export const glsl = (
  source: string,
  entry: string,
  turns: number | null = null,
): Glsl => new Writer(check(source), turns).entry(entry);
