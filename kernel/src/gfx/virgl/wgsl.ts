// WGSL to TGSI, for a GPU by virgl's commands: @/gfx's shaders are WGSL, on
// the web and natively alike. The part of the language they use is taken, and
// a WgslError says what isn't. parseWgsl() reads a module and settles what
// everything in it means (wgsl-check.ts); compileShader() makes one entry
// point's shader of it, here.
//
// TGSI has no functions that virglrenderer knows: every call is what it calls,
// there. So what's constant in a call is constant in that copy of the
// function, and what that decides is decided here. TGSI's CONT isn't known to
// virglrenderer either, and a loop is all that can be left at once (BRK). So
// `continue`, and a `return` that isn't a function's end, are the rest of the
// code not being done: it's in the other half of the `if` they're in where
// that can be, and otherwise a flag says that they were.
//
// Expressions are done as they're read, into values of their own (Emitter):
// what they come to is a list of operands, one for each scalar, vector or
// column that it's made of.
import { constant, Emitter, Operand } from "./tgsi-emit";
import type { Destination, Resource } from "./tgsi-emit";
import { check, CONTINUE, exitsOf, NEXT, RETURN } from "./wgsl-check";
import type {
  Checked,
  Expr,
  Func,
  Statement,
  Variable,
  Wire,
} from "./wgsl-check";
import { WgslError } from "./wgsl-parse";
import {
  binary,
  convert,
  F32,
  fromBits,
  isComparison,
  math,
  toBits,
  unary,
} from "./wgsl-types";
import type { Leaf, Scalar, Type } from "./wgsl-types";

export { WgslError } from "./wgsl-parse";

/** Which of a stage's slots what the shader calls @group(group) @binding(binding) has to be bound to. */
export type ShaderBinding =
  /** TGSI's CONST[slot], from 1 on: a constant buffer (SET_UNIFORM_BUFFER's, by the same number), of at least the variable's size. */
  | { kind: "uniform"; group: number; binding: number; slot: number }
  /** BUFFER[slot]: a shader buffer, only read. */
  | { kind: "storage"; group: number; binding: number; slot: number }
  /** SVIEW[slot]: a sampler view. A texture that's used with several samplers is here once for each. */
  | { kind: "texture"; group: number; binding: number; slot: number }
  /** TGSI ties SAMP[n] to SVIEW[n]: its state has to be bound at each of `textures`, of which `slot` is the first. */
  | {
      kind: "sampler";
      group: number;
      binding: number;
      slot: number;
      textures: number[];
    };
export type CompiledShader = {
  stage: "vertex" | "fragment";
  /** TGSI's text, as virglrenderer's tgsi_text_translate takes it. */
  text: string;
  /** At least as many as it's tokens, which virglrenderer wants to know. */
  tokens: number;
  /** Only those the entry point really uses. */
  bindings: ShaderBinding[];
};
export type WgslModule = { readonly checked: Checked };

/** Reads a module; throws a WgslError for what's wrong or isn't taken. */
export const parseWgsl = (source: string): WgslModule => ({
  checked: check(source),
});

export function compileShader(
  m: WgslModule,
  entryPoint: string,
): CompiledShader {
  const f = m.checked.functions.get(entryPoint);
  if (f === undefined || f.stage === "")
    throw new WgslError(f?.line ?? 0, `there's no entry point ${entryPoint}`);
  return new Compiler(m.checked).entry(f);
}

// ---------------------------------------------------------------- what's where

/** A variable that's somewhere: a value for each of its leaves, or, if there are arrays in it, one array of registers. */
type Store = {
  type: Type;
  values: number[];
  /** The first of the array's; -1: there's none. */
  array: number;
  /** Its function is over: it stays what it is. */
  gone: boolean;
};
/** Where something is that can be read, and perhaps written. */
type Place = {
  type: Type;
  /** A variable's, or null: it's in a buffer. */
  store: Store | null;
  resource: Resource | null;
  /** In a store: which leaf, or which register of the array. In a buffer: bytes. */
  at: number;
  /** Which component of a register. */
  comp: number;
  /** Registers (in an array or a uniform) or bytes (in storage) more. */
  more: Operand | null;
  /** Which component of a vector, if that's only known as it runs: `type` is the scalar's then, and `vector` that one's. */
  which: Operand | null;
  vector: Type | null;
};
/** What a name is in a function: a value, a variable, or where a pointer points. */
type Slot =
  | { k: "value"; value: Operand[] }
  | { k: "store"; store: Store }
  | { k: "place"; place: Place };

/** A function as it's put where it's called. */
type Frame = {
  f: Func;
  slots: Slot[];
  /** What it returns, if it does from several places. */
  result: number[];
  /** Or from its end only. */
  value: Operand[];
  /** Set once it has returned, where somebody has to know. */
  returned: number;
  /** Its loops, from the outermost one. */
  loops: { left: boolean }[];
  /** Whether a return has been put there that needs that flag looked at. */
  leaves: boolean;
  stores: Store[];
};
/** Code to be done, and what after that: what follows an `if` may be put in its half that comes to its end. */
type Chain = { list: Statement[]; from: number; then: Chain | null } | null;
/** A flag that `continue` sets, and whether any does. */
type Skip = { value: number; set: boolean };
/** Which jumps have to set a flag, as code after them looks at it: `continue` (null: it needn't) and `return`. */
type Need = { skip: Skip | null; returned: boolean };

/** Where a result may be put at once: a variable's register. */
type Hint = { value: number; comp: number } | null;

/** What's done for nothing rather than jumped over. */
const CHEAP = 12;

const isFloat = (s: Scalar): boolean => s === "f32";
const XYZW = [0, 1, 2, 3];

const COMPARE: Record<string, [float: string, i32: string, u32: string]> = {
  "<": ["FSLT", "ISLT", "USLT"],
  ">=": ["FSGE", "ISGE", "USGE"],
  "==": ["FSEQ", "USEQ", "USEQ"],
  "!=": ["FSNE", "USNE", "USNE"],
};
const DERIVATIVES: Record<string, string> = {
  dpdx: "DDX",
  dpdy: "DDY",
  dpdxCoarse: "DDX",
  dpdyCoarse: "DDY",
  dpdxFine: "DDX_FINE",
  dpdyFine: "DDY_FINE",
};
/** Those of one float by component that are an instruction; `true`: TGSI has it for a scalar only. */
const SIMPLE: Record<string, [string, boolean]> = {
  floor: ["FLR", false],
  ceil: ["CEIL", false],
  trunc: ["TRUNC", false],
  round: ["ROUND", false],
  fract: ["FRC", false],
  sqrt: ["SQRT", true],
  inverseSqrt: ["RSQ", true],
  sin: ["SIN", true],
  cos: ["COS", true],
  exp2: ["EX2", true],
  log2: ["LG2", true],
};

class Compiler {
  private readonly out = new Emitter();
  private readonly resources = new Map<string, Resource>();
  private readonly privates = new Map<Variable, Store>();
  /** The function whose code is being put there. */
  private frame!: Frame;

  constructor(private readonly checked: Checked) {}

  // -------------------------------------------------------------- the pipeline

  entry(f: Func): CompiledShader {
    const { out } = this;
    const vertex = f.stage === "vertex";
    const inputs: { index: number; semantic: string; always: boolean }[] = [];
    // Vertices' attributes are numbered in order of their locations.
    const locations: number[] = [];
    this.wires(f, (type, w) => {
      if (w.location >= 0) locations.push(w.location);
    });
    locations.sort((a, b) => a - b);

    const names: string[] = [];
    let extra = locations.length;
    let system = 0;
    const input = (type: Type, w: Wire): Operand[] => {
      const { n, scalar } = type;
      if (w.location >= 0) {
        const index = locations.indexOf(w.location);
        const how = !isFloat(scalar) || w.interpolate === "flat";
        const mode = how
          ? "CONSTANT"
          : w.interpolate === "linear"
            ? "LINEAR"
            : "PERSPECTIVE";
        const at =
          w.sampling === "centroid"
            ? ", CENTROID"
            : w.sampling === "sample"
              ? ", SAMPLE"
              : "";
        const semantic = vertex ? "" : `, GENERIC[${w.location}], ${mode}${at}`;
        inputs.push({ index, semantic, always: true });
        return [new Operand("IN", index, XYZW.slice(0, n), scalar)];
      }
      const value = (semantic: string): Operand => {
        const index = system++;
        names.push(semantic);
        return new Operand("SV", index, [0], scalar);
      };
      switch (w.builtin) {
        case "vertex_index":
          return [value("VERTEXID")];
        case "instance_index":
          // (GL's begins from 0 whatever the first is.)
          return [
            this.alu("UADD", "u32", 1, null, [
              value("INSTANCEID"),
              value("BASEINSTANCE"),
            ]),
          ];
        case "sample_index":
          return [value("SAMPLEID")];
        case "sample_mask":
          return [value("SAMPLEMASK")];
        case "position":
        case "front_facing": {
          const index = extra++;
          const position = w.builtin === "position";
          const semantic = position ? ", POSITION, LINEAR" : ", FACE, CONSTANT";
          inputs.push({ index, semantic, always: false });
          if (position) return [new Operand("IN", index, XYZW, scalar)];
          // (1 or -1.)
          const face = new Operand("IN", index, [0], "f32");
          return [
            this.alu("FSLT", "bool", 1, null, [constant("f32", [0]), face]),
          ];
        }
      }
      throw new WgslError(f.line, `@builtin(${w.builtin}) isn't supported`);
    };

    // (What's done for inputs is before all else, but for private variables.)
    const args = f.params.map((p, i): Slot => {
      const w = f.paramWires[i];
      if (w !== null) return { k: "value", value: input(p.type, w) };
      const wires = this.checked.wires.get(p.type) ?? [];
      return {
        k: "value",
        value: p.type.members.flatMap((m, j) => input(m.type, wires[j]!)),
      };
    });
    const result = this.inline(f, args);

    let outputs = 0;
    const output = (type: Type, w: Wire | null, value: Operand): void => {
      const index = outputs++;
      let semantic: string;
      let { n } = type;
      let comp = 0;
      if (w !== null && w.location >= 0)
        semantic = `${vertex ? "GENERIC" : "COLOR"}[${w.location}]`;
      else if (w?.builtin === "position" && vertex) semantic = "POSITION";
      else if (w?.builtin === "sample_mask") semantic = "SAMPLEMASK";
      else if (w?.builtin === "frag_depth") {
        semantic = "POSITION";
        comp = 2;
        n = 1;
      } else throw new WgslError(f.line, "a result that goes nowhere");
      out.declare(`DCL OUT[${index}], ${semantic}`);
      const to = { file: "OUT", index, comp, n, indirect: false } as const;
      out.emit("MOV", to, [value]);
    };
    if (f.resultWire !== null) output(f.result!, f.resultWire, result[0]);
    else if (f.result !== null) {
      const wires = this.checked.wires.get(f.result) ?? [];
      f.result.members.forEach((m, i) => output(m.type, wires[i], result[i]));
    }

    let bindings: ShaderBinding[] = [];
    const { text, tokens } = out.finish(vertex ? "VERT" : "FRAG", (reads) => {
      if (!vertex) {
        out.declare("PROPERTY FS_COORD_ORIGIN UPPER_LEFT", 2);
        out.declare("PROPERTY FS_COORD_PIXEL_CENTER HALF_INTEGER", 2);
      }
      for (const { index, semantic, always } of inputs)
        if (always || reads("IN", index))
          out.declare(`DCL IN[${index}]${semantic}`);
      names.forEach((semantic, i) => {
        if (reads("SV", i)) out.declare(`DCL SV[${i}], ${semantic}`);
      });
      bindings = this.bind();
    });
    return {
      stage: vertex ? "vertex" : "fragment",
      text,
      tokens,
      bindings,
    };
  }

  /** What an entry point is given: its parameters, and structures' members. */
  private wires(f: Func, each: (type: Type, w: Wire) => void): void {
    f.params.forEach((p, i) => {
      const w = f.paramWires[i];
      if (w !== null) return each(p.type, w);
      const wires = this.checked.wires.get(p.type);
      if (wires === undefined || wires.includes(null))
        throw new WgslError(f.line, `${p.name} comes from nowhere`);
      p.type.members.forEach((m, j) => each(m.type, wires[j]!));
    });
  }

  /** Numbers what's used, in order of group and binding, and declares it. */
  private bind(): ShaderBinding[] {
    const all = [...this.resources.values()].filter((r) => r.used);
    all.sort(
      (a, b) =>
        a.group - b.group ||
        a.binding - b.binding ||
        a.samplerGroup - b.samplerGroup ||
        a.samplerBinding - b.samplerBinding,
    );
    // (CONST[0] is what comes with the commands, and never a buffer.)
    const next = { uniform: 1, storage: 0, texture: 0 };
    const bindings: ShaderBinding[] = [];
    const samplers = new Map<string, ShaderBinding & { kind: "sampler" }>();
    for (const r of all) {
      const { kind, group, binding } = r;
      const slot = next[kind]++;
      r.slot = slot;
      bindings.push({ kind, group, binding, slot });
      if (kind === "uniform")
        this.out.declare(`DCL CONST[${slot}][0..${r.size - 1}]`);
      else if (kind === "storage") this.out.declare(`DCL BUFFER[${slot}]`);
      else {
        this.out.declare(`DCL SAMP[${slot}]`);
        this.out.declare(`DCL SVIEW[${slot}], ${r.target}, ${r.type}`);
        if (r.samplerGroup < 0) continue;
        const key = `${r.samplerGroup} ${r.samplerBinding}`;
        const s = samplers.get(key);
        if (s !== undefined) s.textures.push(slot);
        else
          samplers.set(key, {
            kind: "sampler",
            group: r.samplerGroup,
            binding: r.samplerBinding,
            slot,
            textures: [slot],
          });
      }
    }
    return [...bindings, ...samplers.values()];
  }

  private resource(v: Variable, sampler: Variable | null = null): Resource {
    const key = `${v.group} ${v.binding} ${sampler?.group} ${sampler?.binding}`;
    let r = this.resources.get(key);
    if (r === undefined) {
      const { scalar } = v.type;
      r = {
        kind: v.kind as Resource["kind"],
        group: v.group,
        binding: v.binding,
        slot: 0,
        size: Math.ceil(v.type.size / 16),
        target: v.type.target,
        type: scalar === "u32" ? "UINT" : scalar === "i32" ? "SINT" : "FLOAT",
        samplerGroup: sampler?.group ?? -1,
        samplerBinding: sampler?.binding ?? -1,
        used: false,
      };
      this.resources.set(key, r);
    }
    return r;
  }

  // -------------------------------------------------------------- instructions

  private static at(value: number, comp: number, n: number): Destination {
    return { file: "TEMP", index: value, comp, n, indirect: false };
  }
  private static operand(value: number, comp: number, leaf: Leaf): Operand {
    const comps: number[] = [];
    for (let c = 0; c < leaf.n; c++) comps.push(comp + c);
    return new Operand("TEMP", value, comps, leaf.scalar);
  }

  /** An instruction, and what it comes to: n of a type, where the hint says or in a value of its own. */
  private alu(
    op: string,
    scalar: Scalar,
    n: number,
    hint: Hint,
    from: Operand[],
    target = "",
  ): Operand {
    const value = hint?.value ?? this.out.value();
    const comp = hint?.comp ?? 0;
    this.out.emit(op, Compiler.at(value, comp, n), from, target);
    const o = Compiler.operand(value, comp, { n, scalar });
    o.fresh = hint === null;
    return o;
  }
  /** One that TGSI has for scalars only: once for each component. */
  private each(
    op: string,
    scalar: Scalar,
    n: number,
    hint: Hint,
    from: Operand[],
  ): Operand {
    if (n === 1) return this.alu(op, scalar, n, hint, from);
    const value = this.out.value();
    for (let c = 0; c < n; c++)
      this.out.emit(
        op,
        Compiler.at(value, c, 1),
        from.map((o) => o.one(c)),
      );
    const o = Compiler.operand(value, 0, { n, scalar });
    o.fresh = true;
    return o;
  }
  private move(value: number, comp: number, o: Operand): void {
    // (It may be there already, if there was a hint.)
    if (
      o.file === "TEMP" &&
      o.index === value &&
      !o.negative &&
      !o.indirect &&
      o.comps.every((c, i) => c === comp + i)
    )
      return;
    this.out.emit("MOV", Compiler.at(value, comp, o.n), [o]);
  }
  /** In a register of its own. */
  private copy(o: Operand): Operand {
    return this.alu("MOV", o.scalar, o.n, null, [o]);
  }
  /** What it is now, whatever's done after. */
  private kept(o: Operand): Operand {
    return o.changes ? this.copy(o) : o;
  }
  /** Its bits, as they are: a sign to be changed is changed. */
  private bits(o: Operand): Operand {
    return o.negative ? this.copy(o) : o;
  }

  private float(op: string, n: number, ...from: Operand[]): Operand {
    return this.alu(op, "f32", n, null, from);
  }

  // -------------------------------------------------------------- places

  private newStore(type: Type, frame: Frame | null): Store {
    const store: Store = { type, values: [], array: -1, gone: false };
    if (type.hasArray) store.array = this.out.array(type.regs);
    else store.values = type.leaves.map(() => this.out.value());
    frame?.stores.push(store);
    return store;
  }
  private static placeOf(store: Store): Place {
    return {
      type: store.type,
      store,
      resource: null,
      at: 0,
      comp: 0,
      more: null,
      which: null,
      vector: null,
    };
  }

  /** Whether an expression is a place, and not only a value. */
  private isPlace(e: Expr): boolean {
    if (e.k === "follow") return true;
    if (e.k === "member" || e.k === "index" || e.k === "swizzle")
      return (e.k !== "swizzle" || e.comps.length === 1) && this.isPlace(e.a);
    if (e.k !== "variable") return false;
    const { kind, index } = e.of;
    if (kind === "private" || kind === "uniform" || kind === "storage")
      return true;
    return this.frame.slots[index]?.k === "store";
  }

  private place(e: Expr): Place {
    switch (e.k) {
      case "variable": {
        const v = e.of;
        if (v.kind === "private") return Compiler.placeOf(this.global(v));
        if (v.kind === "uniform" || v.kind === "storage")
          return {
            type: v.type,
            store: null,
            resource: this.resource(v),
            at: 0,
            comp: 0,
            more: null,
            which: null,
            vector: null,
          };
        const slot = this.frame.slots[v.index];
        if (slot.k === "store") return Compiler.placeOf(slot.store);
        break;
      }
      case "follow":
        return this.pointer(e.a);
      case "member": {
        const p = this.place(e.a);
        const m = p.type.members[e.index];
        const { type } = m;
        if (p.store === null) return { ...p, type, at: p.at + m.offset };
        if (p.store.array < 0) return { ...p, type, at: p.at + m.leaf };
        return { ...p, type, at: p.at + m.reg, comp: m.comp };
      }
      case "swizzle": {
        const p = this.place(e.a);
        const [c] = e.comps;
        if (p.store === null) return { ...p, type: e.type, at: p.at + 4 * c };
        return { ...p, type: e.type, comp: p.comp + c };
      }
      case "index":
        return this.element(e);
    }
    throw new WgslError(e.line, "that's no place something can be in");
  }

  private element(e: Expr & { k: "index" }): Place {
    const p = this.place(e.a);
    const { type } = p;
    const [index] = this.values(e.index);
    const of = e.type;
    if (type.kind === "vector") {
      if (index.values === null)
        return { ...p, type: of, which: index, vector: type };
      const c = index.values[0] & 3;
      if (p.store === null) return { ...p, type: of, at: p.at + 4 * c };
      return { ...p, type: of, comp: p.comp + c };
    }
    // How far one is from the next, in what `at` and `more` are.
    let step = type.stride;
    let more = step;
    if (p.store !== null) {
      step = type.kind === "matrix" ? 1 : type.regStride;
      more = step;
      // (Without an array each leaf is somewhere of its own.)
      if (p.store.array < 0 && index.values === null)
        throw new WgslError(e.line, "a column that's only known as it runs");
    } else if (p.resource!.kind === "uniform") {
      if (step % 16 !== 0)
        throw new WgslError(e.line, "a uniform's elements take 16 bytes each");
      more = step / 16;
    }
    if (index.values !== null)
      return { ...p, type: of, at: p.at + index.values[0] * step };
    const by = this.times(index, more);
    return {
      ...p,
      type: of,
      more:
        p.more === null ? by : this.alu("UADD", "u32", 1, null, [p.more, by]),
    };
  }
  private times(o: Operand, n: number): Operand {
    if (n === 1) return o;
    const shift = Math.log2(n);
    const whole = shift === Math.floor(shift);
    const by = constant("u32", [whole ? shift : n]);
    return this.alu(whole ? "SHL" : "UMUL", "u32", 1, null, [o, by]);
  }

  private pointer(e: Expr): Place {
    if (e.k === "address") return this.place(e.a);
    if (e.k === "variable") {
      const slot = this.frame.slots[e.of.index];
      if (slot.k === "place") return slot.place;
    }
    throw new WgslError(e.line, "a pointer that isn't taken there");
  }

  private global(v: Variable): Store {
    let s = this.privates.get(v);
    if (s === undefined) {
      const store = (s = this.newStore(v.type, null));
      this.privates.set(v, s);
      this.out.first(() => this.save(Compiler.placeOf(store), this.initial(v)));
    }
    return s;
  }
  private initial(v: Variable): Operand[] {
    const { init, type } = v;
    if (init !== null) return this.values(init);
    return type.leaves.map(({ n, scalar }) =>
      constant(scalar, new Array<number>(n).fill(0)),
    );
  }

  /** ADDR[0] is that, for the instructions that follow. */
  private address(o: Operand): void {
    const to = { file: "ADDR", index: 0, comp: 0, n: 1, indirect: false };
    this.out.emit("UARL", to as Destination, [o]);
  }

  private load(p: Place): Operand[] {
    if (p.which !== null) {
      if (p.resource?.kind === "storage") {
        const by = this.times(p.which, 4);
        const more =
          p.more === null ? by : this.alu("UADD", "u32", 1, null, [p.more, by]);
        return this.load({ ...p, more, which: null });
      }
      const [v] = this.load({ ...p, type: p.vector!, which: null });
      return [this.component(v, p.which, null)];
    }
    const { type, store, more } = p;
    if (store !== null && store.array < 0)
      return type.leaves.map((l, i) => {
        const o = Compiler.operand(store.values[p.at + i], p.comp, l);
        o.owner = store;
        return o;
      });
    // In registers, or 16 bytes, of which each has a part of what's there.
    let places: { reg: number; comp: number }[];
    if (store !== null)
      places = type.places.map((q) => ({
        reg: p.at + q.reg,
        comp: p.comp + q.comp,
      }));
    else
      places = type.offsets.map((o) => ({
        reg: (p.at + o) >> 4,
        comp: ((p.at + o) >> 2) & 3,
      }));
    const source = (reg: number, leaf: Leaf, comp: number): Operand => {
      const index = store !== null ? store.array + reg : reg;
      const comps = XYZW.slice(comp, comp + leaf.n);
      const file = store !== null ? "TEMP" : "CONST";
      const o = new Operand(file, index, comps, leaf.scalar);
      o.resource = p.resource;
      return o;
    };
    const { leaves } = type;
    if (p.resource?.kind !== "storage" && more === null)
      return leaves.map((l, i) => {
        const o = source(places[i].reg, l, places[i].comp);
        o.owner = store;
        return o;
      });
    // One instruction for all that's in one: neighbors are.
    const got = new Map<number, number>();
    const many = new Map<number, number>();
    places.forEach((q, i) =>
      many.set(q.reg, Math.max(many.get(q.reg) ?? 0, q.comp + leaves[i].n)),
    );
    for (const [reg, n] of many) {
      const value = this.out.value();
      got.set(reg, value);
      // (Only what there is of it: more may be past the buffer's end.)
      let comp = 4;
      for (const q of places) if (q.reg === reg) comp = Math.min(comp, q.comp);
      if (p.resource?.kind === "storage") {
        const buffer = new Operand("BUFFER", 0, [0], "u32");
        buffer.resource = p.resource;
        this.fetch(buffer, more, reg * 16, value, comp, n);
        continue;
      }
      if (got.size === 1) this.address(more!);
      const all = source(reg, { n, scalar: "f32" }, 0);
      all.indirect = true;
      this.out.emit("MOV", Compiler.at(value, 0, n), [all]);
    }
    return leaves.map((l, i) => {
      const { reg, comp } = places[i];
      const o = Compiler.operand(got.get(reg)!, comp, l);
      o.fresh = leaves.length === 1 && comp === 0;
      return o;
    });
  }

  /** From a buffer, 16 bytes from there on, or those of its components that there are. */
  private fetch(
    buffer: Operand,
    more: Operand | null,
    at: number,
    value: number,
    comp: number,
    end: number,
  ): void {
    let from = constant("u32", [at]);
    if (more !== null)
      from = at === 0 ? more : this.alu("UADD", "u32", 1, null, [more, from]);
    this.out.emit("LOAD", Compiler.at(value, comp, end - comp), [buffer, from]);
  }

  /** One of a vector's, when it runs. */
  private component(v: Operand, which: Operand, hint: Hint): Operand {
    if (which.values !== null) return v.one(which.values[0]);
    const { n } = v;
    const nth = constant("u32", XYZW.slice(0, n));
    const is = this.alu("USEQ", "bool", n, null, [which, nth]);
    let o = this.alu("AND", v.scalar, n, null, [is, this.bits(v)]);
    if (n > 2)
      o = this.alu("OR", v.scalar, 2, null, [
        o.pick([0, 1]),
        o.pick(n === 4 ? [2, 3] : [2, 2]),
      ]);
    return this.alu("OR", v.scalar, 1, hint, [o.one(0), o.one(1)]);
  }

  private save(p: Place, value: Operand[]): void {
    const { store, type } = p;
    if (store === null) throw new WgslError(0, "a buffer that's written");
    if (p.which !== null) {
      const { which } = p;
      const [v] = this.load({ ...p, type: p.vector!, which: null });
      const { n } = v;
      const nth = constant("u32", XYZW.slice(0, n));
      const is = this.alu("USEQ", "bool", n, null, [which, nth]);
      const o = this.alu("UCMP", v.scalar, n, null, [is, value[0], v]);
      return this.save({ ...p, type: p.vector!, which: null }, [o]);
    }
    const { array } = store;
    // What's read from where something's written before is read first.
    if (value.length > 1)
      value = value.map((o) => (o.owner === store ? this.kept(o) : o));
    if (array < 0) {
      value.forEach((o, i) => this.move(store.values[p.at + i], p.comp, o));
      return;
    }
    if (p.more !== null) this.address(p.more);
    type.places.forEach(({ reg, comp }, i) => {
      const o = value[i];
      const to = Compiler.at(array + p.at + reg, p.comp + comp, o.n);
      to.indirect = p.more !== null;
      this.out.emit("MOV", to, [o]);
    });
  }

  // -------------------------------------------------------------- expressions

  private one(e: Expr, hint: Hint = null): Operand {
    return this.values(e, hint)[0];
  }
  /** Several, one after the other: one that a later one may change is read before that. */
  private list(args: Expr[]): Operand[][] {
    const out: Operand[][] = [];
    for (const a of args) {
      if (a.effects)
        for (const [i, o] of out.entries()) out[i] = o.map((x) => this.kept(x));
      out.push(this.values(a));
    }
    return out;
  }
  private operands(args: Expr[]): Operand[] {
    return this.list(args).map((o) => o[0]);
  }

  private values(e: Expr, hint: Hint = null): Operand[] {
    const { type } = e;
    switch (e.k) {
      case "constant": {
        let at = 0;
        return type.leaves.map(({ n, scalar }) => {
          const o = constant(scalar, e.values.slice(at, at + n));
          at += n;
          return o;
        });
      }
      case "variable": {
        if (this.isPlace(e)) return this.load(this.place(e));
        const slot = this.frame.slots[e.of.index];
        if (slot?.k === "value") return slot.value;
        throw new WgslError(e.line, `${e.of.name} is no value`);
      }
      case "follow":
        return this.load(this.place(e));
      case "member": {
        if (this.isPlace(e)) return this.load(this.place(e));
        const m = e.a.type.members[e.index];
        const all = this.values(e.a);
        return all.slice(m.leaf, m.leaf + type.leaves.length);
      }
      case "swizzle": {
        // (A buffer's vector is got as a whole here, and what isn't read of it left out later: prune().)
        const o = this.one(e.a);
        return [o.pick(e.comps)];
      }
      case "index":
        return this.indexed(e, hint);
      case "unary": {
        const o = this.one(e.a);
        return [this.unary(e.op, type, o, hint)];
      }
      case "binary": {
        if (e.a.type.kind === "matrix" || e.b.type.kind === "matrix") {
          const [a, b] = this.list([e.a, e.b]);
          return this.product(e.a.type, e.b.type, a, b);
        }
        const [a, b] = this.operands([e.a, e.b]);
        return [this.binary(e.op, a, b, hint)];
      }
      case "logical":
        return [this.logical(e, hint)];
      case "convert":
        return [this.convert(this.one(e.a), type, hint)];
      case "bitcast": {
        return [as(this.bits(this.one(e.a)), type.scalar)];
      }
      case "make":
        if (type.kind === "vector") return [this.vector(e)];
        return this.list(e.args).flat();
      case "call":
        return this.call(e);
      case "builtin":
        return [this.builtin(e, hint)];
    }
    throw new WgslError(e.line, "a pointer that isn't taken there");
  }

  private indexed(e: Expr & { k: "index" }, hint: Hint): Operand[] {
    if (this.isPlace(e)) return this.load(this.place(e));
    const { type } = e.a;
    const [all, [index]] = this.list([e.a, e.index]);
    if (type.kind === "vector") return [this.component(all[0], index, hint)];
    const n = e.type.leaves.length;
    if (index.values !== null) {
      const at = index.values[0] * n;
      if (at < 0 || at >= all.length)
        throw new WgslError(e.line, "an index past the end");
      return all.slice(at, at + n);
    }
    if (type.kind === "matrix")
      throw new WgslError(e.line, "a column that's only known as it runs");
    // It has to be in registers for that.
    const store = this.newStore(type, this.frame);
    this.save(Compiler.placeOf(store), all);
    return this.load({
      ...Compiler.placeOf(store),
      type: e.type,
      more: this.times(index, type.regStride),
    });
  }

  private unary(op: string, type: Type, o: Operand, hint: Hint): Operand {
    const { n, scalar } = type;
    if (o.values !== null)
      return constant(
        scalar,
        o.values.map((x) => unary(op, scalar, x)),
      );
    if (op === "-") {
      if (isFloat(scalar)) return o.negated();
      return this.alu("INEG", scalar, n, hint, [o]);
    }
    return this.alu("NOT", scalar, n, hint, [o]);
  }

  private binary(op: string, a: Operand, b: Operand, hint: Hint): Operand {
    const { scalar } = a;
    const n = Math.max(a.n, b.n);
    const compares = isComparison(op);
    if (a.values !== null && b.values !== null) {
      const values: number[] = [];
      for (let i = 0; i < n; i++)
        values.push(
          binary(op, scalar, a.one(i).values![0], b.one(i).values![0]),
        );
      return constant(compares ? "bool" : scalar, values);
    }
    if (compares) {
      // (a > b is b < a, and so also where there's no number.)
      if (op === ">" || op === "<=") {
        [a, b] = [b, a];
        op = op === ">" ? "<" : ">=";
      }
      const how = isFloat(scalar) ? 0 : scalar === "i32" ? 1 : 2;
      return this.alu(COMPARE[op][how], "bool", n, hint, [a, b]);
    }
    if (isFloat(scalar)) {
      switch (op) {
        case "+":
          return this.alu("ADD", scalar, n, hint, [a, b]);
        case "-":
          return this.alu("ADD", scalar, n, hint, [a, negative(b)]);
        case "*":
          return this.alu("MUL", scalar, n, hint, [a, b]);
        case "/":
          return this.alu("DIV", scalar, n, hint, [a, b]);
      }
      // a % b is a - b * trunc(a / b)
      const whole = this.float("TRUNC", n, this.float("DIV", n, a, b));
      return this.alu("MAD", scalar, n, hint, [negative(b), whole, a]);
    }
    switch (op) {
      case "+":
        return this.alu("UADD", scalar, n, hint, [a, b]);
      case "-": {
        const less =
          b.values !== null
            ? as(negative(as(b, "i32")), scalar)
            : this.alu("INEG", scalar, b.n, null, [b]);
        return this.alu("UADD", scalar, n, hint, [a, less]);
      }
      case "*":
        return this.alu("UMUL", scalar, n, hint, [a, b]);
      case "&":
        return this.alu("AND", scalar, n, hint, [a, b]);
      case "|":
        return this.alu("OR", scalar, n, hint, [a, b]);
      case "^":
        return this.alu("XOR", scalar, n, hint, [a, b]);
      case "/":
      case "%":
        return this.divide(op, scalar, n, a, b, hint);
    }
    // (GLSL doesn't say what a shift by 32 or more is; WGSL does.)
    const by =
      b.values !== null
        ? constant(
            "u32",
            b.values.map((x) => x & 31),
          )
        : this.alu("AND", "u32", b.n, null, [b, constant("u32", [31])]);
    const shift = op === "<<" ? "SHL" : scalar === "i32" ? "ISHR" : "USHR";
    return this.alu(shift, scalar, n, hint, [a, by]);
  }

  /** Integers: by 0 it's a itself, and its rest 0; and so with the least there is by -1. */
  private divide(
    op: string,
    scalar: Scalar,
    n: number,
    a: Operand,
    b: Operand,
    hint: Hint,
  ): Operand {
    const signed = scalar === "i32";
    const safe =
      b.values !== null && !b.values.some((x) => x === 0 || x === -1);
    if (!safe) {
      const zero = constant(scalar, [0]);
      let bad = this.alu("USEQ", "bool", b.n, null, [b, zero]);
      if (signed) {
        const least = constant(scalar, [-2147483648]);
        const all = constant(scalar, [-1]);
        const is = this.alu("USEQ", "bool", a.n, null, [a, least]);
        const by = this.alu("USEQ", "bool", b.n, null, [b, all]);
        const both = this.alu("AND", "bool", n, null, [is, by]);
        bad = this.alu("OR", "bool", n, null, [bad, both]);
      }
      const one = constant(scalar, [1]);
      b = this.alu("UCMP", scalar, bad.n, null, [bad, one, b]);
    }
    if (!signed)
      return this.alu(op === "/" ? "UDIV" : "UMOD", scalar, n, hint, [a, b]);
    if (op === "/") return this.alu("IDIV", scalar, n, hint, [a, b]);
    // (GLSL doesn't say what's left of a negative number.)
    const whole = this.alu("IDIV", scalar, n, null, [a, b]);
    const most = this.alu("UMUL", scalar, n, null, [whole, b]);
    const less = this.alu("INEG", scalar, n, null, [most]);
    return this.alu("UADD", scalar, n, hint, [a, less]);
  }

  private product(a: Type, b: Type, x: Operand[], y: Operand[]): Operand[] {
    if (a.kind === "scalar")
      return y.map((c) => this.float("MUL", b.n, x[0], c));
    if (b.kind === "scalar")
      return x.map((c) => this.float("MUL", a.n, c, y[0]));
    if (a.kind === "vector") {
      const value = this.out.value();
      y.forEach((column, c) =>
        this.out.emit(`DP${a.n}`, Compiler.at(value, c, 1), [x[0], column]),
      );
      return [Compiler.operand(value, 0, { n: b.columns, scalar: "f32" })];
    }
    return y.map((v) => {
      let sum = this.float("MUL", a.n, x[0], v.one(0));
      for (let c = 1; c < a.columns; c++)
        sum = this.float("MAD", a.n, x[c], v.one(c), sum);
      return sum;
    });
  }

  private logical(e: Expr & { k: "logical" }, hint: Hint): Operand {
    let a = this.one(e.a);
    if (a.values !== null) {
      const yes = a.values[0] !== 0;
      return yes === e.and ? this.one(e.b, hint) : a;
    }
    const op = e.and ? "AND" : "OR";
    if (e.b.cost <= CHEAP && !e.b.effects) {
      const b = this.one(e.b);
      if (b.values !== null) return (b.values[0] !== 0) === e.and ? a : b;
      return this.alu(op, "bool", 1, hint, [a, b]);
    }
    const value = this.out.value();
    this.move(value, 0, a);
    a = Compiler.operand(value, 0, { n: 1, scalar: "bool" });
    this.out.emit("UIF", null, [a]);
    if (!e.and) this.out.emit("ELSE", null, []);
    this.move(value, 0, this.one(e.b, { value, comp: 0 }));
    this.out.emit("ENDIF", null, []);
    return a;
  }

  private convert(o: Operand, type: Type, hint: Hint): Operand {
    const from = o.scalar;
    const to = type.scalar;
    const { n } = o;
    if (from === to) return o;
    if (o.values !== null)
      return constant(
        to,
        o.values.map((x) => convert(from, to, x)),
      );
    if (to === "bool")
      return this.alu(isFloat(from) ? "FSNE" : "USNE", to, n, hint, [
        o,
        constant(from, [0]),
      ]);
    if (from === "bool")
      return this.alu("AND", to, n, hint, [o, constant(to, [1])]);
    if (to === "f32")
      return this.alu(from === "i32" ? "I2F" : "U2F", to, n, hint, [o]);
    if (from === "f32")
      return this.alu(to === "i32" ? "F2I" : "F2U", to, n, hint, [o]);
    return as(o, to);
  }

  /** A vector of parts. */
  private vector(e: Expr & { k: "make" }): Operand {
    const { n, scalar } = e.type;
    const { args } = e;
    if (args.length === 1) {
      const o = this.one(args[0]);
      if (o.values !== null)
        return constant(scalar, new Array<number>(n).fill(o.values[0]));
      return o.pick(new Array<number>(n).fill(0));
    }
    const value = this.out.value();
    const parts: Operand[] = [];
    let at = 0;
    for (const a of args) {
      if (a.effects) parts.forEach((p, i) => (parts[i] = this.kept(p)));
      parts.push(this.one(a, a.type.n === 1 ? { value, comp: at } : null));
      at += a.type.n;
    }
    // If all of it is of one register (or constant), that's it, in another order.
    const [p] = parts;
    if (parts.every((q) => q.values !== null))
      return constant(
        scalar,
        parts.flatMap((q) => q.values!),
      );
    if (
      p.values === null &&
      !p.indirect &&
      parts.every(
        (q) =>
          q.values === null &&
          q.file === p.file &&
          q.index === p.index &&
          q.negative === p.negative &&
          q.resource === p.resource &&
          !q.indirect,
      ) &&
      p.file !== "SV"
    ) {
      const o = new Operand(
        p.file,
        p.index,
        parts.flatMap((q) => q.comps),
        scalar,
      );
      o.negative = p.negative;
      o.resource = p.resource;
      o.owner = p.owner;
      o.fresh = p.file === "TEMP" && p.index === value;
      return o;
    }
    at = 0;
    for (const q of parts) {
      if (q.n === 1 || at === 0) this.move(value, at, q);
      else this.out.emit("MOV", Compiler.at(value, at, q.n), [shifted(q, at)]);
      at += q.n;
    }
    const o = Compiler.operand(value, 0, { n, scalar });
    o.fresh = true;
    return o;
  }

  // -------------------------------------------------------------- functions

  private call(e: Expr & { k: "call" }): Operand[] {
    const { f } = e;
    const slots: Slot[] = [];
    f.params.forEach((p, i) => {
      const a = e.args[i];
      if (a.effects)
        for (const s of slots)
          if (s.k === "value") s.value = s.value.map((o) => this.kept(o));
      if (p.type.kind === "pointer") {
        const place = this.pointer(a);
        slots.push({ k: "place", place: this.fixed(place) });
      } else slots.push({ k: "value", value: this.values(a) });
    });
    f.params.forEach((p, i) => {
      const s = slots[i];
      if (s.k !== "value") return;
      if (f.effects) s.value = s.value.map((o) => this.kept(o));
      if (p.type.hasArray && p.indexed) {
        const store = this.newStore(p.type, this.frame);
        this.save(Compiler.placeOf(store), s.value);
        slots[i] = { k: "store", store };
      }
    });
    return this.inline(f, slots);
  }
  /** A place that stays that one, whatever becomes of what it was found by. */
  private fixed(p: Place): Place {
    const { more, which } = p;
    return {
      ...p,
      more: more === null ? null : this.kept(more),
      which: which === null ? null : this.kept(which),
    };
  }

  private inline(f: Func, slots: Slot[]): Operand[] {
    const caller = this.frame;
    // (A parameter's register is no variable's in there.)
    for (const s of slots)
      if (s.k === "value") for (const o of s.value) o.fresh = false;
    const frame: Frame = {
      f,
      slots,
      result: [],
      value: [],
      returned: this.out.value(),
      loops: [],
      leaves: false,
      stores: [],
    };
    this.frame = frame;
    if (f.early) {
      frame.result = (f.result?.leaves ?? []).map(() => this.out.value());
      // (It's taken out again if nobody looks at it.)
      this.move(frame.returned, 0, constant("bool", [0]));
    }
    this.run(
      { list: f.body, from: 0, then: null },
      { skip: null, returned: false },
    );
    this.frame = caller;
    // From here on its variables stay what they are.
    for (const s of frame.stores) s.gone = true;
    if (!f.early) return frame.value;
    return frame.result.map((value, i) => {
      const leaf = f.result!.leaves[i];
      const o = Compiler.operand(value, 0, leaf);
      o.fresh = true;
      return o;
    });
  }

  // -------------------------------------------------------------- statements

  private flag(value: number): Operand {
    return Compiler.operand(value, 0, { n: 1, scalar: "bool" });
  }

  private skip({ skip }: Need): void {
    if (skip === null) return;
    this.move(skip.value, 0, constant("bool", [1]));
    skip.set = true;
  }

  /**
   * Does the code of a chain, with what jumps leave out left out. False: its
   * end is never come to, as BRK is on every way there; what would be after
   * that isn't there, then.
   */
  private run(chain: Chain, need: Need): boolean {
    while (chain !== null) {
      const { list, from }: { list: Statement[]; from: number } = chain;
      if (from >= list.length) {
        chain = chain.then;
        continue;
      }
      const s = list[from];
      // What's left after it.
      let rest: Chain = { list, from: from + 1, then: chain.then };
      while (rest !== null && rest.from >= rest.list.length) rest = rest.then;

      if (s.k === "block") {
        chain = { list: s.body, from: 0, then: rest };
        continue;
      }
      if (s.k === "if") {
        const test = this.one(s.test);
        if (test.values !== null) {
          const body = test.values[0] !== 0 ? s.then : s.else;
          chain = { list: body, from: 0, then: rest };
          continue;
        }
        if (rest !== null) {
          const [first, second] = this.halves(s);
          if (first || second)
            return this.either(
              test,
              { list: s.then, from: 0, then: first ? null : rest },
              { list: s.else, from: 0, then: second ? null : rest },
              need,
            );
        }
        const then = { list: s.then, from: 0, then: null };
        const other = { list: s.else, from: 0, then: null };
        const end = this.guarded(s, rest, need, (n) =>
          this.either(test, then, other, n),
        );
        if (end !== null) return end;
      } else if (s.k === "loop") {
        const end = this.guarded(s, rest, need, (n) => this.loop(s, n));
        if (end !== null) return end;
      } else if (s.k === "break") {
        this.out.emit("BRK", null, []);
        return false;
      } else if (s.k === "continue") {
        this.skip(need);
        return true;
      } else if (s.k === "return") return this.return(s, need);
      else this.simple(s);
      chain = rest;
    }
    return true;
  }

  private either(
    test: Operand,
    then: Chain,
    other: Chain,
    need: Need,
  ): boolean {
    const { out } = this;
    out.emit("UIF", null, [test]);
    const first = this.run(then, need);
    out.emit("ELSE", null, []);
    const second = this.run(other, need);
    out.emit("ENDIF", null, []);
    return first || second;
  }

  /** How a statement is left that isn't by a loop's end (BRK): the code after it is still there, and has to be jumped over. */
  private soft(exits: number): number {
    if (this.frame.loops.length > 0) return exits & CONTINUE;
    return exits & RETURN;
  }

  /** Which halves of an `if` never come to their ends, so that what follows it is the other's: not where that's by BRK, which is jump enough. */
  private halves(s: Statement & { k: "if" }): boolean[] {
    const [then, other] = [s.then, s.else].map(exitsOf);
    const first = (then & NEXT) === 0;
    const second = (other & NEXT) === 0;
    if ((first && this.soft(then) !== 0) || (second && this.soft(other) !== 0))
      return [first, second];
    return [false, false];
  }

  /** Does a statement; and if some ways out of it leave out the rest, that, too, where it isn't left out: then it says whether the end of that is come to. Null: the rest is still to be done. */
  private guarded(
    s: Statement,
    rest: Chain,
    need: Need,
    what: (need: Need) => boolean,
  ): boolean | null {
    const { frame, out } = this;
    const soft = this.soft(s.exits);
    if (soft === 0 || rest === null) return what(need) ? null : false;
    let jumps: boolean;
    let flag: number;
    if (soft === CONTINUE) {
      const skip: Skip = { value: out.value(), set: false };
      this.move(skip.value, 0, constant("bool", [0]));
      if (!what({ ...need, skip })) return false;
      jumps = skip.set;
      flag = skip.value;
    } else {
      const { leaves } = frame;
      frame.leaves = false;
      if (!what({ ...need, returned: true })) return false;
      jumps = frame.leaves;
      frame.leaves ||= leaves;
      flag = frame.returned;
    }
    // (What would have jumped may have turned out not to be.)
    if (!jumps) return this.run(rest, need);
    out.emit("UIF", null, [this.flag(flag)]);
    // Whoever's outside looks at a flag of their own.
    if (soft === CONTINUE) this.skip(need);
    out.emit("ELSE", null, []);
    this.run(rest, need);
    out.emit("ENDIF", null, []);
    return true;
  }

  private loop(s: Statement & { k: "loop" }, need: Need): boolean {
    const { frame, out } = this;
    if (s.init !== null) this.simple(s.init);
    if (s.test?.k === "constant" && s.test.values[0] === 0) return true;
    const loop = { left: false };
    // Whether what comes after has to know which way it was left.
    const both = (s.exits & NEXT) !== 0;
    const inner = { skip: null, returned: both || need.returned };
    frame.loops.push(loop);
    out.emit("BGNLOOP", null, []);
    if (
      (s.test === null || this.leave(s.test, false)) &&
      this.run({ list: s.body, from: 0, then: null }, inner) &&
      this.run({ list: s.next, from: 0, then: null }, inner) &&
      s.until !== null
    )
      this.leave(s.until, true);
    out.emit("ENDLOOP", null, []);
    frame.loops.pop();
    if (!loop.left) return true;
    // It was left by a return: so's the loop it's in, then.
    const outer = frame.loops[frame.loops.length - 1];
    if (outer === undefined) {
      frame.leaves = true;
      return true;
    }
    outer.left = true;
    if (both) out.emit("UIF", null, [this.flag(frame.returned)]);
    out.emit("BRK", null, []);
    if (both) out.emit("ENDIF", null, []);
    return both;
  }

  /** Leaves the loop if that's so (or if it isn't); false if that's always. */
  private leave(test: Expr, so: boolean): boolean {
    const { out } = this;
    // The opposite of a comparison is one, but of floats' only == and !=.
    if (!so && test.k === "binary" && isComparison(test.op)) {
      const equal = test.op === "==" || test.op === "!=";
      if (equal || !isFloat(test.a.type.scalar)) {
        test = { ...test, op: OPPOSITE[test.op] };
        so = true;
      }
    }
    const o = this.one(test);
    if (o.values !== null) {
      if ((o.values[0] !== 0) !== so) return true;
      out.emit("BRK", null, []);
      return false;
    }
    out.emit("UIF", null, [o]);
    if (!so) out.emit("ELSE", null, []);
    out.emit("BRK", null, []);
    out.emit("ENDIF", null, []);
    return true;
  }

  private return(s: Statement & { k: "return" }, need: Need): boolean {
    const { frame } = this;
    const value = s.value === null ? [] : this.values(s.value);
    if (frame.f.early)
      value.forEach((o, i) => this.move(frame.result[i], 0, o));
    else frame.value = value;
    if (need.returned) this.move(frame.returned, 0, constant("bool", [1]));
    const loop = frame.loops[frame.loops.length - 1];
    if (loop === undefined) {
      frame.leaves = true;
      return true;
    }
    loop.left = true;
    this.out.emit("BRK", null, []);
    return false;
  }

  /** One that has no others in it, and after which comes the next. */
  private simple(s: Statement): void {
    switch (s.k) {
      case "declare":
        return this.declare(s.v);
      case "assign":
        return this.assign(s);
      case "evaluate":
        if (s.value.effects || s.value.k === "call") this.values(s.value);
        return;
      case "discard":
        return this.out.emit("KILL", null, []);
    }
    throw new WgslError(s.line, "a statement that isn't taken there");
  }

  private declare(v: Variable): void {
    const { frame } = this;
    const { type } = v;
    if (type.kind === "pointer") {
      const place = this.fixed(this.pointer(v.init!));
      frame.slots[v.index] = { k: "place", place };
      return;
    }
    const all = this.values(v.init!);
    // One that's never changed is but a value, unless it has to be looked for in registers.
    if (!v.written && !(type.hasArray && v.indexed)) {
      const value = all.map((o) => this.kept(o));
      for (const o of value) o.fresh = false;
      frame.slots[v.index] = { k: "value", value };
      return;
    }
    if (type.hasArray) {
      const store = this.newStore(type, frame);
      if (!v.stack) this.save(Compiler.placeOf(store), all);
      frame.slots[v.index] = { k: "store", store };
      return;
    }
    const store: Store = { type, values: [], array: -1, gone: false };
    frame.stores.push(store);
    for (const o of all) {
      // (What has just been made may be the variable from now on.)
      if (o.fresh) {
        o.fresh = false;
        if (o.comps.every((c, i) => c === i)) {
          store.values.push(o.index);
          continue;
        }
      }
      const value = this.out.value();
      this.move(value, 0, o);
      store.values.push(value);
    }
    frame.slots[v.index] = { k: "store", store };
  }

  private assign(s: Statement & { k: "assign" }): void {
    const { to, op, value } = s;
    let p = this.place(to);
    if (value.effects) p = this.fixed(p);
    const { store } = p;
    const hint: Hint =
      store !== null &&
      store.array < 0 &&
      p.which === null &&
      p.type.leaves.length === 1
        ? { value: store.values[p.at], comp: p.comp }
        : null;
    if (op === "") {
      this.save(p, this.values(value, hint));
      return;
    }
    let old = this.load(p);
    if (value.effects) old = old.map((o) => this.kept(o));
    if (to.type.kind === "matrix" || value.type.kind === "matrix") {
      const by = this.values(value);
      this.save(p, this.product(to.type, value.type, old, by));
      return;
    }
    this.save(p, [this.binary(op, old[0], this.one(value), hint)]);
  }

  // -------------------------------------------------------------- WGSL's functions

  private builtin(e: Expr & { k: "builtin" }, hint: Hint): Operand {
    const { name, type } = e;
    if (name.startsWith("texture")) return this.texture(e, hint);
    const args = this.operands(e.args);
    const [a, b, c] = args;
    const { n, scalar } = type;
    const float = isFloat(scalar);
    const kind = float ? 0 : scalar === "i32" ? 1 : 2;

    if (args.length === 1 && a.values !== null && a.n === n) {
      const values = a.values.map((x) => math(name, x));
      if (!values.includes(null) && (float || name === "abs"))
        return constant(
          scalar,
          values.map((x) => convert("float", scalar, x!)),
        );
    }
    const simple = SIMPLE[name];
    if (simple !== undefined) {
      const [op, one] = simple;
      return one
        ? this.each(op, scalar, n, hint, args)
        : this.alu(op, scalar, n, hint, args);
    }
    const derivative = DERIVATIVES[name];
    if (derivative !== undefined)
      return this.alu(derivative, scalar, n, hint, args);

    switch (name) {
      case "abs":
        if (scalar === "u32") return a;
        return this.alu(float ? "ABS" : "IABS", scalar, n, hint, args);
      case "sign":
        return this.alu(float ? "SSG" : "ISSG", scalar, n, hint, args);
      case "min":
      case "max":
        return this.alu(LIMITS[name][kind], scalar, n, hint, args);
      case "clamp": {
        const low = this.alu(LIMITS.max[kind], scalar, n, null, [a, b]);
        return this.alu(LIMITS.min[kind], scalar, n, hint, [low, c]);
      }
      case "saturate": {
        const low = this.float("MAX", n, a, constant("f32", [0]));
        return this.alu("MIN", scalar, n, hint, [low, constant("f32", [1])]);
      }
      case "mix":
        return this.alu("LRP", scalar, n, hint, [c, b, a]);
      case "fma":
        return this.alu("MAD", scalar, n, hint, args);
      case "step": {
        const is = this.alu("FSGE", "bool", n, null, [b, a]);
        return this.alu("AND", scalar, n, hint, [is, constant("f32", [1])]);
      }
      case "smoothstep": {
        const from = negative(a);
        const x = this.float(
          "DIV",
          n,
          this.float("ADD", n, c, from),
          this.float("ADD", n, b, from),
        );
        const low = this.float("MAX", n, x, constant("f32", [0]));
        const t = this.float("MIN", n, low, constant("f32", [1]));
        const u = this.float(
          "MAD",
          n,
          t,
          constant("f32", [-2]),
          constant("f32", [3]),
        );
        const square = this.float("MUL", n, t, t);
        return this.alu("MUL", scalar, n, hint, [square, u]);
      }
      case "pow":
        return this.each("POW", scalar, n, hint, args);
      case "exp": {
        const x = this.float("MUL", n, a, constant("f32", [Math.LOG2E]));
        return this.each("EX2", scalar, n, hint, [x]);
      }
      case "log": {
        const x = this.each("LG2", scalar, n, null, [a]);
        return this.alu("MUL", scalar, n, hint, [
          x,
          constant("f32", [Math.LN2]),
        ]);
      }
      case "radians":
        return this.alu("MUL", scalar, n, hint, [
          a,
          constant("f32", [Math.PI / 180]),
        ]);
      case "degrees":
        return this.alu("MUL", scalar, n, hint, [
          a,
          constant("f32", [180 / Math.PI]),
        ]);
      case "tan": {
        const s = this.each("SIN", scalar, n, null, [a]);
        const co = this.each("COS", scalar, n, null, [a]);
        return this.alu("DIV", scalar, n, hint, [s, co]);
      }
      case "atan":
        return this.angle(a, constant("f32", [1]), n);
      case "atan2":
        return this.angle(a, b, n);
      case "asin":
      case "acos": {
        // The other side of a triangle: sqrt((1 - x) * (1 + x)).
        const one = constant("f32", [1]);
        const less = this.float("ADD", n, one, negative(a));
        const more = this.float("ADD", n, one, a);
        const square = this.float("MUL", n, less, more);
        const other = this.each("SQRT", scalar, n, null, [square]);
        return name === "asin"
          ? this.angle(a, other, n)
          : this.angle(other, a, n);
      }
      case "fwidth": {
        const x = this.float("ABS", n, this.float("DDX", n, a));
        const y = this.float("ABS", n, this.float("DDY", n, a));
        return this.alu("ADD", scalar, n, hint, [x, y]);
      }
      case "dot":
        return this.dot(a, b, hint);
      case "length":
        if (a.n === 1) return this.alu("ABS", scalar, 1, hint, [a]);
        return this.alu("SQRT", scalar, 1, hint, [this.dot(a, a, null)]);
      case "distance": {
        const d = this.float("ADD", a.n, a, negative(b));
        if (a.n === 1) return this.alu("ABS", scalar, 1, hint, [d]);
        return this.alu("SQRT", scalar, 1, hint, [this.dot(d, d, null)]);
      }
      case "normalize": {
        const by = this.float("RSQ", 1, this.dot(a, a, null));
        return this.alu("MUL", scalar, n, hint, [a, by]);
      }
      case "cross": {
        const [yzx, zxy] = [
          [1, 2, 0],
          [2, 0, 1],
        ];
        const less = this.float("MUL", 3, a.pick(zxy), b.pick(yzx));
        return this.alu("MAD", scalar, 3, hint, [
          a.pick(yzx),
          b.pick(zxy),
          negative(less),
        ]);
      }
      case "reflect": {
        const d = this.dot(b, a, null);
        const twice = this.float("MUL", 1, d, constant("f32", [-2]));
        return this.alu("MAD", scalar, n, hint, [twice, b, a]);
      }
      case "faceForward": {
        const d = this.dot(b, c, null);
        const is = this.alu("FSLT", "bool", 1, null, [d, constant("f32", [0])]);
        return this.alu("UCMP", scalar, n, hint, [is, a, negative(a)]);
      }
      case "select":
        if (c.values !== null) {
          const { values } = c;
          if (values.every((x) => x === values[0])) return values[0] ? b : a;
        }
        return this.alu("UCMP", scalar, n, hint, [c, b, a]);
      case "all":
      case "any": {
        const op = name === "all" ? "AND" : "OR";
        if (a.n === 4) {
          const two = this.alu(op, "bool", 2, null, [
            a.pick([0, 1]),
            a.pick([2, 3]),
          ]);
          return this.alu(op, "bool", 1, hint, [two.one(0), two.one(1)]);
        }
        let o = a.one(0);
        for (let i = 1; i < a.n; i++)
          o = this.alu(op, "bool", 1, i === a.n - 1 ? hint : null, [
            o,
            a.one(i),
          ]);
        return o;
      }
      case "countOneBits":
        return this.alu("POPC", scalar, n, hint, args);
      case "reverseBits":
        return this.alu("BREV", scalar, n, hint, args);
      case "firstTrailingBit":
        return this.alu("LSB", scalar, n, hint, args);
      case "firstLeadingBit":
        return this.alu(kind === 1 ? "IMSB" : "UMSB", scalar, n, hint, args);
      case "extractBits":
        // (UBFE's one offset and count are for all of a vector.)
        return this.alu(kind === 1 ? "IBFE" : "UBFE", scalar, n, hint, args);
      case "insertBits":
        return this.alu("BFI", scalar, n, hint, args);
      case "unpack4x8unorm": {
        const shifts = constant("u32", [0, 8, 16, 24]);
        const bytes = this.alu("USHR", "u32", 4, null, [a, shifts]);
        const low = this.alu("AND", "u32", 4, null, [
          bytes,
          constant("u32", [255]),
        ]);
        return this.alu("MUL", scalar, 4, hint, [
          this.float("U2F", 4, low),
          constant("f32", [1 / 255]),
        ]);
      }
      case "unpack4x8snorm": {
        const up = this.alu("SHL", "i32", 4, null, [
          a,
          constant("u32", [24, 16, 8, 0]),
        ]);
        const bytes = this.alu("ISHR", "i32", 4, null, [
          up,
          constant("u32", [24]),
        ]);
        const x = this.float(
          "MUL",
          4,
          this.float("I2F", 4, bytes),
          constant("f32", [1 / 127]),
        );
        return this.alu("MAX", scalar, 4, hint, [x, constant("f32", [-1])]);
      }
      case "pack4x8unorm": {
        const low = this.float("MAX", 4, a, constant("f32", [0]));
        const x = this.float("MIN", 4, low, constant("f32", [1]));
        const whole = this.float(
          "MAD",
          4,
          x,
          constant("f32", [255]),
          constant("f32", [0.5]),
        );
        const bytes = this.alu("F2U", "u32", 4, null, [whole]);
        const up = this.alu("SHL", "u32", 4, null, [
          bytes,
          constant("u32", [0, 8, 16, 24]),
        ]);
        const two = this.alu("OR", "u32", 2, null, [
          up.pick([0, 1]),
          up.pick([2, 3]),
        ]);
        return this.alu("OR", "u32", 1, hint, [two.one(0), two.one(1)]);
      }
    }
    throw new WgslError(e.line, `${name} isn't supported`);
  }

  private dot(a: Operand, b: Operand, hint: Hint): Operand {
    const { n, scalar } = a;
    if (isFloat(scalar))
      return this.alu(n === 1 ? "MUL" : `DP${n}`, scalar, 1, hint, [a, b]);
    const all = this.alu("UMUL", scalar, n, null, [a, b]);
    let sum = all.one(0);
    for (let i = 1; i < n; i++)
      sum = this.alu("UADD", scalar, 1, null, [sum, all.one(i)]);
    return sum;
  }

  /** The angle of (x, y): atan of the smaller by the greater, which is at most 1, and from that which eighth of a circle it is. */
  private angle(y: Operand, x: Operand, n: number): Operand {
    const zero = constant("f32", [0]);
    const [ax, ay] = [this.float("ABS", n, x), this.float("ABS", n, y)];
    const less = this.float("MIN", n, ax, ay);
    const more = this.float("MAX", n, ax, ay);
    const none = this.alu("FSEQ", "bool", n, null, [more, zero]);
    // (0 for the point in the middle.)
    const by = this.alu("UCMP", "f32", n, null, [
      none,
      constant("f32", [1]),
      more,
    ]);
    const t = this.float("DIV", n, less, by);
    const tt = this.float("MUL", n, t, t);
    // (Its error is less than 1e-8 before it's rounded.)
    let sum: Operand = constant("f32", [ATAN[0]]);
    for (const k of ATAN.slice(1))
      sum = this.float("MAD", n, sum, tt, constant("f32", [k]));
    let a = this.float("MUL", n, sum, t);
    const turned = (when: Operand, from: number): Operand =>
      this.alu("UCMP", "f32", n, null, [
        when,
        this.float("ADD", n, constant("f32", [from]), negative(a)),
        a,
      ]);
    a = turned(this.alu("FSLT", "bool", n, null, [ax, ay]), Math.PI / 2);
    a = turned(this.alu("FSLT", "bool", n, null, [x, zero]), Math.PI);
    const below = this.alu("FSLT", "bool", n, null, [y, zero]);
    return this.alu("UCMP", "f32", n, null, [below, negative(a), a]);
  }

  private texture(e: Expr & { k: "builtin" }, hint: Hint): Operand {
    const { name, type, args } = e;
    const texture = (args[0] as Expr & { k: "variable" }).of;
    const { target } = texture.type;
    const second = args[1];
    const sampler =
      second?.k === "variable" && second.of.kind === "sampler"
        ? second.of
        : null;
    const s = new Operand("SAMP", 0, [0], "u32");
    s.resource = this.resource(texture, sampler);
    const rest = this.operands(args.slice(sampler === null ? 1 : 2));
    const { n, scalar } = type;
    const zero = constant("i32", [0]);
    switch (name) {
      case "textureDimensions":
        return this.alu("TXQ", scalar, n, hint, [rest[0] ?? zero, s], target);
      case "textureNumLevels":
        return this.alu("TXQ", scalar, 4, null, [zero, s], target).one(3);
    }
    // The coordinates, and in w the level, sample or bias.
    let [at] = rest;
    if (rest.length > 1) {
      const value = this.out.value();
      this.move(value, 0, at);
      this.move(value, 3, rest[1]);
      at = Compiler.operand(value, 0, { n: 4, scalar: at.scalar });
    }
    const op =
      name === "textureLoad"
        ? "TXF"
        : name === "textureSampleLevel"
          ? "TXL"
          : name === "textureSampleBias"
            ? "TXB"
            : "TEX";
    return this.alu(op, scalar, n, hint, [at, s], target);
  }
}

// ---------------------------------------------------------------- odds and ends

function negative(o: Operand): Operand {
  if (o.values === null) return o.negated();
  return constant(
    o.scalar,
    o.values.map((x) => -x),
  );
}
/** The same bits, as another type. */
function as(o: Operand, scalar: Scalar): Operand {
  if (o.values === null) return o.as(scalar);
  return constant(
    scalar,
    o.values.map((x) => fromBits(scalar, toBits(o.scalar, x))),
  );
}
/** As what goes to the components from `at` on is written: what's for y is read from the second. */
function shifted(o: Operand, at: number): Operand {
  const which: number[] = [];
  for (let i = 0; i < at + o.n; i++) which.push(Math.max(0, i - at));
  return o.pick(which);
}

/** atan(t) / t for t from 0 to 1, as a polynomial of t's square, the highest power first. */
const ATAN = [
  0.002766283482, -0.01573124904, 0.04213762346, -0.07456854815, 0.1061837063,
  -0.1419779779, 0.1999187203, -0.3333303671, 0.9999999818,
];

const OPPOSITE: Record<string, string> = {
  "==": "!=",
  "!=": "==",
  "<": ">=",
  ">=": "<",
  ">": "<=",
  "<=": ">",
};
const LIMITS: Record<string, string[]> = {
  min: ["MIN", "IMIN", "UMIN"],
  max: ["MAX", "IMAX", "UMAX"],
};
