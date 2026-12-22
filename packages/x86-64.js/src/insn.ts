// What an instruction is once it's decoded: what it does, how wide, and to what.

/** What it does. Those with a second name in `aux` say so. */
export const enum Op {
  /** There's no such instruction here: #UD. */
  Invalid,
  Nop,
  /** d op= s; `aux` is which (Alu). */
  Alu,
  Test,
  Mov,
  Lea,
  /** d = s, which is `aux` bytes wide. */
  Movzx,
  Movsx,
  Xchg,
  Xadd,
  Cmpxchg,
  Cmpxchg8b,
  Inc,
  Dec,
  Not,
  Neg,
  /** rdx:rax = rax * s. */
  Mul,
  Imul1,
  Div,
  Idiv,
  /** d *= s; d = s * imm. */
  Imul2,
  Imul3,
  /** d shifted by s (CL, or the immediate); `aux` is how (Shift). */
  Shift,
  /** Bits of s come in; the count is CL if `aux`, or the immediate. */
  Shld,
  Shrd,
  /** Bit s of d; `aux`: what becomes of it (0: nothing, 1: set, 2: reset, 3: complemented). */
  Bt,
  Bsf,
  Bsr,
  Bswap,
  Push,
  Pop,
  Pushf,
  Popf,
  /** To pc + len + imm; to s. */
  Call,
  CallInd,
  Ret,
  Jmp,
  JmpInd,
  /** `aux` is the condition. */
  Jcc,
  Setcc,
  Cmov,
  /** `aux`: 0 loopne, 1 loope, 2 loop, 3 jrcxz. */
  Loop,
  /** rax's lower half extended into all of it; rax's sign all over rdx. */
  Cbw,
  Cwd,
  Leave,
  Enter,
  /** `aux`: the opcode (f5 cmc, f8 clc, f9 stc, fc cld, fd std). */
  Flag,
  Lahf,
  Sahf,
  /** String instructions; `rep`: 0 once, 2 repne, 3 rep. */
  Movs,
  Stos,
  Lods,
  Scas,
  Cmps,
  Xlat,
  Syscall,
  Sysenter,
  Cpuid,
  Rdtsc,
  /** An exception: `aux` is its vector. */
  Trap,
  Ldmxcsr,
  Stmxcsr,
  Fxsave,
  Fxrstor,
  /** `imm` is the opcode's low 3 bits and the ModRM byte. */
  X87,

  // SSE: d and s are xmm registers unless it says otherwise.
  /** All 16 bytes; `aux`: they have to be aligned. */
  XMov,
  /** The low 4 or 8 bytes (`size`) of memory or a register, the rest zero. */
  XLoad,
  /** The low 4 or 8 bytes from another register, the rest staying. */
  XMerge,
  /** The low 4 or 8 bytes to memory. */
  XStore,
  /** 8 bytes from memory into the low half, or the high (`aux`); and there. */
  XLoadHalf,
  XStoreHalf,
  /** From and to a general register (or memory), 4 or 8 bytes. */
  XFromG,
  XToG,
  /** d = f(d, s): `aux` is which (Sse); memory is `size` bytes. */
  Sse,
  /** Compares the low ones into the flags; `aux`: quietly (ucomis). */
  XComi,
  /** An integer of `size` bytes to a float of `aux` bytes. */
  XFromInt,
  /** A float of `aux` bytes to an integer of `size` bytes; `imm`: truncated. */
  XToInt,
  /** Sign bits to a general register: `aux` 0 ps, 1 pd, 2 bytes. */
  XMask,
  Pextrw,
  Pinsrw,
  Maskmov,
  /** An element of `size` bytes, `imm` of them on, to a general register or memory; and from there. */
  XExtract,
  XInsert,
  /** Flags of s & d and s & ~d: `aux` 0 of all bits, 1 of singles' signs, 2 of doubles'. */
  XTest,
  /** pcmpestrm, pcmpestri, pcmpistrm, pcmpistri: `aux` 0 to 3. */
  XStrings,

  // VEX's: `vex` says how wide, `v` the first source, `d` is another register.
  /** All 16 or 32 bytes; `aux`: they have to be aligned. */
  VMov,
  /** d = f(v, s): `aux` is which (Sse), of each half by itself. */
  VSse,
  /** d = f(v, s): `aux` is which (Whole), of all of it at once. */
  VWhole,
  /** d = d, v and s multiplied and added: `aux` is how (see fma.ts). */
  VFma,
  /** 16 bytes of s, the half that `imm` says, to a register or memory. */
  VExtract,
  /** Floats to halves of them, `imm` being how they're rounded. */
  VHalf,
  /** The elements (of `size` bytes) whose sign v has, from memory or there. */
  VMaskLoad,
  VMaskStore,
  /** Elements of `size` bytes from base + the index register's elements, of `aux` bytes. */
  VGather,
  /** The upper halves are 0; `aux`: all is. */
  VZero,

  // Later integer ones.
  Popcnt,
  Tzcnt,
  Lzcnt,
  /** d = s with its bytes the other way round, either in memory. */
  Movbe,
  Crc32,
  /** d = ~v & s. */
  Andn,
  /** `aux`: 1 blsr, 2 blsmsk, 3 blsi. */
  Bls,
  /** d = s, as `v` says. */
  Bextr,
  Bzhi,
  Pdep,
  Pext,
  /** v:d = rdx * s (v the lower half). */
  Mulx,
  /** d = s shifted by v (or by imm: rorx), without flags. */
  Shiftx,
  Cmpxchg16b,
  Xgetbv,
  /** `aux`: compacted. */
  Xsave,
  Xrstor,
  Count,
}

export const enum Alu {
  Add,
  Or,
  Adc,
  Sbb,
  And,
  Sub,
  Xor,
  Cmp,
}

export const enum Shift {
  Rol,
  Ror,
  Rcl,
  Rcr,
  Shl,
  Shr,
  Sal,
  Sar,
}

/** Operands: 0-15 are registers, 16-19 AH, CH, DH and BH. */
export const HIGH = 16;
export const MEM = 32;
export const IMM = 33;

/** `base` when it's the next instruction's address. */
export const RIP = 16;

export type Insn = {
  // What the interpreter asks of every one comes first, so that it's together
  // in memory.
  /** What the interpreter does for it. */
  run: (i: Insn) => void;
  /** Its number, if it's one of the most frequent functions; or else 0. */
  quick: number;
  /** Bytes it is. */
  len: number;
  /** How often it has run, interpreted. */
  ran: number;
  /** The next one, if that's on the same page and known. */
  then: Insn | null;
  /**
   * Where it jumped last, and what's there: null if that isn't known. If it's
   * on another page: that, and when it was there (state.ts's ERA).
   */
  to: number;
  target: Insn | null;
  home: { live: boolean } | null;
  era: number;
  /** How often control came to it by a jump. */
  heat: number;
  /** It was put off compiling it, for once. */
  late: boolean;
  /** What's compiled that begins with it. */
  region: object | null;
  /** How often what begins with it was compiled, and so how well it's worth it. */
  level: number;
  op: Op;
  /** Bytes it's about. */
  size: number;
  d: number;
  s: number;
  /** VEX's other source (its registers are 0-15); -1 if there's none. */
  v: number;
  /** 0: it's not VEX's; 1: of 16 bytes, the rest becoming 0; 2: of 32. */
  vex: number;
  aux: number;
  /** An address: base + index << scale + disp + a segment's base (0 none, 1 FS, 2 GS). */
  base: number;
  index: number;
  scale: number;
  disp: number;
  seg: number;
  /** The address is 32 bits (the 67 prefix). */
  a32: boolean;
  imm: number;
  immHi: number;
  rep: number;
  /** Where the rest of it is, if it's on two pages: the second one's offset in memory; -1 if it isn't. */
  second: number;
  /** How often compiled code left it to the interpreter, though it did nothing new. */
  strays: number;
  /** Where a jump or a call through a register or memory went, as seen from itself. */
  targets: number[] | null;
  /** What a shuffle's second operand was, a word each, as long as that's always the same; empty if it isn't. */
  mask: number[] | null;
};

/** The conditions, by their numbers in jcc, setcc and cmovcc. */
export const enum Cc {
  O,
  NO,
  B,
  AE,
  E,
  NE,
  BE,
  A,
  S,
  NS,
  P,
  NP,
  L,
  GE,
  LE,
  G,
}

/** EFLAGS' bits. */
export const CF = 1;
export const PF = 4;
export const AF = 16;
export const ZF = 64;
export const SF = 128;
export const DF = 1024;
export const OF = 2048;
/** Those that arithmetic changes. */
export const STATUS = CF | PF | AF | ZF | SF | OF;

/** The most places a jump is remembered to go to. */
const PLACES = 40;
export function went(i: Insn, to: number): void {
  if (i.targets === null) i.targets = [to];
  else if (i.targets.length < PLACES && !i.targets.includes(to))
    i.targets.push(to);
}
