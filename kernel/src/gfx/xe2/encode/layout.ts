// Where things are in an instruction's 128 bits on Xe2, and what numbers
// they have there: Mesa's gen_opcodes.py and xe.json, for "xe2". Bits are
// counted from the first word's lowest.
import type {
  Condition,
  MathFunction,
  Op,
  Pipe,
  RegType,
  SyncFunction,
} from "../machine";

/** The highest bit of a field, and its lowest. */
export type Range = readonly [number, number];

/** In all instructions. */
export const F = {
  OPCODE: [6, 0],
  /** (Reserved, or a breakpoint: nobody sets it.) */
  DEBUG: [30, 30],
  COMPACTED: [29, 29],
  WAIT: [17, 8],
  EXEC: [20, 18],
  FLAG: [23, 21],
  FIRST: [25, 24],
  PREDICATE: [27, 26],
  INVERSE: [28, 28],
  NO_MASK: [31, 31],
  ATOMIC: [32, 32],
  SATURATE: [34, 34],
  /** Of math it's the function, of sync what's waited for, of a message the unit. */
  CONDITION: [95, 92],

  // One source, or two.
  DST_LOW: [33, 33],
  DST_INDIRECT: [35, 35],
  DST_TYPE: [39, 36],
  SRC0_TYPE: [43, 40],
  SRC0_ABS: [44, 44],
  SRC0_NEGATE: [45, 45],
  SRC0_IMM: [46, 46],
  SRC1_IMM: [47, 47],
  DST_HSTRIDE: [49, 48],
  DST: [63, 50],
  SRC0_HSTRIDE: [65, 64],
  SRC0: [79, 66],
  SRC0_INDIRECT: [80, 80],
  SRC0_WIDTH: [83, 81],
  SRC0_VSTRIDE: [86, 84],
  SRC0_LOW: [87, 87],
  SRC1_TYPE: [91, 88],
  SRC1_HSTRIDE: [97, 96],
  SRC1: [111, 98],
  SRC1_INDIRECT: [112, 112],
  SRC1_WIDTH: [115, 113],
  SRC1_VSTRIDE: [118, 116],
  SRC1_ABS: [120, 120],
  SRC1_NEGATE: [121, 121],
  IMM: [127, 96],
  /** Where the higher half of 64 bits is, and a branch's uip (its jip is in IMM). */
  IMM_HIGH: [95, 64],

  // Three.
  T_FLOAT: [39, 39],
  T_DST_TYPE: [38, 36],
  T_DST_HSTRIDE: [48, 48],
  T_SRC0_TYPE: [42, 40],
  T_SRC0_VSTRIDE_HIGH: [43, 43],
  T_SRC0_VSTRIDE_LOW: [35, 35],
  T_SRC0_IMM: [79, 64],
  T_SRC1_TYPE: [90, 88],
  T_SRC1_ABS: [86, 86],
  T_SRC1_NEGATE: [87, 87],
  T_SRC1_VSTRIDE_HIGH: [91, 91],
  T_SRC1_VSTRIDE_LOW: [83, 83],
  T_SRC2_TYPE: [82, 80],
  T_SRC2_ABS: [84, 84],
  T_SRC2_NEGATE: [85, 85],
  T_SRC2_IS_IMM: [47, 47],
  T_SRC2_HSTRIDE: [113, 112],
  T_SRC2: [127, 114],
  T_SRC2_IMM: [127, 112],
  BFN_CONDITION: [45, 44],
  BFN_TABLE_HIGH: [95, 92],
  BFN_TABLE_LOW: [87, 84],

  // Messages.
  EOT: [34, 34],
  BINDLESS: [39, 39],
  DESC_REG: [48, 48],
  EX_REG: [49, 49],
  EX_FROM: [42, 40],
  SRC1_LENGTH: [103, 99],

  BRANCH_CONTROL: [33, 33],
} as const satisfies Record<string, Range>;

/** Where a value's bits are in an instruction, in pieces: [the instruction's highest and lowest, the value's lowest]. */
export type Pieces = readonly (readonly [number, number, number])[];
/** A message's descriptor. */
export const DESC: Pieces = [
  [123, 122, 30],
  [71, 67, 25],
  [55, 51, 20],
  [121, 113, 11],
  [91, 81, 0],
];
/** The extended one, but for src1's length (6 to 10: SRC1_LENGTH). */
export const EX: Pieces = [
  [127, 124, 28],
  [97, 96, 26],
  [65, 64, 24],
  [47, 35, 11],
];
/** What there's room for besides one that's in a register. */
export const EX_EXTRA: Pieces = [
  [127, 124, 28],
  [97, 96, 26],
  [65, 64, 24],
  [47, 43, 19],
  [39, 36, 12],
];

/** What an instruction's other fields are. */
export type Format =
  "one" | "two" | "three" | "send" | "branch" | "nop" | "illegal";

const opcodes = (
  format: Format,
  all: Partial<Record<Op, number>>,
): [Op, { code: number; format: Format }][] =>
  (Object.entries(all) as [Op, number][]).map(([op, code]) => [
    op,
    { code, format },
  ]);
/** All but "do", which is no instruction. */
export const OPCODES = new Map<Op, { code: number; format: Format }>([
  ...opcodes("illegal", { illegal: 0 }),
  ...opcodes("one", {
    sync: 1,
    frc: 67,
    rndu: 68,
    rndd: 69,
    rnde: 70,
    rndz: 71,
    lzd: 74,
    fbh: 75,
    fbl: 76,
    cbit: 77,
    mov: 97,
    not: 100,
    bfrev: 119,
  }),
  ...opcodes("two", {
    math: 56,
    add: 64,
    mul: 65,
    avg: 66,
    mac: 72,
    mach: 73,
    addc: 78,
    subb: 79,
    macl: 83,
    srnd: 84,
    sel: 98,
    movi: 99,
    and: 101,
    or: 102,
    xor: 103,
    shr: 104,
    shl: 105,
    asr: 108,
    ror: 110,
    rol: 111,
    cmp: 112,
    cmpn: 113,
    bfi1: 121,
  }),
  ...opcodes("three", {
    add3: 82,
    dp4a: 88,
    mad: 91,
    madm: 93,
    bfn: 107,
    csel: 114,
    bfe: 120,
    bfi2: 122,
  }),
  ...opcodes("send", { send: 49, sendc: 50 }),
  ...opcodes("branch", {
    jmpi: 32,
    if: 34,
    else: 36,
    endif: 37,
    while: 39,
    break: 40,
    cont: 41,
    halt: 42,
    goto: 46,
    join: 47,
  }),
  ...opcodes("nop", { nop: 96 }),
]);
export const BY_CODE = new Map(
  [...OPCODES].map(([op, { code, format }]) => [code, { op, format }]),
);
/** "do": it's no instruction, and has no fields either. */
export const formatOf = (op: Op): Format => {
  const found = OPCODES.get(op);
  return found === undefined ? "nop" : found.format;
};
/** Branches that have a uip as well as a jip. */
export const TWO_TARGETS: ReadonlySet<Op> = new Set<Op>([
  "if",
  "else",
  "break",
  "cont",
  "halt",
  "goto",
]);
/** And those that have no bit for branch control. */
export const JOIN: Op = "join";

const list = <T extends string>(...names: (T | null)[]) =>
  names as readonly (T | null)[];
export const MATH = list<MathFunction>(
  null,
  "inv",
  "log",
  "exp",
  "sqrt",
  "rsq",
  "sin",
  "cos",
  null,
  null,
  "pow",
  "idiv_both",
  "idiv_quotient",
  "idiv_remainder",
  "invm",
  "rsqrtm",
);
export const SYNC: ReadonlyMap<number, SyncFunction> = new Map([
  [0, "nop"],
  [2, "allrd"],
  [3, "allwr"],
  [13, "fence"],
  [14, "bar"],
  [15, "host"],
]);
export const CONDITIONS: readonly (Condition | null)[] = [
  "",
  "z",
  "nz",
  "g",
  "ge",
  "l",
  "le",
  null,
  "o",
  "u",
];
/** The only ones bfn has. */
export const BFN_CONDITIONS: readonly Condition[] = ["", "z", "g", "l"];
export const PREDICATES = [null, "normal", "any", "all"] as const;
export const PIPES: readonly Pipe[] = ["", "A", "F", "I", "L", "M"];

/** A type's number where there are 4 bits for it. Immediates of several numbers have those of bytes, which can't be immediates. */
export const TYPES: Record<RegType, number> = {
  ub: 0,
  uw: 1,
  ud: 2,
  uq: 3,
  b: 4,
  w: 5,
  d: 6,
  q: 7,
  hf: 9,
  f: 10,
  df: 11,
  bf: 13,
  uv: 0,
  v: 4,
  vf: 8,
};
const byNumber = (all: Partial<Record<number, RegType>>) => all;
export const REGISTER_TYPES = byNumber({
  0: "ub",
  1: "uw",
  2: "ud",
  3: "uq",
  4: "b",
  5: "w",
  6: "d",
  7: "q",
  9: "hf",
  10: "f",
  11: "df",
  13: "bf",
});
export const IMMEDIATE_TYPES = byNumber({
  ...REGISTER_TYPES,
  0: "uv",
  4: "v",
  8: "vf",
});
/** Where there are three sources there are 3 bits, and one for all operands that says they're floats. */
export const SHORT_FLOATS: readonly (RegType | null)[] = [
  null,
  "hf",
  "f",
  "df",
  null,
  "bf",
  null,
  null,
];
export const SHORT_INTEGERS: readonly RegType[] = [
  "ub",
  "uw",
  "ud",
  "uq",
  "b",
  "w",
  "d",
  "q",
];
export const isFloat = (t: RegType): boolean =>
  t === "f" || t === "hf" || t === "df" || t === "bf" || t === "vf";

/** What a stride can be: 0, 1, 2, 4 and so on; its number is its place. -1: none there is. */
export const strideCode = (s: number): number =>
  s === 0
    ? 0
    : s > 0 && Number.isInteger(s) && (s & (s - 1)) === 0
      ? 32 - Math.clz32(s)
      : -1;
export const strideOf = (code: number): number =>
  code === 0 ? 0 : 1 << (code - 1);

/** Of two. */
const POWERS = Array.from({ length: 65 }, (_, n) => 2 ** n);

/** The bits of a field. */
export function get(w: Uint32Array, [high, low]: Range): number {
  let value = 0;
  for (let at = low; at <= high;) {
    const bit = at & 31;
    const count = Math.min(high - at + 1, 32 - bit);
    const piece = (w[at >> 5] >>> bit) % 2 ** count;
    value += piece * 2 ** (at - low);
    at += count;
  }
  return value;
}
/** Puts a value there, where zeros were. Throws if there isn't room for it. */
export function set(w: Uint32Array, bits: Range, value: number): void {
  if (value === 0) return;
  const high = bits[0];
  const low = bits[1];
  if (!(value >= 0 && value < POWERS[high - low + 1]))
    throw new Error(`xe2: ${value} has no room in bits ${low} to ${high}`);
  // (Hardly any goes over a word's end.)
  if (high >> 5 === low >> 5) {
    w[low >> 5] |= value << (low & 31);
    return;
  }
  for (let at = low; at <= high;) {
    const bit = at & 31;
    const count = Math.min(high - at + 1, 32 - bit);
    const piece = Math.floor(value / 2 ** (at - low)) % 2 ** count;
    w[at >> 5] |= piece << bit;
    at += count;
  }
}
export function gather(w: Uint32Array, pieces: Pieces): number {
  let value = 0;
  for (const [high, low, to] of pieces) value += get(w, [high, low]) * 2 ** to;
  return value;
}
/** The rest, which has no place there, has to be 0. */
export function scatter(w: Uint32Array, pieces: Pieces, value: number): void {
  let rest = value;
  for (const at of pieces) {
    const from = POWERS[at[2]];
    const piece = Math.floor(value / from) % POWERS[at[0] - at[1] + 1];
    set(w, [at[0], at[1]], piece);
    rest -= piece * from;
  }
  if (rest !== 0)
    throw new Error(`xe2: 0x${value.toString(16)} has bits with no place`);
}
