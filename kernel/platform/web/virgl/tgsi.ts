// TGSI, the language Mesa's virgl driver sends shaders in (as text:
// tgsi_dump.c), and what of it is WebGPU's: parse() reads a shader, and
// vertexShader() and fragmentShader() write it in WGSL, for what it's drawn
// with (a pipeline's: the formats of attributes and targets, the textures).
//
// A register has four values of 32 bits, of no type: an instruction says what
// it takes them for. So registers are vec4u here, and are cast where they're
// used, as a float made of an integer's bits needn't keep them.
//
// What isn't translated (doubles, 64-bit integers, images, buffers, geometry
// and tessellation) throws an Unsupported, and nothing's drawn with it.

export class Unsupported extends Error {}
const unsupported = (what: string): never => {
  throw new Unsupported(`TGSI: ${what} isn't supported`);
};

// ---------------------------------------------------------------- reading it

export type Declaration = {
  file: string;
  /** Its second dimension (a constant buffer's number); -1: none. */
  dim: number;
  first: number;
  last: number;
  /** ARRAY(n): 0 if it's in none. */
  array: number;
  semantic: string;
  index: number;
  /** What comes after: a texture's target and type, how an input is interpolated. */
  rest: string[];
};

type Indirect = { file: string; index: number; swizzle: number };
export type Operand = {
  file: string;
  dim: number;
  dimIndirect: Indirect | null;
  index: number;
  indirect: Indirect | null;
  array: number;
  /** Of a source, four of 0 to 3. */
  swizzle: number[];
  /** Of a destination: the bits of x, y, z and w. */
  mask: number;
  negate: boolean;
  absolute: boolean;
};
export type Instruction = {
  op: string;
  saturate: boolean;
  operands: Operand[];
  /** A texture's target and what else isn't an operand. */
  words: string[];
};
export type Shader = {
  stage: "VERT" | "FRAG";
  properties: Map<string, string>;
  declarations: Declaration[];
  immediates: number[][];
  code: Instruction[];
};

const XYZW = "xyzw";
const FILES =
  "CONST|IN|OUT|TEMP|SAMP|ADDR|IMM|SV|IMAGE|SVIEW|BUFFER|MEMORY|CONSTBUF|HWATOMIC";
const OPERAND = new RegExp(
  `^(-?)(\\|?)(${FILES})((?:\\[[^\\[\\]]*(?:\\[-?\\d+\\][^\\[\\]]*)?\\](?:\\(\\d+\\))?)+)(?:\\.([xyzw]{1,4}))?\\|?$`,
);
const PART =
  /\[(?:([A-Z]+)\[(-?\d+)\]\.([xyzw])([+-]\d+)?|(-?\d+))\](?:\((\d+)\))?/g;

function operand(text: string): Operand | null {
  const m = OPERAND.exec(text);
  if (m === null) return null;
  const parts = [...m[4].matchAll(PART)].map((p) => ({
    indirect:
      p[1] === undefined
        ? null
        : { file: p[1], index: Number(p[2]), swizzle: XYZW.indexOf(p[3]) },
    index: Number(p[1] === undefined ? p[5] : (p[4] ?? 0)),
    array: Number(p[6] ?? 0),
  }));
  if (parts.length < 1 || parts.length > 2) return null;
  const at = parts[parts.length - 1];
  const dim = parts.length === 2 ? parts[0] : null;
  const letters = m[5] ?? XYZW;
  return {
    file: m[3],
    dim: dim?.index ?? -1,
    dimIndirect: dim?.indirect ?? null,
    index: at.index,
    indirect: at.indirect,
    array: at.array,
    swizzle: [0, 1, 2, 3].map((i) =>
      XYZW.indexOf(letters[Math.min(i, letters.length - 1)]),
    ),
    mask: [...letters].reduce((b, c) => b | (1 << XYZW.indexOf(c)), 0),
    negate: m[1] !== "",
    absolute: m[2] !== "",
  };
}

const floatBits = (v: number): number =>
  new Uint32Array(new Float32Array([v]).buffer)[0];

function immediate(line: string): number[] {
  const m = /^IMM\[\d+\] (\w+) \{(.*)\}$/.exec(line);
  if (m === null) return unsupported(line);
  const values = m[2].split(",").map((s) => s.trim());
  const bits = values.map((v) => {
    switch (m[1]) {
      case "FLT32":
        // (As bits, which is how virgl has them written; or a number.)
        return /^0x/.test(v) ? Number(v) : floatBits(Number(v));
      case "UINT32":
      case "INT32":
        return Number(v) >>> 0;
    }
    return unsupported(`${m[1]} immediates`);
  });
  while (bits.length < 4) bits.push(0);
  return bits;
}

function declaration(line: string): Declaration {
  const m =
    /^DCL ([A-Z]+)(?:\[\])?(?:\[(\d+)\](?=\[))?\[(\d+)(?:\.\.(\d+))?\](?:\.[xyzw]+)?(?:, (.*))?$/.exec(
      line,
    );
  if (m === null) return unsupported(line);
  const words = (m[5] ?? "").split(", ").filter((w) => w !== "");
  let array = 0;
  let semantic = "";
  let index = 0;
  const rest: string[] = [];
  for (const w of words) {
    const a = /^ARRAY\((\d+)\)$/.exec(w);
    const s = /^([A-Z_]+)(?:\[(\d+)\])?$/.exec(w);
    if (a !== null) array = Number(a[1]);
    else if (
      semantic === "" &&
      s !== null &&
      w !== "LOCAL" &&
      (m[1] === "IN" || m[1] === "OUT" || m[1] === "SV")
    ) {
      semantic = s[1];
      index = Number(s[2] ?? 0);
    } else rest.push(w);
  }
  return {
    file: m[1],
    dim: m[2] === undefined ? -1 : Number(m[2]),
    first: Number(m[3]),
    last: Number(m[4] ?? m[3]),
    array,
    semantic,
    index,
    rest,
  };
}

export function parse(text: string): Shader {
  const lines = text
    .replace(/\0[^]*$/, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "");
  const stage = lines.shift();
  if (stage !== "VERT" && stage !== "FRAG")
    return unsupported(`a shader of the kind ${stage}`);
  const s: Shader = {
    stage,
    properties: new Map(),
    declarations: [],
    immediates: [],
    code: [],
  };
  for (const line of lines) {
    if (line.startsWith("DCL ")) s.declarations.push(declaration(line));
    else if (line.startsWith("IMM[")) s.immediates.push(immediate(line));
    else if (line.startsWith("PROPERTY ")) {
      const [, name, ...value] = line.split(" ");
      s.properties.set(name, value.join(" "));
    } else {
      const m = /^\d+:\s*([A-Z0-9_]+?)(_SAT)?(_PRECISE)?(?: (.*))?$/.exec(line);
      if (m === null) return unsupported(line);
      const operands: Operand[] = [];
      const words: string[] = [];
      // (":12" is where a branch goes, which its ENDIF or ENDLOOP says too.)
      for (const w of (m[4] ?? "").replace(/ ?:\d+$/, "").split(", ")) {
        if (w === "") continue;
        const o = words.length === 0 ? operand(w) : null;
        if (o === null) words.push(w);
        else operands.push(o);
      }
      s.code.push({ op: m[1], saturate: m[2] !== undefined, operands, words });
    }
  }
  return s;
}

// ---------------------------------------------------------------- what it's drawn with

/** How an attribute gets to be four floats, or stays an integer: f; i, u; or numbers that are only turned into floats: s (signed), n (unsigned), x (16.16). */
export type AttributeKind = "f" | "i" | "u" | "s" | "n" | "x";
/** A texture as it's bound: its dimension in WGSL, and what sampling it gives. */
export type TextureKind = {
  dimension: "2d" | "2d_array" | "3d" | "cube" | "cube_array" | "2d_ms";
  sample: "f32" | "i32" | "u32" | "depth";
  /** What each of x, y, z and w is: 0 to 3 a component, 4 zero, 5 one. */
  swizzle: readonly number[];
};
export type Varying = {
  semantic: string;
  index: number;
  interpolation: "perspective" | "linear" | "flat";
};
/** What one stage's things are bound as, in its own group. */
export type Bindings = {
  /** Constant buffers: their numbers, and how many vec4 the shader has of each. */
  constants: Map<number, number>;
  /** Textures and samplers, by number; whether the sampler compares. */
  textures: Map<number, { kind: TextureKind; compares: boolean }>;
};
export type Compiled = { code: string; bindings: Bindings };

export const DRIVER = 0;
export const CONSTANTS = 1;
export const TEXTURES = 17;
export const SAMPLERS = 49;

/** The driver's own constants, a uniform buffer of each stage's group: */
const DRIVER_BLOCK = `struct Driver {
  /** The viewport, of the target: x and y are scaled, and moved. */
  place: vec4f,
  /** Depth: scaled and moved, in w's; what alpha is tested against. */
  depth: vec4f,
  clip: array<vec4f, 8>,
}`;
export const DRIVER_BYTES = 160;

export type VertexKey = {
  attributes: readonly AttributeKind[];
  /** What the fragment shader takes. */
  varyings: readonly Varying[];
  textures: readonly (TextureKind | null)[];
};
export type FragmentKey = {
  /** What each target takes; null: it isn't there. */
  targets: readonly ("f32" | "i32" | "u32" | null)[];
  flat: boolean;
  /** PIPE_FUNC_*, 7: always. */
  alphaTest: number;
  textures: readonly (TextureKind | null)[];
  clipPlanes: number;
};

/** A fragment shader's inputs, as the vertex shader has to give them. */
export function varyings(s: Shader, flat: boolean): Varying[] {
  const out: Varying[] = [];
  for (const d of s.declarations) {
    if (d.file !== "IN") continue;
    if (["POSITION", "FACE", "PCOORD"].includes(d.semantic)) continue;
    const how = d.rest.find((r) =>
      ["CONSTANT", "LINEAR", "PERSPECTIVE", "COLOR"].includes(r),
    );
    for (let i = d.first; i <= d.last; i++)
      out.push({
        semantic: d.semantic,
        index: d.index + i - d.first,
        interpolation:
          how === "CONSTANT" || (how === "COLOR" && flat)
            ? "flat"
            : how === "LINEAR"
              ? "linear"
              : "perspective",
      });
  }
  return out;
}

// ---------------------------------------------------------------- writing it

type Kind = "f" | "i" | "u";
const VEC: Record<Kind, string> = { f: "vec4f", i: "vec4i", u: "vec4u" };
const SCALAR: Record<Kind, string> = { f: "f32", i: "i32", u: "u32" };

/** Instructions done to each component: what they take, what they give, and how. */
const EACH: Record<string, [Kind, Kind, (...a: string[]) => string]> = {
  ADD: ["f", "f", (a, b) => `${a} + ${b}`],
  MUL: ["f", "f", (a, b) => `${a} * ${b}`],
  MAD: ["f", "f", (a, b, c) => `${a} * ${b} + ${c}`],
  FMA: ["f", "f", (a, b, c) => `fma(${a}, ${b}, ${c})`],
  DIV: ["f", "f", (a, b) => `${a} / ${b}`],
  MIN: ["f", "f", (a, b) => `min(${a}, ${b})`],
  MAX: ["f", "f", (a, b) => `max(${a}, ${b})`],
  LRP: ["f", "f", (a, b, c) => `mix(${c}, ${b}, ${a})`],
  FRC: ["f", "f", (a) => `fract(${a})`],
  FLR: ["f", "f", (a) => `floor(${a})`],
  CEIL: ["f", "f", (a) => `ceil(${a})`],
  ROUND: ["f", "f", (a) => `round(${a})`],
  TRUNC: ["f", "f", (a) => `trunc(${a})`],
  SSG: ["f", "f", (a) => `sign(${a})`],
  DDX: ["f", "f", (a) => `dpdx(${a})`],
  DDY: ["f", "f", (a) => `dpdy(${a})`],
  DDX_FINE: ["f", "f", (a) => `dpdxFine(${a})`],
  DDY_FINE: ["f", "f", (a) => `dpdyFine(${a})`],
  CMP: ["f", "f", (a, b, c) => `select(${c}, ${b}, ${a} < vec4f())`],
  SLT: ["f", "f", (a, b) => `select(vec4f(), vec4f(1), ${a} < ${b})`],
  SGE: ["f", "f", (a, b) => `select(vec4f(), vec4f(1), ${a} >= ${b})`],
  SEQ: ["f", "f", (a, b) => `select(vec4f(), vec4f(1), ${a} == ${b})`],
  SNE: ["f", "f", (a, b) => `select(vec4f(), vec4f(1), ${a} != ${b})`],
  SGT: ["f", "f", (a, b) => `select(vec4f(), vec4f(1), ${a} > ${b})`],
  SLE: ["f", "f", (a, b) => `select(vec4f(), vec4f(1), ${a} <= ${b})`],
  FSLT: ["f", "u", (a, b) => `select(vec4u(), NOT, ${a} < ${b})`],
  FSGE: ["f", "u", (a, b) => `select(vec4u(), NOT, ${a} >= ${b})`],
  FSEQ: ["f", "u", (a, b) => `select(vec4u(), NOT, ${a} == ${b})`],
  FSNE: ["f", "u", (a, b) => `select(vec4u(), NOT, ${a} != ${b})`],
  F2I: ["f", "i", (a) => `vec4i(${a})`],
  F2U: ["f", "u", (a) => `vec4u(${a})`],
  I2F: ["i", "f", (a) => `vec4f(${a})`],
  U2F: ["u", "f", (a) => `vec4f(${a})`],
  ARL: ["f", "i", (a) => `vec4i(floor(${a}))`],
  ARR: ["f", "i", (a) => `vec4i(round(${a}))`],
  UARL: ["u", "u", (a) => a],
  NOT: ["u", "u", (a) => `~${a}`],
  AND: ["u", "u", (a, b) => `${a} & ${b}`],
  OR: ["u", "u", (a, b) => `${a} | ${b}`],
  XOR: ["u", "u", (a, b) => `${a} ^ ${b}`],
  SHL: ["u", "u", (a, b) => `${a} << (${b} & vec4u(31))`],
  USHR: ["u", "u", (a, b) => `${a} >> (${b} & vec4u(31))`],
  ISHR: ["i", "i", (a, b) => `${a} >> (bitcast<vec4u>(${b}) & vec4u(31))`],
  UADD: ["u", "u", (a, b) => `${a} + ${b}`],
  UMUL: ["u", "u", (a, b) => `${a} * ${b}`],
  UMAD: ["u", "u", (a, b, c) => `${a} * ${b} + ${c}`],
  UDIV: ["u", "u", (a, b) => `${a} / ${b}`],
  UMOD: ["u", "u", (a, b) => `${a} % ${b}`],
  IDIV: ["i", "i", (a, b) => `${a} / ${b}`],
  MOD: ["i", "i", (a, b) => `${a} % ${b}`],
  INEG: ["i", "i", (a) => `-${a}`],
  IABS: ["i", "i", (a) => `abs(${a})`],
  ISSG: ["i", "i", (a) => `sign(${a})`],
  IMIN: ["i", "i", (a, b) => `min(${a}, ${b})`],
  IMAX: ["i", "i", (a, b) => `max(${a}, ${b})`],
  UMIN: ["u", "u", (a, b) => `min(${a}, ${b})`],
  UMAX: ["u", "u", (a, b) => `max(${a}, ${b})`],
  ISLT: ["i", "u", (a, b) => `select(vec4u(), NOT, ${a} < ${b})`],
  ISGE: ["i", "u", (a, b) => `select(vec4u(), NOT, ${a} >= ${b})`],
  USLT: ["u", "u", (a, b) => `select(vec4u(), NOT, ${a} < ${b})`],
  USGE: ["u", "u", (a, b) => `select(vec4u(), NOT, ${a} >= ${b})`],
  USEQ: ["u", "u", (a, b) => `select(vec4u(), NOT, ${a} == ${b})`],
  USNE: ["u", "u", (a, b) => `select(vec4u(), NOT, ${a} != ${b})`],
  UCMP: ["u", "u", (a, b, c) => `select(${c}, ${b}, ${a} != vec4u())`],
  BREV: ["u", "u", (a) => `reverseBits(${a})`],
  POPC: ["u", "u", (a) => `countOneBits(${a})`],
  LSB: ["u", "u", (a) => `firstTrailingBit(${a})`],
  UMSB: ["u", "u", (a) => `firstLeadingBit(${a})`],
  IMSB: ["i", "i", (a) => `firstLeadingBit(${a})`],
};
/** Those that give one number, in every component. */
const ONE: Record<string, (...a: string[]) => string> = {
  RCP: (a) => `1.0 / ${a}.x`,
  RSQ: (a) => `inverseSqrt(abs(${a}.x))`,
  SQRT: (a) => `sqrt(${a}.x)`,
  EX2: (a) => `exp2(${a}.x)`,
  LG2: (a) => `log2(${a}.x)`,
  POW: (a, b) => `pow(${a}.x, ${b}.x)`,
  SIN: (a) => `sin(${a}.x)`,
  COS: (a) => `cos(${a}.x)`,
  DP2: (a, b) => `dot(${a}.xy, ${b}.xy)`,
  DP3: (a, b) => `dot(${a}.xyz, ${b}.xyz)`,
  DP4: (a, b) => `dot(${a}, ${b})`,
};

const ALPHA_TESTS = [
  "false",
  "A < R",
  "A == R",
  "A <= R",
  "A > R",
  "A != R",
  "A >= R",
];

class Writer {
  readonly bindings: Bindings = { constants: new Map(), textures: new Map() };
  private readonly body: string[] = [];
  private depth = 1;
  private temporaries = 0;
  /** Files that are reached by an index that's computed, and so are arrays. */
  private readonly arrays = new Set<string>();
  /** Temporaries' ARRAY()s: where they begin, and how many there are. */
  private readonly regions: { id: number; first: number; last: number }[] = [];
  /** Registers there are, by file: the highest number. */
  private readonly highest = new Map<string, number>();
  private readonly views = new Map<number, string[]>();

  constructor(
    readonly shader: Shader,
    private readonly textures: readonly (TextureKind | null)[],
  ) {
    for (const d of shader.declarations) {
      this.highest.set(
        d.file,
        Math.max(d.last, this.highest.get(d.file) ?? -1),
      );
      if (d.file === "CONST") {
        const n = Math.max(0, d.dim);
        this.bindings.constants.set(
          n,
          Math.max(d.last + 1, this.bindings.constants.get(n) ?? 0),
        );
      } else if (d.file === "SVIEW")
        for (let i = d.first; i <= d.last; i++) this.views.set(i, d.rest);
      else if (d.file === "TEMP" && d.array !== 0)
        this.regions.push({ id: d.array, first: d.first, last: d.last });
      else if (["IMAGE", "BUFFER", "MEMORY", "HWATOMIC"].includes(d.file))
        unsupported(d.file);
    }
    for (const i of shader.code)
      for (const o of i.operands) {
        if (o.dimIndirect !== null) unsupported("choosing a buffer by number");
        if (o.indirect !== null && (o.file !== "TEMP" || o.array === 0))
          this.arrays.add(o.file);
      }
  }

  line(s: string): void {
    this.body.push("  ".repeat(this.depth) + s);
  }
  private fresh(): string {
    return `r${this.temporaries++}`;
  }

  /** The variables registers are, but for constants. */
  registers(): string {
    const out: string[] = [];
    for (const [file, name] of [
      ["TEMP", "t"],
      ["ADDR", "a"],
      ["IN", "i"],
      ["OUT", "o"],
      ["SV", "s"],
    ] as const) {
      const n = (this.highest.get(file) ?? -1) + 1;
      if (n === 0) continue;
      if (this.arrays.has(file))
        out.push(`var<private> ${name}: array<vec4u, ${n}>;`);
      else
        for (let k = 0; k < n; k++)
          if (file !== "TEMP" || this.region(k) === null)
            out.push(`var<private> ${name}${k}: vec4u;`);
    }
    if (!this.arrays.has("TEMP"))
      for (const r of this.regions)
        out.push(
          `var<private> t_${r.id}: array<vec4u, ${r.last - r.first + 1}>;`,
        );
    const imm = this.shader.immediates;
    // (Not constants of WGSL's: one that's no number would be an error.)
    if (imm.length > 0)
      out.push(
        `var<private> imm: array<vec4u, ${imm.length}> = array<vec4u, ${imm.length}>(${imm
          .map((v) => `vec4u(${v.map((b) => `${b}u`).join(", ")})`)
          .join(", ")});`,
      );
    return out.join("\n");
  }
  private region(
    k: number,
  ): { id: number; first: number; last: number } | null {
    return this.regions.find((r) => k >= r.first && k <= r.last) ?? null;
  }

  /** The variable a register is. */
  register(o: Operand): string {
    const by =
      o.indirect === null
        ? null
        : `bitcast<i32>(${this.register({ ...o, ...o.indirect, swizzle: o.swizzle, indirect: null, dim: -1, array: 0 })}.${XYZW[o.indirect.swizzle]})`;
    const at = (base: number, size: number): string =>
      by === null
        ? `${o.index - base}`
        : `clamp(${by} + ${o.index - base}, 0, ${size - 1})`;
    const size = (this.highest.get(o.file) ?? o.index) + 1;
    switch (o.file) {
      case "CONST": {
        const n = Math.max(0, o.dim);
        const count = Math.max(
          this.bindings.constants.get(n) ?? 0,
          o.indirect === null ? o.index + 1 : 1,
        );
        this.bindings.constants.set(n, count);
        return `c${n}.v[${at(0, count)}]`;
      }
      case "IMM":
        return `imm[${at(0, this.shader.immediates.length)}]`;
      case "TEMP": {
        if (this.arrays.has("TEMP")) return `t[${at(0, size)}]`;
        const r =
          this.regions.find((x) => x.id === o.array && by !== null) ??
          this.region(o.index);
        if (r !== null)
          return `t_${r.id}[${at(r.first, r.last - r.first + 1)}]`;
        return `t${o.index}`;
      }
      case "ADDR":
      case "IN":
      case "OUT":
      case "SV": {
        const name = { ADDR: "a", IN: "i", OUT: "o", SV: "s" }[o.file];
        return this.arrays.has(o.file)
          ? `${name}[${at(0, size)}]`
          : `${name}${o.index}`;
      }
    }
    return unsupported(o.file);
  }

  /** What an instruction takes: four of a kind. */
  source(o: Operand, kind: Kind): string {
    const letters = o.swizzle.map((s) => XYZW[s]).join("");
    let v = this.register(o) + (letters === XYZW ? "" : `.${letters}`);
    if (kind !== "u") v = `bitcast<${VEC[kind]}>(${v})`;
    if (o.absolute) v = `abs(${v})`;
    // (Of an unsigned one, what's as much below zero.)
    if (o.negate) v = kind === "u" ? `(~${v} + vec4u(1))` : `(-${v})`;
    return v;
  }

  /** Writes four of a kind to those of a register that are to be. */
  store(o: Operand, kind: Kind, value: string, saturate = false): void {
    let v = value;
    if (saturate) v = `clamp(${v}, vec4f(), vec4f(1))`;
    if (kind !== "u") v = `bitcast<vec4u>(${v})`;
    const to = this.register(o);
    if (o.mask === 15) return this.line(`${to} = ${v};`);
    const r = this.fresh();
    this.line(`let ${r} = ${v};`);
    for (let k = 0; k < 4; k++)
      if (o.mask & (1 << k)) this.line(`${to}.${XYZW[k]} = ${r}.${XYZW[k]};`);
  }

  private block(open: string): void {
    this.line(open);
    this.depth++;
  }
  private end(close = "}"): void {
    this.depth--;
    this.line(close);
  }

  instructions(): void {
    for (const i of this.shader.code) this.instruction(i);
  }
  private instruction(i: Instruction): void {
    const [d, ...s] = i.operands;
    const each = EACH[i.op];
    if (each !== undefined) {
      const [from, to, how] = each;
      return this.store(
        d,
        to,
        how(...s.map((o) => this.source(o, from))),
        i.saturate,
      );
    }
    const one = ONE[i.op];
    if (one !== undefined)
      return this.store(
        d,
        "f",
        `vec4f(${one(...s.map((o) => this.source(o, "f")))})`,
        i.saturate,
      );
    switch (i.op) {
      case "MOV": {
        // (Of no type, unless it's more than moved.)
        const kind: Kind =
          i.saturate || s[0].negate || s[0].absolute ? "f" : "u";
        return this.store(d, kind, this.source(s[0], kind), i.saturate);
      }
      case "IF":
        return this.block(`if (${this.source(i.operands[0], "f")}.x != 0.0) {`);
      case "UIF":
        return this.block(`if (${this.source(i.operands[0], "u")}.x != 0u) {`);
      case "ELSE":
        this.end("} else {");
        this.depth++;
        return;
      case "ENDIF":
      case "ENDLOOP":
        return this.end();
      case "BGNLOOP":
        return this.block("loop {");
      case "BRK":
        return this.line("if (true) { break; }");
      case "CONT":
        return this.line("if (true) { continue; }");
      case "RET":
        return this.line("if (true) { return; }");
      case "KILL":
      case "DEMOTE":
        return this.line("if (true) { discard; }");
      case "KILL_IF":
        return this.line(
          `if (any(${this.source(i.operands[0], "f")} < vec4f())) { discard; }`,
        );
      case "NOP":
      case "END":
        return;
      case "TEX":
      case "TXP":
      case "TXB":
      case "TXL":
      case "TXD":
      case "TXF":
      case "TXQ":
      case "TG4":
      case "TEX2":
      case "TXB2":
      case "TXL2":
        return this.texture(i, d, s);
    }
    unsupported(i.op);
  }

  private texture(i: Instruction, d: Operand, s: Operand[]): void {
    const unit = s[s.length - 1];
    if (unit.file !== "SAMP" || unit.indirect !== null)
      unsupported("choosing a texture by number");
    const n = unit.index;
    const target = i.words[0];
    const shadow = target.startsWith("SHADOW");
    const layered = target.includes("ARRAY");
    const cube = target.includes("CUBE");
    const lone = /^(SHADOW)?1D/.test(target);
    const type = this.views.get(n)?.[1] ?? "FLOAT";
    const kind: TextureKind = this.textures[n] ?? {
      // (Nothing's bound: something is, that's empty.)
      dimension: cube
        ? layered
          ? "cube_array"
          : "cube"
        : layered
          ? "2d_array"
          : target === "3D"
            ? "3d"
            : "2d",
      sample: shadow
        ? "depth"
        : type === "SINT"
          ? "i32"
          : type === "UINT"
            ? "u32"
            : "f32",
      swizzle: [0, 1, 2, 3],
    };
    const compares = shadow && kind.sample === "depth";
    if (shadow && !compares) unsupported("comparing what isn't depth");
    const before = this.bindings.textures.get(n);
    if (before !== undefined && before.compares !== compares && i.op !== "TXQ")
      unsupported("a texture that's compared and isn't");
    if (before === undefined || i.op !== "TXQ")
      this.bindings.textures.set(n, { kind, compares });
    const T = `x${n}`;
    const out: Kind =
      kind.sample === "i32" ? "i" : kind.sample === "u32" ? "u" : "f";

    if (i.op === "TXQ") {
      const lod = `${this.source(s[0], "i")}.x`;
      const layers = layered ? `i32(textureNumLayers(${T}))` : "0";
      const levels = `i32(textureNumLevels(${T}))`;
      const size =
        kind.dimension === "2d_ms"
          ? `textureDimensions(${T})`
          : `textureDimensions(${T}, ${lod})`;
      const of =
        kind.dimension === "3d"
          ? `vec4i(vec3i(${size}), ${levels})`
          : lone
            ? `vec4i(i32(${size}.x), ${layers}, 0, ${levels})`
            : `vec4i(vec2i(${size}), ${layers}, ${levels})`;
      return this.store(d, "i", of);
    }

    const coordinates = this.fresh();
    this.line(
      `let ${coordinates} = ${this.source(s[0], i.op === "TXF" ? "i" : "f")};`,
    );
    const C = coordinates;
    const offsets = i.words.slice(1).map((w) => operand(w));
    if (offsets.length > 1) unsupported("several offsets");
    const offset = offsets[0]
      ? `${this.source(offsets[0], "i")}.${kind.dimension === "3d" ? "xyz" : "xy"}`
      : null;
    // Where a lone dimension is, the other is in the middle.
    const layer = layered
      ? `i32(round(${C}.${cube ? "w" : lone ? "y" : "z"}))`
      : null;

    if (i.op === "TXF") {
      const at =
        kind.dimension === "3d"
          ? `${C}.xyz`
          : lone
            ? `vec2i(${C}.x, 0)`
            : `${C}.xy`;
      const moved = offset === null ? at : `${at} + ${offset}`;
      const args = [T, moved];
      if (layered) args.push(`${C}.${lone ? "y" : "z"}`);
      args.push(`${C}.w`);
      return this.sampled(
        d,
        kind,
        out,
        `textureLoad(${args.join(", ")})`,
        i.saturate,
      );
    }

    const by = i.op === "TXP" ? ` / ${C}.w` : "";
    let at =
      kind.dimension === "3d" || cube
        ? `${C}.xyz${by}`
        : lone
          ? `vec2f(${C}.x${by}, 0.5)`
          : `${C}.xy${by}`;
    if (target.endsWith("RECT"))
      at = `(${at}) / vec2f(textureDimensions(${T}))`;
    // (WebGPU's offsets are constants; what they come to is the same but at an edge.)
    if (offset !== null)
      at =
        kind.dimension === "3d"
          ? `(${at}) + vec3f(${offset}) / vec3f(textureDimensions(${T}))`
          : `(${at}) + vec2f(${offset}) / vec2f(textureDimensions(${T}))`;

    const args = [T, `y${n}`, at];
    if (layer !== null) args.push(layer);
    const second = s.length > 2 ? this.source(s[1], "f") : "";
    if (i.op === "TG4") {
      if (compares) unsupported("gathering what's compared");
      const which = `${this.source(s[1], "u")}.x`;
      const gather = (k: number): string =>
        kind.sample === "depth"
          ? `textureGather(${args.join(", ")})`
          : `textureGather(${k}, ${args.join(", ")})`;
      const r = this.fresh();
      this.line(`var ${r} = ${gather(kind.swizzle[0] & 3)};`);
      for (let k = 1; k < 4; k++)
        this.line(
          `if (${which} == ${k}u) { ${r} = ${gather(kind.swizzle[k] & 3)}; }`,
        );
      return this.store(d, out, r, i.saturate);
    }
    if (compares) {
      // What it's compared with comes after the coordinates.
      const ref =
        i.op === "TEX2"
          ? `${second}.x`
          : cube
            ? `${C}.w`
            : layered && !lone
              ? `${C}.w`
              : `${C}.z${by}`;
      // (At a level that's asked for, or with a bias, it's the first there.)
      const f =
        i.op === "TEX" || i.op === "TEX2" || i.op === "TXP"
          ? this.shader.stage === "FRAG"
            ? "textureSampleCompare"
            : "textureSampleCompareLevel"
          : "textureSampleCompareLevel";
      return this.sampled(
        d,
        kind,
        "f",
        `vec4f(vec3f(${f}(${[...args, ref].join(", ")})), 1.0)`,
        i.saturate,
      );
    }
    let f = "textureSample";
    if (i.op === "TXL" || i.op === "TXL2") {
      f = "textureSampleLevel";
      args.push(i.op === "TXL2" ? `${second}.x` : `${C}.w`);
    } else if (i.op === "TXD") {
      f = "textureSampleGrad";
      const part = kind.dimension === "3d" || cube ? "xyz" : "xy";
      for (const o of [s[1], s[2]]) {
        const g = this.source(o, "f");
        args.push(lone ? `vec2f(${g}.x, 0.0)` : `${g}.${part}`);
      }
    } else if (this.shader.stage !== "FRAG") {
      f = "textureSampleLevel";
      args.push("0.0");
    } else if (i.op === "TXB" || i.op === "TXB2") {
      f = "textureSampleBias";
      args.push(i.op === "TXB2" ? `${second}.x` : `${C}.w`);
    }
    // Depth that's only looked at has levels that are integers, and no gradients.
    if (kind.sample === "depth") {
      if (f === "textureSampleLevel") args.push(`i32(${args.pop()})`);
      else if (f !== "textureSample") {
        args.length = layer === null ? 3 : 4;
        f = "textureSample";
      }
    }
    this.sampled(d, kind, out, `${f}(${args.join(", ")})`, i.saturate);
  }

  /** What a texture gave, each component where its view has it. */
  private sampled(
    d: Operand,
    kind: TextureKind,
    out: Kind,
    value: string,
    saturate: boolean,
  ): void {
    const r = this.fresh();
    const four =
      kind.sample === "depth" && !value.startsWith("vec4f(")
        ? `vec4f(vec3f(${value}), 1.0)`
        : value;
    this.line(`let ${r} = ${four};`);
    const of = SCALAR[out];
    const v = kind.swizzle.every((k, at) => k === at)
      ? r
      : `${VEC[out]}(${kind.swizzle
          .map((k) => (k < 4 ? `${r}.${XYZW[k]}` : `${of}(${k - 4})`))
          .join(", ")})`;
    this.store(d, out, v, saturate);
  }

  // -------------------------------------------------------------- around it

  declared(group: number): string {
    const out = [
      `diagnostic(off, derivative_uniformity);`,
      `const NOT = vec4u(0xffffffffu);`,
      DRIVER_BLOCK,
      `@group(${group}) @binding(${DRIVER}) var<uniform> driver: Driver;`,
    ];
    for (const [n, count] of this.bindings.constants)
      out.push(
        `struct C${n} { v: array<vec4u, ${count}> }`,
        `@group(${group}) @binding(${CONSTANTS + n}) var<uniform> c${n}: C${n};`,
      );
    for (const [n, { kind, compares }] of this.bindings.textures) {
      const type =
        kind.sample === "depth"
          ? `texture_depth_${kind.dimension}`
          : kind.dimension === "2d_ms"
            ? `texture_multisampled_2d<${kind.sample}>`
            : `texture_${kind.dimension}<${kind.sample}>`;
      out.push(
        `@group(${group}) @binding(${TEXTURES + n}) var x${n}: ${type};`,
        `@group(${group}) @binding(${SAMPLERS + n}) var y${n}: sampler${compares ? "_comparison" : ""};`,
      );
    }
    return out.join("\n");
  }
  written(): string {
    return this.body.join("\n");
  }
  /** The variable that input, output or system value is. */
  variable(file: "IN" | "OUT" | "SV", index: number): string {
    return this.register({
      file,
      dim: -1,
      dimIndirect: null,
      index,
      indirect: null,
      array: 0,
      swizzle: [0, 1, 2, 3],
      mask: 15,
      negate: false,
      absolute: false,
    });
  }
}

const interpolated = (v: Varying): string =>
  v.interpolation === "flat"
    ? "@interpolate(flat, either)"
    : `@interpolate(${v.interpolation})`;

/** Its group is 0. */
export function vertexShader(s: Shader, key: VertexKey): Compiled {
  const w = new Writer(s, key.textures);
  w.instructions();
  const inputs: string[] = [];
  const before: string[] = [];
  for (const d of s.declarations) {
    if (d.file === "IN")
      for (let i = d.first; i <= d.last; i++) {
        const kind = key.attributes[i];
        const to = w.variable("IN", i);
        if (kind === undefined) {
          // (Nothing's given for it.)
          before.push(`  ${to} = bitcast<vec4u>(vec4f(0, 0, 0, 1));`);
          continue;
        }
        const type =
          kind === "f"
            ? "vec4f"
            : kind === "u" || kind === "n"
              ? "vec4u"
              : "vec4i";
        inputs.push(`@location(${i}) v${i}: ${type}`);
        const value = {
          f: `bitcast<vec4u>(v${i})`,
          i: `bitcast<vec4u>(v${i})`,
          u: `v${i}`,
          s: `bitcast<vec4u>(vec4f(v${i}))`,
          n: `bitcast<vec4u>(vec4f(v${i}))`,
          x: `bitcast<vec4u>(vec4f(v${i}) / vec4f(65536, 65536, 65536, 1))`,
        }[kind];
        before.push(`  ${to} = ${value};`);
      }
    else if (d.file === "SV")
      for (let i = d.first; i <= d.last; i++) {
        const to = w.variable("SV", i);
        const value = {
          VERTEXID: "vertex",
          VERTEXID_NOBASE: "vertex",
          INSTANCEID: "instance",
          BASEVERTEX: "0u",
          BASEINSTANCE: "0u",
          DRAWID: "0u",
        }[d.semantic];
        if (value === undefined) return unsupported(d.semantic);
        before.push(`  ${to} = vec4u(${value});`);
      }
  }
  inputs.push(
    "@builtin(vertex_index) vertex: u32",
    "@builtin(instance_index) instance: u32",
  );
  const given = new Map<string, string>();
  for (const d of s.declarations)
    if (d.file === "OUT")
      for (let i = d.first; i <= d.last; i++)
        given.set(
          `${d.semantic} ${d.index + i - d.first}`,
          w.variable("OUT", i),
        );
  const position = given.get("POSITION 0");
  const members = ["@builtin(position) place: vec4f"];
  const after: string[] = [
    "  var out: Out;",
    `  let p = ${position === undefined ? "vec4f(0, 0, 0, 1)" : `bitcast<vec4f>(${position})`};`,
    "  out.place = vec4f(",
    "    p.xy * driver.place.xy + p.w * driver.place.zw,",
    "    p.z * driver.depth.x + p.w * driver.depth.y,",
    "    p.w,",
    "  );",
  ];
  key.varyings.forEach((v, n) => {
    const flat = v.interpolation === "flat";
    members.push(
      `@location(${n}) ${interpolated(v)} v${n}: ${flat ? "vec4u" : "vec4f"}`,
    );
    const from = given.get(`${v.semantic} ${v.index}`);
    // (GL has what wasn't written be anything; a color's alpha is best one.)
    const value = from ?? "bitcast<vec4u>(vec4f(0, 0, 0, 1))";
    after.push(`  out.v${n} = ${flat ? value : `bitcast<vec4f>(${value})`};`);
  });
  const code = `${w.declared(0)}
${w.registers()}
struct Out {
  ${members.join(",\n  ")},
}
fn shader() {
${w.written()}
}
@vertex fn main(
  ${inputs.join(",\n  ")},
) -> Out {
${before.join("\n")}
  shader();
${after.join("\n")}
  return out;
}
`;
  return { code, bindings: w.bindings };
}

/** Its group is 1. */
export function fragmentShader(s: Shader, key: FragmentKey): Compiled {
  if (key.clipPlanes !== 0) return unsupported("clip planes");
  const w = new Writer(s, key.textures);
  w.instructions();
  const inputs = [
    "@builtin(position) place: vec4f",
    "@builtin(front_facing) front: bool",
  ];
  const before: string[] = [];
  let n = 0;
  const taken = varyings(s, key.flat);
  for (const d of s.declarations) {
    if (d.file !== "IN" && d.file !== "SV") continue;
    for (let i = d.first; i <= d.last; i++) {
      const to = w.variable(d.file, i);
      if (d.semantic === "POSITION") {
        // (From the top, at pixels' middles, as WebGPU has it, unless it says.)
        const whole = s.properties.get("FS_COORD_PIXEL_CENTER") === "INTEGER";
        before.push(
          `  ${to} = bitcast<vec4u>(${whole ? "place - vec4f(0.5, 0.5, 0, 0)" : "place"});`,
        );
      } else if (d.semantic === "FACE")
        before.push(
          d.file === "SV"
            ? `  ${to} = select(vec4u(), NOT, front);`
            : `  ${to} = bitcast<vec4u>(vec4f(select(-1.0, 1.0, front), 0, 0, 1));`,
        );
      else if (d.file === "SV" || d.semantic === "PCOORD")
        return unsupported(d.semantic);
      else {
        const v = taken[n];
        const flat = v.interpolation === "flat";
        inputs.push(
          `@location(${n}) ${interpolated(v)} v${n}: ${flat ? "vec4u" : "vec4f"}`,
        );
        before.push(`  ${to} = ${flat ? `v${n}` : `bitcast<vec4u>(v${n})`};`);
        n++;
      }
    }
  }
  const members: string[] = [];
  const after: string[] = ["  var out: Out;"];
  const colors = new Map<number, string>();
  for (const d of s.declarations)
    if (d.file === "OUT")
      for (let i = d.first; i <= d.last; i++) {
        const from = w.variable("OUT", i);
        if (d.semantic === "COLOR") colors.set(d.index + i - d.first, from);
        else if (d.semantic === "POSITION") {
          members.push("@builtin(frag_depth) depth: f32");
          after.push(`  out.depth = bitcast<f32>(${from}.z);`);
        } else if (d.semantic === "SAMPLEMASK") {
          members.push("@builtin(sample_mask) covered: u32");
          after.push(`  out.covered = ${from}.x;`);
        } else return unsupported(d.semantic);
      }
  const everywhere = s.properties.get("FS_COLOR0_WRITES_ALL_CBUFS") === "1";
  if (key.alphaTest !== 7) {
    const a = colors.get(0);
    if (a !== undefined)
      after.unshift(
        `  let A = bitcast<f32>(${a}.w);`,
        `  let R = driver.depth.z;`,
        `  if (!(${ALPHA_TESTS[key.alphaTest]})) { discard; }`,
      );
  }
  key.targets.forEach((type, k) => {
    if (type === null) return;
    const from = colors.get(everywhere ? 0 : k);
    members.push(`@location(${k}) c${k}: vec4<${type}>`);
    if (from !== undefined)
      after.push(
        `  out.c${k} = ${type === "u32" ? from : `bitcast<vec4<${type}>>(${from})`};`,
      );
  });
  const code = `${w.declared(1)}
${w.registers()}
${members.length > 0 ? `struct Out {\n  ${members.join(",\n  ")},\n}` : ""}
fn shader() {
${w.written()}
}
@fragment fn main(
  ${inputs.join(",\n  ")},
)${members.length > 0 ? " -> Out" : ""} {
${before.join("\n")}
  shader();
${(members.length > 0 ? after : after.filter((l) => !l.includes("var out"))).join("\n")}
${members.length > 0 ? "  return out;" : ""}
}
`;
  return { code, bindings: w.bindings };
}
