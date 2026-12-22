// WGSL's types, where their parts are (in a buffer, and in registers), and
// arithmetic with constants: what the shader would have come to, in 32 bits, but for
// numbers that are of no type yet.

/** "int" and "float" are WGSL's abstract numbers: constants that take the type of what they meet. */
export type Scalar = "bool" | "i32" | "u32" | "f32" | "int" | "float";

export type Member = {
  name: string;
  type: Type;
  /** In a buffer, in bytes. */
  offset: number;
  /** The first of its leaves in the structure's. */
  leaf: number;
  /** In registers. */
  reg: number;
  comp: number;
};
/** A scalar, a vector or a matrix's column: what a register holds. */
export type Leaf = { n: number; scalar: Scalar };
/** Where one is in registers, from where what it's of begins. */
export type Place = { reg: number; comp: number };

export class Type {
  /** Of vectors, and matrices' columns, how many; 1 for a scalar. */
  n = 1;
  columns = 1;
  scalar: Scalar = "f32";
  /** An array's (count 0: as many as there are) or a pointer's. */
  of: Type | null = null;
  count = 0;
  members: Member[] = [];
  /** A texture's, as TGSI names it. */
  target = "";
  /** What it takes in a buffer, and how it's aligned there. */
  size = 0;
  align = 4;
  /** An array's elements', in bytes, and in registers. */
  stride = 0;
  regStride = 0;
  leaves: Leaf[] = [];
  /** Where those are in registers: scalars go next to vectors of three. */
  places: Place[] = [];
  regs = 0;
  /** And in a buffer, in bytes. */
  offsets: number[] = [];
  /** A structure's registers: how many of each one's four are taken. */
  readonly room: number[] = [];
  hasArray = false;

  constructor(
    readonly kind:
      | "scalar"
      | "vector"
      | "matrix"
      | "array"
      | "struct"
      | "pointer"
      | "texture"
      | "sampler",
    readonly name: string,
  ) {}

  member(name: string): Member | null {
    for (const m of this.members) if (m.name === name) return m;
    return null;
  }
  get abstract(): boolean {
    return this.scalar === "int" || this.scalar === "float";
  }
}

const upTo = (n: number, m: number): number => Math.ceil(n / m) * m;

const known = new Map<string, Type>();
function once(name: string, make: () => Type): Type {
  let t = known.get(name);
  if (t === undefined) known.set(name, (t = make()));
  return t;
}

/** One of n (1: a scalar). */
export function vector(scalar: Scalar, n: number): Type {
  const name = n === 1 ? scalar : `vec${n}<${scalar}>`;
  return once(name, () => {
    const t = new Type(n === 1 ? "scalar" : "vector", name);
    t.scalar = scalar;
    t.n = n;
    t.size = 4 * n;
    t.align = n === 1 ? 4 : n === 2 ? 8 : 16;
    t.leaves = [{ n, scalar }];
    t.places = [{ reg: 0, comp: 0 }];
    t.offsets = [0];
    t.regs = 1;
    return t;
  });
}
export const BOOL = vector("bool", 1);
export const I32 = vector("i32", 1);
export const U32 = vector("u32", 1);
export const F32 = vector("f32", 1);

export function matrix(columns: number, n: number): Type {
  const name = `mat${columns}x${n}<f32>`;
  return once(name, () => {
    const t = new Type("matrix", name);
    const column = vector("f32", n);
    t.of = column;
    t.columns = columns;
    t.n = n;
    t.align = column.align;
    t.stride = upTo(column.size, column.align);
    t.regStride = 1;
    t.size = t.stride * columns;
    for (let i = 0; i < columns; i++) {
      t.leaves.push({ n, scalar: "f32" });
      t.places.push({ reg: i, comp: 0 });
      t.offsets.push(i * t.stride);
    }
    t.regs = columns;
    return t;
  });
}

let structs = 0;
/** (Names needn't be different in different shaders, so a structure's type has a number in its name.) */
export const structure = (name: string): Type =>
  new Type("struct", `${name}#${structs++}`);

/** Adds a member; `align` and `size` are its attributes', or 0. */
export function add(
  t: Type,
  name: string,
  type: Type,
  align = 0,
  size = 0,
): void {
  const a = align || type.align;
  const offset = upTo(t.size, a);
  const m: Member = { name, type, offset, leaf: 0, reg: 0, comp: 0 };
  m.leaf = t.leaves.length;
  // In registers a scalar goes where there's room next to a vector.
  m.reg = t.regs;
  if (type.kind === "scalar") {
    const room = t.room.findIndex((r) => r < 4);
    if (room >= 0) {
      m.reg = room;
      m.comp = t.room[room];
    }
  }
  t.regs = Math.max(t.regs, m.reg + type.regs);
  type.leaves.forEach((l, i) => {
    const p = type.places[i];
    t.leaves.push(l);
    t.places.push({ reg: m.reg + p.reg, comp: m.comp + p.comp });
    t.offsets.push(offset + type.offsets[i]);
  });
  while (t.room.length < t.regs) t.room.push(4);
  if (type.kind === "scalar") t.room[m.reg] = m.comp + 1;
  else if (type.kind === "vector") t.room[m.reg] = type.n;
  t.members.push(m);
  t.align = Math.max(t.align, a);
  t.size = offset + (size || type.size);
  t.hasArray ||= type.hasArray;
}
/** When it has all its members. */
export function finish(t: Type): void {
  t.size = upTo(t.size, t.align);
}

export function array(of: Type, count: number): Type {
  const name = `array<${of.name},${count}>`;
  return once(name, () => {
    const t = new Type("array", name);
    t.of = of;
    t.count = count;
    t.align = of.align;
    t.stride = upTo(of.size, of.align);
    t.size = t.stride * count;
    t.regStride = of.regs;
    t.regs = of.regs * count;
    t.hasArray = true;
    t.scalar = of.kind === "scalar" || of.kind === "vector" ? of.scalar : "f32";
    for (let i = 0; i < count; i++)
      of.leaves.forEach((l, j) => {
        t.leaves.push(l);
        const p = of.places[j];
        t.places.push({ reg: i * of.regs + p.reg, comp: p.comp });
        t.offsets.push(i * t.stride + of.offsets[j]);
      });
    return t;
  });
}
export function pointer(of: Type): Type {
  return once(`ptr<${of.name}>`, () => {
    const t = new Type("pointer", `ptr<${of.name}>`);
    t.of = of;
    return t;
  });
}
export const SAMPLER = new Type("sampler", "sampler");
export function texture(target: string, scalar: Scalar): Type {
  const name = `texture ${target}<${scalar}>`;
  return once(name, () => {
    const t = new Type("texture", name);
    t.target = target;
    t.scalar = scalar;
    return t;
  });
}

/** The same with other scalars: a vector for a vector, and arrays of them. */
export function withScalar(t: Type, scalar: Scalar): Type {
  if (t.scalar === scalar) return t;
  if (t.kind === "array") return array(withScalar(t.of!, scalar), t.count);
  return vector(scalar, t.n);
}

// ---------------------------------------------------------------- arithmetic

/** The nearest there is of a type; numbers of no type stay as they are. */
export function wrap(s: Scalar, x: number): number {
  switch (s) {
    case "i32":
      return x | 0;
    case "u32":
      return x >>> 0;
    case "f32":
      return Math.fround(x);
    case "int":
      return Math.trunc(x);
  }
  return x;
}

export function convert(from: Scalar, to: Scalar, x: number): number {
  if (to === "bool") return x !== 0 ? 1 : 0;
  if (from === "f32" || from === "float") {
    // (What's too much for an integer is the most there is of it.)
    if (to === "i32")
      return Math.trunc(Math.min(Math.max(x, -2147483648), 2147483647)) | 0;
    if (to === "u32")
      return Math.trunc(Math.min(Math.max(x, 0), 4294967295)) >>> 0;
  }
  return wrap(to, x);
}

const bitsOf = new DataView(new ArrayBuffer(4));
/** What's in a register then. */
export function toBits(s: Scalar, x: number): number {
  if (s === "bool") return x !== 0 ? 0xffffffff : 0;
  if (s !== "f32" && s !== "float") return x >>> 0;
  bitsOf.setFloat32(0, x);
  return bitsOf.getUint32(0);
}
export function fromBits(s: Scalar, bits: number): number {
  if (s === "i32") return bits | 0;
  if (s === "u32") return bits;
  if (s === "bool") return bits !== 0 ? 1 : 0;
  bitsOf.setUint32(0, bits);
  return bitsOf.getFloat32(0);
}

export function unary(op: string, s: Scalar, x: number): number {
  if (op === "!") return x !== 0 ? 0 : 1;
  return wrap(s, op === "-" ? -x : ~x);
}

export const isComparison = (op: string): boolean =>
  op === "==" ||
  op === "!=" ||
  op === "<" ||
  op === "<=" ||
  op === ">" ||
  op === ">=";

export function binary(op: string, s: Scalar, a: number, b: number): number {
  const whole = s === "i32" || s === "u32" || s === "int";
  switch (op) {
    case "+":
      return wrap(s, a + b);
    case "-":
      return wrap(s, a - b);
    case "*":
      return wrap(s, s === "i32" || s === "u32" ? Math.imul(a, b) : a * b);
    // (An integer by 0 is itself, and its rest 0.)
    case "/":
      return wrap(s, whole ? (b === 0 ? a : Math.trunc(a / b)) : a / b);
    case "%":
      return wrap(s, whole && b === 0 ? 0 : a % b);
    case "==":
      return a === b ? 1 : 0;
    case "!=":
      return a !== b ? 1 : 0;
    case "<":
      return a < b ? 1 : 0;
    case "<=":
      return a <= b ? 1 : 0;
    case ">":
      return a > b ? 1 : 0;
    case ">=":
      return a >= b ? 1 : 0;
    case "&":
      return wrap(s, a & b);
    case "|":
      return wrap(s, a | b);
    case "^":
      return wrap(s, a ^ b);
    case "<<":
      return s === "int" ? a * 2 ** b : wrap(s, a << (b & 31));
  }
  // >>
  return s === "u32" ? a >>> (b & 31) : wrap(s, a >> (b & 31));
}

const round = (x: number): number => {
  const down = Math.floor(x);
  if (x - down !== 0.5) return Math.round(x);
  return down % 2 === 0 ? down : down + 1;
};

/** A function of one number, by component; null if it's none that's known here. */
export function math(name: string, x: number): number | null {
  switch (name) {
    case "abs":
      return Math.abs(x);
    case "sign":
      return Math.sign(x);
    case "floor":
      return Math.floor(x);
    case "ceil":
      return Math.ceil(x);
    case "trunc":
      return Math.trunc(x);
    case "round":
      return round(x);
    case "fract":
      return x - Math.floor(x);
    case "sqrt":
      return Math.sqrt(x);
    case "inverseSqrt":
      return 1 / Math.sqrt(x);
    case "sin":
      return Math.sin(x);
    case "cos":
      return Math.cos(x);
    case "tan":
      return Math.tan(x);
    case "asin":
      return Math.asin(x);
    case "acos":
      return Math.acos(x);
    case "atan":
      return Math.atan(x);
    case "exp":
      return Math.exp(x);
    case "exp2":
      return 2 ** x;
    case "log":
      return Math.log(x);
    case "log2":
      return Math.log2(x);
    case "saturate":
      return Math.min(Math.max(x, 0), 1);
    case "radians":
      return (x * Math.PI) / 180;
    case "degrees":
      return (x * 180) / Math.PI;
  }
  return null;
}
