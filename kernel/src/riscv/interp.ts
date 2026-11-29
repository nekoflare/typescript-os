// The interpreter: RV64GC, the B extensions, Zicond, Zicboz, Zimop and the
// hints here; floating point in fp.ts, vectors in vector.ts. It is what runs
// programs where there is no JIT, the instructions the JIT leaves alone
// (jit.ts), and the reference the JIT is tested against.
//
// 64-bit registers are pairs of int32s in Cpu.x (little-endian), so
// register r is x[2r] and x[2r + 1]. x0 is zeroed again before every
// instruction rather than checked for at every write.
import { CTX_FRM, CTX_FFLAGS, CTX_PC, CTX_RESERVED, CTX_RESERVED_VALID, CTX_VL, CTX_VSTART, CTX_VTYPE, CTX_VXRM, CTX_VXSAT, Exit, TLB_SIZE, VLENB } from "./cpu";
import type { Cpu } from "./cpu";
import { EXPANDED } from "./decode";
import { fpLoadStore, fpOp, fusedOp } from "./fp";
import { PAGE } from "./pool";
import { Access, Fault } from "./space";
import { vectorLoadStore, vectorOp } from "./vector";

/** The clock rdtime reads: 100 ns ticks, as a number. */
export type Clock = () => number;
let clock: Clock = () => 0;
export function setClock(c: Clock): void {
  clock = c;
}

// ------------------------------------------------------------ memory, the slow way

/** The frame of the page `addr` is in, for an access; 0 having recorded the fault. Fills the TLB. */
export function translate(cpu: Cpu, addr: number, access: Access): number {
  const space = cpu.space;
  const frame = space.touch(addr, access);
  if (frame < 0) {
    cpu.fail(addr, 0, access, -frame);
    return 0;
  }
  if (cpu.version !== space.version) cpu.sync();
  const vpn = Math.floor(addr / PAGE);
  const i = (vpn & (TLB_SIZE - 1)) << 1;
  if (access === Access.Read) {
    cpu.tlbRead[i] = vpn;
    cpu.tlbRead[i + 1] = frame;
  } else if (access === Access.Write) {
    cpu.tlbWrite[i] = vpn;
    cpu.tlbWrite[i + 1] = frame;
  }
  return frame;
}

/** Reads `width` bytes at the 64-bit address hi:lo into cpu.lo and cpu.hi (zero-extended); false if it faults. */
export function slowLoad(cpu: Cpu, lo: number, hi: number, width: number): boolean {
  const addr = lo >>> 0;
  if (hi !== 0) {
    cpu.fail(addr, hi, Access.Read, Fault.Unmapped);
    return false;
  }
  let a = 0;
  let b = 0;
  const m = cpu.pool.u8;
  for (let i = 0; i < width; ) {
    const frame = translate(cpu, addr + i, Access.Read);
    if (frame === 0) return false;
    const off = (addr + i) % PAGE;
    const n = Math.min(width - i, PAGE - off);
    for (let k = 0; k < n; k++, i++) {
      const v = m[frame * PAGE + off + k];
      if (i < 4) a |= v << (8 * i);
      else b |= v << (8 * (i - 4));
    }
  }
  cpu.lo = a;
  cpu.hi = b;
  return true;
}

/** Writes the low `width` bytes of vhi:vlo; false, with nothing written, if it faults. */
export function slowStore(cpu: Cpu, lo: number, hi: number, width: number, vlo: number, vhi: number): boolean {
  const addr = lo >>> 0;
  if (hi !== 0) {
    cpu.fail(addr, hi, Access.Write, Fault.Unmapped);
    return false;
  }
  const first = translate(cpu, addr, Access.Write);
  if (first === 0) return false;
  let second = 0;
  if ((addr % PAGE) + width > PAGE) {
    second = translate(cpu, addr + width - 1, Access.Write);
    if (second === 0) return false;
  }
  const m = cpu.pool.u8;
  for (let i = 0; i < width; i++) {
    const off = (addr % PAGE) + i;
    const at = off < PAGE ? first * PAGE + off : second * PAGE + off - PAGE;
    m[at] = i < 4 ? vlo >>> (8 * i) : vhi >>> (8 * (i - 4));
  }
  return true;
}

// ------------------------------------------------------------ arithmetic

/** The high half of the unsigned product of two 32-bit numbers. */
export function mulhu32(a: number, b: number): number {
  const a0 = a & 0xffff;
  const a1 = a >>> 16;
  const b0 = b & 0xffff;
  const b1 = b >>> 16;
  const p01 = a0 * b1;
  const p10 = a1 * b0;
  const mid = ((a0 * b0) >>> 16) + (p01 & 0xffff) + (p10 & 0xffff);
  return (a1 * b1 + (p01 >>> 16) + (p10 >>> 16) + (mid >>> 16)) | 0;
}

/** x[d] = the high 64 bits of a * b, each signed or not. */
function mulh(x: Int32Array, d: number, al: number, ah: number, bl: number, bh: number, sa: boolean, sb: boolean): void {
  const mid = (mulhu32(al, bl) >>> 0) + (Math.imul(al, bh) >>> 0) + (Math.imul(ah, bl) >>> 0);
  const low = Math.floor(mid / 4294967296) + (mulhu32(al, bh) >>> 0) + (mulhu32(ah, bl) >>> 0) + (Math.imul(ah, bh) >>> 0);
  let lo = low | 0;
  let hi = (mulhu32(ah, bh) + Math.floor(low / 4294967296)) | 0;
  const sub = (bl: number, bh: number): void => {
    hi = (hi - bh - (lo >>> 0 < bl >>> 0 ? 1 : 0)) | 0;
    lo = (lo - bl) | 0;
  };
  if (sa && ah < 0) sub(bl, bh);
  if (sb && bh < 0) sub(al, ah);
  x[d] = lo;
  x[d + 1] = hi;
}

const big = (lo: number, hi: number): bigint => (BigInt(hi) << 32n) | BigInt(lo >>> 0);
const ubig = (lo: number, hi: number): bigint => (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
function setBig(x: Int32Array, d: number, v: bigint): void {
  x[d] = Number(BigInt.asIntN(32, v));
  x[d + 1] = Number(BigInt.asIntN(32, v >> 32n));
}

/** x[d] = a op b: 0 div, 1 divu, 2 rem, 3 remu. */
function divide(x: Int32Array, d: number, op: number, al: number, ah: number, bl: number, bh: number): void {
  if ((bl | bh) === 0) {
    x[d] = op < 2 ? -1 : al;
    x[d + 1] = op < 2 ? -1 : ah;
    return;
  }
  const unsigned = (op & 1) !== 0;
  // Both small: doubles are exact.
  if (unsigned ? (ah | bh) === 0 : ah === al >> 31 && bh === bl >> 31) {
    const a = unsigned ? al >>> 0 : al;
    const b = unsigned ? bl >>> 0 : bl;
    const q = Math.trunc(a / b);
    const v = op < 2 ? q : a - q * b;
    x[d] = v;
    x[d + 1] = v < 0 ? -1 : 0;
    if (v >= 2147483648 && !unsigned) x[d + 1] = 0;
    return;
  }
  if (unsigned) {
    const a = ubig(al, ah);
    const b = ubig(bl, bh);
    setBig(x, d, op === 1 ? a / b : a % b);
    return;
  }
  if (bl === -1 && bh === -1 && al === 0 && ah === -2147483648) {
    x[d] = 0;
    x[d + 1] = op === 0 ? ah : 0;
    return;
  }
  const a = big(al, ah);
  const b = big(bl, bh);
  setBig(x, d, op === 0 ? a / b : a % b);
}

/** The 32-bit divisions. */
function divide32(op: number, a: number, b: number): number {
  switch (op) {
    case 0:
      return b === 0 ? -1 : a === -2147483648 && b === -1 ? a : (a / b) | 0;
    case 1:
      return b === 0 ? -1 : ((a >>> 0) / (b >>> 0)) | 0;
    case 2:
      return b === 0 ? a : a === -2147483648 && b === -1 ? 0 : a % b | 0;
    default:
      return b === 0 ? a : (a >>> 0) % (b >>> 0) | 0;
  }
}

function popcnt(a: number): number {
  a = a - ((a >>> 1) & 0x55555555);
  a = (a & 0x33333333) + ((a >>> 2) & 0x33333333);
  return Math.imul((a + (a >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
}
const ctz32 = (a: number): number => (a === 0 ? 32 : 31 - Math.clz32(a & -a));
/** Each byte 0xff if it isn't 0. */
const orcb = (a: number): number => (a & 0xff ? 0xff : 0) | (a & 0xff00 ? 0xff00 : 0) | (a & 0xff0000 ? 0xff0000 : 0) | (a & 0xff000000 ? 0xff000000 : 0);
const bswap = (a: number): number => (a << 24) | ((a & 0xff00) << 8) | ((a >>> 8) & 0xff00) | (a >>> 24);

/** OP-IMM's funct3 1 and 5 but plain shifts: x[d] = op(a). False if there's no such instruction. */
function immediateBits(x: Int32Array, d: number, f3: number, imm: number, al: number, ah: number): boolean {
  const n = imm & 63;
  const top = (imm >>> 6) & 63;
  if (f3 === 1) {
    switch (top) {
      case 0x0a: // bseti
        x[d] = n < 32 ? al | (1 << n) : al;
        x[d + 1] = n < 32 ? ah : ah | (1 << (n - 32));
        return true;
      case 0x12: // bclri
        x[d] = n < 32 ? al & ~(1 << n) : al;
        x[d + 1] = n < 32 ? ah : ah & ~(1 << (n - 32));
        return true;
      case 0x1a: // binvi
        x[d] = n < 32 ? al ^ (1 << n) : al;
        x[d + 1] = n < 32 ? ah : ah ^ (1 << (n - 32));
        return true;
      case 0x18:
        switch (n) {
          case 0:
            x[d] = ah !== 0 ? Math.clz32(ah) : 32 + Math.clz32(al);
            x[d + 1] = 0;
            return true;
          case 1:
            x[d] = al !== 0 ? ctz32(al) : 32 + ctz32(ah);
            x[d + 1] = 0;
            return true;
          case 2:
            x[d] = popcnt(al) + popcnt(ah);
            x[d + 1] = 0;
            return true;
          case 4:
            x[d] = (al << 24) >> 24;
            x[d + 1] = (al << 24) >> 31;
            return true;
          case 5:
            x[d] = (al << 16) >> 16;
            x[d + 1] = (al << 16) >> 31;
            return true;
        }
        return false;
    }
    return false;
  }
  switch (top) {
    case 0x18: // rori
      rotateRight(x, d, al, ah, n);
      return true;
    case 0x12: // bexti
      x[d] = n < 32 ? (al >>> n) & 1 : (ah >>> (n - 32)) & 1;
      x[d + 1] = 0;
      return true;
    case 0x0a:
      if (n !== 7) return false; // orc.b
      x[d] = orcb(al);
      x[d + 1] = orcb(ah);
      return true;
    case 0x1a:
      if (n !== 0x38) return false; // rev8
      x[d] = bswap(ah);
      x[d + 1] = bswap(al);
      return true;
  }
  return false;
}

function rotateRight(x: Int32Array, d: number, al: number, ah: number, n: number): void {
  if (n & 32) {
    const t = al;
    al = ah;
    ah = t;
  }
  n &= 31;
  x[d] = n === 0 ? al : (al >>> n) | (ah << (32 - n));
  x[d + 1] = n === 0 ? ah : (ah >>> n) | (al << (32 - n));
}

/** OP's B extension instructions and Zicond: x[d] = a op b. False if there's no such instruction. */
function registerBits(x: Int32Array, d: number, f7: number, f3: number, al: number, ah: number, bl: number, bh: number): boolean {
  const n = bl & 63;
  switch ((f7 << 3) | f3) {
    case (0x20 << 3) | 4: // xnor
      x[d] = ~(al ^ bl);
      x[d + 1] = ~(ah ^ bh);
      return true;
    case (0x20 << 3) | 6: // orn
      x[d] = al | ~bl;
      x[d + 1] = ah | ~bh;
      return true;
    case (0x20 << 3) | 7: // andn
      x[d] = al & ~bl;
      x[d + 1] = ah & ~bh;
      return true;
    case (0x05 << 3) | 4: // min, minu, max, maxu
    case (0x05 << 3) | 5:
    case (0x05 << 3) | 6:
    case (0x05 << 3) | 7: {
      const less = ah === bh ? al >>> 0 < bl >>> 0 : f3 & 1 ? ah >>> 0 < bh >>> 0 : ah < bh;
      const takeA = f3 < 6 ? less : !less;
      x[d] = takeA ? al : bl;
      x[d + 1] = takeA ? ah : bh;
      return true;
    }
    case (0x10 << 3) | 2: // sh1add, sh2add, sh3add
    case (0x10 << 3) | 4:
    case (0x10 << 3) | 6: {
      const s = f3 >> 1;
      const lo = ((al << s) + bl) | 0;
      x[d + 1] = ((ah << s) | (al >>> (32 - s))) + bh + (lo >>> 0 < bl >>> 0 ? 1 : 0);
      x[d] = lo;
      return true;
    }
    case (0x14 << 3) | 1: // bset
      x[d] = n < 32 ? al | (1 << n) : al;
      x[d + 1] = n < 32 ? ah : ah | (1 << (n - 32));
      return true;
    case (0x24 << 3) | 1: // bclr
      x[d] = n < 32 ? al & ~(1 << n) : al;
      x[d + 1] = n < 32 ? ah : ah & ~(1 << (n - 32));
      return true;
    case (0x34 << 3) | 1: // binv
      x[d] = n < 32 ? al ^ (1 << n) : al;
      x[d + 1] = n < 32 ? ah : ah ^ (1 << (n - 32));
      return true;
    case (0x24 << 3) | 5: // bext
      x[d] = n < 32 ? (al >>> n) & 1 : (ah >>> (n - 32)) & 1;
      x[d + 1] = 0;
      return true;
    case (0x30 << 3) | 1: // rol
      rotateRight(x, d, al, ah, -n & 63);
      return true;
    case (0x30 << 3) | 5: // ror
      rotateRight(x, d, al, ah, n);
      return true;
    case (0x07 << 3) | 5: // czero.eqz
      x[d] = (bl | bh) === 0 ? 0 : al;
      x[d + 1] = (bl | bh) === 0 ? 0 : ah;
      return true;
    case (0x07 << 3) | 7: // czero.nez
      x[d] = (bl | bh) !== 0 ? 0 : al;
      x[d + 1] = (bl | bh) !== 0 ? 0 : ah;
      return true;
  }
  return false;
}

// ------------------------------------------------------------ the rest

/** A CSR's value; cpu.lo and cpu.hi. False if there's no such CSR. */
function readCsr(cpu: Cpu, csr: number): boolean {
  const c = cpu.ctx;
  cpu.hi = 0;
  switch (csr) {
    case 0x001:
      cpu.lo = c[CTX_FFLAGS >> 2];
      return true;
    case 0x002:
      cpu.lo = c[CTX_FRM >> 2];
      return true;
    case 0x003:
      cpu.lo = c[CTX_FFLAGS >> 2] | (c[CTX_FRM >> 2] << 5);
      return true;
    case 0x008:
      cpu.lo = c[CTX_VSTART >> 2];
      return true;
    case 0x009:
      cpu.lo = c[CTX_VXSAT >> 2];
      return true;
    case 0x00a:
      cpu.lo = c[CTX_VXRM >> 2];
      return true;
    case 0x00f:
      cpu.lo = c[CTX_VXSAT >> 2] | (c[CTX_VXRM >> 2] << 1);
      return true;
    case 0xc20:
      cpu.lo = c[CTX_VL >> 2];
      return true;
    case 0xc21: {
      const t = c[CTX_VTYPE >> 2];
      cpu.lo = t & 0x7fffffff;
      cpu.hi = t & 0x80000000;
      return true;
    }
    case 0xc22:
      cpu.lo = VLENB;
      return true;
  }
  // cycle, time, instret and the other counters.
  if (csr >= 0xc00 && csr < 0xc20) {
    const t = clock();
    cpu.lo = t % 4294967296 | 0;
    cpu.hi = Math.floor(t / 4294967296) | 0;
    return true;
  }
  return false;
}
function writeCsr(cpu: Cpu, csr: number, v: number): boolean {
  const c = cpu.ctx;
  switch (csr) {
    case 0x001:
      c[CTX_FFLAGS >> 2] = v & 31;
      return true;
    case 0x002:
      c[CTX_FRM >> 2] = v & 7;
      return true;
    case 0x003:
      c[CTX_FFLAGS >> 2] = v & 31;
      c[CTX_FRM >> 2] = (v >> 5) & 7;
      return true;
    case 0x008:
      c[CTX_VSTART >> 2] = v & 127;
      return true;
    case 0x009:
      c[CTX_VXSAT >> 2] = v & 1;
      return true;
    case 0x00a:
      c[CTX_VXRM >> 2] = v & 3;
      return true;
    case 0x00f:
      c[CTX_VXSAT >> 2] = v & 1;
      c[CTX_VXRM >> 2] = (v >> 1) & 3;
      return true;
  }
  return false;
}

/** SYSTEM with a funct3: CSRs and may-be-operations. */
function system(cpu: Cpu, ins: number): boolean {
  const x = cpu.x;
  const f3 = (ins >>> 12) & 7;
  const d = (ins >>> 6) & 62;
  const rs1 = (ins >>> 15) & 31;
  if (f3 === 4) {
    // mop.r.n: 1-00--0111--, mop.rr.n: 1-00--1.
    const f7 = ins >>> 25;
    const isR = (f7 & 0x59) === 0x40 && ((ins >>> 22) & 7) === 7;
    const isRR = (f7 & 0x59) === 0x41;
    if (!isR && !isRR) return false;
    x[d] = x[d + 1] = 0;
    return true;
  }
  const csr = ins >>> 20;
  if (!readCsr(cpu, csr)) return false;
  const oldLo = cpu.lo;
  const oldHi = cpu.hi;
  const value = f3 & 4 ? rs1 : x[2 * rs1];
  if ((f3 & 3) === 1) {
    if (!writeCsr(cpu, csr, value)) return false;
  } else if (rs1 !== 0 && !writeCsr(cpu, csr, (f3 & 3) === 2 ? oldLo | value : oldLo & ~value)) return false;
  x[d] = oldLo;
  x[d + 1] = oldHi;
  return true;
}

/** AMO: Exit.Fuel if it was done. */
function atomic(cpu: Cpu, ins: number): Exit {
  const x = cpu.x;
  const f3 = (ins >>> 12) & 7;
  const d = (ins >>> 6) & 62;
  const a = (ins >>> 14) & 62;
  const b = (ins >>> 19) & 62;
  const f5 = ins >>> 27;
  if (f3 !== 2 && f3 !== 3) return Exit.Illegal;
  const width = 1 << f3;
  const lo = x[a];
  const hi = x[a + 1];
  if ((lo & (width - 1)) !== 0) {
    cpu.fail(lo >>> 0, hi, Access.Write, Fault.Bus);
    return Exit.Misaligned;
  }
  const c = cpu.ctx;
  if (f5 === 2) {
    if (b !== 0) return Exit.Illegal;
    if (!slowLoad(cpu, lo, hi, width)) return Exit.Fault;
    c[CTX_RESERVED >> 2] = lo;
    c[CTX_RESERVED_VALID >> 2] = 1;
    x[d] = cpu.lo;
    x[d + 1] = width === 4 ? cpu.lo >> 31 : cpu.hi;
    return Exit.Fuel;
  }
  const vl = x[b];
  const vh = x[b + 1];
  if (f5 === 3) {
    const ok = c[CTX_RESERVED_VALID >> 2] === 1 && c[CTX_RESERVED >> 2] === lo;
    c[CTX_RESERVED_VALID >> 2] = 0;
    if (ok && !slowStore(cpu, lo, hi, width, vl, vh)) return Exit.Fault;
    x[d] = ok ? 0 : 1;
    x[d + 1] = 0;
    return Exit.Fuel;
  }
  // It must be writable before it's read: an AMO's fault is a store's.
  if (hi !== 0) {
    cpu.fail(lo >>> 0, hi, Access.Write, Fault.Unmapped);
    return Exit.Fault;
  }
  if (translate(cpu, lo >>> 0, Access.Write) === 0) return Exit.Fault;
  if (!slowLoad(cpu, lo, hi, width)) return Exit.Fault;
  const ol = cpu.lo;
  const oh = width === 4 ? cpu.lo >> 31 : cpu.hi;
  // (A word's operand is its low half, sign-extended to compare.)
  const wl = vl;
  const wh = width === 4 ? vl >> 31 : vh;
  let nl = wl;
  let nh = wh;
  switch (f5) {
    case 0x01:
      break; // amoswap
    case 0x00:
      nl = (ol + wl) | 0;
      nh = (oh + wh + (nl >>> 0 < ol >>> 0 ? 1 : 0)) | 0;
      break;
    case 0x04:
      nl = ol ^ wl;
      nh = oh ^ wh;
      break;
    case 0x0c:
      nl = ol & wl;
      nh = oh & wh;
      break;
    case 0x08:
      nl = ol | wl;
      nh = oh | wh;
      break;
    case 0x10:
    case 0x14:
    case 0x18:
    case 0x1c: {
      const unsigned = f5 >= 0x18;
      const less = oh === wh ? ol >>> 0 < wl >>> 0 : unsigned ? oh >>> 0 < wh >>> 0 : oh < wh;
      if ((f5 & 4) !== 0 ? !less : less) {
        nl = ol;
        nh = oh;
      }
      break;
    }
    default:
      return Exit.Illegal;
  }
  if (!slowStore(cpu, lo, hi, width, nl, nh)) return Exit.Fault;
  x[d] = ol;
  x[d + 1] = oh;
  return Exit.Fuel;
}

/** MISC-MEM's cbo.zero, inval, clean, flush. */
function cacheBlock(cpu: Cpu, ins: number): Exit {
  const a = (ins >>> 14) & 62;
  const op = ins >>> 20;
  if (((ins >>> 7) & 31) !== 0 || (op > 2 && op !== 4)) return Exit.Illegal;
  const lo = cpu.x[a] & ~63;
  if (cpu.x[a + 1] !== 0) {
    cpu.fail(lo >>> 0, cpu.x[a + 1], Access.Write, Fault.Unmapped);
    return Exit.Fault;
  }
  if (op !== 4) {
    // Needs the block to be there, and does nothing.
    if (translate(cpu, lo >>> 0, Access.Read) === 0) return Exit.Fault;
    return Exit.Fuel;
  }
  for (let i = 0; i < 64; i += 8) if (!slowStore(cpu, lo + i, 0, 8, 0, 0)) return Exit.Fault;
  return Exit.Fuel;
}

/**
 * Runs up to `count` instructions from cpu.pc on. Whatever stops it first
 * (Exit.Fuel: the count), cpu.pc is the next instruction, or the one that
 * couldn't be run.
 */
export function interpret(cpu: Cpu, count: number): Exit {
  cpu.sync();
  const pool = cpu.pool;
  const bytes = pool.u8;
  const X = new Int32Array(cpu.x.buffer, cpu.x.byteOffset, 64);
  const M8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length);
  const M16 = new Uint16Array(bytes.buffer, bytes.byteOffset, bytes.length >> 1);
  const M32 = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.length >> 2);
  const TR = new Int32Array(cpu.tlbRead.buffer);
  const TW = new Int32Array(cpu.tlbWrite.buffer);
  const C16 = new Int32Array(EXPANDED.buffer);
  let pc = cpu.ctx[CTX_PC >> 2] | 0;
  let codeVpn = -1;
  let code = 0;
  let exit = Exit.Fuel;

  for (let n = count | 0; n > 0; n = (n - 1) | 0) {
    X[0] = 0;
    X[1] = 0;
    if (pc >>> 12 !== codeVpn) {
      const frame = cpu.space.touch(pc >>> 0, Access.Exec) | 0;
      if (frame < 0) {
        cpu.fail(pc >>> 0, 0, Access.Exec, -frame);
        exit = Exit.Fault;
        break;
      }
      code = frame << 11;
      codeVpn = pc >>> 12;
    }
    let ins = M16[code + ((pc >>> 1) & 2047)] | 0;
    let next = (pc + 2) | 0;
    if ((ins & 3) === 3) {
      next = (pc + 4) | 0;
      if ((pc & 4095) === 4094) {
        const frame = cpu.space.touch((pc + 2) >>> 0, Access.Exec) | 0;
        if (frame < 0) {
          cpu.fail((pc + 2) >>> 0, 0, Access.Exec, -frame);
          exit = Exit.Fault;
          break;
        }
        ins = ins | (M16[frame << 11] << 16);
      } else ins = ins | (M16[code + ((pc >>> 1) & 2047) + 1] << 16);
    } else ins = C16[ins] | 0;

    // Register operands, as indices of their low halves.
    const d = (ins >>> 6) & 62;
    const a = (ins >>> 14) & 62;
    const b = (ins >>> 19) & 62;
    const f3 = (ins >>> 12) & 7;
    const al = X[a] | 0;
    const ah = X[a + 1] | 0;

    switch ((ins >>> 2) & 31) {
      case 0: {
        // LOAD
        const imm = ins >> 20;
        const lo = (al + imm) | 0;
        const hi = (ah + (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0)) | 0;
        if (f3 === 7) {
          exit = Exit.Illegal;
          break;
        }
        const width = 1 << (f3 & 3);
        const t = ((lo >>> 12) & 255) << 1;
        let rl = 0;
        let rh = 0;
        if (hi === 0 && (TR[t] | 0) === lo >>> 12 && (lo & (width - 1)) === 0) {
          const at = ((TR[t + 1] | 0) << 12) + (lo & 4095);
          if (width === 8) {
            rl = M32[at >> 2] | 0;
            rh = M32[(at >> 2) + 1] | 0;
          } else if (width === 4) rl = M32[at >> 2] | 0;
          else if (width === 2) rl = M16[at >> 1] | 0;
          else rl = M8[at] | 0;
        } else {
          if (!slowLoad(cpu, lo, hi, width)) {
            exit = Exit.Fault;
            break;
          }
          rl = cpu.lo | 0;
          rh = cpu.hi | 0;
        }
        if (f3 === 2) rh = rl >> 31;
        else if (f3 === 0) {
          rl = (rl << 24) >> 24;
          rh = rl >> 31;
        } else if (f3 === 1) {
          rl = (rl << 16) >> 16;
          rh = rl >> 31;
        }
        X[d] = rl;
        X[d + 1] = rh;
        pc = next;
        continue;
      }
      case 8: {
        // STORE
        const imm = ((ins >> 25) << 5) | ((ins >>> 7) & 31);
        const lo = (al + imm) | 0;
        const hi = (ah + (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0)) | 0;
        if (f3 > 3) {
          exit = Exit.Illegal;
          break;
        }
        const width = 1 << f3;
        const t = ((lo >>> 12) & 255) << 1;
        const vl = X[b] | 0;
        if (hi === 0 && (TW[t] | 0) === lo >>> 12 && (lo & (width - 1)) === 0) {
          const at = ((TW[t + 1] | 0) << 12) + (lo & 4095);
          if (width === 8) {
            M32[at >> 2] = vl;
            M32[(at >> 2) + 1] = X[b + 1] | 0;
          } else if (width === 4) M32[at >> 2] = vl;
          else if (width === 2) M16[at >> 1] = vl;
          else M8[at] = vl;
        } else {
          if (!slowStore(cpu, lo, hi, width, vl, X[b + 1] | 0)) {
            exit = Exit.Fault;
            break;
          }
          codeVpn = -1;
        }
        pc = next;
        continue;
      }
      case 4: {
        // OP-IMM
        const imm = ins >> 20;
        switch (f3) {
          case 0: {
            const lo = (al + imm) | 0;
            X[d] = lo;
            X[d + 1] = ah + (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0);
            break;
          }
          case 2: {
            const s = imm >> 31;
            X[d] = ah < s || (ah === s && al >>> 0 < imm >>> 0) ? 1 : 0;
            X[d + 1] = 0;
            break;
          }
          case 3: {
            const s = imm >> 31;
            X[d] = ah >>> 0 < s >>> 0 || (ah === s && al >>> 0 < imm >>> 0) ? 1 : 0;
            X[d + 1] = 0;
            break;
          }
          case 4:
            X[d] = al ^ imm;
            X[d + 1] = ah ^ (imm >> 31);
            break;
          case 6:
            X[d] = al | imm;
            X[d + 1] = ah | (imm >> 31);
            break;
          case 7:
            X[d] = al & imm;
            X[d + 1] = ah & (imm >> 31);
            break;
          case 1: {
            const k = imm & 63;
            if (ins >>> 26 !== 0) {
              if (!immediateBits(X, d, 1, imm, al, ah)) exit = Exit.Illegal;
            } else if (k === 0) {
              X[d] = al;
              X[d + 1] = ah;
            } else if (k < 32) {
              X[d] = al << k;
              X[d + 1] = (ah << k) | (al >>> (32 - k));
            } else {
              X[d] = 0;
              X[d + 1] = al << (k - 32);
            }
            break;
          }
          default: {
            const k = imm & 63;
            const top = ins >>> 26;
            if (top === 0) {
              if (k === 0) {
                X[d] = al;
                X[d + 1] = ah;
              } else if (k < 32) {
                X[d] = (al >>> k) | (ah << (32 - k));
                X[d + 1] = ah >>> k;
              } else {
                X[d] = ah >>> (k - 32);
                X[d + 1] = 0;
              }
            } else if (top === 0x10) {
              if (k === 0) {
                X[d] = al;
                X[d + 1] = ah;
              } else if (k < 32) {
                X[d] = (al >>> k) | (ah << (32 - k));
                X[d + 1] = ah >> k;
              } else {
                X[d] = ah >> (k - 32);
                X[d + 1] = ah >> 31;
              }
            } else if (!immediateBits(X, d, 5, imm, al, ah)) exit = Exit.Illegal;
            break;
          }
        }
        if (exit !== Exit.Fuel) break;
        pc = next;
        continue;
      }
      case 12: {
        // OP
        const bl = X[b] | 0;
        const bh = X[b + 1] | 0;
        const f7 = ins >>> 25;
        if (f7 === 0) {
          const k = bl & 63;
          switch (f3) {
            case 0: {
              const lo = (al + bl) | 0;
              X[d] = lo;
              X[d + 1] = ah + bh + (lo >>> 0 < bl >>> 0 ? 1 : 0);
              break;
            }
            case 1:
              if (k === 0) {
                X[d] = al;
                X[d + 1] = ah;
              } else if (k < 32) {
                X[d] = al << k;
                X[d + 1] = (ah << k) | (al >>> (32 - k));
              } else {
                X[d] = 0;
                X[d + 1] = al << (k - 32);
              }
              break;
            case 2:
              X[d] = ah < bh || (ah === bh && al >>> 0 < bl >>> 0) ? 1 : 0;
              X[d + 1] = 0;
              break;
            case 3:
              X[d] = ah >>> 0 < bh >>> 0 || (ah === bh && al >>> 0 < bl >>> 0) ? 1 : 0;
              X[d + 1] = 0;
              break;
            case 4:
              X[d] = al ^ bl;
              X[d + 1] = ah ^ bh;
              break;
            case 5:
              if (k === 0) {
                X[d] = al;
                X[d + 1] = ah;
              } else if (k < 32) {
                X[d] = (al >>> k) | (ah << (32 - k));
                X[d + 1] = ah >>> k;
              } else {
                X[d] = ah >>> (k - 32);
                X[d + 1] = 0;
              }
              break;
            case 6:
              X[d] = al | bl;
              X[d + 1] = ah | bh;
              break;
            default:
              X[d] = al & bl;
              X[d + 1] = ah & bh;
              break;
          }
        } else if (f7 === 1) {
          if (f3 === 0) {
            X[d] = Math.imul(al, bl);
            X[d + 1] = mulhu32(al, bl) + Math.imul(ah, bl) + Math.imul(al, bh);
          } else if (f3 < 4) mulh(X, d, al, ah, bl, bh, f3 !== 3, f3 === 1);
          else divide(X, d, f3 - 4, al, ah, bl, bh);
        } else if (f7 === 0x20 && f3 === 0) {
          X[d] = al - bl;
          X[d + 1] = ah - bh - (al >>> 0 < bl >>> 0 ? 1 : 0);
        } else if (f7 === 0x20 && f3 === 5) {
          const k = bl & 63;
          if (k === 0) {
            X[d] = al;
            X[d + 1] = ah;
          } else if (k < 32) {
            X[d] = (al >>> k) | (ah << (32 - k));
            X[d + 1] = ah >> k;
          } else {
            X[d] = ah >> (k - 32);
            X[d + 1] = ah >> 31;
          }
        } else if (!registerBits(X, d, f7, f3, al, ah, bl, bh)) {
          exit = Exit.Illegal;
          break;
        }
        pc = next;
        continue;
      }
      case 24: {
        // BRANCH
        const bl = X[b] | 0;
        const bh = X[b + 1] | 0;
        let take = false;
        switch (f3) {
          case 0:
            take = al === bl && ah === bh;
            break;
          case 1:
            take = al !== bl || ah !== bh;
            break;
          case 4:
            take = ah < bh || (ah === bh && al >>> 0 < bl >>> 0);
            break;
          case 5:
            take = ah > bh || (ah === bh && al >>> 0 >= bl >>> 0);
            break;
          case 6:
            take = ah >>> 0 < bh >>> 0 || (ah === bh && al >>> 0 < bl >>> 0);
            break;
          case 7:
            take = ah >>> 0 > bh >>> 0 || (ah === bh && al >>> 0 >= bl >>> 0);
            break;
          default:
            exit = Exit.Illegal;
            break;
        }
        if (exit !== Exit.Fuel) break;
        if (take) pc = (pc + (((ins >> 31) << 12) | ((ins << 4) & 0x800) | ((ins >> 20) & 0x7e0) | ((ins >> 7) & 0x1e))) | 0;
        else pc = next;
        continue;
      }
      case 27: {
        // JAL
        X[d] = next;
        X[d + 1] = 0;
        pc = (pc + (((ins >> 31) << 20) | (ins & 0xff000) | ((ins >> 9) & 0x800) | ((ins >> 20) & 0x7fe))) | 0;
        continue;
      }
      case 25: {
        // JALR
        const imm = ins >> 20;
        const lo = (al + imm) | 0;
        const hi = (ah + (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0)) | 0;
        if (f3 !== 0) {
          exit = Exit.Illegal;
          break;
        }
        X[d] = next;
        X[d + 1] = 0;
        pc = lo & -2;
        if (hi !== 0) {
          // Outside the address space: the fault is the fetch's.
          cpu.fail(pc >>> 0, hi, Access.Exec, Fault.Unmapped);
          exit = Exit.Fault;
          break;
        }
        continue;
      }
      case 13: {
        // LUI
        const imm = ins & -4096;
        X[d] = imm;
        X[d + 1] = imm >> 31;
        pc = next;
        continue;
      }
      case 5: {
        // AUIPC: pc is below 4 GiB, so a 33-bit sum.
        const imm = ins & -4096;
        const lo = (pc + imm) | 0;
        X[d] = lo;
        X[d + 1] = (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0);
        pc = next;
        continue;
      }
      case 6: {
        // OP-IMM-32
        const imm = ins >> 20;
        const f7 = ins >>> 25;
        const k = imm & 31;
        let r = 0;
        if (f3 === 0) r = al + imm;
        else if (f3 === 1 && f7 === 0) r = al << k;
        else if (f3 === 5 && f7 === 0) r = al >>> k;
        else if (f3 === 5 && f7 === 0x20) r = al >> k;
        else if (f3 === 5 && f7 === 0x30) r = k === 0 ? al : (al >>> k) | (al << (32 - k));
        else if (f3 === 1 && ins >>> 26 === 2) {
          // slli.uw
          const n = imm & 63;
          X[d] = n < 32 ? al << n : 0;
          X[d + 1] = n === 0 ? 0 : n < 32 ? al >>> (32 - n) : al << (n - 32);
          pc = next;
          continue;
        } else if (f3 === 1 && f7 === 0x30 && k === 0) r = Math.clz32(al);
        else if (f3 === 1 && f7 === 0x30 && k === 1) r = ctz32(al);
        else if (f3 === 1 && f7 === 0x30 && k === 2) r = popcnt(al);
        else {
          exit = Exit.Illegal;
          break;
        }
        r = r | 0;
        X[d] = r;
        X[d + 1] = r >> 31;
        pc = next;
        continue;
      }
      case 14: {
        // OP-32
        const bl = X[b] | 0;
        const f7 = ins >>> 25;
        const k = bl & 31;
        let r = 0;
        if (f7 === 0 && f3 === 0) r = al + bl;
        else if (f7 === 0x20 && f3 === 0) r = al - bl;
        else if (f7 === 0 && f3 === 1) r = al << k;
        else if (f7 === 0 && f3 === 5) r = al >>> k;
        else if (f7 === 0x20 && f3 === 5) r = al >> k;
        else if (f7 === 1 && f3 === 0) r = Math.imul(al, bl);
        else if (f7 === 1 && f3 >= 4) r = divide32(f3 - 4, al, bl) | 0;
        else if (f7 === 0x30 && f3 === 1) r = k === 0 ? al : (al << k) | (al >>> (32 - k));
        else if (f7 === 0x30 && f3 === 5) r = k === 0 ? al : (al >>> k) | (al << (32 - k));
        else if (f7 === 4 && f3 === 4 && b === 0) {
          X[d] = al & 0xffff; // zext.h
          X[d + 1] = 0;
          pc = next;
          continue;
        } else if ((f7 === 4 && f3 === 0) || (f7 === 0x10 && (f3 === 2 || f3 === 4 || f3 === 6))) {
          // add.uw, sh1add.uw, sh2add.uw, sh3add.uw
          const s = f3 >> 1;
          const lo = ((al << s) + bl) | 0;
          X[d + 1] = (s === 0 ? 0 : al >>> (32 - s)) + (X[b + 1] | 0) + (lo >>> 0 < bl >>> 0 ? 1 : 0);
          X[d] = lo;
          pc = next;
          continue;
        } else {
          exit = Exit.Illegal;
          break;
        }
        r = r | 0;
        X[d] = r;
        X[d + 1] = r >> 31;
        pc = next;
        continue;
      }
      case 11:
        exit = atomic(cpu, ins);
        if (exit !== Exit.Fuel) break;
        codeVpn = -1;
        pc = next;
        continue;
      case 3:
        // MISC-MEM: fences do nothing; fence.i lets what was written be run.
        if (f3 === 2) {
          exit = cacheBlock(cpu, ins);
          if (exit !== Exit.Fuel) break;
        } else if (f3 === 1) cpu.space.codeVersion++;
        else if (f3 !== 0) {
          exit = Exit.Illegal;
          break;
        }
        codeVpn = -1;
        pc = next;
        continue;
      case 28:
        // SYSTEM
        if (f3 === 0) {
          if (ins === 0x73) exit = Exit.Ecall;
          else if (ins === 0x100073) exit = Exit.Ebreak;
          else if (ins === 0x00d00073 || ins === 0x01d00073) {
            // wrs.nto, wrs.sto: waiting may always end at once.
            pc = next;
            continue;
          } else exit = Exit.Illegal;
          break;
        }
        if (!system(cpu, ins)) {
          exit = Exit.Illegal;
          break;
        }
        pc = next;
        continue;
      case 1:
      case 9:
        exit = f3 === 1 || f3 === 2 || f3 === 3 ? fpLoadStore(cpu, ins) : vectorLoadStore(cpu, ins);
        if (exit !== Exit.Fuel) break;
        pc = next;
        continue;
      case 16:
      case 17:
      case 18:
      case 19:
        exit = fusedOp(cpu, ins);
        if (exit !== Exit.Fuel) break;
        pc = next;
        continue;
      case 20:
        exit = fpOp(cpu, ins);
        if (exit !== Exit.Fuel) break;
        pc = next;
        continue;
      case 21:
        exit = vectorOp(cpu, ins);
        if (exit !== Exit.Fuel) break;
        pc = next;
        continue;
      default:
        exit = Exit.Illegal;
        break;
    }
    // Only what stops comes here.
    break;
  }
  X[0] = 0;
  X[1] = 0;
  cpu.ctx[CTX_PC >> 2] = pc;
  cpu.ctx[(CTX_PC >> 2) + 1] = 0;
  return exit;
}
