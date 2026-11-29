// An AArch64 assembler: the instructions the JIT (jit-a64.ts) emits, into a
// block of executable memory. One at a time, as this module's state, like
// x64.ts. Registers are numbers: 31 is the zero register, or the stack
// pointer in an address or an addition of a constant.
import type { HostMemory } from "./pool";

export const ZR = 31;

/** Conditions, as B.cond and CSEL number them. */
export const enum Cc {
  Eq,
  Ne,
  Hs,
  Lo,
  Mi,
  Pl,
  Vs,
  Vc,
  Hi,
  Ls,
  Ge,
  Lt,
  Gt,
  Le,
}

/** Where the code goes, and the position it has come to. */
export let bytes: Uint8Array = new Uint8Array(0);
export let pos = 0;
export function begin(memory: HostMemory): void {
  bytes = memory.bytes;
  pos = 0;
}
export function seek(to: number): void {
  pos = to;
}
export const room = (): number => bytes.length - pos;

/** An instruction, or any word. */
export function word(w: number): void {
  bytes[pos] = w;
  bytes[pos + 1] = w >>> 8;
  bytes[pos + 2] = w >>> 16;
  bytes[pos + 3] = w >>> 24;
  pos += 4;
}
export function patch(at: number, w: number): void {
  bytes[at] = w;
  bytes[at + 1] = w >>> 8;
  bytes[at + 2] = w >>> 16;
  bytes[at + 3] = w >>> 24;
}
function wordAt(at: number): number {
  return bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24);
}

// ------------------------------------------------------------ constants

/** d = the 64-bit constant. */
export function movImm(d: number, lo: number, hi: number): void {
  const p0 = lo & 0xffff;
  const p1 = lo >>> 16;
  const p2 = hi & 0xffff;
  const p3 = hi >>> 16;
  const ones = (p0 === 0xffff ? 1 : 0) + (p1 === 0xffff ? 1 : 0) + (p2 === 0xffff ? 1 : 0) + (p3 === 0xffff ? 1 : 0);
  const zeros = (p0 === 0 ? 1 : 0) + (p1 === 0 ? 1 : 0) + (p2 === 0 ? 1 : 0) + (p3 === 0 ? 1 : 0);
  const negative = ones > zeros;
  const skip = negative ? 0xffff : 0;
  let first = true;
  for (let i = 0; i < 4; i++) {
    const p = i === 0 ? p0 : i === 1 ? p1 : i === 2 ? p2 : p3;
    if (p === skip) continue;
    if (first) word((negative ? 0x92800000 : 0xd2800000) | (i << 21) | ((negative ? ~p & 0xffff : p) << 5) | d);
    else word(0xf2800000 | (i << 21) | (p << 5) | d);
    first = false;
  }
  if (first) word((negative ? 0x92800000 : 0xd2800000) | d);
}

const popcnt = (a: number): number => {
  a = a - ((a >>> 1) & 0x55555555);
  a = (a & 0x33333333) + ((a >>> 2) & 0x33333333);
  return Math.imul((a + (a >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
};
const ctz = (a: number): number => (a === 0 ? 32 : 31 - Math.clz32(a & -a));

/** The N, immr and imms fields of a constant for logical instructions, if it's a run of ones (also around the ends); -1 if not. */
export function bitmask(lo: number, hi: number): number {
  // Where a bit isn't what the one below it is.
  const dl = lo ^ ((lo << 1) | (hi >>> 31));
  const dh = hi ^ ((hi << 1) | (lo >>> 31));
  if (popcnt(dl) + popcnt(dh) !== 2) return -1;
  const sl = dl & lo;
  const start = sl !== 0 ? ctz(sl) : 32 + ctz(dh & hi);
  const n = popcnt(lo) + popcnt(hi);
  return (1 << 22) | (((64 - start) & 63) << 16) | ((n - 1) << 10);
}

// ------------------------------------------------------------ data processing

/** Instructions on three registers; `op` is the 64-bit one's word, `wide` false the 32-bit one's. */
export function rrr(op: number, d: number, n: number, m: number, wide = true): void {
  word((wide ? op : op & 0x7fffffff) | (m << 16) | (n << 5) | d);
}
export const ADD = 0x8b000000 | 0;
export const ADDS = 0xab000000 | 0;
export const SUB = 0xcb000000 | 0;
export const SUBS = 0xeb000000 | 0;
export const AND = 0x8a000000 | 0;
export const BIC = 0x8a200000 | 0;
export const ORR = 0xaa000000 | 0;
export const ORN = 0xaa200000 | 0;
export const EOR = 0xca000000 | 0;
export const EON = 0xca200000 | 0;
export const LSLV = 0x9ac02000 | 0;
export const LSRV = 0x9ac02400 | 0;
export const ASRV = 0x9ac02800 | 0;
export const RORV = 0x9ac02c00 | 0;
export const UDIV = 0x9ac00800 | 0;
export const SDIV = 0x9ac00c00 | 0;
export const MUL = 0x9b007c00 | 0;
export const SMULH = 0x9b407c00 | 0;
export const UMULH = 0x9bc07c00 | 0;

export function mov(d: number, n: number): void {
  if (d !== n) rrr(ORR, d, ZR, n);
}
/** d = n, zero-extended from 32 bits. */
export function mov32(d: number, n: number): void {
  rrr(ORR, d, ZR, n, false);
}
/** d = n op (m << k) (an addition, subtraction or logical instruction). */
export function shifted(op: number, d: number, n: number, m: number, k: number): void {
  word(op | (m << 16) | (k << 10) | (n << 5) | d);
}
/** d = n op (m >> k), arithmetically. */
export function shiftedRight(op: number, d: number, n: number, m: number, k: number): void {
  word(op | (2 << 22) | (m << 16) | (k << 10) | (n << 5) | d);
}
/** d = n ^ (m >>> k). */
export function eorRight(d: number, n: number, m: number, k: number): void {
  word(EOR | (1 << 22) | (m << 16) | (k << 10) | (n << 5) | d);
}
/** d = n + (m's low 32 bits << k). */
export function addWord(d: number, n: number, m: number, k: number): void {
  word(0x8b204000 | (m << 16) | (k << 10) | (n << 5) | d);
}
/** d = n + imm, whose absolute value has 24 bits. n and d aren't the zero register. */
export function addImm(d: number, n: number, imm: number, wide = true): void {
  const op = (imm < 0 ? 0xd1000000 : 0x91000000) & (wide ? -1 : 0x7fffffff);
  const k = Math.abs(imm);
  if (k === 0) {
    if (wide) mov(d, n);
    else mov32(d, n);
    return;
  }
  if (k >= 4096) {
    word(op | (1 << 22) | ((k >> 12) << 10) | (n << 5) | d);
    n = d;
  }
  if ((k & 4095) !== 0) word(op | ((k & 4095) << 10) | (n << 5) | d);
}
/** Compares n with a constant (of 12 bits and a sign). */
export function cmpImm(n: number, imm: number, wide = true): void {
  word(((imm < 0 ? 0xb1000000 : 0xf1000000) & (wide ? -1 : 0x7fffffff)) | (Math.abs(imm) << 10) | (n << 5) | ZR);
}
/** d = n - imm, setting the flags; 32 bits. */
export function subsImm32(d: number, n: number, imm: number): void {
  word(0x71000000 | (imm << 10) | (n << 5) | d);
}
export function cmp(n: number, m: number, wide = true): void {
  rrr(SUBS, ZR, n, m, wide);
}
/** and, orr, eor with a constant bitmask() gave the fields of. */
export const ANDI = 0x92000000 | 0;
export const ORRI = 0xb2000000 | 0;
export const EORI = 0xd2000000 | 0;
export function logical(op: number, d: number, n: number, fields: number): void {
  word(op | fields | (n << 5) | d);
}
/** ubfm, sbfm: shifts by constants and extensions. */
export function bitfield(signed: boolean, d: number, n: number, immr: number, imms: number, wide = true): void {
  word((wide ? (signed ? 0x93400000 : 0xd3400000) : signed ? 0x13000000 : 0x53000000) | (immr << 16) | (imms << 10) | (n << 5) | d);
}
export function sxtw(d: number, n: number): void {
  bitfield(true, d, n, 0, 31);
}
export function lslImm(d: number, n: number, k: number): void {
  bitfield(false, d, n, -k & 63, 63 - k);
}
export function lsrImm(d: number, n: number, k: number): void {
  bitfield(false, d, n, k, 63);
}
export function asrImm(d: number, n: number, k: number): void {
  bitfield(true, d, n, k, 63);
}
/** ror by a constant. */
export function rorImm(d: number, n: number, k: number, wide = true): void {
  word((wide ? 0x93c00000 : 0x13800000) | (n << 16) | (k << 10) | (n << 5) | d);
}
/** d = a - n * m. */
export function msub(d: number, n: number, m: number, a: number, wide = true): void {
  word((wide ? 0x9b008000 : 0x1b008000) | (m << 16) | (a << 10) | (n << 5) | d);
}
/** clz (1000), rbit (0000), rev (0c00). */
export function unary(op: number, d: number, n: number, wide = true): void {
  word((wide ? 0xdac00000 : 0x5ac00000) | op | (n << 5) | d);
}
/** csel (9a800000), csinc (9a800400), csinv (da800000): d = cc ? n : m, m + 1, ~m. */
export function csel(d: number, n: number, m: number, cc: Cc, op = 0x9a800000): void {
  word(op | (m << 16) | (cc << 12) | (n << 5) | d);
}
export function cset(d: number, cc: Cc): void {
  csel(d, ZR, ZR, cc ^ 1, 0x9a800400);
}

// ------------------------------------------------------------ memory

/** Loads and stores at [n + offset], which is a multiple of the size. */
export const LDR = 0xf9400000 | 0;
export const LDR32 = 0xb9400000 | 0;
export const LDRSW = 0xb9800000 | 0;
export const STR = 0xf9000000 | 0;
export const STR32 = 0xb9000000 | 0;
export const LDR_Q = 0x3dc00000;
export const STR_Q = 0x3d800000;
export const LDR_D = 0xfd400000 | 0;
export const STR_D = 0xfd000000 | 0;
export const LDR_S = 0xbd400000 | 0;
export const STR_S = 0xbd000000 | 0;
export const STR_H = 0x7d000000;
export const STR_B = 0x3d000000;
export function at(op: number, t: number, n: number, offset: number, size: number): void {
  word(op | ((offset / size) << 10) | (n << 5) | t);
}
/** Loads (zero-extended) and stores of `size` bytes of general registers. */
export function loadSized(t: number, n: number, offset: number, size: number): void {
  at(size === 8 ? LDR : size === 4 ? LDR32 : size === 2 ? 0x79400000 : 0x39400000, t, n, offset, size);
}
export function storeSized(t: number, n: number, offset: number, size: number): void {
  at(size === 8 ? STR : size === 4 ? STR32 : size === 2 ? 0x79000000 : 0x39000000, t, n, offset, size);
}
/** Loads and stores at [n + m]: the word of the instruction with a register offset. */
export function indexed(op: number, t: number, n: number, m: number): void {
  word(op | (m << 16) | (n << 5) | t);
}
/** ldp, stp of 64-bit registers at [n + offset] (within 504 bytes). */
export function ldp(t: number, t2: number, n: number, offset: number): void {
  word(0xa9400000 | (((offset >> 3) & 127) << 15) | (t2 << 10) | (n << 5) | t);
}
export function stp(t: number, t2: number, n: number, offset: number): void {
  word(0xa9000000 | (((offset >> 3) & 127) << 15) | (t2 << 10) | (n << 5) | t);
}
/** stp [sp, -n]!, ldp [sp], n: pushes and pops two registers. */
export function push(t: number, t2: number): void {
  word(0xa9bf0000 | (t2 << 10) | (31 << 5) | t);
}
export function pop(t: number, t2: number): void {
  word(0xa8c10000 | (t2 << 10) | (31 << 5) | t);
}

// ------------------------------------------------------------ control

export function b(to: number): void {
  word(0x14000000 | (((to - pos) >> 2) & 0x3ffffff));
}
export function bl(to: number): void {
  word(0x94000000 | (((to - pos) >> 2) & 0x3ffffff));
}
/** Jumps to nowhere yet: where the instruction is (land()). */
export function bLater(): number {
  word(0x14000000);
  return pos - 4;
}
export function bccLater(cc: Cc): number {
  word(0x54000000 | cc);
  return pos - 4;
}
/** cbz, cbnz. */
export function cbLater(nonzero: boolean, t: number, wide = true): number {
  word((wide ? 0xb4000000 : 0x34000000) | (nonzero ? 1 << 24 : 0) | t);
  return pos - 4;
}
/** tbz, tbnz of the sign. */
export function tbSignLater(set: boolean, t: number): number {
  word(0xb6f80000 | (set ? 1 << 24 : 0) | t);
  return pos - 4;
}
/** Makes the jump at `from` go to `to`. */
export function redirect(from: number, to: number): void {
  const w = wordAt(from);
  const d = (to - from) >> 2;
  if ((w & 0x7c000000) === 0x14000000) patch(from, (w & 0xfc000000) | (d & 0x3ffffff));
  else if ((w & 0x7e000000) === 0x36000000) patch(from, (w & ~(0x3fff << 5)) | ((d & 0x3fff) << 5));
  else patch(from, (w & ~(0x7ffff << 5)) | ((d & 0x7ffff) << 5));
}
export function land(from: number): void {
  redirect(from, pos);
}
export function br(n: number): void {
  word(0xd61f0000 | (n << 5));
}
export function ret(): void {
  word(0xd65f03c0);
}
/** d = the address of a position (within a MiB). */
export function adr(d: number, to: number): void {
  const k = to - pos;
  word(0x10000000 | ((k & 3) << 29) | (((k >> 2) & 0x7ffff) << 5) | d);
}
/** mrs, msr of FPCR (4400) and FPSR (4420). */
export function mrs(t: number, r: number): void {
  word(0xd53b0000 | r | t);
}
export function msr(r: number, t: number): void {
  word(0xd51b0000 | r | t);
}

// ------------------------------------------------------------ floating point

/** Scalar instructions on two registers (fadd 2800, fmul 0800, ...), singles or doubles. */
export function fp(op: number, double: boolean, d: number, n: number, m = 0): void {
  word(0x1e200000 | (double ? 1 << 22 : 0) | op | (m << 16) | (n << 5) | d);
}
/** fmadd (0), fmsub (8000), fnmadd (200000), fnmsub (208000). */
export function fma(op: number, double: boolean, d: number, n: number, m: number, a: number): void {
  word(0x1f000000 | (double ? 1 << 22 : 0) | op | (m << 16) | (a << 10) | (n << 5) | d);
}
/** Between float and general registers: conversions and moves; `op` has rmode and opcode (bits 16 to 20). */
export function convert(op: number, wide: boolean, double: boolean, d: number, n: number): void {
  word((wide ? 0x9e200000 : 0x1e200000) | (double ? 1 << 22 : 0) | (op << 16) | (n << 5) | d);
}

// ------------------------------------------------------------ vectors

/** Instructions on vectors, by their word; elements of 1 << size bytes. */
export function vec(op: number, size: number, d: number, n: number, m: number): void {
  word(op | (size << 22) | (m << 16) | (n << 5) | d);
}
export const V_ADD = 0x4e208400;
export const V_SUB = 0x6e208400;
export const V_AND = 0x4e201c00;
export const V_ORR = 0x4ea01c00;
export const V_EOR = 0x6e201c00;
export const V_CMEQ = 0x6e208c00;
export const V_CMGT = 0x4e203400;
export const V_CMGE = 0x4e203c00;
export const V_CMHI = 0x6e203400;
export const V_CMHS = 0x6e203c00;
export const V_CMTST = 0x4e208c00;
export const V_SMIN = 0x4e206c00;
export const V_SMAX = 0x4e206400;
export const V_UMIN = 0x6e206c00;
export const V_UMAX = 0x6e206400;
export const V_SSHL = 0x4e204400;
export const V_USHL = 0x6e204400;
export const V_MUL = 0x4e209c00;
export const V_UQADD = 0x6e200c00;
export const V_SQADD = 0x4e200c00;
export const V_UQSUB = 0x6e202c00;
export const V_SQSUB = 0x4e202c00;
/** Bit by bit: from `one` where d has ones, else from `zero` (bsl). */
export function bsl(d: number, one: number, zero: number): void {
  word(0x6e601c00 | (zero << 16) | (one << 5) | d);
}
export function not(d: number, n: number): void {
  word(0x6e205800 | (n << 5) | d);
}
/** Every element is general register n's low part. */
export function dup(d: number, n: number, size: number): void {
  word(0x4e000c00 | ((1 << size) << 16) | (n << 5) | d);
}
export function tbl(d: number, n: number, m: number): void {
  word(0x4e000000 | (m << 16) | (n << 5) | d);
}
/** d = the 16 bytes from byte k on of n, then m. */
export function ext(d: number, n: number, m: number, k: number): void {
  word(0x6e000000 | (m << 16) | (k << 11) | (n << 5) | d);
}
/** The low half's elements twice as wide. */
export function extend(signed: boolean, d: number, n: number, size: number): void {
  word((signed ? 0x0f00a400 : 0x2f00a400) | ((8 << size) << 16) | (n << 5) | d);
}
export function vecZero(d: number): void {
  word(0x6f00e400 | d);
}
