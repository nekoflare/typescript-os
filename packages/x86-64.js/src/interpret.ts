// What each instruction does, one at a time: code that has run only a few
// times runs so, and compiled code's rare instructions do. An instruction
// that fails (a fault, an exception) has changed nothing.
import { holds, pack, parity } from "./flags.js";
import {
  AF,
  Alu,
  CF,
  Cc,
  DF,
  HIGH,
  IMM,
  MEM,
  OF,
  Op,
  PF,
  RIP,
  SF,
  STATUS,
  Shift,
  ZF,
  went,
} from "./insn.js";
import type { Insn } from "./insn.js";
import { Access, FAULT, PAGE } from "./memory.js";
import type { Memory } from "./memory.js";
import {
  CODE,
  DIRECTION,
  ERROR,
  ERA,
  EXIT,
  Exit,
  FLAG_A,
  FLAG_B,
  FLAG_KIND,
  FLAG_R,
  FS_BASE,
  FUEL,
  GS_BASE,
  IDLE_FLAGS,
  KIND_SIZE,
  Kind,
  MXCSR,
  PC,
  RAX,
  RBP,
  RBX,
  RCX,
  RDI,
  RDX,
  RSI,
  RSP,
  TEMP,
  TEMP2,
  UPPERS,
  UPPER_HALF,
  XMM,
} from "./state.js";
import {
  rounded,
  toDouble,
  toSingle,
  upperImmediate,
  upperProduct,
} from "./sse.js";
import type { createSse } from "./sse.js";
import { Sse, Whole } from "./sseops.js";
import type { X87 } from "./x87.js";

/** What there is of XCR0's: the x87's state, SSE's, AVX's; and how much memory XSAVE takes for it. */
const FEATURES = 7;
export const XSAVE_SIZE = 832;

/** 0-3 for sizes 1-8. */
const sizeOf = (size: number): number =>
  size === 8 ? 3 : size === 4 ? 2 : size - 1;

/** What programs are told of the CPU. */
export type Identity = {
  /** CPUID's twelve letters, and its name. */
  vendor: string;
  name: string;
  /** The time stamp counter. */
  cycles(): number;
};

/** A page of code: what its instructions are, by where they begin, as far as they've been run. */
export type CodePage = {
  readonly insns: (Insn | undefined)[];
  /** The one there, which isn't known yet. */
  fetch(lo: number, hi: number): Insn;
  /** Until it's written. */
  live: boolean;
};

export type Interpreter = ReturnType<typeof createInterpreter>;

export function createInterpreter(
  S: Int32Array,
  M: Memory,
  sse: ReturnType<typeof createSse>,
  x87: X87,
  identity: Identity,
  /** How often it comes to an address before that's to be compiled. */
  threshold: number,
) {
  const { read8, read16, read32, read64, read128, upper } = M;
  const { write8, write16, write32, write64, write128, writable, U8 } = M;
  const { F, D } = sse;

  /** The upper half of whatever was worked out last. */
  let H = 0;
  /** An address's. */
  let EH = 0;
  /** Where the next instruction is: control flow changes it. */
  let next = 0;
  let nextHi = 0;
  /** An exception was after the instruction it's of, as a trap is. */
  let past = false;

  // ---------------------------------------------------- operands

  function address(i: Insn): number {
    let lo = i.disp;
    let hi = lo >> 31;
    if (i.base >= 0) {
      const bl = i.base === RIP ? next : S[2 * i.base];
      const bh = i.base === RIP ? nextHi : S[2 * i.base + 1];
      const r = (lo + bl) | 0;
      hi = (hi + bh + (r >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
      lo = r;
    }
    if (i.index >= 0) {
      let il = S[2 * i.index];
      let ih = S[2 * i.index + 1];
      const n = i.scale;
      if (n > 0) {
        ih = (ih << n) | (il >>> (32 - n));
        il <<= n;
      }
      const r = (lo + il) | 0;
      hi = (hi + ih + (r >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
      lo = r;
    }
    if (i.a32) hi = 0;
    if (i.seg !== 0) {
      const at = i.seg === 1 ? FS_BASE : GS_BASE;
      const r = (lo + S[at]) | 0;
      hi = (hi + S[at + 1] + (r >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
      lo = r;
    }
    EH = hi;
    return lo;
  }
  /** Memory of `size` bytes: the lower half, H the upper; what's narrower than 4 bytes without its sign. */
  function loadAt(lo: number, hi: number, size: number): number {
    switch (size) {
      case 8: {
        const v = read64(lo, hi);
        H = upper[0];
        return v;
      }
      case 4:
        return read32(lo, hi);
      case 2:
        return read16(lo, hi);
    }
    return read8(lo, hi);
  }
  function storeAt(
    lo: number,
    hi: number,
    size: number,
    v: number,
    vh: number,
  ): void {
    if (size === 8) write64(lo, hi, v, vh);
    else if (size === 4) write32(lo, hi, v);
    else if (size === 2) write16(lo, hi, v);
    else write8(lo, hi, v);
  }
  function getReg(r: number, size: number): number {
    if (size === 8) {
      H = S[2 * r + 1];
      return S[2 * r];
    }
    if (size === 4) return S[2 * r];
    if (size === 2) return S[2 * r] & 0xffff;
    return r < HIGH ? S[2 * r] & 255 : (S[2 * (r - HIGH)] >> 8) & 255;
  }
  function setReg(r: number, size: number, v: number, vh: number): void {
    if (size === 8) {
      S[2 * r] = v;
      S[2 * r + 1] = vh;
    } else if (size === 4) {
      S[2 * r] = v;
      S[2 * r + 1] = 0;
    } else if (size === 2) S[2 * r] = (S[2 * r] & ~0xffff) | (v & 0xffff);
    else if (r < HIGH) S[2 * r] = (S[2 * r] & ~255) | (v & 255);
    else S[2 * (r - HIGH)] = (S[2 * (r - HIGH)] & ~0xff00) | ((v & 255) << 8);
  }
  function get(i: Insn, what: number, size: number): number {
    if (what < MEM) return getReg(what, size);
    if (what === IMM) {
      H = i.immHi;
      return size === 1 ? i.imm & 255 : size === 2 ? i.imm & 0xffff : i.imm;
    }
    const lo = address(i);
    return loadAt(lo, EH, size);
  }
  /** Nothing that's done with memory it's about to read and write fails after this. */
  function claim(i: Insn, size: number): number {
    const lo = address(i);
    writable(lo, EH, size);
    return lo;
  }

  // ---------------------------------------------------- flags

  function flags(): number {
    if (S[FLAG_KIND] !== 0) {
      S[FLAG_A] = pack(
        S[FLAG_KIND],
        S[FLAG_A],
        S[FLAG_A + 1],
        S[FLAG_B],
        S[FLAG_B + 1],
        S[FLAG_R],
        S[FLAG_R + 1],
      );
      S[FLAG_KIND] = 0;
    }
    return S[FLAG_A];
  }
  function setFlags(f: number): void {
    S[FLAG_KIND] = 0;
    S[FLAG_A] = f & STATUS;
  }
  function condition(cc: number): boolean {
    const kind = S[FLAG_KIND];
    const base = kind & ((1 << KIND_SIZE) - 1);
    const long = kind >> KIND_SIZE === 3;
    // (Of operands narrower than 4 bytes, too, as they're kept.)
    if (base === Kind.Sub || base === Kind.Logic) {
      const a = S[FLAG_A];
      const b = S[FLAG_B];
      const r = S[FLAG_R];
      const ah = long ? S[FLAG_A + 1] : 0;
      const bh = long ? S[FLAG_B + 1] : 0;
      const rh = long ? S[FLAG_R + 1] : 0;
      let v: boolean;
      switch (cc >> 1) {
        case Cc.E >> 1:
          v = (r | rh) === 0;
          break;
        case Cc.S >> 1:
          v = (long ? rh : r) < 0;
          break;
        case Cc.B >> 1:
          v =
            base === Kind.Sub &&
            (long && ah !== bh ? ah >>> 0 < bh >>> 0 : a >>> 0 < b >>> 0);
          break;
        case Cc.BE >> 1:
          v =
            (r | rh) === 0 ||
            (base === Kind.Sub &&
              (long && ah !== bh ? ah >>> 0 < bh >>> 0 : a >>> 0 < b >>> 0));
          break;
        case Cc.L >> 1:
        case Cc.LE >> 1:
          if (base === Kind.Logic) v = (long ? rh : r) < 0;
          else v = !long ? a < b : ah === bh ? a >>> 0 < b >>> 0 : ah < bh;
          if (cc >> 1 === Cc.LE >> 1) v ||= (r | rh) === 0;
          break;
        default:
          return holds(cc, flags());
      }
      return (cc & 1) !== 0 ? !v : v;
    }
    return holds(cc, flags());
  }
  function came(
    kind: Kind,
    size: number,
    a: number,
    ah: number,
    b: number,
    bh: number,
    r: number,
    rh: number,
  ): void {
    S[FLAG_KIND] = kind | (sizeOf(size) << KIND_SIZE);
    const shift = size === 1 ? 24 : size === 2 ? 16 : 0;
    S[FLAG_A] = a << shift;
    S[FLAG_A + 1] = ah;
    S[FLAG_B] = kind >= Kind.Inc ? b : b << shift;
    S[FLAG_B + 1] = bh;
    S[FLAG_R] = r << shift;
    S[FLAG_R + 1] = rh;
  }
  /** SF, ZF and PF of a result (narrower than 4 bytes: whatever is above it doesn't matter). */
  function signs(size: number, r: number, rh: number): number {
    const v = size === 1 ? r << 24 : size === 2 ? r << 16 : r;
    return (
      parity(r) |
      ((size === 8 ? r | rh : v) === 0 ? ZF : 0) |
      ((size === 8 ? rh : v) < 0 ? SF : 0)
    );
  }

  /** a op b: the result's lower half, H the upper; and the flags. */
  function alu(
    op: number,
    size: number,
    a: number,
    ah: number,
    b: number,
    bh: number,
  ): number {
    let r = 0;
    let rh = 0;
    switch (op) {
      case Alu.Add:
      case Alu.Adc: {
        const c = op === Alu.Adc ? flags() & CF : 0;
        r = (a + b + c) | 0;
        if (size === 8)
          rh = (ah + bh + (((a & b) | ((a | b) & ~r)) >>> 31)) | 0;
        came(Kind.Add, size, a, ah, b, bh, r, rh);
        break;
      }
      case Alu.Sub:
      case Alu.Cmp:
      case Alu.Sbb: {
        const c = op === Alu.Sbb ? flags() & CF : 0;
        r = (a - b - c) | 0;
        if (size === 8)
          rh = (ah - bh - (((~a & b) | ((~a | b) & r)) >>> 31)) | 0;
        came(op === Alu.Sbb ? Kind.Sbb : Kind.Sub, size, a, ah, b, bh, r, rh);
        break;
      }
      default:
        if (op === Alu.And) {
          r = a & b;
          rh = ah & bh;
        } else if (op === Alu.Or) {
          r = a | b;
          rh = ah | bh;
        } else {
          r = a ^ b;
          rh = ah ^ bh;
        }
        came(Kind.Logic, size, 0, 0, 0, 0, r, rh);
    }
    H = rh;
    return r;
  }

  // ---------------------------------------------------- the stack, and ends

  function push(v: number, vh: number): void {
    const lo = S[2 * RSP];
    const to = (lo - 8) | 0;
    const hi = lo >>> 0 < 8 ? (S[2 * RSP + 1] - 1) | 0 : S[2 * RSP + 1];
    write64(to, hi, v, vh);
    S[2 * RSP] = to;
    S[2 * RSP + 1] = hi;
  }
  /** The stack pointer goes up. */
  function release(n: number): void {
    const lo = S[2 * RSP];
    const to = (lo + n) | 0;
    if (to >>> 0 < lo >>> 0) S[2 * RSP + 1]++;
    S[2 * RSP] = to;
  }
  function pop(): number {
    const v = read64(S[2 * RSP], S[2 * RSP + 1]);
    H = upper[0];
    return v;
  }
  function exception(vector: number, error = 0): never {
    S[EXIT] = Exit.Exception;
    S[CODE] = vector;
    S[ERROR] = error;
    throw FAULT;
  }
  function jump(by: number): void {
    const to = (next + by) | 0;
    nextHi = (nextHi + (by >> 31) + (to >>> 0 < next >>> 0 ? 1 : 0)) | 0;
    next = to;
  }

  // ---------------------------------------------------- multiplying and dividing

  /** The 128 bits of two unsigned numbers' product, as four words. */
  const product = new Int32Array(4);
  function multiply(al: number, ah: number, bl: number, bh: number): void {
    const l0 = Math.imul(al, bl);
    const h0 = upperProduct(al, bl, l0);
    const l1 = Math.imul(al, bh);
    const h1 = upperProduct(al, bh, l1);
    const l2 = Math.imul(ah, bl);
    const h2 = upperProduct(ah, bl, l2);
    const l3 = Math.imul(ah, bh);
    const h3 = upperProduct(ah, bh, l3);
    const m = (h0 >>> 0) + (l1 >>> 0) + (l2 >>> 0);
    const n = (h1 >>> 0) + (h2 >>> 0) + (l3 >>> 0) + Math.floor(m / 4294967296);
    product[0] = l0;
    product[1] = m | 0;
    product[2] = n | 0;
    product[3] = (h3 + Math.floor(n / 4294967296)) | 0;
  }
  /** As signed numbers: what's above changes. */
  function multiplySigned(
    al: number,
    ah: number,
    bl: number,
    bh: number,
  ): void {
    multiply(al, ah, bl, bh);
    const less = (lo: number, hi: number): void => {
      const borrow = product[2] >>> 0 < lo >>> 0 ? 1 : 0;
      product[2] -= lo;
      product[3] -= hi + borrow;
    };
    if (ah < 0) less(bl, bh);
    if (bh < 0) less(al, ah);
  }
  /** The signed product cut to `size`: H its upper half; CF and OF say whether that lost some. */
  function imul(
    size: number,
    a: number,
    ah: number,
    b: number,
    bh: number,
  ): number {
    let r: number;
    let lost: boolean;
    if (size === 8) {
      multiplySigned(a, ah, b, bh);
      r = product[0];
      H = product[1];
      lost = product[2] !== H >> 31 || product[3] !== H >> 31;
    } else if (size === 4) {
      r = Math.imul(a, b);
      lost = a * b !== r;
    } else {
      r = Math.imul((a << 16) >> 16, (b << 16) >> 16);
      lost = r !== (r << 16) >> 16;
    }
    setFlags(signs(size, r, H) | (lost ? CF | OF : 0));
    return r;
  }

  const big = (lo: number, hi: number): bigint =>
    (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0);
  const setBig = (r: number, v: bigint): void => {
    S[2 * r] = Number(v & 0xffffffffn) | 0;
    S[2 * r + 1] = Number((v >> 32n) & 0xffffffffn) | 0;
  };

  function divide(i: Insn): void {
    const { size } = i;
    const signed = i.op === Op.Idiv;
    const bl = get(i, i.s, size);
    const bh = size === 8 ? H : 0;
    if ((bl | bh) === 0) exception(0);
    const al = S[2 * RAX];
    const ah = S[2 * RAX + 1];
    const dl = S[2 * RDX];
    const dh = S[2 * RDX + 1];
    if (size === 8) {
      // What doubles have exactly is most of what's divided.
      if (
        signed
          ? dl === dh &&
            dl === ah >> 31 &&
            ah < 0x200000 &&
            ah >= -0x200000 &&
            bh < 0x200000 &&
            bh >= -0x200000
          : (dl | dh) === 0 && ah >>> 0 < 0x200000 && bh >>> 0 < 0x200000
      ) {
        const a = toDouble(al, ah);
        const b = toDouble(bl, bh);
        const q = Math.trunc(a / b);
        const r = a - q * b;
        S[2 * RAX] = q % 4294967296;
        S[2 * RAX + 1] = Math.floor(q / 4294967296);
        S[2 * RDX] = r % 4294967296;
        S[2 * RDX + 1] = Math.floor(r / 4294967296);
        return;
      }
      let a = (big(dl, dh) << 64n) | big(al, ah);
      let b = big(bl, bh);
      if (signed) {
        a = BigInt.asIntN(128, a);
        b = BigInt.asIntN(64, b);
      }
      const q = a / b;
      if (q !== (signed ? BigInt.asIntN(64, q) : BigInt.asUintN(64, q)))
        exception(0);
      setBig(RAX, BigInt.asUintN(64, q));
      setBig(RDX, BigInt.asUintN(64, a - q * b));
      return;
    }
    if (size === 4) {
      let q: number;
      let r: number;
      if (signed ? dl === al >> 31 : dl === 0) {
        const a = signed ? al : al >>> 0;
        const b = signed ? bl : bl >>> 0;
        q = Math.trunc(a / b);
        r = a - q * b;
      } else {
        const a = big(al, dl);
        const x = signed ? BigInt.asIntN(64, a) : a;
        const y = BigInt(signed ? bl : bl >>> 0);
        q = Number(x / y);
        r = Number(x % y);
      }
      if (signed ? q !== (q | 0) : q !== q >>> 0) exception(0);
      setReg(RAX, 4, q, 0);
      setReg(RDX, 4, r, 0);
      return;
    }
    // The dividend is dx:ax, or ax.
    let a = size === 2 ? (al & 0xffff) | (dl << 16) : al & 0xffff;
    let b = bl;
    if (signed) {
      if (size === 1) a = (a << 16) >> 16;
      b = size === 1 ? (b << 24) >> 24 : (b << 16) >> 16;
    } else a >>>= 0;
    const q = Math.trunc(a / b);
    const r = a - q * b;
    const most = size === 1 ? 256 : 65536;
    if (signed ? q >= most / 2 || q < -most / 2 : q >= most) exception(0);
    if (size === 1) setReg(RAX, 2, (q & 255) | ((r & 255) << 8), 0);
    else {
      setReg(RAX, 2, q, 0);
      setReg(RDX, 2, r, 0);
    }
  }

  // ---------------------------------------------------- shifting

  /** Shifts and rotates (of a count that isn't 0): the lower half, H the upper; and the flags. */
  function shift(
    how: number,
    size: number,
    a: number,
    ah: number,
    n: number,
  ): number {
    const bits = size * 8;
    if (how === Shift.Rcl || how === Shift.Rcr) {
      // Through the carry, one bit at a time: they're rare.
      const f = flags();
      let c = f & CF;
      n %= bits + 1;
      if (n === 0) {
        H = ah;
        return a;
      }
      const top = (): number => (size === 8 ? ah : a << (32 - bits)) >>> 31;
      let o = 0;
      if (how === Shift.Rcr) o = top() ^ c;
      for (; n > 0; n--) {
        if (how === Shift.Rcl) {
          const out = top();
          ah = (ah << 1) | (a >>> 31);
          a = (a << 1) | c;
          c = out;
        } else {
          const out = a & 1;
          if (size === 8) {
            a = (a >>> 1) | (ah << 31);
            ah = (ah >>> 1) | (c << 31);
          } else
            a = ((a >>> 1) & ((2 ** (bits - 1) - 1) | 0)) | (c << (bits - 1));
          c = out;
        }
      }
      if (how === Shift.Rcl) o = top() ^ c;
      setFlags((f & ~(CF | OF)) | c | (o !== 0 ? OF : 0));
      H = ah;
      return a;
    }
    if (how < Shift.Rcl) {
      // Rotates change CF and OF alone.
      const f = flags() & ~(CF | OF);
      n &= bits - 1;
      const left = how === Shift.Rol ? n : (bits - n) & (bits - 1);
      let r = a;
      let rh = ah;
      if (size === 8) {
        const m = left & 31;
        if (left >= 32) {
          r = ah;
          rh = a;
        }
        if (m > 0) {
          const t = (r << m) | (rh >>> (32 - m));
          rh = (rh << m) | (r >>> (32 - m));
          r = t;
        }
      } else if (size === 4)
        r = left === 0 ? a : (a << left) | (a >>> (32 - left));
      else {
        a &= size === 1 ? 255 : 0xffff;
        r = (a << left) | (a >>> (bits - left));
      }
      const word = size === 8 ? rh : r << (32 - bits);
      const c = how === Shift.Rol ? r & 1 : word >>> 31;
      const o =
        how === Shift.Rol
          ? (word >>> 31) ^ c
          : (word >>> 31) ^ ((word >>> 30) & 1);
      setFlags(f | c | (o !== 0 ? OF : 0));
      H = rh;
      return r;
    }
    let r: number;
    let rh = 0;
    let c: number;
    let o: number;
    if (size === 8) {
      if (how === Shift.Shr) {
        c = n <= 32 ? (a >>> (n - 1)) & 1 : (ah >>> (n - 33)) & 1;
        r = n < 32 ? (a >>> n) | (ah << (32 - n)) : ah >>> (n - 32);
        rh = n < 32 ? ah >>> n : 0;
        o = ah >>> 31;
      } else if (how === Shift.Sar) {
        c = n <= 32 ? (a >>> (n - 1)) & 1 : (ah >> (n - 33)) & 1;
        r = n < 32 ? (a >>> n) | (ah << (32 - n)) : ah >> (n - 32);
        rh = n < 32 ? ah >> n : ah >> 31;
        o = 0;
      } else {
        c = n <= 32 ? (ah >>> (32 - n)) & 1 : (a >>> (64 - n)) & 1;
        rh = n < 32 ? (ah << n) | (a >>> (32 - n)) : a << (n - 32);
        r = n < 32 ? a << n : 0;
        o = (rh >>> 31) ^ c;
      }
    } else {
      const word = a << (32 - bits);
      if (how === Shift.Shr) {
        const v = word >>> (32 - bits);
        c = (v >>> (n - 1)) & 1;
        r = v >>> n;
        o = word >>> 31;
      } else if (how === Shift.Sar) {
        const v = word >> (32 - bits);
        c = (v >> (n - 1)) & 1;
        r = v >> n;
        o = 0;
      } else {
        c = n <= bits ? (a >>> (bits - n)) & 1 : 0;
        r = a << n;
        o = ((r << (32 - bits)) >>> 31) ^ c;
      }
    }
    setFlags(signs(size, r, rh) | c | (o !== 0 ? OF : 0));
    H = rh;
    return r;
  }

  /** shld and shrd: `a` shifted, bits of `b` coming in. */
  function double(
    left: boolean,
    size: number,
    a: number,
    ah: number,
    b: number,
    bh: number,
    n: number,
  ): number {
    let r: number;
    let rh = 0;
    let c: number;
    if (size === 8) {
      if (left) {
        c = n <= 32 ? (ah >>> (32 - n)) & 1 : (a >>> (64 - n)) & 1;
        if (n >= 32) {
          rh = n === 32 ? a : (a << (n - 32)) | (bh >>> (64 - n));
          r = n === 32 ? bh : (bh << (n - 32)) | (b >>> (64 - n));
        } else {
          rh = (ah << n) | (a >>> (32 - n));
          r = (a << n) | (bh >>> (32 - n));
        }
      } else {
        c = n <= 32 ? (a >>> (n - 1)) & 1 : (ah >>> (n - 33)) & 1;
        if (n >= 32) {
          r = n === 32 ? ah : (ah >>> (n - 32)) | (b << (64 - n));
          rh = n === 32 ? b : (b >>> (n - 32)) | (bh << (64 - n));
        } else {
          r = (a >>> n) | (ah << (32 - n));
          rh = (ah >>> n) | (b << (32 - n));
        }
      }
    } else if (size === 4) {
      c = left ? (a >>> (32 - n)) & 1 : (a >>> (n - 1)) & 1;
      r = left ? (a << n) | (b >>> (32 - n)) : (a >>> n) | (b << (32 - n));
    } else {
      // (More than 16: undefined; this is what the bits come to.)
      const x = left ? (a << 16) | (b & 0xffff) : (b << 16) | (a & 0xffff);
      c = left ? (x >>> (32 - n)) & 1 : (x >>> (n - 1)) & 1;
      r = left ? (x << n) >>> 16 : x >>> n;
    }
    const was = size === 8 ? ah : size === 4 ? a : a << 16;
    const is = size === 8 ? rh : size === 4 ? r : r << 16;
    setFlags(signs(size, r, rh) | c | ((was ^ is) < 0 ? OF : 0));
    H = rh;
    return r;
  }

  // ---------------------------------------------------- strings

  /** rsi or rdi goes on by so many bytes. */
  function advance(r: number, by: number): void {
    const lo = S[2 * r];
    const to = (lo + by) | 0;
    S[2 * r + 1] = S[2 * r + 1] + (by >> 31) + (to >>> 0 < lo >>> 0 ? 1 : 0);
    S[2 * r] = to;
  }
  /** rcx, at most 2^53; and less of it. */
  const counted = (): number =>
    (S[2 * RCX + 1] >>> 0) * 4294967296 + (S[2 * RCX] >>> 0);
  function count(n: number): void {
    const v = counted() - n;
    S[2 * RCX] = v % 4294967296;
    S[2 * RCX + 1] = Math.floor(v / 4294967296);
  }
  /** The segment of rsi's, or none. */
  function source(i: Insn): number {
    const at = i.seg === 1 ? FS_BASE : GS_BASE;
    const lo = S[2 * RSI];
    EH = S[2 * RSI + 1];
    if (i.seg === 0) return lo;
    const r = (lo + S[at]) | 0;
    EH = (EH + S[at + 1] + (r >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
    return r;
  }
  /** Elements up to the end of the page `lo` is on (0: not one whole). */
  const fits = (lo: number, size: number): number =>
    Math.floor((PAGE - (lo & 4095)) / size);

  function movs(i: Insn): void {
    const { size } = i;
    const step = S[DIRECTION] !== 0 ? -size : size;
    const one = (): void => {
      const lo = source(i);
      const v = loadAt(lo, EH, size);
      storeAt(S[2 * RDI], S[2 * RDI + 1], size, v, H);
      advance(RSI, step);
      advance(RDI, step);
    };
    if (i.rep === 0) return one();
    for (let left = counted(); left > 0; left = counted()) {
      const lo = source(i);
      const to = S[2 * RDI];
      const n = Math.min(left, fits(lo, size), fits(to, size));
      if (step < 0 || n === 0) {
        one();
        count(1);
        continue;
      }
      const from = M.at(lo, EH, Access.Read);
      const at = M.at(to, S[2 * RDI + 1], Access.Write);
      const bytes = n * size;
      // (Into itself a little further on: what's copied is copied again.)
      if (at > from && at < from + bytes)
        for (let k = 0; k < bytes; k += size) {
          if (at - from >= size)
            U8.copyWithin(at + k, from + k, from + k + size);
          else {
            const v = loadAt((lo + k) | 0, EH, size);
            storeAt((to + k) | 0, S[2 * RDI + 1], size, v, H);
          }
        }
      else U8.copyWithin(at, from, from + bytes);
      advance(RSI, bytes);
      advance(RDI, bytes);
      count(n);
    }
  }
  function stos(i: Insn): void {
    const { size } = i;
    const step = S[DIRECTION] !== 0 ? -size : size;
    const v = S[2 * RAX];
    const vh = S[2 * RAX + 1];
    const one = (): void => {
      storeAt(S[2 * RDI], S[2 * RDI + 1], size, v, vh);
      advance(RDI, step);
    };
    if (i.rep === 0) return one();
    for (let left = counted(); left > 0; left = counted()) {
      const to = S[2 * RDI];
      const n = Math.min(left, fits(to, size));
      if (step < 0 || n === 0) {
        one();
        count(1);
        continue;
      }
      const at = M.at(to, S[2 * RDI + 1], Access.Write);
      const bytes = n * size;
      storeAt(to, S[2 * RDI + 1], size, v, vh);
      // What's there is copied after itself.
      for (let done = size; done < bytes; done *= 2)
        U8.copyWithin(at + done, at, at + Math.min(done, bytes - done));
      advance(RDI, bytes);
      count(n);
    }
  }
  function lods(i: Insn): void {
    const step = S[DIRECTION] !== 0 ? -i.size : i.size;
    const one = (): void => {
      const lo = source(i);
      const v = loadAt(lo, EH, i.size);
      setReg(RAX, i.size, v, H);
      advance(RSI, step);
    };
    if (i.rep === 0) return one();
    for (let left = counted(); left > 0; left--) {
      one();
      count(1);
    }
  }
  /** scas and cmps: while they're the same (rep), or aren't (repne). */
  function compareString(i: Insn): void {
    const { size } = i;
    const step = S[DIRECTION] !== 0 ? -size : size;
    const one = (): void => {
      let a = S[2 * RAX];
      let ah = S[2 * RAX + 1];
      if (i.op === Op.Cmps) {
        const lo = source(i);
        a = loadAt(lo, EH, size);
        ah = H;
      }
      const v = loadAt(S[2 * RDI], S[2 * RDI + 1], size);
      alu(Alu.Cmp, size, a, ah, v, H);
      if (i.op === Op.Cmps) advance(RSI, step);
      advance(RDI, step);
    };
    if (i.rep === 0) return one();
    while (counted() > 0) {
      one();
      count(1);
      if (((flags() & ZF) !== 0) !== (i.rep === 3)) break;
    }
  }

  // ---------------------------------------------------- the CPU itself

  const letters = (s: string, at: number): number => {
    let v = 0;
    for (let i = 0; i < 4; i++)
      v |= (s.charCodeAt(at + i) & 255 || 0) << (8 * i);
    return v;
  };
  const bits = (...n: number[]): number => n.reduce((v, k) => v | (1 << k), 0);
  function cpuid(): void {
    const leaf = S[2 * RAX] >>> 0;
    const r = [0, 0, 0, 0];
    const vendor = identity.vendor.padEnd(12, " ");
    const name = identity.name.slice(0, 47).padEnd(48, "\0");
    if (leaf === 0 || leaf === 0x80000000) {
      r[0] = leaf === 0 ? 13 : 0x80000008 | 0;
      r[1] = letters(vendor, 0);
      r[3] = letters(vendor, 4);
      r[2] = letters(vendor, 8);
    } else if (leaf === 1) {
      r[0] = 0x600;
      // (CLFLUSH's lines: 64 bytes. One CPU.)
      r[1] = 0x10800;
      // SSE3, SSSE3, FMA, CX16, SSE4.1, SSE4.2, MOVBE, POPCNT, XSAVE, OSXSAVE, AVX, F16C; a hypervisor's.
      r[2] = bits(0, 9, 12, 13, 19, 20, 22, 23, 26, 27, 28, 29, 31);
      // FPU, TSC, CX8, SEP, CMOV, CLFSH, MMX, FXSR, SSE, SSE2.
      r[3] = bits(0, 4, 8, 11, 15, 19, 23, 24, 25, 26);
    } else if (leaf === 4) {
      // Caches, which programs copy by the size of: 32 KiB each of data and
      // code, 1 MiB, 8 MiB; type, level, ways and sets of 64 bytes.
      const cache = [
        [1, 1, 8, 64],
        [2, 1, 8, 64],
        [3, 2, 16, 1024],
        [3, 3, 16, 8192],
      ][S[2 * RCX]];
      if (cache !== undefined) {
        const [type, level, ways, sets] = cache;
        r[0] = type | (level << 5) | (1 << 8);
        r[1] = 63 | ((ways - 1) << 22);
        r[2] = sets - 1;
      }
    } else if (leaf === 7 && S[2 * RCX] === 0) {
      // BMI1, AVX2, BMI2; ERMS: rep movsb and stosb are the fastest there is.
      r[1] = bits(3, 5, 8, 9);
    } else if (leaf === 13) {
      // XSAVE's: what there is and how much it takes, XSAVEC, where AVX's is.
      const sub = S[2 * RCX];
      if (sub === 0) [r[0], r[1], r[2]] = [FEATURES, XSAVE_SIZE, XSAVE_SIZE];
      else if (sub === 1) [r[0], r[1]] = [2, XSAVE_SIZE];
      else if (sub === 2) [r[0], r[1]] = [256, 576];
    } else if (leaf === 0x80000001) {
      // LAHF and SAHF, LZCNT; SYSCALL, NX, long mode.
      r[2] = bits(0, 5);
      r[3] = bits(11, 20, 29);
    } else if (leaf >= 0x80000002 && leaf <= 0x80000004) {
      for (let i = 0; i < 4; i++)
        r[i] = letters(name, 16 * (leaf - 0x80000002) + 4 * i);
    } else if (leaf === 0x80000008) r[0] = 0x3028;
    setReg(RAX, 4, r[0], 0);
    setReg(RBX, 4, r[1], 0);
    setReg(RCX, 4, r[2], 0);
    setReg(RDX, 4, r[3], 0);
  }

  const eflags = (): number =>
    flags() | (S[DIRECTION] !== 0 ? DF : 0) | S[IDLE_FLAGS] | 0x202;
  function setEflags(f: number): void {
    setFlags(f);
    S[DIRECTION] = f & DF ? 1 : 0;
    S[IDLE_FLAGS] = f & 0x240000;
  }

  // ---------------------------------------------------- SSE's operands

  const w = (n: number): number => XMM + 4 * n;
  /** An xmm register's number, or the temporary's with what's in memory there. */
  function operand(i: Insn): number {
    if (i.s !== MEM) return i.s;
    const lo = address(i);
    const t = w(TEMP);
    if (i.size === 16) {
      // (VEX's may be anywhere.)
      if (i.vex === 0 && lo & 15 && i.op !== Op.XStrings) exception(13);
      read128(lo, EH, t);
    } else if (i.size === 32) {
      const hi = EH;
      read128(lo, hi, t);
      read128((lo + 16) | 0, after(lo, 16, hi), w(TEMP + UPPER_HALF));
    } else if (i.size === 8) {
      S[t] = read64(lo, EH);
      S[t + 1] = upper[0];
    } else
      S[t] =
        i.size === 4
          ? read32(lo, EH)
          : i.size === 2
            ? read16(lo, EH)
            : read8(lo, EH);
    return TEMP;
  }
  /** The upper half of an address so much further. */
  const after = (lo: number, n: number, hi: number): number =>
    (lo + n) >>> 0 < lo >>> 0 ? (hi + 1) | 0 : hi;
  const move = (to: number, from: number): void => {
    const x = w(to);
    const y = w(from);
    S[x] = S[y];
    S[x + 1] = S[y + 1];
    S[x + 2] = S[y + 2];
    S[x + 3] = S[y + 3];
  };
  /** The upper half of a ymm register is 0. */
  const clear = (r: number): void => {
    const x = w(r + UPPER_HALF);
    S[x] = S[x + 1] = S[x + 2] = S[x + 3] = 0;
  };

  // ---------------------------------------------------- all of them

  const run = new Array<(i: Insn) => void>(Op.Count).fill(() => exception(6));

  run[Op.Nop] = () => {};
  run[Op.Alu] = (i) => {
    const { size } = i;
    if (i.d === MEM) {
      if (i.aux === Alu.Cmp) {
        const lo = address(i);
        const a = loadAt(lo, EH, size);
        const ah = H;
        const b = get(i, i.s, size);
        alu(Alu.Cmp, size, a, ah, b, H);
        return;
      }
      const lo = claim(i, size);
      const hi = EH;
      const a = loadAt(lo, hi, size);
      const ah = H;
      const b = get(i, i.s, size);
      const r = alu(i.aux, size, a, ah, b, H);
      storeAt(lo, hi, size, r, H);
      return;
    }
    const b = get(i, i.s, size);
    const bh = H;
    const a = getReg(i.d, size);
    const r = alu(i.aux, size, a, H, b, bh);
    if (i.aux !== Alu.Cmp) setReg(i.d, size, r, H);
  };
  run[Op.Test] = (i) => {
    const a = get(i, i.d, i.size);
    const ah = H;
    const b = get(i, i.s, i.size);
    alu(Alu.And, i.size, a, ah, b, H);
  };
  run[Op.Mov] = (i) => {
    const v = get(i, i.s, i.size);
    if (i.d !== MEM) return setReg(i.d, i.size, v, H);
    const vh = H;
    const lo = address(i);
    storeAt(lo, EH, i.size, v, vh);
  };
  run[Op.Lea] = (i) => {
    const lo = address(i);
    setReg(i.d, i.size, lo, EH);
  };
  run[Op.Movzx] = (i) => setReg(i.d, i.size, get(i, i.s, i.aux), 0);
  run[Op.Movsx] = (i) => {
    const v = get(i, i.s, i.aux);
    const x = i.aux === 1 ? (v << 24) >> 24 : i.aux === 2 ? (v << 16) >> 16 : v;
    setReg(i.d, i.size, x, x >> 31);
  };
  run[Op.Xchg] = (i) => {
    const { size } = i;
    const b = getReg(i.s, size);
    const bh = H;
    if (i.d === MEM) {
      const lo = claim(i, size);
      const a = loadAt(lo, EH, size);
      setReg(i.s, size, a, H);
      storeAt(lo, EH, size, b, bh);
      return;
    }
    const a = getReg(i.d, size);
    setReg(i.s, size, a, H);
    setReg(i.d, size, b, bh);
  };
  run[Op.Xadd] = (i) => {
    const { size } = i;
    const mem = i.d === MEM;
    const lo = mem ? claim(i, size) : 0;
    const hi = EH;
    const a = mem ? loadAt(lo, hi, size) : getReg(i.d, size);
    const ah = H;
    const b = getReg(i.s, size);
    const r = alu(Alu.Add, size, a, ah, b, H);
    const rh = H;
    setReg(i.s, size, a, ah);
    if (mem) storeAt(lo, hi, size, r, rh);
    else setReg(i.d, size, r, rh);
  };
  run[Op.Cmpxchg] = (i) => {
    const { size } = i;
    const mem = i.d === MEM;
    const lo = mem ? claim(i, size) : 0;
    const hi = EH;
    const a = mem ? loadAt(lo, hi, size) : getReg(i.d, size);
    const ah = H;
    const c = getReg(RAX, size);
    alu(Alu.Cmp, size, c, H, a, ah);
    if (flags() & ZF) {
      const b = getReg(i.s, size);
      if (mem) storeAt(lo, hi, size, b, H);
      else setReg(i.d, size, b, H);
    } else setReg(RAX, size, a, ah);
  };
  run[Op.Cmpxchg8b] = (i) => {
    const lo = claim(i, 8);
    const a = read64(lo, EH);
    const ah = upper[0];
    const same = a === S[2 * RAX] && ah === S[2 * RDX];
    if (same) write64(lo, EH, S[2 * RBX], S[2 * RCX]);
    else {
      setReg(RAX, 4, a, 0);
      setReg(RDX, 4, ah, 0);
    }
    setFlags((flags() & ~ZF) | (same ? ZF : 0));
  };
  run[Op.Inc] = run[Op.Dec] = (i) => {
    const { size } = i;
    const mem = i.d === MEM;
    const lo = mem ? claim(i, size) : 0;
    const hi = EH;
    const a = mem ? loadAt(lo, hi, size) : getReg(i.d, size);
    const ah = H;
    const c = flags() & CF;
    const up = i.op === Op.Inc;
    const r = (up ? a + 1 : a - 1) | 0;
    const rh = up ? (r === 0 ? (ah + 1) | 0 : ah) : a === 0 ? (ah - 1) | 0 : ah;
    came(up ? Kind.Inc : Kind.Dec, size, a, ah, c, 0, r, rh);
    if (mem) storeAt(lo, hi, size, r, rh);
    else setReg(i.d, size, r, rh);
  };
  run[Op.Not] = run[Op.Neg] = (i) => {
    const { size } = i;
    const mem = i.d === MEM;
    const lo = mem ? claim(i, size) : 0;
    const hi = EH;
    const a = mem ? loadAt(lo, hi, size) : getReg(i.d, size);
    const ah = H;
    let r = ~a;
    let rh = ~ah;
    if (i.op === Op.Neg) {
      r = alu(Alu.Sub, size, 0, 0, a, ah);
      rh = H;
    }
    if (mem) storeAt(lo, hi, size, r, rh);
    else setReg(i.d, size, r, rh);
  };
  run[Op.Mul] = run[Op.Imul1] = (i) => {
    const { size } = i;
    const signed = i.op === Op.Imul1;
    const b = get(i, i.s, size);
    const bh = H;
    const a = getReg(RAX, size);
    if (size === 8) {
      if (signed) multiplySigned(a, H, b, bh);
      else multiply(a, H, b, bh);
      S[2 * RAX] = product[0];
      S[2 * RAX + 1] = product[1];
      S[2 * RDX] = product[2];
      S[2 * RDX + 1] = product[3];
      const sign = signed ? product[1] >> 31 : 0;
      setFlags(
        signs(8, product[0], product[1]) |
          (product[2] !== sign || product[3] !== sign ? CF | OF : 0),
      );
      return;
    }
    if (size === 4) {
      const lo = Math.imul(a, b);
      const hi = signed
        ? Math.floor((a * b - (lo >>> 0)) / 4294967296 + 0.5) | 0
        : upperProduct(a, b, lo);
      setReg(RAX, 4, lo, 0);
      setReg(RDX, 4, hi, 0);
      setFlags(
        signs(4, lo, 0) | (hi !== (signed ? lo >> 31 : 0) ? CF | OF : 0),
      );
      return;
    }
    const bits = 8 * size;
    const s = 32 - bits;
    const r = signed
      ? Math.imul((a << s) >> s, (b << s) >> s)
      : Math.imul(a, b);
    if (size === 1) setReg(RAX, 2, r, 0);
    else {
      setReg(RAX, 2, r, 0);
      setReg(RDX, 2, r >>> 16, 0);
    }
    const lost = signed ? r !== (r << s) >> s : r >>> bits !== 0;
    setFlags(signs(size, r, 0) | (lost ? CF | OF : 0));
  };
  run[Op.Imul2] = run[Op.Imul3] = (i) => {
    const { size } = i;
    const b = get(i, i.s, size);
    const bh = H;
    let a = i.imm;
    if (i.op === Op.Imul2) a = getReg(i.d, size);
    else H = i.immHi;
    const r = imul(size, a, H, b, bh);
    setReg(i.d, size, r, H);
  };
  run[Op.Div] = run[Op.Idiv] = divide;
  run[Op.Shift] = (i) => {
    const { size } = i;
    const n = i.s === IMM ? i.imm : S[2 * RCX] & (size === 8 ? 63 : 31);
    if (i.d === MEM) {
      const lo = claim(i, size);
      const hi = EH;
      const a = loadAt(lo, hi, size);
      if (n === 0) return;
      const r = shift(i.aux, size, a, H, n);
      storeAt(lo, hi, size, r, H);
      return;
    }
    const a = getReg(i.d, size);
    // (A register of 4 bytes loses what's above them all the same.)
    if (n === 0) return size === 4 ? setReg(i.d, 4, a, 0) : undefined;
    const r = shift(i.aux, size, a, H, n);
    setReg(i.d, size, r, H);
  };
  run[Op.Shld] = run[Op.Shrd] = (i) => {
    const { size } = i;
    const n = i.aux ? S[2 * RCX] & (size === 8 ? 63 : 31) : i.imm;
    const mem = i.d === MEM;
    const lo = mem ? claim(i, size) : 0;
    const hi = EH;
    const a = mem ? loadAt(lo, hi, size) : getReg(i.d, size);
    const ah = H;
    if (n === 0) {
      if (!mem && size === 4) setReg(i.d, 4, a, 0);
      return;
    }
    const b = getReg(i.s, size);
    const r = double(i.op === Op.Shld, size, a, ah, b, H, n);
    if (mem) storeAt(lo, hi, size, r, H);
    else setReg(i.d, size, r, H);
  };
  run[Op.Bt] = (i) => {
    const { size } = i;
    const bits = 8 * size;
    let n = i.imm;
    let nh = 0;
    if (i.s !== IMM) {
      n = getReg(i.s, size);
      nh = H;
    }
    const mem = i.d === MEM;
    let lo = 0;
    if (mem) {
      lo = address(i);
      if (i.s !== IMM) {
        // The bit is anywhere from there on (or before).
        if (size === 2) n = (n << 16) >> 16;
        if (size !== 8) nh = n >> 31;
        const by = Math.floor(toDouble(n, nh) / bits) * size;
        const r = (lo + by) | 0;
        EH =
          (EH + Math.floor(by / 4294967296) + (r >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
        lo = r;
      }
      if (i.aux !== 0) writable(lo, EH, size);
    }
    const hi = EH;
    n &= bits - 1;
    let a = mem ? loadAt(lo, hi, size) : getReg(i.d, size);
    let ah = H;
    const c = ((n < 32 ? a : ah) >>> (n & 31)) & 1;
    const f = flags();
    if (i.aux !== 0) {
      const bit = 1 << (n & 31);
      const change = (v: number): number =>
        i.aux === 1 ? v | bit : i.aux === 2 ? v & ~bit : v ^ bit;
      if (n < 32) a = change(a);
      else ah = change(ah);
      if (mem) storeAt(lo, hi, size, a, ah);
      else setReg(i.d, size, a, ah);
    }
    setFlags((f & ~CF) | c);
  };
  run[Op.Bsf] = run[Op.Bsr] = (i) => {
    const { size } = i;
    const v = get(i, i.s, size);
    const vh = size === 8 ? H : 0;
    // (Of 0: the register stays, all of it, as CPUs do it.)
    if ((v | vh) === 0) return setFlags(flags() | ZF);
    const n =
      i.op === Op.Bsf
        ? v !== 0
          ? 31 - Math.clz32(v & -v)
          : 63 - Math.clz32(vh & -vh)
        : vh !== 0
          ? 63 - Math.clz32(vh)
          : 31 - Math.clz32(v);
    setFlags(flags() & ~ZF);
    setReg(i.d, size, n, 0);
  };
  const swap = (v: number): number =>
    (v << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24);
  run[Op.Bswap] = (i) => {
    const a = getReg(i.d, i.size);
    if (i.size === 8) setReg(i.d, 8, swap(H), swap(a));
    // (Of 2 bytes: undefined; CPUs give 0.)
    else setReg(i.d, i.size, i.size === 2 ? 0 : swap(a), 0);
  };
  run[Op.Push] = (i) => {
    const v = get(i, i.s, i.size);
    if (i.size === 8) return push(v, H);
    const lo = (S[2 * RSP] - 2) | 0;
    const hi = S[2 * RSP] >>> 0 < 2 ? S[2 * RSP + 1] - 1 : S[2 * RSP + 1];
    write16(lo, hi, v);
    S[2 * RSP] = lo;
    S[2 * RSP + 1] = hi;
  };
  run[Op.Pop] = (i) => {
    const { size } = i;
    const v = loadAt(S[2 * RSP], S[2 * RSP + 1], size);
    const vh = H;
    if (i.d !== MEM) {
      release(size);
      return setReg(i.d, size, v, vh);
    }
    // (rsp in the address is what it is afterwards.)
    const was = S[2 * RSP];
    const wasHi = S[2 * RSP + 1];
    release(size);
    try {
      const lo = address(i);
      storeAt(lo, EH, size, v, vh);
    } catch (e) {
      S[2 * RSP] = was;
      S[2 * RSP + 1] = wasHi;
      throw e;
    }
  };
  run[Op.Pushf] = () => push(eflags(), 0);
  run[Op.Popf] = () => {
    const f = pop();
    release(8);
    setEflags(f);
  };
  run[Op.CallInd] = (i) => {
    const to = get(i, i.s, 8);
    const toHi = H;
    const from = (next - i.len) | 0;
    push(next, nextHi);
    next = to;
    nextHi = toHi;
    went(i, (to - from) | 0);
  };
  run[Op.JmpInd] = (i) => {
    const from = (next - i.len) | 0;
    next = get(i, i.s, 8);
    nextHi = H;
    went(i, (next - from) | 0);
  };
  run[Op.Jcc] = (i) => {
    if (condition(i.aux)) jump(i.imm);
  };
  run[Op.Setcc] = (i) => {
    const v = condition(i.aux) ? 1 : 0;
    if (i.d !== MEM) return setReg(i.d, 1, v, 0);
    const lo = address(i);
    write8(lo, EH, v);
  };
  run[Op.Cmov] = (i) => {
    const v = get(i, i.s, i.size);
    const vh = H;
    if (condition(i.aux)) setReg(i.d, i.size, v, vh);
    else if (i.size === 4) S[2 * i.d + 1] = 0;
  };
  run[Op.Loop] = (i) => {
    const wide = !i.a32;
    if (i.aux === 3) {
      if ((S[2 * RCX] | (wide ? S[2 * RCX + 1] : 0)) === 0) jump(i.imm);
      return;
    }
    const was = S[2 * RCX];
    S[2 * RCX] = was - 1;
    if (!wide) S[2 * RCX + 1] = 0;
    else if (was === 0) S[2 * RCX + 1]--;
    if (
      (S[2 * RCX] | S[2 * RCX + 1]) !== 0 &&
      (i.aux === 2 || ((flags() & ZF) !== 0) === (i.aux === 1))
    )
      jump(i.imm);
  };
  run[Op.Cbw] = (i) => {
    const a = S[2 * RAX];
    if (i.size === 8) setReg(RAX, 8, a, a >> 31);
    else if (i.size === 4) setReg(RAX, 4, (a << 16) >> 16, 0);
    else setReg(RAX, 2, (a << 24) >> 24, 0);
  };
  run[Op.Cwd] = (i) => {
    const sign =
      i.size === 8
        ? S[2 * RAX + 1] >> 31
        : i.size === 4
          ? S[2 * RAX] >> 31
          : (S[2 * RAX] << 16) >> 31;
    setReg(RDX, i.size, sign, sign);
  };
  run[Op.Leave] = () => {
    const lo = S[2 * RBP];
    const hi = S[2 * RBP + 1];
    const v = read64(lo, hi);
    S[2 * RSP] = lo;
    S[2 * RSP + 1] = hi;
    release(8);
    S[2 * RBP] = v;
    S[2 * RBP + 1] = upper[0];
  };
  run[Op.Enter] = (i) => {
    // (Nested frames: nobody makes them.)
    if (i.aux !== 0) exception(6);
    push(S[2 * RBP], S[2 * RBP + 1]);
    const lo = S[2 * RSP];
    S[2 * RBP] = lo;
    S[2 * RBP + 1] = S[2 * RSP + 1];
    S[2 * RSP] = lo - i.imm;
    if (lo >>> 0 < i.imm) S[2 * RSP + 1]--;
  };
  run[Op.Flag] = (i) => {
    if (i.aux >= 0xfc) S[DIRECTION] = i.aux & 1;
    else {
      const f = flags();
      setFlags(i.aux === 0xf5 ? f ^ CF : i.aux === 0xf9 ? f | CF : f & ~CF);
    }
  };
  run[Op.Lahf] = () =>
    setReg(HIGH, 1, (flags() & (SF | ZF | AF | PF | CF)) | 2, 0);
  run[Op.Sahf] = () =>
    setFlags((flags() & OF) | (getReg(HIGH, 1) & (SF | ZF | AF | PF | CF)));
  run[Op.Movs] = movs;
  run[Op.Stos] = stos;
  run[Op.Lods] = lods;
  run[Op.Scas] = run[Op.Cmps] = compareString;
  run[Op.Xlat] = (i) => {
    const lo = (S[2 * RBX] + (S[2 * RAX] & 255)) | 0;
    const hi = S[2 * RBX + 1] + (lo >>> 0 < S[2 * RBX] >>> 0 ? 1 : 0);
    if (i.seg !== 0) exception(6);
    setReg(RAX, 1, read8(lo, hi), 0);
  };
  const call = (code: number) => (): never => {
    S[EXIT] = Exit.Call;
    S[CODE] = code;
    throw FAULT;
  };
  run[Op.Syscall] = call(0);
  run[Op.Sysenter] = call(1);
  run[Op.Cpuid] = cpuid;
  run[Op.Rdtsc] = () => {
    const t = identity.cycles();
    setReg(RAX, 4, t % 4294967296, 0);
    setReg(RDX, 4, Math.floor(t / 4294967296), 0);
  };
  run[Op.Trap] = (i) => {
    // (A breakpoint is told of after it.)
    if (i.aux === 3) {
      S[PC] = next;
      S[PC + 1] = nextHi;
      past = true;
    }
    exception(i.aux);
  };
  run[Op.Ldmxcsr] = (i) => {
    const lo = address(i);
    const v = read32(lo, EH);
    if (v & ~0xffff) exception(13);
    S[MXCSR] = v;
  };
  run[Op.Stmxcsr] = (i) => {
    const lo = address(i);
    write32(lo, EH, S[MXCSR]);
  };
  run[Op.X87] = (i) => {
    const mem = i.d === MEM;
    const lo = mem ? address(i) : 0;
    if (!x87.run(i.aux, mem, i.s, lo, EH, flags, setFlags)) exception(6);
    const status = x87.takeStatus();
    if (status >= 0) setReg(RAX, 2, status, 0);
  };
  run[Op.Fxsave] = (i) => {
    const lo = address(i);
    if (lo & 15) exception(13);
    writable(lo, EH, 512);
    const area = new Uint8Array(512);
    save(area);
    for (let k = 0; k < 416; k++) write8((lo + k) | 0, EH, area[k]);
  };
  run[Op.Fxrstor] = (i) => {
    const lo = address(i);
    if (lo & 15) exception(13);
    const area = new Uint8Array(512);
    for (let k = 0; k < 512; k++) area[k] = read8((lo + k) | 0, EH);
    if (area[26] | area[27]) exception(13);
    restore(area);
  };
  const xmmBytes = new Uint8Array(S.buffer, S.byteOffset + 4 * XMM, 256);
  const ymmBytes = new Uint8Array(
    S.buffer,
    S.byteOffset + 4 * (XMM + 4 * UPPER_HALF),
    256,
  );
  /** The FPU's and SSE's state, as FXSAVE64 has it: 512 bytes; or as XSAVE does, with AVX's: 832. */
  function save(area: Uint8Array): void {
    x87.save(area);
    const v = new DataView(area.buffer, area.byteOffset);
    v.setInt32(24, S[MXCSR], true);
    v.setInt32(28, 0xffff, true);
    area.set(xmmBytes, 160);
    if (area.length < XSAVE_SIZE) return;
    area.set(ymmBytes, 576);
    area[512] = FEATURES;
  }
  function restore(area: Uint8Array): void {
    x87.restore(area);
    const v = new DataView(area.buffer, area.byteOffset);
    S[MXCSR] = v.getInt32(24, true) & 0xffff;
    xmmBytes.set(area.subarray(160, 416));
    S[UPPERS] = 0xffff;
    if (area.length >= XSAVE_SIZE) ymmBytes.set(area.subarray(576, 832));
    else ymmBytes.fill(0);
  }

  // ---------------------------------------------------- SSE

  run[Op.XMov] = (i) => {
    if (i.d !== MEM && i.s !== MEM) {
      for (let k = 0; k < 4; k++) S[w(i.d) + k] = S[w(i.s) + k];
      return;
    }
    const lo = address(i);
    if (i.aux && lo & 15) exception(13);
    if (i.d === MEM) write128(lo, EH, w(i.s));
    else {
      // (Not half of it, if the rest can't be read.)
      read128(lo, EH, w(i.d));
    }
  };
  run[Op.XLoad] = (i) => {
    const s = operand(i);
    const v = S[w(s)];
    const vh = i.size === 8 ? S[w(s) + 1] : 0;
    S[w(i.d)] = v;
    S[w(i.d) + 1] = vh;
    S[w(i.d) + 2] = S[w(i.d) + 3] = 0;
  };
  run[Op.XMerge] = (i) => {
    S[w(i.d)] = S[w(i.s)];
    if (i.size === 8) S[w(i.d) + 1] = S[w(i.s) + 1];
  };
  run[Op.XStore] = (i) => {
    const lo = address(i);
    if (i.size === 8) write64(lo, EH, S[w(i.s)], S[w(i.s) + 1]);
    else write32(lo, EH, S[w(i.s)]);
  };
  run[Op.XLoadHalf] = (i) => {
    // (From a register: the other half of it.)
    const s = operand(i);
    const from = w(s) + (i.s !== MEM && i.aux === 0 ? 2 : 0);
    const to = w(i.d) + 2 * i.aux;
    S[to] = S[from];
    S[to + 1] = S[from + 1];
  };
  run[Op.XStoreHalf] = (i) => {
    const lo = address(i);
    const from = w(i.s) + 2 * i.aux;
    write64(lo, EH, S[from], S[from + 1]);
  };
  run[Op.XFromG] = (i) => {
    const v = get(i, i.s, i.size);
    S[w(i.d)] = v;
    S[w(i.d) + 1] = i.size === 8 ? H : 0;
    S[w(i.d) + 2] = S[w(i.d) + 3] = 0;
  };
  run[Op.XToG] = (i) => {
    const v = S[w(i.s)];
    const vh = S[w(i.s) + 1];
    if (i.d !== MEM) return setReg(i.d, i.size, v, vh);
    const lo = address(i);
    storeAt(lo, EH, i.size, v, vh);
  };
  run[Op.Sse] = (i) => {
    if (i.s === IMM) return sse.run[i.aux](i.d, IMM, i.imm);
    sse.run[i.aux](i.d, operand(i), i.imm);
  };
  run[Op.XComi] = (i) => {
    const s = operand(i);
    const a = i.size === 8 ? D[w(i.d) >> 1] : F[w(i.d)];
    const b = i.size === 8 ? D[w(s) >> 1] : F[w(s)];
    setFlags(a > b ? 0 : a < b ? CF : a === b ? ZF : ZF | PF | CF);
  };
  run[Op.XFromInt] = (i) => {
    const v = get(i, i.s, i.size);
    const hi = i.size === 8 ? H : v >> 31;
    if (i.aux === 8) D[w(i.d) >> 1] = toDouble(v, hi);
    else F[w(i.d)] = toSingle(v, hi);
  };
  run[Op.XToInt] = (i) => {
    // (Its operand's size is the float's.)
    let x: number;
    if (i.s === MEM) {
      const lo = address(i);
      const t = w(TEMP);
      if (i.aux === 8) {
        S[t] = read64(lo, EH);
        S[t + 1] = upper[0];
        x = D[t >> 1];
      } else {
        S[t] = read32(lo, EH);
        x = F[t];
      }
    } else x = i.aux === 8 ? D[w(i.s) >> 1] : F[w(i.s)];
    x = rounded(x, i.imm ? 3 : S[MXCSR] >> 13);
    const most = i.size === 8 ? 2 ** 63 : 2 ** 31;
    if (x >= -most && x < most)
      setReg(i.d, i.size, x % 4294967296, Math.floor(x / 4294967296));
    else {
      S[MXCSR] |= 1;
      setReg(i.d, i.size, i.size === 8 ? 0 : 0x80000000, 0x80000000);
    }
  };
  run[Op.XMask] = (i) => {
    const r =
      i.vex === 2
        ? signBits(i, i.s) |
          (signBits(i, i.s + UPPER_HALF) << (i.aux === 2 ? 16 : i.aux ? 2 : 4))
        : signBits(i, i.s);
    setReg(i.d, 4, r, 0);
  };
  /** Each element's sign, of 16 bytes. */
  function signBits(i: Insn, s: number): number {
    const x = w(s);
    let r = 0;
    if (i.aux === 1) r = (S[x + 1] >>> 31) | ((S[x + 3] >>> 31) << 1);
    else
      for (let k = 0; k < 4; k++)
        r |=
          i.aux === 0
            ? (S[x + k] >>> 31) << k
            : // (Each byte's top bit, brought together.)
              (Math.imul((S[x + k] >>> 7) & 0x01010101, 0x10204080) >>> 28) <<
              (4 * k);
    return r;
  }
  run[Op.Pextrw] = (i) =>
    setReg(
      i.d,
      4,
      (S[w(i.s) + (i.imm >> 1)] >>> (16 * (i.imm & 1))) & 0xffff,
      0,
    );
  run[Op.Pinsrw] = (i) => {
    const v = get(i, i.s, 2);
    const at = w(i.d) + (i.imm >> 1);
    S[at] = i.imm & 1 ? (S[at] & 0xffff) | (v << 16) : (S[at] & ~0xffff) | v;
  };
  run[Op.Maskmov] = (i) => {
    const lo = S[2 * RDI];
    const hi = S[2 * RDI + 1];
    writable(lo, hi, 16);
    for (let k = 0; k < 16; k++)
      if ((S[w(i.s) + (k >> 2)] >>> (8 * (k & 3))) & 0x80)
        write8((lo + k) | 0, hi, S[w(i.d) + (k >> 2)] >>> (8 * (k & 3)));
  };

  // ---------------------------------------------------- SSE4's others

  run[Op.XExtract] = (i) => {
    const at = i.imm * i.size;
    const from = w(i.s) + (at >> 2);
    const v = S[from] >>> (8 * (at & 3));
    const vh = i.size === 8 ? S[from + 1] : 0;
    if (i.d === MEM) {
      const lo = address(i);
      return storeAt(lo, EH, i.size, v, vh);
    }
    setReg(
      i.d,
      i.size === 8 ? 8 : 4,
      i.size === 1 ? v & 255 : i.size === 2 ? v & 0xffff : v,
      vh,
    );
  };
  run[Op.XInsert] = (i) => {
    const v = get(i, i.s, i.size);
    const at = w(i.d) + ((i.imm * i.size) >> 2);
    if (i.size === 1) {
      const by = 8 * (i.imm & 3);
      S[at] = (S[at] & ~(255 << by)) | (v << by);
      return;
    }
    S[at] = v;
    if (i.size === 8) S[at + 1] = H;
  };
  run[Op.XTest] = (i) => {
    const s = operand(i);
    let both = 0;
    let only = 0;
    for (let half = 0; half < (i.vex === 2 ? 64 : 32); half += UPPER_HALF)
      for (let k = 0; k < 4; k++) {
        if (i.aux === 2 && !(k & 1)) continue;
        const a = S[w(i.d + half) + k];
        const b = S[w(s + half) + k];
        both |= a & b;
        only |= ~a & b;
      }
    if (i.aux !== 0) {
      both &= 0x80000000;
      only &= 0x80000000;
    }
    setFlags((both === 0 ? ZF : 0) | (only === 0 ? CF : 0));
  };
  run[Op.XStrings] = (i) => {
    const s = operand(i);
    const { imm } = i;
    const n = imm & 1 ? 8 : 16;
    const element = (r: number, k: number): number => {
      const v =
        n === 16
          ? S[w(r) + (k >> 2)] >>> (8 * (k & 3))
          : S[w(r) + (k >> 1)] >>> (16 * (k & 1));
      if (n === 16) return imm & 2 ? (v << 24) >> 24 : v & 255;
      return imm & 2 ? (v << 16) >> 16 : v & 0xffff;
    };
    // How long they are: as they say themselves, or as rax and rdx do.
    const length = (r: number, reg: number): number => {
      if (i.aux >= 2) {
        let k = 0;
        while (k < n && element(r, k) !== 0) k++;
        return k;
      }
      const long = i.immHi !== 0;
      const x = Math.abs(
        long ? toDouble(S[2 * reg], S[2 * reg + 1]) : S[2 * reg],
      );
      return Math.min(x, n);
    };
    const la = length(i.d, RAX);
    const lb = length(s, RDX);
    let found = 0;
    for (let j = 0; j < n; j++) {
      const b = element(s, j);
      let hit = false;
      switch ((imm >> 2) & 3) {
        case 0: // any of a's
          for (let k = 0; k < la && j < lb; k++) hit ||= element(i.d, k) === b;
          break;
        case 1: // in one of a's ranges
          for (let k = 0; k + 1 < la && j < lb; k += 2)
            hit ||= element(i.d, k) <= b && b <= element(i.d, k + 1);
          break;
        case 2: // the same
          hit = j < la && j < lb ? element(i.d, j) === b : j >= la && j >= lb;
          break;
        default: // where a begins
          hit = true;
          for (let k = 0; k < la && j + k < n; k++)
            hit &&= j + k < lb && element(i.d, k) === element(s, j + k);
      }
      if (hit) found |= 1 << j;
    }
    const every = (1 << n) - 1;
    if (imm & 16) found ^= imm & 32 ? (1 << lb) - 1 : every;
    if (i.aux & 1)
      setReg(
        RCX,
        4,
        found === 0
          ? n
          : imm & 64
            ? 31 - Math.clz32(found)
            : 31 - Math.clz32(found & -found),
        0,
      );
    else {
      const x = w(0);
      S[x] = S[x + 1] = S[x + 2] = S[x + 3] = 0;
      if (!(imm & 64)) S[x] = found;
      else
        for (let k = 0; k < n; k++)
          if ((found >> k) & 1)
            S[x + (n === 16 ? k >> 2 : k >> 1)] |=
              n === 16 ? 255 << (8 * (k & 3)) : 0xffff << (16 * (k & 1));
      if (i.vex) clear(0);
    }
    setFlags(
      (found !== 0 ? CF : 0) |
        (lb < n ? ZF : 0) |
        (la < n ? SF : 0) |
        (found & 1 ? OF : 0),
    );
  };

  // ---------------------------------------------------- AVX

  run[Op.VMov] = (i) => {
    const long = i.size === 32;
    if (i.d !== MEM && i.s !== MEM) {
      move(i.d, i.s);
      if (long) move(i.d + UPPER_HALF, i.s + UPPER_HALF);
      else clear(i.d);
      return;
    }
    const lo = address(i);
    const hi = EH;
    if (i.aux && lo & (i.size - 1)) exception(13);
    if (i.d === MEM) {
      if (long) {
        writable(lo, hi, 32);
        write128((lo + 16) | 0, after(lo, 16, hi), w(i.s + UPPER_HALF));
      }
      return write128(lo, hi, w(i.s));
    }
    if (long) {
      // (The first half can't fail any more once it's changed.)
      M.at(lo, hi, Access.Read);
      read128((lo + 16) | 0, after(lo, 16, hi), w(TEMP));
      read128(lo, hi, w(i.d));
      move(i.d + UPPER_HALF, TEMP);
    } else {
      read128(lo, hi, w(i.d));
      clear(i.d);
    }
  };
  const isBlend = (op: Sse): boolean =>
    op >= Sse.Blendvps && op <= Sse.Pblendvb;
  /** For who compiles it: masks are mostly constants, though they come from registers. */
  function remember(i: Insn, s: number): void {
    const { mask } = i;
    if (mask !== null && mask.length === 0) return;
    const n = 4 * i.vex;
    if (mask === null)
      i.mask = Array.from({ length: n }, (_, k) => S[word(s, k)]);
    else
      for (let k = 0; k < n; k++)
        if (mask[k] !== S[word(s, k)]) {
          i.mask = [];
          return;
        }
  }
  run[Op.VSse] = (i) => {
    const { d, v, aux: op, imm } = i;
    const f = sse.run[op];
    const s = i.s === IMM ? IMM : operand(i);
    if (op === Sse.Pshufb) remember(i, s);
    // (d gets what v has, and then it's as without VEX, unless d is needed.)
    const aside = v >= 0 && v !== d && (s === d || (isBlend(op) && imm === d));
    const to = aside ? TEMP2 : d;
    if (v >= 0 && v !== to) move(to, v);
    f(to, s, imm);
    if (aside) move(d, TEMP2);
    if (i.vex === 1) return clear(d);
    const most = op >= Sse.Psrlw && op <= Sse.Psllq;
    if (v >= 0 && v !== to) move(to + UPPER_HALF, v + UPPER_HALF);
    f(
      to + UPPER_HALF,
      // (What a shift's count is of has no upper half.)
      s === IMM ? IMM : most ? (s === d ? COUNT : s) : s + UPPER_HALF,
      upperImmediate(op, imm),
    );
    if (aside) move(d + UPPER_HALF, TEMP2 + UPPER_HALF);
  };
  /** Its own register, which no instruction names. */
  const COUNT = 19;
  {
    const plain = run[Op.VSse];
    run[Op.VSse] = (i) => {
      if (i.vex === 2 && i.s === i.d) move(COUNT, i.s);
      plain(i);
    };
  }
  run[Op.VWhole] = (i) => {
    if (i.aux === Whole.Permd) remember(i, i.v);
    sse.all[i.aux](i.d, i.v, operand(i), i.imm);
    if (i.vex === 1) clear(i.d);
  };
  run[Op.VFma] = (i) => {
    sse.fma(i.d, i.v, operand(i), i.aux, i.vex === 2 && !(i.aux & 64));
    if (i.vex === 1 || i.aux & 64) clear(i.d);
  };
  run[Op.VExtract] = (i) => {
    const from = i.s + (i.imm & 1 ? UPPER_HALF : 0);
    if (i.d !== MEM) {
      move(i.d, from);
      return clear(i.d);
    }
    const lo = address(i);
    write128(lo, EH, w(from));
  };
  run[Op.VHalf] = (i) => {
    const t = w(TEMP);
    sse.toHalves(t, i.s, i.imm);
    if (i.vex === 2) sse.toHalves(t + 2, i.s + UPPER_HALF, i.imm);
    else S[t + 2] = S[t + 3] = 0;
    if (i.d !== MEM) {
      move(i.d, TEMP);
      return clear(i.d);
    }
    const lo = address(i);
    if (i.vex === 2) write128(lo, EH, t);
    else write64(lo, EH, S[t], S[t + 1]);
  };
  /** Word `k` of the 8 of a register. */
  const word = (r: number, k: number): number =>
    w(r + (k & 4 ? UPPER_HALF : 0)) + (k & 3);
  run[Op.VMaskLoad] = (i) => {
    const lo = address(i);
    const hi = EH;
    const step = i.size >> 2;
    const got = [0, 0, 0, 0, 0, 0, 0, 0];
    for (let k = 0; k < 4 * i.vex; k += step) {
      if (S[word(i.v, k + step - 1)] >= 0) continue;
      const at = (lo + 4 * k) | 0;
      got[k] = loadAt(at, after(lo, 4 * k, hi), i.size);
      if (step === 2) got[k + 1] = H;
    }
    for (let k = 0; k < 8; k++) S[word(i.d, k)] = got[k];
  };
  run[Op.VMaskStore] = (i) => {
    const lo = address(i);
    const hi = EH;
    const step = i.size >> 2;
    for (const really of [false, true])
      for (let k = 0; k < 4 * i.vex; k += step) {
        if (S[word(i.v, k + step - 1)] >= 0) continue;
        const at = (lo + 4 * k) | 0;
        const ah = after(lo, 4 * k, hi);
        if (!really) writable(at, ah, i.size);
        else storeAt(at, ah, i.size, S[word(i.s, k)], S[word(i.s, k | 1)]);
      }
  };
  run[Op.VGather] = (i) => {
    // (The index is a vector's; what's left is an address like others.)
    const plain = { ...i, index: -1, seg: 0 };
    const step = i.size >> 2;
    const stride = i.aux >> 2;
    // As many as there's room for in both.
    const n = (4 * i.vex) / Math.max(step, stride);
    const lo = address(plain);
    const hi = EH;
    const base = i.seg === 0 ? 0 : i.seg === 1 ? FS_BASE : GS_BASE;
    for (let k = 0; k < n; k++) {
      if (S[word(i.v, k * step + step - 1)] >= 0) {
        // (Passed over is done, too, for who looks when a later one fails.)
        for (let n = 0; n < step; n++) S[word(i.v, k * step + n)] = 0;
        continue;
      }
      let il = S[word(i.index, k * stride)];
      let ih = stride === 2 ? S[word(i.index, k * 2 + 1)] : il >> 31;
      if (i.scale > 0) {
        ih = (ih << i.scale) | (il >>> (32 - i.scale));
        il <<= i.scale;
      }
      let at = (lo + il) | 0;
      let ah = (hi + ih + (at >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
      if (i.a32) ah = 0;
      if (base !== 0) {
        const r = (at + S[base]) | 0;
        ah = (ah + S[base + 1] + (r >>> 0 < at >>> 0 ? 1 : 0)) | 0;
        at = r;
      }
      // (One that fails leaves those before it done.)
      const v = loadAt(at, ah, i.size);
      S[word(i.d, k * step)] = v;
      S[word(i.v, k * step)] = 0;
      if (step === 2) {
        S[word(i.d, 2 * k + 1)] = H;
        S[word(i.v, 2 * k + 1)] = 0;
      }
    }
    for (let k = 0; k < 8; k++) {
      S[word(i.v, k)] = 0;
      if (k >= n * step) S[word(i.d, k)] = 0;
    }
  };
  run[Op.VZero] = (i) => {
    if (i.aux) S.fill(0, XMM, XMM + 64);
    zeroUppers();
  };
  /** The upper halves are 0, if they aren't. */
  function zeroUppers(): void {
    const which = S[UPPERS];
    S[UPPERS] = 0;
    for (let r = 0; r < 16; r++) if ((which >> r) & 1) clear(r);
  }

  // What's most of what runs, each by itself: operands of 4 and 8 bytes. (One
  // function for each, that knows it from the instruction it's given, stays
  // one that V8 knows what to make of.)

  /** Flags are those of a result: SF, ZF, PF, the others 0. */
  function logic(kind: number, r: number, rh: number): void {
    S[FLAG_KIND] = kind;
    S[FLAG_A] = S[FLAG_A + 1] = S[FLAG_B] = S[FLAG_B + 1] = 0;
    S[FLAG_R] = r;
    S[FLAG_R + 1] = rh;
  }
  const K4 = 2 << KIND_SIZE;
  const K8 = 3 << KIND_SIZE;
  function sum4(op: number, a: number, b: number): number {
    const r = op === Alu.Add ? (a + b) | 0 : (a - b) | 0;
    S[FLAG_KIND] = (op === Alu.Add ? Kind.Add : Kind.Sub) | K4;
    S[FLAG_A] = a;
    S[FLAG_B] = b;
    S[FLAG_R] = r;
    return r;
  }
  function bits4(op: number, a: number, b: number): number {
    const r = op === Alu.And ? a & b : op === Alu.Or ? a | b : a ^ b;
    logic(Kind.Logic | K4, r, 0);
    return r;
  }
  function sum8(
    op: number,
    a: number,
    ah: number,
    b: number,
    bh: number,
  ): number {
    let r: number;
    if (op === Alu.Add) {
      r = (a + b) | 0;
      H = (ah + bh + (r >>> 0 < a >>> 0 ? 1 : 0)) | 0;
      S[FLAG_KIND] = Kind.Add | K8;
    } else {
      r = (a - b) | 0;
      H = (ah - bh - (a >>> 0 < b >>> 0 ? 1 : 0)) | 0;
      S[FLAG_KIND] = Kind.Sub | K8;
    }
    S[FLAG_A] = a;
    S[FLAG_A + 1] = ah;
    S[FLAG_B] = b;
    S[FLAG_B + 1] = bh;
    S[FLAG_R] = r;
    S[FLAG_R + 1] = H;
    return r;
  }
  function bits8(
    op: number,
    a: number,
    ah: number,
    b: number,
    bh: number,
  ): number {
    let r: number;
    if (op === Alu.And) {
      r = a & b;
      H = ah & bh;
    } else if (op === Alu.Or) {
      r = a | b;
      H = ah | bh;
    } else {
      r = a ^ b;
      H = ah ^ bh;
    }
    logic(Kind.Logic | K8, r, H);
    return r;
  }
  /** Of addresses, what's a register and a displacement. */
  function near(i: Insn): number {
    const at = 2 * i.base;
    const { disp } = i;
    const l = S[at];
    const r = (l + disp) | 0;
    EH = (S[at + 1] + (disp >> 31) + (r >>> 0 < l >>> 0 ? 1 : 0)) | 0;
    return r;
  }
  const isNear = (i: Insn): boolean =>
    i.base >= 0 && i.base < RIP && i.index < 0 && i.seg === 0 && !i.a32;

  const movRR8 = (i: Insn): void => {
    S[2 * i.d] = S[2 * i.s];
    S[2 * i.d + 1] = S[2 * i.s + 1];
  };
  const movRR4 = (i: Insn): void => {
    S[2 * i.d] = S[2 * i.s];
    S[2 * i.d + 1] = 0;
  };
  const movRI = (i: Insn): void => {
    S[2 * i.d] = i.imm;
    S[2 * i.d + 1] = i.size === 8 ? i.immHi : 0;
  };
  const movRN8 = (i: Insn): void => {
    const lo = near(i);
    S[2 * i.d] = read64(lo, EH);
    S[2 * i.d + 1] = upper[0];
  };
  const movRN4 = (i: Insn): void => {
    const lo = near(i);
    S[2 * i.d] = read32(lo, EH);
    S[2 * i.d + 1] = 0;
  };
  const movRM8 = (i: Insn): void => {
    const lo = address(i);
    S[2 * i.d] = read64(lo, EH);
    S[2 * i.d + 1] = upper[0];
  };
  const movRM4 = (i: Insn): void => {
    const lo = address(i);
    S[2 * i.d] = read32(lo, EH);
    S[2 * i.d + 1] = 0;
  };
  const movNR8 = (i: Insn): void => {
    const lo = near(i);
    write64(lo, EH, S[2 * i.s], S[2 * i.s + 1]);
  };
  const movNR4 = (i: Insn): void => {
    const lo = near(i);
    write32(lo, EH, S[2 * i.s]);
  };
  const movMR8 = (i: Insn): void => {
    const lo = address(i);
    write64(lo, EH, S[2 * i.s], S[2 * i.s + 1]);
  };
  const movMR4 = (i: Insn): void => {
    const lo = address(i);
    write32(lo, EH, S[2 * i.s]);
  };
  const movMR1 = (i: Insn): void => {
    const lo = address(i);
    write8(lo, EH, S[2 * i.s]);
  };
  const movMI8 = (i: Insn): void => {
    const lo = address(i);
    write64(lo, EH, i.imm, i.immHi);
  };
  const movMI4 = (i: Insn): void => {
    const lo = address(i);
    write32(lo, EH, i.imm);
  };
  const lea8 = (i: Insn): void => {
    S[2 * i.d] = address(i);
    S[2 * i.d + 1] = EH;
  };
  const lea4 = (i: Insn): void => {
    S[2 * i.d] = address(i);
    S[2 * i.d + 1] = 0;
  };
  const movzxM1 = (i: Insn): void => {
    const lo = address(i);
    S[2 * i.d] = read8(lo, EH);
    S[2 * i.d + 1] = 0;
  };
  const movzxR1 = (i: Insn): void => {
    S[2 * i.d] = S[2 * i.s] & 255;
    S[2 * i.d + 1] = 0;
  };
  const movzxM2 = (i: Insn): void => {
    const lo = address(i);
    S[2 * i.d] = read16(lo, EH);
    S[2 * i.d + 1] = 0;
  };
  const movzxR2 = (i: Insn): void => {
    S[2 * i.d] = S[2 * i.s] & 65535;
    S[2 * i.d + 1] = 0;
  };
  // d op= s, d a register; the flags alone, for cmp.
  const sumRR4 = (i: Insn): void => {
    S[2 * i.d] = sum4(i.aux, S[2 * i.d], S[2 * i.s]);
    S[2 * i.d + 1] = 0;
  };
  const sumRI4 = (i: Insn): void => {
    S[2 * i.d] = sum4(i.aux, S[2 * i.d], i.imm);
    S[2 * i.d + 1] = 0;
  };
  const cmpRR4 = (i: Insn): void => {
    sum4(Alu.Sub, S[2 * i.d], S[2 * i.s]);
  };
  const cmpRI4 = (i: Insn): void => {
    sum4(Alu.Sub, S[2 * i.d], i.imm);
  };
  const cmpMI4 = (i: Insn): void => {
    const lo = address(i);
    sum4(Alu.Sub, read32(lo, EH), i.imm);
  };
  const bitsRR4 = (i: Insn): void => {
    S[2 * i.d] = bits4(i.aux, S[2 * i.d], S[2 * i.s]);
    S[2 * i.d + 1] = 0;
  };
  const bitsRI4 = (i: Insn): void => {
    S[2 * i.d] = bits4(i.aux, S[2 * i.d], i.imm);
    S[2 * i.d + 1] = 0;
  };
  const sumRR8 = (i: Insn): void => {
    const d = 2 * i.d;
    const s = 2 * i.s;
    S[d] = sum8(i.aux, S[d], S[d + 1], S[s], S[s + 1]);
    S[d + 1] = H;
  };
  const sumRI8 = (i: Insn): void => {
    const d = 2 * i.d;
    S[d] = sum8(i.aux, S[d], S[d + 1], i.imm, i.immHi);
    S[d + 1] = H;
  };
  const cmpRR8 = (i: Insn): void => {
    const d = 2 * i.d;
    const s = 2 * i.s;
    sum8(Alu.Sub, S[d], S[d + 1], S[s], S[s + 1]);
  };
  const cmpRI8 = (i: Insn): void => {
    const d = 2 * i.d;
    sum8(Alu.Sub, S[d], S[d + 1], i.imm, i.immHi);
  };
  const cmpRM8 = (i: Insn): void => {
    const lo = address(i);
    const b = read64(lo, EH);
    const d = 2 * i.d;
    sum8(Alu.Sub, S[d], S[d + 1], b, upper[0]);
  };
  const bitsRR8 = (i: Insn): void => {
    const d = 2 * i.d;
    const s = 2 * i.s;
    S[d] = bits8(i.aux, S[d], S[d + 1], S[s], S[s + 1]);
    S[d + 1] = H;
  };
  const bitsRI8 = (i: Insn): void => {
    const d = 2 * i.d;
    S[d] = bits8(i.aux, S[d], S[d + 1], i.imm, i.immHi);
    S[d + 1] = H;
  };
  const cmpMR8 = (i: Insn): void => {
    const lo = address(i);
    const a = read64(lo, EH);
    const s = 2 * i.s;
    sum8(Alu.Sub, a, upper[0], S[s], S[s + 1]);
  };
  const cmpMI8 = (i: Insn): void => {
    const lo = address(i);
    const a = read64(lo, EH);
    sum8(Alu.Sub, a, upper[0], i.imm, i.immHi);
  };
  const cmpMR4 = (i: Insn): void => {
    const lo = address(i);
    sum4(Alu.Sub, read32(lo, EH), S[2 * i.s]);
  };
  const cmpRM4 = (i: Insn): void => {
    const lo = address(i);
    sum4(Alu.Sub, S[2 * i.d], read32(lo, EH));
  };
  const sumRM8 = (i: Insn): void => {
    const lo = address(i);
    const b = read64(lo, EH);
    const d = 2 * i.d;
    S[d] = sum8(i.aux, S[d], S[d + 1], b, upper[0]);
    S[d + 1] = H;
  };
  const sumRM4 = (i: Insn): void => {
    const lo = address(i);
    S[2 * i.d] = sum4(i.aux, S[2 * i.d], read32(lo, EH));
    S[2 * i.d + 1] = 0;
  };
  const bitsRM4 = (i: Insn): void => {
    const lo = address(i);
    S[2 * i.d] = bits4(i.aux, S[2 * i.d], read32(lo, EH));
    S[2 * i.d + 1] = 0;
  };
  /** A byte compared with a constant. */
  function compare1(a: number, b: number): void {
    S[FLAG_KIND] = Kind.Sub;
    S[FLAG_A] = a << 24;
    S[FLAG_B] = b << 24;
    S[FLAG_R] = (a - b) << 24;
  }
  const cmpRI1 = (i: Insn): void => compare1(S[2 * i.d], i.imm);
  const cmpMI1 = (i: Insn): void => {
    const lo = address(i);
    compare1(read8(lo, EH), i.imm);
  };
  const testRI1 = (i: Insn): void => {
    logic(Kind.Logic, (S[2 * i.d] & i.imm) << 24, 0);
  };
  const testMI1 = (i: Insn): void => {
    const lo = address(i);
    logic(Kind.Logic, (read8(lo, EH) & i.imm) << 24, 0);
  };
  const testRR4 = (i: Insn): void => {
    logic(Kind.Logic | K4, S[2 * i.d] & S[2 * i.s], 0);
  };
  const testRR8 = (i: Insn): void => {
    const d = 2 * i.d;
    const s = 2 * i.s;
    logic(Kind.Logic | K8, S[d] & S[s], S[d + 1] & S[s + 1]);
  };
  const testRR1 = (i: Insn): void => {
    logic(Kind.Logic, (S[2 * i.d] & S[2 * i.s]) << 24, 0);
  };
  /** d shifted by a constant, not 0. */
  function shifted(kind: number, r: number, rh: number, c: number, o: number) {
    S[FLAG_KIND] = kind;
    S[FLAG_B] = (c & 1) | (o !== 0 ? OF : 0);
    S[FLAG_R] = r;
    S[FLAG_R + 1] = rh;
  }
  const shiftRI4 = (i: Insn): void => {
    const n = i.imm;
    const a = S[2 * i.d];
    let r: number;
    if (i.aux === Shift.Shr) {
      r = (a >>> n) | 0;
      shifted(Kind.Shift | K4, r, 0, a >>> (n - 1), a >>> 31);
    } else if (i.aux === Shift.Sar) {
      r = a >> n;
      shifted(Kind.Shift | K4, r, 0, a >> (n - 1), 0);
    } else {
      r = a << n;
      const c = (a >>> (32 - n)) & 1;
      shifted(Kind.Shift | K4, r, 0, c, (r >>> 31) ^ c);
    }
    S[2 * i.d] = r;
    S[2 * i.d + 1] = 0;
  };
  /** (By less than 32.) */
  const shiftRI8 = (i: Insn): void => {
    const n = i.imm;
    const a = S[2 * i.d];
    const ah = S[2 * i.d + 1];
    let r: number;
    let rh: number;
    if (i.aux === Shift.Shr) {
      r = (a >>> n) | (ah << (32 - n));
      rh = (ah >>> n) | 0;
      shifted(Kind.Shift | K8, r, rh, a >>> (n - 1), ah >>> 31);
    } else if (i.aux === Shift.Sar) {
      r = (a >>> n) | (ah << (32 - n));
      rh = ah >> n;
      shifted(Kind.Shift | K8, r, rh, a >>> (n - 1), 0);
    } else {
      r = a << n;
      rh = (ah << n) | (a >>> (32 - n));
      const c = (ah >>> (32 - n)) & 1;
      shifted(Kind.Shift | K8, r, rh, c, (rh >>> 31) ^ c);
    }
    S[2 * i.d] = r;
    S[2 * i.d + 1] = rh;
  };
  const callTo = (i: Insn): void => {
    push(next, nextHi);
    jump(i.imm);
  };
  const ret = (i: Insn): void => {
    const to = pop();
    release(8 + i.imm);
    next = to;
    nextHi = H;
  };
  const jmp = (i: Insn): void => jump(i.imm);
  const pushR = (i: Insn): void => push(S[2 * i.s], S[2 * i.s + 1]);
  const popR = (i: Insn): void => {
    const v = pop();
    const vh = H;
    release(8);
    S[2 * i.d] = v;
    S[2 * i.d + 1] = vh;
  };

  /** ZF, which is asked for most. */
  function zero(): boolean {
    const kind = S[FLAG_KIND];
    if (kind === Kind.Packed) return (S[FLAG_A] & ZF) !== 0;
    const r = S[FLAG_R];
    return (kind >> KIND_SIZE === 3 ? r | S[FLAG_R + 1] : r) === 0;
  }
  const jcc = (i: Insn): void => {
    if (condition(i.aux)) jump(i.imm);
  };
  const jccE = (i: Insn): void => {
    if (zero()) jump(i.imm);
  };
  const jccNE = (i: Insn): void => {
    if (!zero()) jump(i.imm);
  };

  run[Op.Call] = callTo;
  run[Op.Ret] = ret;
  run[Op.Jmp] = jmp;

  function common(i: Insn): ((i: Insn) => void) | null {
    const { size, d, s, aux } = i;
    const [rd, rs] = [d < 16, s < 16];
    if (i.op === Op.Call) return callTo;
    if (i.op === Op.Ret) return ret;
    if (i.op === Op.Jmp) return jmp;
    if (i.op === Op.Jcc)
      return aux === Cc.E ? jccE : aux === Cc.NE ? jccNE : jcc;
    if (i.op === Op.Shift)
      return rd && s === IMM && aux >= Shift.Shl && size >= 4 && i.imm > 0
        ? size === 4
          ? shiftRI4
          : i.imm < 32
            ? shiftRI8
            : null
        : null;
    if (size === 1)
      switch (i.op) {
        case Op.Test:
          if (s === IMM) return rd ? testRI1 : d === MEM ? testMI1 : null;
          return rd && rs ? testRR1 : null;
        case Op.Alu:
          if (aux !== Alu.Cmp || s !== IMM) return null;
          return rd ? cmpRI1 : d === MEM ? cmpMI1 : null;
        case Op.Mov:
          return d === MEM && rs ? movMR1 : null;
        default:
          return null;
      }
    if (size < 4) return null;
    const long = size === 8;
    switch (i.op) {
      case Op.Mov:
        if (rd && rs) return long ? movRR8 : movRR4;
        if (rd && s === IMM) return movRI;
        if (rd && s === MEM)
          return isNear(i) ? (long ? movRN8 : movRN4) : long ? movRM8 : movRM4;
        if (d === MEM && rs)
          return isNear(i) ? (long ? movNR8 : movNR4) : long ? movMR8 : movMR4;
        if (d === MEM && s === IMM) return long ? movMI8 : movMI4;
        return null;
      case Op.Lea:
        return long ? lea8 : lea4;
      case Op.Movzx:
        if (aux === 2) return s === MEM ? movzxM2 : rs ? movzxR2 : null;
        if (aux !== 1) return null;
        return s === MEM ? movzxM1 : rs ? movzxR1 : null;
      case Op.Alu: {
        const cmp = aux === Alu.Cmp;
        const sum = aux === Alu.Add || aux === Alu.Sub;
        const bits = aux === Alu.And || aux === Alu.Or || aux === Alu.Xor;
        if (rd && rs) {
          if (cmp) return long ? cmpRR8 : cmpRR4;
          if (sum) return long ? sumRR8 : sumRR4;
          if (bits) return long ? bitsRR8 : bitsRR4;
        } else if (rd && s === IMM) {
          if (cmp) return long ? cmpRI8 : cmpRI4;
          if (sum) return long ? sumRI8 : sumRI4;
          if (bits) return long ? bitsRI8 : bitsRI4;
        } else if (rd && s === MEM) {
          if (cmp) return long ? cmpRM8 : cmpRM4;
          if (sum) return long ? sumRM8 : sumRM4;
          if (bits && !long) return bitsRM4;
        } else if (cmp && d === MEM) {
          if (s === IMM) return long ? cmpMI8 : cmpMI4;
          if (rs) return long ? cmpMR8 : cmpMR4;
        }
        return null;
      }
      case Op.Test:
        return rd && rs ? (long ? testRR8 : testRR4) : null;
      case Op.Push:
        return long && rs ? pushR : null;
      case Op.Pop:
        return long && rd ? popR : null;
    }
    return null;
  }

  /**
   * Those that `walk` calls by name, by their number there (from 1 on): that's
   * most of what runs, and a call of a function that's known costs V8 a part of
   * one of whichever it is.
   */
  const QUICK = [
    movRR8,
    movRN8,
    movNR8,
    movRR4,
    movRN4,
    movNR4,
    movRM8,
    movMR8,
    movRM4,
    movMR4,
    movRI,
    lea8,
    lea4,
    pushR,
    popR,
    sumRI8,
    sumRR8,
    sumRI4,
    sumRR4,
    sumRM8,
    cmpRR8,
    cmpRI8,
    cmpRM8,
    cmpRR4,
    cmpRI4,
    cmpMI4,
    cmpMI1,
    cmpRI1,
    testRR8,
    testRR4,
    testRR1,
    bitsRR4,
    bitsRI4,
    bitsRR8,
    bitsRI8,
    movzxM1,
    movzxR1,
    jccE,
    jccNE,
    jcc,
    shiftRI4,
    shiftRI8,
    callTo,
    ret,
    jmp,
  ];

  /**
   * What does an instruction. What VEX adds to one that's there without it
   * is another source, whose rest the destination gets, and that what's above
   * 16 bytes becomes 0.
   */
  function handler(i: Insn): (i: Insn) => void {
    const plain = run[i.op];
    if (i.vex === 0) {
      const f = common(i);
      if (f === null) return plain;
      i.quick = QUICK.indexOf(f) + 1;
      return f;
    }
    if (i.vex === 2 && i.d < 16 && i.op !== Op.VZero && i.op !== Op.XMask) {
      const bit = 1 << i.d;
      return () => {
        S[UPPERS] |= bit;
        plain(i);
      };
    }
    switch (i.op) {
      case Op.XLoad:
      case Op.XFromG:
        return () => {
          plain(i);
          clear(i.d);
        };
      case Op.XMerge:
      case Op.XFromInt:
      case Op.XLoadHalf:
      case Op.XInsert:
      case Op.Pinsrw: {
        if (i.v === i.d)
          return () => {
            plain(i);
            clear(i.d);
          };
        const aside = { ...i, d: TEMP2 };
        return () => {
          move(TEMP2, i.v);
          plain(aside);
          move(i.d, TEMP2);
          clear(i.d);
        };
      }
    }
    return plain;
  }

  // ---------------------------------------------------- later integer ones

  run[Op.Popcnt] = (i) => {
    const count = (v: number): number => {
      v -= (v >>> 1) & 0x55555555;
      v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
      return Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24;
    };
    const v = get(i, i.s, i.size);
    const n = count(v) + (i.size === 8 ? count(H) : 0);
    setReg(i.d, i.size, n, 0);
    setFlags(n === 0 ? ZF : 0);
  };
  run[Op.Tzcnt] = (i) => {
    const v = get(i, i.s, i.size);
    const low = (x: number): number => 31 - Math.clz32(x & -x);
    const most = 8 * i.size;
    const n = v !== 0 ? low(v) : i.size === 8 && H !== 0 ? 32 + low(H) : most;
    setReg(i.d, i.size, n, 0);
    setFlags((n === most ? CF : 0) | (n === 0 ? ZF : 0));
  };
  run[Op.Lzcnt] = (i) => {
    const v = get(i, i.s, i.size);
    const most = 8 * i.size;
    const n =
      i.size === 8
        ? H !== 0
          ? Math.clz32(H)
          : 32 + Math.clz32(v)
        : Math.clz32(v) - (32 - most);
    setReg(i.d, i.size, n, 0);
    setFlags((n === most ? CF : 0) | (n === 0 ? ZF : 0));
  };
  const swapped = (v: number): number =>
    (v << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | (v >>> 24);
  run[Op.Movbe] = (i) => {
    const { size } = i;
    const load = i.s === MEM;
    const lo = address(i);
    const hi = EH;
    const v = load ? loadAt(lo, hi, size) : getReg(i.s, size);
    const vh = H;
    const r =
      size === 8 ? swapped(vh) : size === 4 ? swapped(v) : swapped(v) >>> 16;
    const rh = size === 8 ? swapped(v) : 0;
    if (load) setReg(i.d, size, r, rh);
    else storeAt(lo, hi, size, r, rh);
  };
  const crcs = new Int32Array(256).map((_, n) => {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0x82f63b78 : c >>> 1;
    return c;
  });
  run[Op.Crc32] = (i) => {
    const v = get(i, i.s, i.size);
    const vh = H;
    let c = S[2 * i.d];
    for (let k = 0; k < i.size; k++)
      c = crcs[(c ^ ((k < 4 ? v : vh) >>> (8 * (k & 3)))) & 255] ^ (c >>> 8);
    setReg(i.d, 4, c, 0);
  };
  /** Of a result: SF and ZF, the rest 0. */
  const plainly = (size: number, r: number, rh: number): number =>
    ((size === 8 ? rh : r) < 0 ? SF : 0) |
    ((size === 8 ? r | rh : r) === 0 ? ZF : 0);
  run[Op.Andn] = (i) => {
    const v = get(i, i.s, i.size);
    const vh = H;
    const r = ~S[2 * i.v] & v;
    const rh = ~S[2 * i.v + 1] & vh;
    setReg(i.d, i.size, r, rh);
    setFlags(plainly(i.size, r, rh));
  };
  run[Op.Bls] = (i) => {
    const long = i.size === 8;
    const v = get(i, i.s, i.size);
    const vh = long ? H : 0;
    // One less.
    const l = (v - 1) | 0;
    const lh = v === 0 ? (vh - 1) | 0 : vh;
    let r: number;
    let rh: number;
    if (i.aux === 1) [r, rh] = [v & l, vh & lh];
    else if (i.aux === 2) [r, rh] = [v ^ l, vh ^ lh];
    else [r, rh] = [v & ~l, vh & ~lh];
    setReg(i.d, i.size, r, rh);
    const none = (long ? v | vh : v) === 0;
    const f = plainly(i.size, r, rh);
    setFlags((i.aux === 2 ? f & ~ZF : f) | (none !== (i.aux === 3) ? CF : 0));
  };
  /** The lower `n` bits of both words. */
  const lowest = (n: number): [number, number] =>
    n >= 64
      ? [-1, -1]
      : n >= 32
        ? [-1, n === 32 ? 0 : -1 >>> (64 - n)]
        : [n === 0 ? 0 : -1 >>> (32 - n), 0];
  run[Op.Bextr] = (i) => {
    let v = get(i, i.s, i.size);
    let vh = i.size === 8 ? H : 0;
    const from = S[2 * i.v] & 255;
    const n = (S[2 * i.v] >>> 8) & 255;
    if (from >= 32) [v, vh] = [from >= 64 ? 0 : vh >>> (from - 32), 0];
    else if (from > 0)
      [v, vh] = [(v >>> from) | (vh << (32 - from)), vh >>> from];
    const [m, mh] = lowest(n);
    const r = v & m;
    const rh = vh & mh;
    setReg(i.d, i.size, r, rh);
    setFlags((i.size === 8 ? r | rh : r) === 0 ? ZF : 0);
  };
  run[Op.Bzhi] = (i) => {
    const v = get(i, i.s, i.size);
    const vh = H;
    const n = S[2 * i.v] & 255;
    const [m, mh] = lowest(n);
    const r = v & m;
    const rh = vh & mh;
    setReg(i.d, i.size, r, rh);
    setFlags(plainly(i.size, r, rh) | (n >= 8 * i.size ? CF : 0));
  };
  run[Op.Pdep] = run[Op.Pext] = (i) => {
    const m = get(i, i.s, i.size);
    const mh = i.size === 8 ? H : 0;
    const v = [S[2 * i.v], S[2 * i.v + 1]];
    const mask = [m, mh];
    const r = [0, 0];
    let k = 0;
    for (let n = 0; n < 8 * i.size; n++) {
      if (!((mask[n >> 5] >>> (n & 31)) & 1)) continue;
      const [to, from] = i.op === Op.Pdep ? [n, k] : [k, n];
      r[to >> 5] |= ((v[from >> 5] >>> (from & 31)) & 1) << (to & 31);
      k++;
    }
    setReg(i.d, i.size, r[0], r[1]);
  };
  run[Op.Mulx] = (i) => {
    const v = get(i, i.s, i.size);
    const vh = H;
    if (i.size === 4) {
      const a = S[2 * RDX];
      const lo = Math.imul(a, v);
      setReg(i.v, 4, lo, 0);
      setReg(i.d, 4, upperProduct(a, v, lo), 0);
      return;
    }
    multiply(S[2 * RDX], S[2 * RDX + 1], v, vh);
    setReg(i.v, 8, product[0], product[1]);
    setReg(i.d, 8, product[2], product[3]);
  };
  run[Op.Shiftx] = (i) => {
    const v = get(i, i.s, i.size);
    const vh = H;
    const long = i.size === 8;
    const n = (i.v < 0 ? i.imm : S[2 * i.v]) & (long ? 63 : 31);
    if (!long)
      return setReg(
        i.d,
        4,
        i.aux === Shift.Shl
          ? v << n
          : i.aux === Shift.Shr
            ? v >>> n
            : i.aux === Shift.Sar
              ? v >> n
              : (v >>> n) | (n === 0 ? 0 : v << (32 - n)),
        0,
      );
    const m = n & 31;
    // (What comes over from the other word, if anything does.)
    const down = (a: number, b: number): number =>
      m === 0 ? a : (a >>> m) | (b << (32 - m));
    let r: number;
    let rh: number;
    if (i.aux === Shift.Shl)
      [r, rh] =
        n >= 32
          ? [0, v << m]
          : [v << m, m === 0 ? vh : (vh << m) | (v >>> (32 - m))];
    else if (i.aux === Shift.Ror)
      [r, rh] =
        n >= 32 ? [down(vh, v), down(v, vh)] : [down(v, vh), down(vh, v)];
    else {
      const signs = i.aux === Shift.Sar ? vh >> 31 : 0;
      [r, rh] =
        n >= 32 ? [down(vh, signs), signs] : [down(v, vh), down(vh, signs)];
    }
    setReg(i.d, 8, r, rh);
  };
  run[Op.Cmpxchg16b] = (i) => {
    const lo = address(i);
    const hi = EH;
    if (lo & 15) exception(13);
    writable(lo, hi, 16);
    const t = w(TEMP);
    read128(lo, hi, t);
    const same =
      S[t] === S[2 * RAX] &&
      S[t + 1] === S[2 * RAX + 1] &&
      S[t + 2] === S[2 * RDX] &&
      S[t + 3] === S[2 * RDX + 1];
    if (same) {
      write64(lo, hi, S[2 * RBX], S[2 * RBX + 1]);
      write64((lo + 8) | 0, hi, S[2 * RCX], S[2 * RCX + 1]);
    } else {
      setReg(RAX, 8, S[t], S[t + 1]);
      setReg(RDX, 8, S[t + 2], S[t + 3]);
    }
    setFlags((flags() & ~ZF) | (same ? ZF : 0));
  };
  run[Op.Xgetbv] = () => {
    // (0: what there is, 1: which of that isn't as it begins; all may not be.)
    if (S[2 * RCX] >>> 0 > 1) exception(13);
    setReg(RAX, 4, FEATURES, 0);
    setReg(RDX, 4, 0, 0);
  };
  run[Op.Xsave] = (i) => {
    const lo = address(i);
    const hi = EH;
    if (lo & 63) exception(13);
    const which = S[2 * RAX] & FEATURES;
    writable(lo, hi, 576);
    if (which & 4) writable((lo + 576) | 0, after(lo, 576, hi), 256);
    const area = new Uint8Array(XSAVE_SIZE);
    save(area);
    // (What isn't asked for stays; MXCSR is SSE's or AVX's. Compacted, it's
    // all where it is otherwise, as AVX's is the first.)
    const put = (from: number, to: number): void => {
      for (let k = from; k < to; k++)
        write8((lo + k) | 0, after(lo, k, hi), area[k]);
    };
    if (which & 1) {
      put(0, 24);
      put(32, 160);
    }
    if (which & 6) put(24, 32);
    if (which & 2) put(160, 416);
    if (which & 4) put(576, 832);
    const bv = (lo + 512) | 0;
    const bh = after(lo, 512, hi);
    if (i.aux) {
      write64(bv, bh, which, 0);
      write64((bv + 8) | 0, bh, which, 0x80000000 | 0);
    } else write8(bv, bh, (read8(bv, bh) & ~which) | which);
  };
  run[Op.Xrstor] = (i) => {
    const lo = address(i);
    const hi = EH;
    if (lo & 63) exception(13);
    const which = S[2 * RAX] & FEATURES;
    const area = new Uint8Array(XSAVE_SIZE);
    save(area);
    const have = read8((lo + 512) | 0, after(lo, 512, hi));
    const take = (from: number, to: number, bit: number): void => {
      if (!(which & bit)) return;
      for (let k = from; k < to; k++)
        area[k] = have & bit ? read8((lo + k) | 0, after(lo, k, hi)) : 0;
    };
    take(0, 24, 1);
    take(32, 160, 1);
    // (An FPU as it begins: its control word.)
    if (which & 1 && !(have & 1)) area.set([0x7f, 3], 0);
    take(160, 416, 2);
    take(576, 832, 4);
    if (which & 6)
      for (let k = 24; k < 28; k++)
        area[k] = read8((lo + k) | 0, after(lo, k, hi));
    if (area[26] | area[27]) exception(13);
    restore(area);
  };

  /**
   * Runs code from an instruction of a page's on, until control comes to where
   * there's compiled code, or should be. What's thrown leaves PC at the
   * instruction it's about.
   */
  function walk(
    page: CodePage,
    first: Insn,
    from: number,
    hi: number,
    pageOf: (lo: number, hi: number) => CodePage,
  ): void {
    let i = first;
    let lo = from;
    let jumps = 0;
    nextHi = hi;
    try {
      for (;;) {
        const then = (lo + i.len) | 0;
        next = then;
        if (then >>> 0 < lo >>> 0) nextHi = hi + 1;
        i.ran++;
        switch (i.quick) {
          case 1:
            movRR8(i);
            break;
          case 2:
            movRN8(i);
            break;
          case 3:
            movNR8(i);
            break;
          case 4:
            movRR4(i);
            break;
          case 5:
            movRN4(i);
            break;
          case 6:
            movNR4(i);
            break;
          case 7:
            movRM8(i);
            break;
          case 8:
            movMR8(i);
            break;
          case 9:
            movRM4(i);
            break;
          case 10:
            movMR4(i);
            break;
          case 11:
            movRI(i);
            break;
          case 12:
            lea8(i);
            break;
          case 13:
            lea4(i);
            break;
          case 14:
            pushR(i);
            break;
          case 15:
            popR(i);
            break;
          case 16:
            sumRI8(i);
            break;
          case 17:
            sumRR8(i);
            break;
          case 18:
            sumRI4(i);
            break;
          case 19:
            sumRR4(i);
            break;
          case 20:
            sumRM8(i);
            break;
          case 21:
            cmpRR8(i);
            break;
          case 22:
            cmpRI8(i);
            break;
          case 23:
            cmpRM8(i);
            break;
          case 24:
            cmpRR4(i);
            break;
          case 25:
            cmpRI4(i);
            break;
          case 26:
            cmpMI4(i);
            break;
          case 27:
            cmpMI1(i);
            break;
          case 28:
            cmpRI1(i);
            break;
          case 29:
            testRR8(i);
            break;
          case 30:
            testRR4(i);
            break;
          case 31:
            testRR1(i);
            break;
          case 32:
            bitsRR4(i);
            break;
          case 33:
            bitsRI4(i);
            break;
          case 34:
            bitsRR8(i);
            break;
          case 35:
            bitsRI8(i);
            break;
          case 36:
            movzxM1(i);
            break;
          case 37:
            movzxR1(i);
            break;
          case 38:
            jccE(i);
            break;
          case 39:
            jccNE(i);
            break;
          case 40:
            jcc(i);
            break;
          case 41:
            shiftRI4(i);
            break;
          case 42:
            shiftRI8(i);
            break;
          case 43:
            callTo(i);
            break;
          case 44:
            ret(i);
            break;
          case 45:
            jmp(i);
            break;
          default:
            i.run(i);
        }
        if (next === then && page.live && (then ^ lo) >>> 12 === 0) {
          // (Before it's known: it may go on to a page that can't be read.)
          lo = then;
          if (i.then !== null) i = i.then;
          else {
            const n: Insn = page.insns[then & 4095] ?? page.fetch(then, hi);
            // (One on two pages is another each time.)
            if (n.second < 0) i.then = n;
            i = n;
          }
          continue;
        }
        const was = lo;
        lo = next;
        if (!page.live || nextHi !== hi || ++jumps > 500) break;
        let t: Insn | null;
        if ((next ^ was) >>> 12 !== 0) {
          const home = i.home as CodePage | null;
          if (
            home !== null &&
            home.live &&
            i.to === next &&
            i.era === S[ERA] &&
            hi === 0
          ) {
            page = home;
            t = i.target;
          } else {
            page = pageOf(next, hi);
            t = page.insns[next & 4095] ?? null;
            if (t !== null && hi === 0) {
              i.to = next;
              i.target = t;
              i.home = page;
              i.era = S[ERA];
            }
          }
        } else if (i.to === next) t = i.target;
        else {
          t = page.insns[next & 4095] ?? null;
          if (t !== null) {
            i.to = next;
            i.target = t;
          }
        }
        // (One that isn't known yet, or is on two pages, is left to who called.)
        if (t === null || t.region !== null || t.heat >= threshold) break;
        t.heat++;
        i = t;
      }
    } catch (e) {
      // (Not at each instruction, as that would be a store more.)
      if (past) past = false;
      else {
        S[PC] = lo;
        S[PC + 1] = hi;
      }
      throw e;
    }
    S[PC] = next;
    S[PC + 1] = nextHi;
    S[FUEL] -= 8 * jumps;
  }
  /** Does one instruction of compiled code's, which doesn't jump: false if it failed. */
  function one(i: Insn, lo: number): boolean {
    S[PC] = lo;
    next = (lo + i.len) | 0;
    nextHi = 0;
    try {
      i.run(i);
      return true;
    } catch (e) {
      if (e !== FAULT) throw e;
      return false;
    }
  }
  return {
    handler,
    zeroUppers,
    flags,
    setFlags,
    eflags,
    setEflags,
    save,
    restore,
    condition,
    walk,
    one,
    product,
    multiply,
    multiplySigned,
  };
}
