// Xe2's instructions, as select/ makes them, registers/ and waits/ go over
// them, encode/ writes them down as words, and reads them from words again
// (Mesa's as well as ours). One is an object; a shader is a list of them, in
// the order they're in memory.
//
// The register file is 128 registers (GRFs) of 64 bytes (fragment shaders
// can't have 256 on Xe2). A shader is SIMD16 throughout. What a value looks
// like in it:
//
// - of each lane ("lanes"): a whole register, lane n's 32 bits at byte 4 * n.
//   A vector is one register after the other, a component each.
// - uniform ("packed"): 4 bytes anywhere, 16 of them to a register.
//
// A bool in a register is 32 bits, all ones or 0, as `cmp` gives it.
//
// Until registers/ has done its work operands are of virtual registers, and
// then of real ones. Everything else is real from the beginning: flags, the
// accumulator, the address register.
import type { Program } from "./ir";

/** A register's bytes, and how many there are. */
export const GRF = 64;
export const GRFS = 128;
/** The last message of a thread (EOT) has its registers from here on. Before Xe2 it had to; now Mesa's brw still does it and its jay doesn't, so it's only to be on the safe side. */
export const HIGH = 112;
export const LANES = 16;
/** Tokens that messages are waited for by: a thread with 128 registers has 16 (an instruction has room for the number of 32). */
export const SBIDS = 16;

/** Letters as GNU's and Intel's assemblers have them; the last three are immediates of several small numbers. */
export type RegType =
  | "ub"
  | "b"
  | "uw"
  | "w"
  | "ud"
  | "d"
  | "uq"
  | "q"
  | "hf"
  | "f"
  | "df"
  | "bf"
  | "uv"
  | "v"
  | "vf";
export const SIZE: Record<RegType, number> = {
  ub: 1,
  b: 1,
  uw: 2,
  w: 2,
  hf: 2,
  bf: 2,
  ud: 4,
  d: 4,
  f: 4,
  uq: 8,
  q: 8,
  df: 8,
  uv: 4,
  v: 4,
  vf: 4,
};

/** Architecture registers, by their numbers in an instruction: the kind, and which of it in the lowest four bits (f1 is 0x31). */
export const ARF = {
  NULL: 0x00,
  ADDRESS: 0x10,
  ACCUMULATOR: 0x20,
  FLAG: 0x30,
  MASK: 0x40,
  SCALAR: 0x60,
  STATE: 0x70,
  CONTROL: 0x80,
  NOTIFICATION: 0x90,
  IP: 0xa0,
  TDR: 0xb0,
  TIMESTAMP: 0xc0,
} as const;

/** A register that isn't a real one yet. */
export type Virtual = {
  readonly id: number;
  /** "lanes": whole registers, whose lanes that don't run keep what they have. "packed": the same for all lanes, written whatever runs. */
  readonly shape: "lanes" | "packed";
  readonly bytes: number;
  /** 64 if a message has it, or a region goes over more than one of its values. */
  readonly align: number;
  /** For people: what it is. */
  readonly name: string;
  /** Where it is in the register file, in bytes; -1 until registers/ has said. Those that are there from the start (`fixed`) have it from messages/. */
  at: number;
  readonly fixed: boolean;
  /** It's to be from HIGH on: a last message's. */
  readonly high: boolean;
  /** It would be good if it were where `byte` of that one is: then a mov is for nothing. */
  hint: { readonly of: Virtual; readonly byte: number } | null;
};

export type Operand = {
  /** "imm": `bits` is its value. */
  readonly file: "virtual" | "grf" | "arf" | "imm";
  readonly virtual: Virtual | null;
  /** The register: a real one's number, or an ARF's. */
  readonly nr: number;
  /** Which byte its region begins at: of the register (0 to 63), or of all the virtual one has. */
  readonly byte: number;
  readonly type: RegType;
  /**
   * <vstride; width, hstride>, in values, of a source; -1 for vstride is
   * Vx1 and VxH (an address for each row). A destination has hstride only,
   * and the others are 0.
   */
  readonly vstride: number;
  readonly width: number;
  readonly hstride: number;
  readonly negate: boolean;
  readonly abs: boolean;
  /** An immediate's; `high` is the upper half of one with 64 bits. A 16-bit one is in the lower half alone. */
  readonly bits: number;
  readonly high: number;
  /** r[a0.N + byte]: which word of a0 has the address; -1: it isn't that. (Ours never are, but Mesa's may be.) */
  readonly address: number;
};

export type Op =
  // One source.
  | "mov"
  | "not"
  | "bfrev"
  | "cbit"
  | "fbh"
  | "fbl"
  | "lzd"
  | "frc"
  | "rndu"
  | "rndd"
  | "rnde"
  | "rndz"
  // Two.
  | "sel"
  | "movi"
  | "and"
  | "or"
  | "xor"
  | "shr"
  | "shl"
  | "asr"
  | "ror"
  | "rol"
  | "cmp"
  | "cmpn"
  | "bfi1"
  | "add"
  | "mul"
  | "avg"
  | "addc"
  | "subb"
  | "mac"
  | "mach"
  | "macl"
  | "srnd"
  | "math"
  // Three.
  | "csel"
  | "bfe"
  | "bfi2"
  | "bfn"
  | "add3"
  | "mad"
  | "madm"
  | "dp4a"
  // Messages.
  | "send"
  | "sendc"
  // Control flow. "do" is where a loop begins: it's no instruction, and encode/ leaves it out.
  | "do"
  | "if"
  | "else"
  | "endif"
  | "while"
  | "break"
  | "cont"
  | "halt"
  | "goto"
  | "join"
  | "jmpi"
  // Others.
  | "sync"
  | "nop"
  | "illegal";

export type MathFunction =
  | "inv"
  | "log"
  | "exp"
  | "sqrt"
  | "rsq"
  | "sin"
  | "cos"
  | "pow"
  | "idiv_both"
  | "idiv_quotient"
  | "idiv_remainder"
  | "invm"
  | "rsqrtm";
export type SyncFunction = "nop" | "allrd" | "allwr" | "fence" | "bar" | "host";

/** What's compared for, or how sel chooses (ge: the greater, l: the less). */
export type Condition = "" | "z" | "nz" | "g" | "ge" | "l" | "le" | "o" | "u";

/** f0.0 is 0, f0.1 is 1, up to f3.1: 7. Of 16 bits, one for each lane. */
export type Flag = number;
export type Predicate = {
  readonly flag: Flag;
  readonly inverse: boolean;
  /** "normal": each lane by its own bit; "any" and "all": all of them by all bits. */
  readonly how: "normal" | "any" | "all";
};

/** SFIDs, by their numbers. */
export const SFID = {
  NULL: 0,
  SAMPLER: 2,
  GATEWAY: 3,
  RENDER: 5,
  URB: 6,
  RAYS: 8,
  INTERPOLATOR: 11,
  TGM: 13,
  SLM: 14,
  UGM: 15,
} as const;

/** What a message has besides its registers: src[0] and src[1] are its payload, dst what comes back. */
export type Send = {
  readonly sfid: number;
  /** The descriptor, all 32 bits, lengths included; or where it's read from (a0). */
  readonly desc: number;
  readonly descFrom: Operand | null;
  /** The extended one, without src[1]'s length and the SFID; or where it's read from. */
  readonly ex: number;
  readonly exFrom: Operand | null;
  /** Xe2's bits of it that are apart (an immediate offset): Mesa's ex_desc_imm_extra. */
  readonly exExtra: number;
  /** An extended descriptor in a0 is a bindless surface's offset (ExBSO). */
  readonly bindless: boolean;
  /** Registers of src[0], src[1] and dst. */
  readonly lengths: readonly [number, number, number];
  /** The thread ends with it. */
  readonly eot: boolean;
  /** It only reads: nobody misses it if nobody wants what comes back. */
  readonly pure: boolean;
  /** For people: "load storage 0.1 x4". */
  readonly what: string;
};

/** In-order pipes: floats, integers, 64 bits, the math unit. "A": all of them. "": the one the instruction's sources would be from. */
export type Pipe = "" | "F" | "I" | "L" | "M" | "A";
/** What an instruction waits for before it begins (SWSB), and by what it's waited for. */
export type Wait = {
  /** That the one so many before it in `pipe` is done (1 to 7; 0: nothing). */
  readonly distance: number;
  readonly pipe: Pipe;
  /** Of a message that has this token: "dst", that its result is there; "src", that it has read its payload. "set": this one has the token from now on. */
  readonly token: number;
  readonly mode: "" | "set" | "dst" | "src";
};
export const NO_WAIT: Wait = { distance: 0, pipe: "", token: 0, mode: "" };

export type Inst = {
  op: Op;
  /** For how many lanes: 1 to 16 (Mesa's may have 32). */
  exec: number;
  /** The first lane it's for: 0, or 8 or 16 of Mesa's. */
  first: number;
  /** Whatever lanes run (WE_all, NoMask). */
  noMask: boolean;
  predicate: Predicate | null;
  /** Written to `flag`, but for sel, which only goes by it, and math, which has none. */
  condition: Condition;
  flag: Flag;
  saturate: boolean;
  dst: Operand | null;
  src: Operand[];
  math: MathFunction | null;
  sync: SyncFunction | null;
  /** bfn's truth table. */
  table: number;
  send: Send | null;
  wait: Wait;
  /**
   * Where control flow goes, in bytes from this instruction's beginning: 0
   * until encode/ has found out, and as they are in those that were decoded.
   */
  jip: number;
  uip: number;
  /** For Mesa's: bits that change nothing for us, but have to come out as they went in. */
  atomic: boolean;
  branchControl: boolean;
  /** WGSL's; 0 if it's nobody's. */
  line: number;
};

/** Where things are when a thread begins: messages/payload.ts says it, for the shader and for the state alike. */
export type Payload = {
  /** The thread's header, and what else is there: all of them fixed. */
  virtuals: Virtual[];
  /** The first register that the hardware puts constants (we have none) and attributes or varyings' setup data in: "Dispatch GRF Start Register". */
  start: number;
  /** Registers that are taken when it begins. */
  registers: number;
};

/** A shader on its way from select/ to encode/. */
export type Code = {
  readonly program: Program;
  insts: Inst[];
  /** By their ids. */
  virtuals: Virtual[];
  payload: Payload;
  /** Scratch memory, in bytes for a thread: first the program's stacks, then what registers/ spills. */
  scratch: number;
};

// ---------------------------------------------------------------- operands

const OPERAND: Operand = {
  file: "arf",
  virtual: null,
  nr: 0,
  byte: 0,
  type: "ud",
  vstride: 0,
  width: 1,
  hstride: 0,
  negate: false,
  abs: false,
  bits: 0,
  high: 0,
  address: -1,
};
/** Any at all: `o` is what isn't as in null's. */
export const operand = (o: Partial<Operand>): Operand => ({ ...OPERAND, ...o });

/** One with the rest as in null's. (Written out here and below, as each instruction has some and copies cost more.) */
const place = (
  file: Operand["file"],
  virtual: Virtual | null,
  nr: number,
  byte: number,
  type: RegType,
  vstride: number,
  width: number,
  hstride: number,
): Operand => ({
  file,
  virtual,
  nr,
  byte,
  type,
  vstride,
  width,
  hstride,
  negate: false,
  abs: false,
  bits: 0,
  high: 0,
  address: -1,
});
/** A component of what each lane has, as a source: <1;1,0>. */
export const lanes = (v: Virtual, type: RegType, component = 0): Operand =>
  place("virtual", v, 0, component * GRF, type, 1, 1, 1);
/** One value for all lanes, as a source: <0;1,0>. */
export const packed = (v: Virtual, type: RegType, index = 0): Operand =>
  place("virtual", v, 0, index * 4, type, 0, 1, 0);
/** What a source is, as a destination: values next to each other. */
export const to = (o: Operand): Operand => ({
  file: o.file,
  virtual: o.virtual,
  nr: o.nr,
  byte: o.byte,
  type: o.type,
  vstride: 0,
  width: 0,
  hstride: 1,
  negate: false,
  abs: false,
  bits: o.bits,
  high: o.high,
  address: o.address,
});
export const grf = (nr: number, type: RegType, byte = 0): Operand =>
  place("grf", null, nr, byte, type, 1, 1, 1);
/** As one value for all lanes. */
export const scalar = (o: Operand): Operand => ({
  ...o,
  vstride: 0,
  width: 1,
  hstride: 0,
});
/** `bits`: a 32-bit one's as they are in a register, one of 16 bits' in the lower half. */
export const imm = (type: RegType, bits: number): Operand => ({
  file: "imm",
  virtual: null,
  nr: 0,
  byte: 0,
  type,
  vstride: 0,
  width: 1,
  hstride: 0,
  negate: false,
  abs: false,
  bits: bits >>> 0,
  high: 0,
  address: -1,
});
export const nothing = (type: RegType = "ud"): Operand =>
  place("arf", null, 0, 0, type, 1, 1, 1);
export const address = (word: number, type: RegType = "ud"): Operand =>
  place("arf", null, ARF.ADDRESS, word * 2, type, 0, 1, 0);
export const accumulator = (nr: number, type: RegType): Operand =>
  place("arf", null, ARF.ACCUMULATOR + nr, 0, type, 1, 1, 1);
export const as = (o: Operand, type: RegType): Operand =>
  o.type === type
    ? o
    : {
        file: o.file,
        virtual: o.virtual,
        nr: o.nr,
        byte: o.byte,
        type,
        vstride: o.vstride,
        width: o.width,
        hstride: o.hstride,
        negate: o.negate,
        abs: o.abs,
        bits: o.bits,
        high: o.high,
        address: o.address,
      };
/** Where a virtual register's operand is once it has its place, `at` (in bytes). */
export const real = (o: Operand, at: number): Operand => {
  const nr = Math.floor(at / GRF);
  return {
    file: "grf",
    virtual: null,
    nr,
    byte: at - nr * GRF,
    type: o.type,
    vstride: o.vstride,
    width: o.width,
    hstride: o.hstride,
    negate: o.negate,
    abs: o.abs,
    bits: o.bits,
    high: o.high,
    address: o.address,
  };
};
/** -x; for `and`, `or`, `xor` and `not` that's ~x, as the hardware has it. */
export const negated = (o: Operand): Operand => ({ ...o, negate: !o.negate });
export const absolute = (o: Operand): Operand => ({
  ...o,
  abs: true,
  negate: false,
});
export const isNothing = (o: Operand | null): boolean =>
  o === null || (o.file === "arf" && o.nr === ARF.NULL);

// ---------------------------------------------------------------- what's read and written

/**
 * Bytes, from `from` to before `to`: of the register file ("grf", `nr` is 0),
 * of a virtual register (`nr` is its id), or of an ARF (`nr` is its number;
 * a flag's are two for each of its halves).
 */
export type Touch = {
  file: "grf" | "virtual" | "arf";
  nr: number;
  from: number;
  to: number;
};
type Each = (t: Touch) => void;

function touch(
  o: Operand | null,
  exec: number,
  whole: number,
  each: Each,
): void {
  if (o === null || o.file === "imm" || isNothing(o)) return;
  if (o.address >= 0) {
    // (Which registers it is nobody knows before it runs.)
    each({ file: "arf", nr: ARF.ADDRESS, from: 0, to: 32 });
    each({ file: "grf", nr: 0, from: 0, to: GRFS * GRF });
    return;
  }
  let bytes = whole * GRF;
  if (whole < 0) {
    const size = SIZE[o.type];
    // (A destination's width is 0: it's one row.)
    const width = o.width === 0 ? exec : o.width;
    const rows = Math.ceil(exec / width);
    const last =
      (rows - 1) * o.vstride + (Math.min(width, exec) - 1) * o.hstride;
    bytes = last * size + size;
  }
  if (bytes === 0) return;
  const from = o.file === "grf" ? o.nr * GRF + o.byte : o.byte;
  const nr = o.file === "virtual" ? o.virtual!.id : o.file === "arf" ? o.nr : 0;
  each({ file: o.file, nr, from, to: from + bytes });
}
const flag = (f: Flag, each: Each): void =>
  each({
    file: "arf",
    nr: ARF.FLAG + (f >> 1),
    from: (f & 1) * 2,
    to: (f & 1) * 2 + 2,
  });

/** All that an instruction reads: from the first byte of each region to its last, lanes that don't run and holes included. */
export function reads(i: Inst, each: Each): void {
  const { src, send } = i;
  for (let n = 0; n < src.length; n++)
    touch(src[n], i.exec, send === null ? -1 : (send.lengths[n] ?? 0), each);
  if (i.predicate !== null) flag(i.predicate.flag, each);
  if (i.send !== null) {
    touch(i.send.descFrom, 1, -1, each);
    touch(i.send.exFrom, 1, -1, each);
  }
  // (What they multiply with, or add to, is in the accumulator.)
  if (i.op === "mac" || i.op === "mach" || i.op === "macl")
    each({ file: "arf", nr: ARF.ACCUMULATOR, from: 0, to: GRF });
}
/** And all that it writes. Lanes that don't run keep what they have, unless it's noMask. */
export function writes(i: Inst, each: Each): void {
  touch(i.dst, i.exec, i.send === null ? -1 : i.send.lengths[2], each);
  if (i.condition !== "" && i.op !== "sel" && i.op !== "csel")
    flag(i.flag, each);
  if (i.op === "mach" || i.op === "macl" || i.op === "addc" || i.op === "subb")
    each({ file: "arf", nr: ARF.ACCUMULATOR, from: 0, to: GRF });
}

/** Has every operand of an instruction be what `make` makes of it. */
export function mapOperands(i: Inst, make: (o: Operand) => Operand): void {
  if (i.dst !== null) i.dst = make(i.dst);
  i.src = i.src.map(make);
}

/** For each loop, from the "do" on: the index of its "while"; and for each "if" that of its "endif". Throws if they don't match. */
export function nesting(insts: readonly Inst[]): Map<number, number> {
  const ends = new Map<number, number>();
  const open: number[] = [];
  insts.forEach((x, at) => {
    if (x.op === "do" || x.op === "if") open.push(at);
    if (x.op !== "while" && x.op !== "endif") return;
    const from = open.pop();
    const begins = x.op === "while" ? "do" : "if";
    if (from === undefined || insts[from].op !== begins)
      throw new Error(`xe2: the ${x.op} at ${at} ends nothing`);
    ends.set(from, at);
  });
  if (open.length > 0) throw new Error(`xe2: ${insts[open[0]].op} has no end`);
  return ends;
}
