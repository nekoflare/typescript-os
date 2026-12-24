// What the compiler for Xe2 GPUs works on between WGSL and machine code: a
// shader's entry point with everything it calls put into it, as a tree of
// blocks whose instructions are of scalars. front/ makes it, optimize/ makes
// it better, select/ makes instructions of it.
//
// A program is told from the view of one lane (a pixel, a vertex). Sixteen
// run together, and nothing here lets one see another's values.
//
// - A Temp is given its value by exactly one instruction, and is there from
//   then on in the block that's in, and in the blocks inside of that one.
// - A Cell can be set again and again. Whatever has to get out of a block, or
//   from one turn of a loop to the next, is in a cell: there are no phis.
// - A Stack is an array that's indexed as the shader runs, and too big for
//   registers. It's in scratch memory, each lane's its own.
//
// Control flow is what the hardware has: `if`, a loop without an end, and
// `break` and `continue` of the innermost loop. What WGSL has besides (what
// a loop does between its turns, returns, discard) front/ makes of these.
import { WgslError } from "../virgl/wgsl-parse";

/** Of a bool, what's true is all ones and what's false 0. */
export type IrType = "f32" | "i32" | "u32" | "bool";

export type Constant = {
  readonly k: "const";
  readonly type: IrType;
  /** As they are in a register: from 0 to 2^32 - 1. */
  readonly bits: number;
};
export type Temp = {
  readonly k: "temp";
  readonly id: number;
  readonly type: IrType;
  /** All lanes that run then have the same: optimize/uniform.ts says so, and until it did it's false. */
  uniform: boolean;
};
export type Value = Constant | Temp;

export type Cell = {
  readonly id: number;
  readonly type: IrType;
  /** For people. */
  readonly name: string;
  uniform: boolean;
};
export type Stack = {
  readonly id: number;
  readonly name: string;
  /** Each lane's, in values (four bytes). */
  readonly size: number;
};

export type Binding = {
  readonly kind: "uniform" | "storage" | "texture" | "sampler";
  readonly group: number;
  readonly binding: number;
  readonly name: string;
  /** A texture's: what its texels come as. */
  readonly scalar: "f32" | "i32" | "u32";
  readonly multisampled: boolean;
  /** A uniform buffer's, in bytes, as the shader declares it; else 0. */
  readonly size: number;
};

/** One value (a component) that's there when a lane begins. */
export type Input =
  /** A vertex's attribute; what the buffer hasn't is 0, 0, 0, 1. */
  | {
      readonly kind: "attribute";
      readonly location: number;
      readonly comp: number;
      readonly type: IrType;
    }
  /** From the vertex shader. "linear": without regard to the perspective. */
  | {
      readonly kind: "varying";
      readonly location: number;
      readonly comp: number;
      readonly type: IrType;
      readonly how: "flat" | "perspective" | "linear";
    }
  /** Both as WebGPU has them: with the first vertex or instance added. */
  | {
      readonly kind: "vertex_index" | "instance_index";
      readonly type: "u32";
    }
  /** A pixel's position: x and y (in the middle: .5), z, and 1 / w. */
  | {
      readonly kind: "position";
      readonly comp: number;
      readonly type: "f32";
    };

/** One value (a component) that a lane ends with. */
export type Output =
  | {
      readonly kind: "position";
      readonly comp: number;
      readonly type: "f32";
    }
  | {
      readonly kind: "varying";
      readonly location: number;
      readonly comp: number;
      readonly type: IrType;
    }
  /** A color target's. */
  | {
      readonly kind: "color";
      readonly location: number;
      readonly comp: number;
      readonly type: IrType;
    }
  /** Which samples are written: a bit each. Only for targets that have several. */
  | { readonly kind: "sample_mask"; readonly type: "u32" };

export type Block = Node[];
export type Node = {
  /** WGSL's, which it comes from: every pass keeps it, and gives what it makes the line of what it's made from. */
  line: number;
} & (
  | { k: "op"; op: OpName; dst: Temp; args: Value[] }
  /** `input`: which of the program's. Only in the program's own block, before all else. */
  | { k: "input"; dst: Temp; input: number }
  | { k: "get"; dst: Temp; cell: Cell }
  | { k: "set"; cell: Cell; value: Value }
  /**
   * Values that are one after the other in a buffer, from `offset` on
   * (bytes, u32, divisible by 4): 1 to 4 of them, or, where the offset is
   * uniform, also 8, 16, 32 or 64. Null: nobody wants that one. Beyond the
   * buffer's end is 0.
   */
  | { k: "load"; dst: (Temp | null)[]; binding: Binding; offset: Value }
  /** textureSampleLevel: always four, of which those nobody wants are null. Textures have one level. */
  | {
      k: "sample";
      dst: (Temp | null)[];
      texture: Binding;
      sampler: Binding;
      u: Value;
      v: Value;
      level: Value;
    }
  /** textureLoad, x and y i32: `level` (i32) is which sample if the texture has several. Beyond its edges is 0. */
  | {
      k: "fetch";
      dst: (Temp | null)[];
      texture: Binding;
      x: Value;
      y: Value;
      level: Value;
    }
  /** textureDimensions, of the first level: two, u32. */
  | { k: "size"; dst: (Temp | null)[]; texture: Binding }
  /** 1 to 4 values that are one after the other in a stack, from `at` on (u32, in values). What was never written is anything. */
  | { k: "peek"; dst: (Temp | null)[]; stack: Stack; at: Value }
  | { k: "poke"; stack: Stack; at: Value; values: Value[] }
  /** `uniform`: all lanes that come there go the same way (optimize/uniform.ts says so). */
  | { k: "if"; test: Value; then: Block; else: Block; uniform: boolean }
  /** Without an end, but by a break. `uniform`: all lanes that began it leave it together. */
  | { k: "loop"; body: Block; uniform: boolean }
  /** Of the innermost loop. Nothing comes after one in its block. */
  | { k: "break" | "continue" }
  /** The program's end: the last in its own block, and nowhere else. `alive`: null, or whether the pixel is drawn at all (discard). */
  | { k: "finish"; alive: Value | null; outputs: Value[] }
);

export type Program = {
  stage: "vertex" | "fragment";
  entryPoint: string;
  /** Each once. */
  inputs: Input[];
  /** What finish has a value for each of. A vertex shader's begin with the position's four; varyings and colors are there with all their components, in order. */
  outputs: Output[];
  /** Those that are used, by group and binding, each once: nodes have these objects. */
  bindings: Binding[];
  cells: Cell[];
  stacks: Stack[];
  body: Block;
  /** The next temp's or cell's number. */
  next: number;
};

// ---------------------------------------------------------------- operations

/**
 * What each operation takes, and gives: f, i, u and b are f32, i32, u32 and
 * bool; n is i32 or u32, the same wherever it's said; * is any, the same
 * wherever it's said; ? is any, whatever the others are.
 *
 * Those that aren't here are made of these: a - b is a + -b, a / b is
 * a * finv(b), a > b is b < a. As in WGSL, there may be a rounding less than
 * is written: optimize/ may make one fmad of an fmul and an fadd.
 */
export const OPS = {
  // Floats. NaN is whatever comes of it, as WGSL lets it be; but a comparison with one is false, and fne true.
  fadd: "ff:f",
  fmul: "ff:f",
  /** a * b + c, rounded once. */
  fmad: "fff:f",
  /** The other one if one is NaN. */
  fmin: "ff:f",
  fmax: "ff:f",
  fneg: "f:f",
  fabs: "f:f",
  /** From 0 to 1; NaN is 0. */
  fsat: "f:f",
  ffloor: "f:f",
  fceil: "f:f",
  ftrunc: "f:f",
  /** To the nearest whole number, and to the even one of two. */
  fround: "f:f",
  /** x - floor(x). */
  ffract: "f:f",
  // By the math unit: not as exact, within what WGSL allows.
  finv: "f:f",
  fsqrt: "f:f",
  frsq: "f:f",
  fexp2: "f:f",
  flog2: "f:f",
  fsin: "f:f",
  fcos: "f:f",
  /** Of a base that isn't negative. */
  fpow: "ff:f",
  feq: "ff:b",
  fne: "ff:b",
  flt: "ff:b",
  fge: "ff:b",

  // Integers; what's too much for 32 bits is cut off.
  iadd: "nn:n",
  imul: "nn:n",
  /** The upper 32 bits of the product's 64. */
  umulh: "uu:u",
  ineg: "n:n",
  iabs: "i:i",
  imin: "ii:i",
  imax: "ii:i",
  umin: "uu:u",
  umax: "uu:u",
  // The divisor isn't 0, nor is the quotient too big: front/ sees to that.
  idiv: "ii:i",
  irem: "ii:i",
  udiv: "uu:u",
  urem: "uu:u",
  ieq: "nn:b",
  ine: "nn:b",
  ilt: "ii:b",
  ige: "ii:b",
  ult: "uu:b",
  uge: "uu:b",
  and: "nn:n",
  or: "nn:n",
  xor: "nn:n",
  not: "n:n",
  // By how much: its lowest five bits.
  shl: "nu:n",
  shr: "uu:u",
  asr: "iu:i",
  /** Bits: of the first, from the second on, as many as the third says (offset and count together 32 at most, and count not 0). */
  ubfe: "uuu:u",
  ibfe: "iuu:i",
  popcount: "n:n",
  bitrev: "n:n",

  // Bools.
  band: "bb:b",
  bor: "bb:b",
  bxor: "bb:b",
  bnot: "b:b",

  // Between them.
  /** The second if the first is true, else the third. */
  select: "b**:*",
  /** Towards 0; what's too much is the most there is of it, and NaN 0. */
  f2i: "f:i",
  f2u: "f:u",
  i2f: "i:f",
  u2f: "u:f",
  /** The same bits. Not to or from a bool: those are select(b, 1, 0) and ine(x, 0). */
  bits: "?:?",
  /** The same value: what passes leave of what they replaced. */
  mov: "*:*",
} as const;
export type OpName = keyof typeof OPS;

/** Those whose first two operands can be exchanged. */
export const COMMUTES: ReadonlySet<OpName> = new Set<OpName>([
  "fadd",
  "fmul",
  "fmad",
  "fmin",
  "fmax",
  "feq",
  "fne",
  "iadd",
  "imul",
  "umulh",
  "imin",
  "imax",
  "umin",
  "umax",
  "ieq",
  "ine",
  "and",
  "or",
  "xor",
  "band",
  "bor",
  "bxor",
]);

const LETTERS: Record<string, IrType> = {
  f: "f32",
  i: "i32",
  u: "u32",
  b: "bool",
};
/** What's wrong with an operation's types, or null. */
export function mistyped(
  op: OpName,
  result: IrType,
  args: readonly IrType[],
): string | null {
  const [takes, gives] = OPS[op].split(":");
  if (args.length !== takes.length)
    return `${op} takes ${takes.length}, not ${args.length}`;
  const same: Record<string, IrType> = {};
  for (let i = 0; i <= args.length; i++) {
    const letter = i < args.length ? takes[i] : gives;
    const type = i < args.length ? args[i] : result;
    let right = letter === "?" ? type !== "bool" : LETTERS[letter] === type;
    if (letter === "n" || letter === "*")
      right =
        (same[letter] ??= type) === type &&
        (letter === "*" || type === "i32" || type === "u32");
    if (!right) return `${op} of (${args.join(", ")}) isn't ${result}`;
  }
  return null;
}

// ---------------------------------------------------------------- constants

const view = new DataView(new ArrayBuffer(4));
/** A float's bits, rounded to 32 of them; and back. */
export function bitsOf(x: number): number {
  view.setFloat32(0, x);
  return view.getUint32(0);
}
export function floatOf(bits: number): number {
  view.setUint32(0, bits);
  return view.getFloat32(0);
}

/** A constant: `x` as JavaScript has it (true is 1, or anything but 0). */
export function constant(type: IrType, x: number): Constant {
  const bits =
    type === "f32"
      ? bitsOf(x)
      : type === "bool"
        ? x !== 0
          ? 0xffffffff
          : 0
        : x >>> 0;
  return { k: "const", type, bits };
}
export const float = (x: number): Constant => constant("f32", x);
export const i32 = (x: number): Constant => constant("i32", x);
export const u32 = (x: number): Constant => constant("u32", x);
export const TRUE = constant("bool", 1);
export const FALSE = constant("bool", 0);

/** A constant's as JavaScript has it; a bool is 0 or 1. */
export function numberOf(c: Constant): number {
  if (c.type === "f32") return floatOf(c.bits);
  if (c.type === "i32") return c.bits | 0;
  if (c.type === "bool") return c.bits !== 0 ? 1 : 0;
  return c.bits;
}

const even = (x: number): number => {
  const down = Math.floor(x);
  if (x - down !== 0.5) return Math.round(x);
  return down % 2 === 0 ? down : down + 1;
};
const least = (a: number, b: number): number =>
  Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.min(a, b);
const most = (a: number, b: number): number =>
  Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.max(a, b);
const within = (x: number, low: number, high: number): number =>
  Number.isNaN(x) ? 0 : Math.trunc(Math.min(Math.max(x, low), high));

/**
 * What an operation comes to, bits in and out: what it means, for whoever
 * folds constants or runs a program. (The math unit's are as exact here as
 * JavaScript's: a GPU's may be a bit off.)
 */
export function evaluate(op: OpName, bits: readonly number[]): number {
  const [a, b, c] = bits;
  const f = (n: number): number => floatOf(bits[n]);
  const truth = (x: boolean): number => (x ? 0xffffffff : 0);
  switch (op) {
    case "fadd":
      return bitsOf(f(0) + f(1));
    case "fmul":
      return bitsOf(f(0) * f(1));
    case "fmad":
      // (A product of two is exact in 64 bits; the sum is rounded twice, which hardly ever shows.)
      return bitsOf(f(0) * f(1) + f(2));
    case "fmin":
      return bitsOf(least(f(0), f(1)));
    case "fmax":
      return bitsOf(most(f(0), f(1)));
    case "fneg":
      return (a ^ 0x80000000) >>> 0;
    case "fabs":
      return a & 0x7fffffff;
    case "fsat":
      return bitsOf(least(most(f(0), 0), 1));
    case "ffloor":
      return bitsOf(Math.floor(f(0)));
    case "fceil":
      return bitsOf(Math.ceil(f(0)));
    case "ftrunc":
      return bitsOf(Math.trunc(f(0)));
    case "fround":
      return bitsOf(even(f(0)));
    case "ffract":
      return bitsOf(f(0) - Math.floor(f(0)));
    case "finv":
      return bitsOf(1 / f(0));
    case "fsqrt":
      return bitsOf(Math.sqrt(f(0)));
    case "frsq":
      return bitsOf(1 / Math.sqrt(f(0)));
    case "fexp2":
      return bitsOf(2 ** f(0));
    case "flog2":
      return bitsOf(Math.log2(f(0)));
    case "fsin":
      return bitsOf(Math.sin(f(0)));
    case "fcos":
      return bitsOf(Math.cos(f(0)));
    case "fpow":
      return bitsOf(f(0) ** f(1));
    case "feq":
      return truth(f(0) === f(1));
    case "fne":
      return truth(f(0) !== f(1));
    case "flt":
      return truth(f(0) < f(1));
    case "fge":
      return truth(f(0) >= f(1));
    case "iadd":
      return (a + b) >>> 0;
    case "imul":
      return Math.imul(a, b) >>> 0;
    case "umulh": {
      const [low, high] = [b & 0xffff, b >>> 16];
      const middle =
        (a >>> 16) * low + Math.floor(((a & 0xffff) * low) / 65536);
      const other = (a & 0xffff) * high + (middle % 65536);
      return (
        (a >>> 16) * high +
        Math.floor(middle / 65536) +
        Math.floor(other / 65536)
      );
    }
    case "ineg":
      return -a >>> 0;
    case "iabs":
      return Math.abs(a | 0) >>> 0;
    case "imin":
      return Math.min(a | 0, b | 0) >>> 0;
    case "imax":
      return Math.max(a | 0, b | 0) >>> 0;
    case "umin":
      return Math.min(a, b);
    case "umax":
      return Math.max(a, b);
    case "idiv":
      return ((a | 0) / (b | 0)) >>> 0;
    case "irem":
      return ((a | 0) % (b | 0)) >>> 0;
    case "udiv":
      return (a / b) >>> 0;
    case "urem":
      return (a % b) >>> 0;
    case "ieq":
      return truth(a === b);
    case "ine":
      return truth(a !== b);
    case "ilt":
      return truth((a | 0) < (b | 0));
    case "ige":
      return truth((a | 0) >= (b | 0));
    case "ult":
      return truth(a < b);
    case "uge":
      return truth(a >= b);
    case "and":
    case "band":
      return (a & b) >>> 0;
    case "or":
    case "bor":
      return (a | b) >>> 0;
    case "xor":
    case "bxor":
      return (a ^ b) >>> 0;
    case "not":
    case "bnot":
      return ~a >>> 0;
    case "shl":
      return (a << (b & 31)) >>> 0;
    case "shr":
      return a >>> (b & 31);
    case "asr":
      return ((a | 0) >> (b & 31)) >>> 0;
    case "ubfe":
      return ((a << (32 - b - c)) >>> 0) >>> (32 - c);
    case "ibfe":
      return ((a << (32 - b - c)) >> (32 - c)) >>> 0;
    case "popcount": {
      let n = 0;
      for (let x = a; x !== 0; x = (x & (x - 1)) >>> 0) n++;
      return n;
    }
    case "bitrev": {
      let x = 0;
      for (let i = 0; i < 32; i++) x = (x << 1) | ((a >>> i) & 1);
      return x >>> 0;
    }
    case "select":
      return a !== 0 ? b : c;
    case "f2i":
      return within(f(0), -2147483648, 2147483647) >>> 0;
    case "f2u":
      return within(f(0), 0, 4294967295) >>> 0;
    case "i2f":
      return bitsOf(a | 0);
    case "u2f":
      return bitsOf(a);
    case "bits":
    case "mov":
      return a;
  }
}

// ---------------------------------------------------------------- making one

/** The compiler's own fault, not the shader's: it's said with the line and the part it's found in. */
export class CompilerError extends Error {
  constructor(line: number, part: string, what: string) {
    super(`xe2 ${part}, at WGSL's line ${line}: ${what}`);
    this.name = "CompilerError";
  }
}
/** What of WGSL isn't taken, or is wrong: the shader's. */
export { WgslError };

/** Puts instructions into a block: whoever makes some has one. */
export class Builder {
  /** What's made is given this line. */
  line = 0;
  /** `block`: where it goes, at its end. */
  constructor(
    readonly program: Program,
    public block: Block,
  ) {}

  temp(type: IrType): Temp {
    return { k: "temp", id: this.program.next++, type, uniform: false };
  }
  cell(type: IrType, name: string): Cell {
    const c = { id: this.program.next++, type, name, uniform: false };
    this.program.cells.push(c);
    return c;
  }
  stack(size: number, name: string): Stack {
    const s = { id: this.program.stacks.length, name, size };
    this.program.stacks.push(s);
    return s;
  }

  /** `result` is only needed for `bits`: of the others it follows from the operands. */
  op(op: OpName, args: Value[], result?: IrType): Temp {
    const gives = OPS[op].slice(-1);
    const type = result ?? LETTERS[gives] ?? args[args.length - 1].type;
    // (A shift's is its first's.)
    const dst = this.temp(op === "shl" ? args[0].type : type);
    this.block.push({ k: "op", op, dst, args, line: this.line });
    return dst;
  }
  get(cell: Cell): Temp {
    const dst = this.temp(cell.type);
    this.block.push({ k: "get", dst, cell, line: this.line });
    return dst;
  }
  set(cell: Cell, value: Value): void {
    this.block.push({ k: "set", cell, value, line: this.line });
  }
  /** What `then` and `other` put in the builder goes into the blocks. */
  if(test: Value, then: () => void, other: () => void = () => {}): void {
    const { block, line } = this;
    const node = {
      k: "if" as const,
      test,
      then: [] as Block,
      else: [] as Block,
      uniform: false,
      line,
    };
    this.block = node.then;
    then();
    this.block = node.else;
    other();
    this.block = block;
    this.line = line;
    block.push(node);
  }
  loop(body: () => void): void {
    const { block, line } = this;
    const node = {
      k: "loop" as const,
      body: [] as Block,
      uniform: false,
      line,
    };
    this.block = node.body;
    body();
    this.block = block;
    this.line = line;
    block.push(node);
  }
  push(node: Node): void {
    this.block.push(node);
  }
}

// ---------------------------------------------------------------- looking at one

// (Every pass asks these of every node: one that has none is no reason to make a list.)
const NO_VALUES: readonly Value[] = [];
const NO_TEMPS: readonly Temp[] = [];
const NO_BLOCKS: readonly Block[] = [];

/** What a node reads, but for what's in its blocks. */
export function argsOf(n: Node): readonly Value[] {
  switch (n.k) {
    case "op":
      return n.args;
    case "set":
      return [n.value];
    case "load":
      return [n.offset];
    case "sample":
      return [n.u, n.v, n.level];
    case "fetch":
      return [n.x, n.y, n.level];
    case "peek":
      return [n.at];
    case "poke":
      return [n.at, ...n.values];
    case "if":
      return [n.test];
    case "finish":
      return n.alive === null ? n.outputs : [n.alive, ...n.outputs];
  }
  return NO_VALUES;
}
/** Has each value a node reads (but for what's in its blocks) be what `to` makes of it. */
export function mapArgs(n: Node, to: (v: Value) => Value): void {
  switch (n.k) {
    case "op":
      n.args = n.args.map(to);
      break;
    case "set":
      n.value = to(n.value);
      break;
    case "load":
      n.offset = to(n.offset);
      break;
    case "sample":
      n.u = to(n.u);
      n.v = to(n.v);
      n.level = to(n.level);
      break;
    case "fetch":
      n.x = to(n.x);
      n.y = to(n.y);
      n.level = to(n.level);
      break;
    case "peek":
      n.at = to(n.at);
      break;
    case "poke":
      n.at = to(n.at);
      n.values = n.values.map(to);
      break;
    case "if":
      n.test = to(n.test);
      break;
    case "finish":
      if (n.alive !== null) n.alive = to(n.alive);
      n.outputs = n.outputs.map(to);
  }
}
/** The temps a node gives their values. */
export function temps(n: Node): readonly Temp[] {
  switch (n.k) {
    case "op":
    case "input":
    case "get":
      return [n.dst];
    case "load":
    case "sample":
    case "fetch":
    case "size":
    case "peek":
      return n.dst.filter((t) => t !== null);
  }
  return NO_TEMPS;
}
/** The blocks in one. */
export function blocksOf(n: Node): readonly Block[] {
  const { k } = n;
  if (k === "if") return [n.then, n.else];
  return k === "loop" ? [n.body] : NO_BLOCKS;
}
/** Every node, in the order they're in, each before those in its blocks. */
export function each(block: Block, what: (n: Node) => void): void {
  for (const n of block) {
    what(n);
    if (n.k === "if") {
      each(n.then, what);
      each(n.else, what);
    } else if (n.k === "loop") each(n.body, what);
  }
}

/** Throws a CompilerError if a program isn't what's said above. Passes that may be wrong are followed by it (`check` of the options). */
export function verify(p: Program, part: string): void {
  const defined = new Set<number>();
  const cells = new Set(p.cells);
  const stacks = new Set(p.stacks);
  const bindings = new Set(p.bindings);
  const wrong = (n: { line: number }, what: string): never => {
    throw new CompilerError(n.line, part, what);
  };
  const look = (block: Block, there: Set<number>, inLoop: boolean): void => {
    const own = new Set(there);
    const top = block === p.body;
    let inputs = top;
    block.forEach((n, i) => {
      for (const v of argsOf(n))
        if (v.k === "temp" && !own.has(v.id))
          wrong(n, `%${v.id} isn't there (${n.k})`);
      if (n.k !== "input") inputs = false;
      const last = i === block.length - 1;
      const as = (v: Value, type: IrType): void => {
        if (v.type !== type)
          wrong(n, `${n.k}: ${type} expected, not ${v.type}`);
      };
      const results = (
        n: { dst: readonly unknown[]; line: number },
        of: number[],
      ) => {
        if (!of.includes(n.dst.length)) wrong(n, `${n.dst.length} results`);
      };
      switch (n.k) {
        case "op": {
          const types = n.args.map((a) => a.type);
          const what = mistyped(n.op, n.dst.type, types);
          if (what !== null) wrong(n, what);
          break;
        }
        case "input":
          if (!inputs) wrong(n, "an input after something else");
          if (p.inputs[n.input]?.type !== n.dst.type) wrong(n, "no such input");
          break;
        case "get":
        case "set":
          if (!cells.has(n.cell)) wrong(n, `no cell ${n.cell.name}`);
          as(n.k === "get" ? n.dst : n.value, n.cell.type);
          break;
        case "load":
          as(n.offset, "u32");
          results(n, [1, 2, 3, 4, 8, 16, 32, 64]);
          if (!bindings.has(n.binding)) wrong(n, "no such binding");
          break;
        case "sample":
          for (const v of [n.u, n.v, n.level]) as(v, "f32");
          results(n, [4]);
          if (!bindings.has(n.texture) || !bindings.has(n.sampler))
            wrong(n, "no such binding");
          break;
        case "fetch":
          for (const v of [n.x, n.y, n.level]) as(v, "i32");
          results(n, [4]);
          if (!bindings.has(n.texture)) wrong(n, "no such binding");
          break;
        case "size":
          results(n, [2]);
          if (!bindings.has(n.texture)) wrong(n, "no such binding");
          break;
        case "peek":
        case "poke":
          as(n.at, "u32");
          if (!stacks.has(n.stack)) wrong(n, `no stack ${n.stack.name}`);
          if (n.k === "peek") results(n, [1, 2, 3, 4]);
          else if (n.values.length < 1 || n.values.length > 4)
            wrong(n, `${n.values.length} values`);
          break;
        case "if":
          as(n.test, "bool");
          look(n.then, own, inLoop);
          look(n.else, own, inLoop);
          break;
        case "loop":
          look(n.body, own, true);
          break;
        case "break":
        case "continue":
          if (!inLoop || !last) wrong(n, `${n.k} isn't last, or in no loop`);
          break;
        case "finish":
          if (!top || !last) wrong(n, "the end isn't at the end");
          if (n.outputs.length !== p.outputs.length)
            wrong(n, `${n.outputs.length} outputs`);
          n.outputs.forEach((v, j) => as(v, p.outputs[j].type));
          if (n.alive !== null) as(n.alive, "bool");
      }
      for (const t of temps(n)) {
        if (defined.has(t.id)) wrong(n, `%${t.id} has a value already`);
        defined.add(t.id);
        own.add(t.id);
      }
    });
  };
  look(p.body, new Set(), false);
  if (p.body[p.body.length - 1]?.k !== "finish")
    wrong({ line: 0 }, "it has no end");
}

// ---------------------------------------------------------------- for people

const name = (v: Value | null): string => {
  if (v === null) return "_";
  if (v.k === "temp") return `${v.uniform ? "$" : "%"}${v.id}`;
  if (v.type === "bool") return v.bits !== 0 ? "true" : "false";
  const x = numberOf(v);
  if (v.type !== "f32") return `${x}${v.type === "u32" ? "u" : "i"}`;
  return Number.isInteger(x) ? x.toFixed(1) : `${x}`;
};
const list = (l: readonly (Value | null)[]): string => l.map(name).join(", ");
const place = (b: Binding): string => `${b.name}@${b.group}.${b.binding}`;

function shown(n: Node): string {
  switch (n.k) {
    case "op":
      return `${name(n.dst)}:${n.dst.type} = ${n.op} ${list(n.args)}`;
    case "input":
      return `${name(n.dst)}:${n.dst.type} = input ${n.input}`;
    case "get":
      return `${name(n.dst)} = ${n.cell.name}.${n.cell.id}`;
    case "set":
      return `${n.cell.name}.${n.cell.id} := ${name(n.value)}`;
    case "load":
      return `${list(n.dst)} = load ${place(n.binding)}[${name(n.offset)}]`;
    case "sample":
      return `${list(n.dst)} = sample ${place(n.texture)}, ${place(n.sampler)}, ${list([n.u, n.v, n.level])}`;
    case "fetch":
      return `${list(n.dst)} = fetch ${place(n.texture)}, ${list([n.x, n.y, n.level])}`;
    case "size":
      return `${list(n.dst)} = size ${place(n.texture)}`;
    case "peek":
      return `${list(n.dst)} = ${n.stack.name}[${name(n.at)}]`;
    case "poke":
      return `${n.stack.name}[${name(n.at)}] := ${list(n.values)}`;
    case "if":
      return `if${n.uniform ? " all" : ""} ${name(n.test)}`;
    case "loop":
      return `loop${n.uniform ? " all" : ""}`;
    case "finish":
      return `finish ${n.alive === null ? "" : `if ${name(n.alive)}: `}${list(n.outputs)}`;
  }
  return n.k;
}
/** A program as text, with WGSL's lines; what's uniform has a `$`. */
export function print(p: Program): string {
  const out = [`${p.stage} ${p.entryPoint}`];
  p.inputs.forEach((x, i) => out.push(`  input ${i}: ${JSON.stringify(x)}`));
  p.outputs.forEach((x, i) => out.push(`  output ${i}: ${JSON.stringify(x)}`));
  for (const s of p.stacks) out.push(`  stack ${s.name}: ${s.size}`);
  const block = (b: Block, depth: number): void => {
    for (const n of b) {
      const pad = "  ".repeat(depth);
      out.push(`${String(n.line).padStart(4)} ${pad}${shown(n)}`);
      if (n.k === "if") {
        block(n.then, depth + 1);
        if (n.else.length > 0) {
          out.push(`     ${pad}else`);
          block(n.else, depth + 1);
        }
      } else if (n.k === "loop") block(n.body, depth + 1);
    }
  };
  block(p.body, 1);
  return `${out.join("\n")}\n`;
}
