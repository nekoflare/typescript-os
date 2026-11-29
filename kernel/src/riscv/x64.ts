// An x86-64 assembler: the instructions the JIT (jit.ts) emits, into a block
// of executable memory. One at a time, as this module's state (functions of a
// module are called directly, unlike an object's).
import type { HostMemory } from "./pool";

export const RAX = 0;
export const RCX = 1;
export const RDX = 2;
export const RBX = 3;
export const RSP = 4;
export const RBP = 5;
export const RSI = 6;
export const RDI = 7;
export const R8 = 8;
export const R9 = 9;
export const R10 = 10;
export const R11 = 11;
export const R12 = 12;
export const R13 = 13;
export const R14 = 14;
export const R15 = 15;

/** Two-operand instructions of the first kind (add r, r/m is op * 8 + 3, ...). */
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
/** Conditions, as Jcc, SETcc and CMOVcc number them. */
export const enum Cc {
  O,
  No,
  B,
  Ae,
  E,
  Ne,
  Be,
  A,
  S,
  Ns,
  P,
  Np,
  L,
  Ge,
  Le,
  G,
}
/** Shifts, by their opcode extension. */
export const enum Sh {
  Rol = 0,
  Ror = 1,
  Shl = 4,
  Shr = 5,
  Sar = 7,
}

/**
 * An operand: a register (0-15), or memory: MEM + an offset in the block that
 * r15 points BIAS bytes into (so that more of it is in reach of short
 * displacements).
 */
export const MEM = 0x10000;
export const BIAS = 128;
export const isMem = (o: number): boolean => o >= MEM;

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

export function u8(b: number): void {
  bytes[pos++] = b;
}
export function u32(v: number): void {
  bytes[pos] = v;
  bytes[pos + 1] = v >>> 8;
  bytes[pos + 2] = v >>> 16;
  bytes[pos + 3] = v >>> 24;
  pos += 4;
}
export function patch32(at: number, v: number): void {
  bytes[at] = v;
  bytes[at + 1] = v >>> 8;
  bytes[at + 2] = v >>> 16;
  bytes[at + 3] = v >>> 24;
}

// ------------------------------------------------------------ encoding

/** REX, if needed: w for 64 bits, `reg` in ModRM.reg, `rm` the operand; `byte` if a register operand is a byte one. */
function rex(w: number, reg: number, rm: number, byte = false): void {
  let b = 0;
  if (isMem(rm)) b = 1; // r15
  else b = rm >> 3;
  const v = 0x40 | (w << 3) | ((reg >> 3) << 2) | b;
  if (v !== 0x40 || (byte && (reg >= 4 || (!isMem(rm) && rm >= 4)))) u8(v);
}
function modrm(reg: number, rm: number): void {
  if (isMem(rm)) {
    const d = rm - MEM - BIAS;
    if (d < 128) {
      u8(0x40 | ((reg & 7) << 3) | 7);
      u8(d);
    } else {
      u8(0x80 | ((reg & 7) << 3) | 7);
      u32(d);
    }
  } else u8(0xc0 | ((reg & 7) << 3) | (rm & 7));
}
/** ModRM for [base + disp32]. */
function based(reg: number, base: number, disp: number): void {
  if (disp >= -128 && disp < 128) {
    u8(0x40 | ((reg & 7) << 3) | (base & 7));
    if ((base & 7) === 4) u8(0x24);
    u8(disp);
  } else {
    u8(0x80 | ((reg & 7) << 3) | (base & 7));
    if ((base & 7) === 4) u8(0x24);
    u32(disp);
  }
}
/** ModRM and SIB for [base + index * (1 << scale) + disp]. */
function indexed(reg: number, base: number, index: number, scale: number, disp: number): void {
  const small = disp >= -128 && disp < 128;
  u8((small ? 0x44 : 0x84) | ((reg & 7) << 3));
  u8((scale << 6) | ((index & 7) << 3) | (base & 7));
  if (small) u8(disp);
  else u32(disp);
}
/** VEX for BMI instructions: `map` 2 (0f38) or 3 (0f3a), `pp` the prefix, `v` the extra register. */
function vex(w: number, reg: number, rm: number, map: number, pp: number, v: number): void {
  const b = isMem(rm) ? 1 : rm >> 3;
  u8(0xc4);
  u8((reg >> 3 ? 0 : 0x80) | 0x40 | (b ? 0 : 0x20) | map);
  u8((w << 7) | ((~v & 15) << 3) | pp);
}

// ------------------------------------------------------------ moves

/** mov reg, operand (64 bits). */
export function mov(reg: number, o: number): void {
  if (reg === o) return;
  rex(1, reg, o);
  u8(0x8b);
  modrm(reg, o);
}
/** mov reg, operand (32 bits, zero-extended). */
export function mov32(reg: number, o: number): void {
  rex(0, reg, o);
  u8(0x8b);
  modrm(reg, o);
}
/** mov reg, operand: 64 bits or 32. */
export function movSized(reg: number, o: number, wide: boolean): void {
  if (wide) mov(reg, o);
  else mov32(reg, o);
}
/** mov operand, reg. */
export function store(o: number, reg: number): void {
  if (reg === o) return;
  rex(1, reg, o);
  u8(0x89);
  modrm(reg, o);
}
export function store32(o: number, reg: number): void {
  rex(0, reg, o);
  u8(0x89);
  modrm(reg, o);
}
/** Stores the low `size` bytes of a register. */
export function storeSized(o: number, reg: number, size: number): void {
  if (size === 8) return store(o, reg);
  if (size === 4) return store32(o, reg);
  if (size === 2) u8(0x66);
  rex(0, reg, o, size === 1);
  u8(size === 1 ? 0x88 : 0x89);
  modrm(reg, o);
}
/** Loads `size` bytes, zero-extended. */
export function loadSized(reg: number, o: number, size: number): void {
  if (size === 8) mov(reg, o);
  else if (size === 4) mov32(reg, o);
  else extend(reg, o, size === 1 ? 0xb6 : 0xb7);
}
/** mov operand, the sign-extended 32-bit constant. */
export function movImm(o: number, v: number): void {
  if (!isMem(o)) {
    if (v === 0) {
      rex(0, o, o);
      u8(0x31);
      modrm(o, o);
      return;
    }
    if (v > 0) {
      // Zero-extended.
      if (o >= 8) u8(0x41);
      u8(0xb8 | (o & 7));
      u32(v);
      return;
    }
  }
  rex(1, 0, o);
  u8(0xc7);
  modrm(0, o);
  u32(v);
}
/** mov reg, the unsigned 32-bit constant. */
export function movU32(reg: number, v: number): void {
  if (v === 0) return movImm(reg, 0);
  if (reg >= 8) u8(0x41);
  u8(0xb8 | (reg & 7));
  u32(v);
}
/** mov dword operand, constant. */
export function movMem32(o: number, v: number): void {
  rex(0, 0, o);
  u8(0xc7);
  modrm(0, o);
  u32(v);
}
/** mov reg, the 64-bit constant. */
export function mov64(reg: number, lo: number, hi: number): void {
  if (hi === 0) return movU32(reg, lo);
  if (hi === -1 && lo < 0) return movImm(reg, lo);
  u8(reg >= 8 ? 0x49 : 0x48);
  u8(0xb8 | (reg & 7));
  u32(lo);
  u32(hi);
}
/** movsxd reg, operand. */
export function movsxd(reg: number, o: number): void {
  rex(1, reg, o);
  u8(0x63);
  modrm(reg, o);
}
/** movzx/movsx reg, operand's low 8 or 16 bits: opcodes b6, b7, be, bf. */
export function extend(reg: number, o: number, opcode: number): void {
  rex(1, reg, o, opcode === 0xb6 || opcode === 0xbe);
  u8(0x0f);
  u8(opcode);
  modrm(reg, o);
}
/** lea reg, [base + disp]. */
export function lea(reg: number, base: number, disp: number): void {
  u8(0x48 | ((reg >> 3) << 2) | (base >> 3));
  u8(0x8d);
  based(reg, base, disp);
}
/** lea reg, [base + index << scale]. */
export function leaIndex(reg: number, base: number, index: number, scale: number): void {
  u8(0x48 | ((reg >> 3) << 2) | ((index >> 3) << 1) | (base >> 3));
  u8(0x8d);
  indexed(reg, base, index, scale, 0);
}
/** lea reg, [rip + ...] of `at`, a position. */
export function leaRip(reg: number, at: number): void {
  u8(0x48 | ((reg >> 3) << 2));
  u8(0x8d);
  u8(0x05 | ((reg & 7) << 3));
  u32(at - (pos + 4));
}

// ------------------------------------------------------------ arithmetic

export function alu(op: Alu, reg: number, o: number): void {
  rex(1, reg, o);
  u8(op * 8 + 3);
  modrm(reg, o);
}
export function alu32(op: Alu, reg: number, o: number): void {
  rex(0, reg, o);
  u8(op * 8 + 3);
  modrm(reg, o);
}
export function aluImm(op: Alu, o: number, v: number, wide = true): void {
  rex(wide ? 1 : 0, 0, o);
  if (v >= -128 && v < 128) {
    u8(0x83);
    modrm(op, o);
    u8(v);
  } else {
    u8(0x81);
    modrm(op, o);
    u32(v);
  }
}
/** alu reg, [the block + (index << scale) + offset]. */
export function aluIndex(op: Alu, reg: number, index: number, scale: number, offset: number): void {
  u8(0x49 | ((reg >> 3) << 2) | ((index >> 3) << 1));
  u8(op * 8 + 3);
  indexed(reg, R15, index, scale, offset - BIAS);
}
export function test(a: number, b: number, wide = true): void {
  rex(wide ? 1 : 0, b, a);
  u8(0x85);
  modrm(b, a);
}
/** shift operand by a constant. */
export function shiftImm(op: Sh, o: number, n: number, wide = true): void {
  rex(wide ? 1 : 0, 0, o);
  u8(0xc1);
  modrm(op, o);
  u8(n);
}
/** shift operand by cl. */
export function shiftCl(op: Sh, o: number, wide = true): void {
  rex(wide ? 1 : 0, 0, o);
  u8(0xd3);
  modrm(op, o);
}
/** shlx/sarx/shrx reg, operand, count. */
export function shiftX(op: Sh, reg: number, o: number, count: number, wide: boolean): void {
  vex(wide ? 1 : 0, reg, o, 2, op === Sh.Shl ? 1 : op === Sh.Sar ? 2 : 3, count);
  u8(0xf7);
  modrm(reg, o);
}
/** andn reg, not, operand: ~not & operand. */
export function andn(reg: number, not: number, o: number): void {
  vex(1, reg, o, 2, 0, not);
  u8(0xf2);
  modrm(reg, o);
}
export function imul(reg: number, o: number, wide = true): void {
  rex(wide ? 1 : 0, reg, o);
  u8(0x0f);
  u8(0xaf);
  modrm(reg, o);
}
/** The one-operand group f7: 2 not, 3 neg, 4 mul, 5 imul, 6 div, 7 idiv. */
export function unary(op: number, o: number, wide = true): void {
  rex(wide ? 1 : 0, 0, o);
  u8(0xf7);
  modrm(op, o);
}
export function cqo(wide: boolean): void {
  if (wide) u8(0x48);
  u8(0x99);
}
/** lzcnt (bd), tzcnt (bc), popcnt (b8). */
export function count(opcode: number, reg: number, o: number, wide: boolean): void {
  u8(0xf3);
  rex(wide ? 1 : 0, reg, o);
  u8(0x0f);
  u8(opcode);
  modrm(reg, o);
}
export function bswap(reg: number): void {
  u8(0x48 | (reg >> 3));
  u8(0x0f);
  u8(0xc8 | (reg & 7));
}
/** bts (5), btr (6), btc (7), bt (4) reg, constant. */
export function bitImm(op: number, reg: number, n: number): void {
  rex(1, 0, reg);
  u8(0x0f);
  u8(0xba);
  modrm(op, reg);
  u8(n);
}
/** bt (a3), bts (ab), btr (b3), btc (bb) reg, reg. */
export function bitReg(opcode: number, reg: number, by: number): void {
  rex(1, by, reg);
  u8(0x0f);
  u8(opcode);
  modrm(by, reg);
}
export function setcc(cc: Cc, reg: number): void {
  rex(0, 0, reg, true);
  u8(0x0f);
  u8(0x90 | cc);
  modrm(0, reg);
}
export function cmov(cc: Cc, reg: number, o: number): void {
  rex(1, reg, o);
  u8(0x0f);
  u8(0x40 | cc);
  modrm(reg, o);
}

// ------------------------------------------------------------ memory at a register

/** Loads from [base]: opcode 8b, or 0f b6 and so on (two bytes as 0x0fb6), with REX.W if `wide`. */
export function loadAt(reg: number, base: number, opcode: number, wide: boolean, disp = 0): void {
  const r = (wide ? 0x48 : 0x40) | ((reg >> 3) << 2) | (base >> 3);
  if (r !== 0x40) u8(r);
  if (opcode > 255) u8(opcode >> 8);
  u8(opcode & 255);
  based(reg, base, disp);
}
/** Stores the low `size` bytes of reg at [base]. */
export function storeAt(base: number, reg: number, size: number, disp = 0): void {
  if (size === 2) u8(0x66);
  const r = (size === 8 ? 0x48 : 0x40) | ((reg >> 3) << 2) | (base >> 3);
  if (r !== 0x40 || (size === 1 && reg >= 4)) u8(r);
  u8(size === 1 ? 0x88 : 0x89);
  based(reg, base, disp);
}

// ------------------------------------------------------------ control

/** jmp to a position. */
export function jmp(to: number): void {
  u8(0xe9);
  u32(to - (pos + 4));
}
/** jcc to a position. */
export function jcc(cc: Cc, to: number): void {
  u8(0x0f);
  u8(0x80 | cc);
  u32(to - (pos + 4));
}
/** jcc or jmp to nowhere yet: where its distance goes (land()). */
export function jccLater(cc: Cc): number {
  u8(0x0f);
  u8(0x80 | cc);
  u32(0);
  return pos - 4;
}
export function jmpLater(): number {
  u8(0xe9);
  u32(0);
  return pos - 4;
}
/** Makes a later jump come here. */
export function land(at: number): void {
  patch32(at, pos - (at + 4));
}
/** jmp [the block + (index << scale) + offset]. */
export function jmpIndex(index: number, scale: number, offset: number): void {
  u8(0x41 | ((index >> 3) << 1));
  u8(0xff);
  indexed(4, R15, index, scale, offset - BIAS);
}
export function call(to: number): void {
  u8(0xe8);
  u32(to - (pos + 4));
}
/** jmp operand. */
export function jmpOperand(o: number): void {
  rex(0, 0, o);
  u8(0xff);
  modrm(4, o);
}
export function push(reg: number): void {
  if (reg >= 8) u8(0x41);
  u8(0x50 | (reg & 7));
}
export function pop(reg: number): void {
  if (reg >= 8) u8(0x41);
  u8(0x58 | (reg & 7));
}
export function ret(): void {
  u8(0xc3);
}
export function ldmxcsr(o: number): void {
  rex(0, 0, o);
  u8(0x0f);
  u8(0xae);
  modrm(2, o);
}
export function stmxcsr(o: number): void {
  rex(0, 0, o);
  u8(0x0f);
  u8(0xae);
  modrm(3, o);
}

// ------------------------------------------------------------ floating point

/** SSE scalar instructions: prefix (f2 double, f3 single, 66, 0 none), opcode, register, operand; REX.W if `wide`. */
export function sse(prefix: number, opcode: number, reg: number, o: number, wide = false): void {
  if (prefix !== 0) u8(prefix);
  rex(wide ? 1 : 0, reg, o);
  u8(0x0f);
  u8(opcode);
  modrm(reg, o);
}
/** The same from the second table of opcodes (0f 38). */
export function sse38(opcode: number, reg: number, o: number): void {
  u8(0x66);
  rex(0, reg, o);
  u8(0x0f);
  u8(0x38);
  u8(opcode);
  modrm(reg, o);
}
/** SSE loads and stores at [base]. */
export function sseAt(prefix: number, opcode: number, reg: number, base: number): void {
  u8(prefix);
  if (base >= 8) u8(0x41);
  u8(0x0f);
  u8(opcode);
  based(reg, base, 0);
}
/** vpbroadcastb (78), w (79), d (58), q (59) reg, reg. */
export function broadcast(opcode: number, reg: number, from: number): void {
  vex(0, reg, from, 2, 1, 0);
  u8(opcode);
  modrm(reg, from);
}
/** vpblendvb reg, zero, one, mask: each byte from `one` where the mask's is set. */
export function blend(reg: number, zero: number, one: number, mask: number): void {
  vex(0, reg, one, 3, 1, zero);
  u8(0x4c);
  modrm(reg, one);
  u8(mask << 4);
}
/** The same with an operand in the code, at a position. */
export function sseRip(prefix: number, opcode: number, reg: number, at: number): void {
  u8(prefix);
  u8(0x0f);
  u8(opcode);
  u8(0x05 | (reg << 3));
  u32(at - (pos + 4));
}
/** vfmadd231 and so on (opcode): reg = ±(v * operand) ± reg. */
export function fma(opcode: number, double: boolean, reg: number, v: number, o: number): void {
  vex(double ? 1 : 0, reg, o, 2, 1, v);
  u8(opcode);
  modrm(reg, o);
}
