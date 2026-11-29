// Scalar floating point: F, D, Zfa and Zfhmin. JavaScript's numbers are
// doubles rounded to nearest, so results come from them with the error the
// rounding made, computed exactly (TwoSum, TwoProduct), which single
// precision and the inexact flag need; what that can't do (other rounding
// modes, fused operations, results near overflow and underflow) is done in
// integers.
import { CTX_FFLAGS, CTX_FRM, Exit } from "./cpu";
import type { Cpu } from "./cpu";
import { slowLoad, slowStore } from "./interp";

const NX = 1;
const UF = 2;
const OF = 4;
const DZ = 8;
const NV = 16;

const RNE = 0;
const RTZ = 1;
const RDN = 2;
const RUP = 3;
const RMM = 4;

const S = 0;
const D = 1;
const H = 2;

const f64 = new Float64Array(1);
const bits = new Int32Array(f64.buffer);

function lowBit(x: number): number {
  f64[0] = x;
  return bits[0] & 1;
}
function nextUp(x: number): number {
  if (x === Infinity) return x;
  if (x === 0) return 5e-324;
  f64[0] = x;
  const up = x > 0;
  bits[0] = bits[0] + (up ? 1 : -1);
  if (up ? bits[0] === 0 : bits[0] === -1) bits[1] += up ? 1 : -1;
  return f64[0];
}
const nextDown = (x: number): number => -nextUp(-x);

function raise(cpu: Cpu, flags: number): void {
  cpu.ctx[CTX_FFLAGS >> 2] |= flags;
}

/** a + b's rounding error, where s is the rounded sum. */
function sumError(a: number, b: number, s: number): number {
  const bb = s - a;
  return a - (s - bb) + (b - bb);
}
const SPLIT = 134217729;
/** a * b's rounding error, where p is the rounded product. */
function productError(a: number, b: number, p: number): number {
  const ca = SPLIT * a;
  const ah = ca - (ca - a);
  const al = a - ah;
  const cb = SPLIT * b;
  const bh = cb - (cb - b);
  const bl = b - bh;
  return al * bl - (p - ah * bh - al * bh - ah * bl);
}

/** The rounding mode of an instruction; -1 if it's reserved. */
function mode(cpu: Cpu, ins: number): number {
  let rm = (ins >>> 12) & 7;
  if (rm === 7) rm = cpu.ctx[CTX_FRM >> 2];
  return rm > 4 ? -1 : rm;
}

// ------------------------------------------------------------ exactly
//
// Values as integers times powers of two, for what doubles can't do: fused
// operations, directed roundings, results near overflow and underflow.

let dm = 0n;
let de = 0;
/** |x| = dm * 2^de, for a finite x. */
function decompose(x: number): void {
  f64[0] = x;
  const hi = bits[1];
  const e = (hi >>> 20) & 2047;
  const m = (BigInt(hi & 0xfffff) << 32n) | BigInt(bits[0] >>> 0);
  dm = e === 0 ? m : m | 0x10000000000000n;
  de = (e === 0 ? 1 : e) - 1075;
}
const negative = (x: number): boolean => x < 0 || Object.is(x, -0);

function bitLength(m: bigint): number {
  let n = 0;
  while (m >= 0x100000000n) {
    m >>= 32n;
    n += 32;
  }
  return n + 32 - Math.clz32(Number(m));
}

/** m * 2^e (and a bit more, if `sticky`; m then has bits to spare), m > 0, rounded to a double or single, raising what rounding raises. */
function roundExact(cpu: Cpu, single: boolean, neg: boolean, m: bigint, e: number, sticky: boolean, rm: number): number {
  const p = single ? 24 : 53;
  const emin = single ? -149 : -1074;
  const emax = single ? 127 : 1023;
  const length = bitLength(m);
  /** m * 2^e as an integer times 2^lsb. */
  const at = (lsb: number): bigint => {
    const shift = lsb - e;
    if (shift <= 0) {
      inexact = sticky;
      return m << BigInt(-shift);
    }
    const q = m >> BigInt(shift);
    const rem = m - (q << BigInt(shift));
    const half = 1n << BigInt(shift - 1);
    inexact = sticky || rem !== 0n;
    const tie = rem === half && !sticky;
    const above = rem > half || (rem === half && sticky);
    let up = false;
    if (rm === RNE) up = above || (tie && (q & 1n) === 1n);
    else if (rm === RMM) up = above || tie;
    else if (rm === RDN) up = inexact && neg;
    else if (rm === RUP) up = inexact && !neg;
    return up ? q + 1n : q;
  };
  let inexact = false;
  const unbounded = e + length - p;
  let q = at(Math.max(unbounded, emin));
  const lsb = Math.max(unbounded, emin);
  const rounded = inexact;
  let flags = rounded ? NX : 0;
  if (rounded && unbounded < emin) {
    // Tiny, unless rounding to full precision reaches the smallest normal.
    if (at(unbounded) < 1n << BigInt(p) || unbounded + 1 < emin) flags |= UF;
  }
  if (bitLength(q) > p) q = 1n << BigInt(p);
  let r = Number(q) * 2 ** lsb;
  if (bitLength(q) + lsb - 1 > emax) {
    flags |= OF | NX;
    const toMax = rm === RTZ || (rm === RDN && !neg) || (rm === RUP && neg);
    r = toMax ? (single ? 3.4028234663852886e38 : 1.7976931348623157e308) : Infinity;
  }
  if (flags !== 0) raise(cpu, flags);
  return neg ? -r : r;
}

/** a * b + c, finite. */
function exactFma(cpu: Cpu, single: boolean, a: number, b: number, c: number, rm: number): number {
  decompose(a);
  let pm = dm;
  let pe = de;
  decompose(b);
  pm *= dm;
  pe += de;
  const pneg = negative(a) !== negative(b);
  decompose(c);
  let cm = dm;
  const cneg = negative(c);
  if (pm === 0n && cm === 0n) return pneg === cneg ? (pneg ? -0 : 0) : rm === RDN ? -0 : 0;
  const e = Math.min(pe, de);
  pm <<= BigInt(pe - e);
  cm <<= BigInt(de - e);
  const sum = (pneg ? -pm : pm) + (cneg ? -cm : cm);
  if (sum === 0n) return rm === RDN ? -0 : 0;
  return roundExact(cpu, single, sum < 0n, sum < 0n ? -sum : sum, e, false, rm);
}

/** a / b, both finite and not 0. */
function exactDivide(cpu: Cpu, single: boolean, a: number, b: number, rm: number): number {
  decompose(a);
  const am = dm << 120n;
  const ae = de - 120;
  decompose(b);
  const q = am / dm;
  return roundExact(cpu, single, negative(a) !== negative(b), q, ae - de, q * dm !== am, rm);
}

/** The square root of a > 0, finite. */
function exactSqrt(cpu: Cpu, single: boolean, a: number, rm: number): number {
  decompose(a);
  let m = dm;
  let e = de;
  if (e & 1) {
    m <<= 1n;
    e--;
  }
  m <<= 120n;
  e -= 120;
  // Newton's, from a double's estimate.
  const length = bitLength(m);
  let r = 1n << BigInt((length + 1) >> 1);
  for (;;) {
    const n = (r + m / r) >> 1n;
    if (n >= r) break;
    r = n;
  }
  return roundExact(cpu, single, false, r, e / 2, r * r !== m, rm);
}

/** Whether x's exponent is far from both ends of what the error computations can do. */
const moderate = (x: number): boolean => {
  const a = Math.abs(x);
  return a < 2.5822498780869086e120 && a > 3.872591914849318e-121;
};
const moderate32 = (x: number): boolean => {
  const a = Math.abs(x);
  return a < 1.329227995784916e36 && a > 7.52316384526264e-37;
};

/** The double d, exact but for an error e of which only whether it's 0 matters, as a result to nearest (well within range). */
function nearest(cpu: Cpu, single: boolean, d: number, e: number): number {
  if (!single) {
    if (e !== 0) raise(cpu, NX);
    return d;
  }
  // To odd first, so that rounding again can't go wrong.
  let o = d;
  if (e !== 0 && lowBit(d) === 0) o = e > 0 ? nextUp(d) : nextDown(d);
  const r = Math.fround(o);
  if (e !== 0 || r !== o) raise(cpu, NX);
  return r;
}

// ------------------------------------------------------------ registers

/** Register r as a number of the format; `signaling` then says whether it's a signaling NaN. */
let signaling = false;
function read(cpu: Cpu, r: number, fmt: number): number {
  signaling = false;
  if (fmt === D) {
    const v = cpu.f64[r];
    if (v !== v) signaling = (cpu.f[2 * r + 1] & 0x80000) === 0;
    return v;
  }
  if (cpu.f[2 * r + 1] !== -1) return NaN;
  if (fmt === S) {
    const v = cpu.f32[2 * r];
    if (v !== v) signaling = (cpu.f[2 * r] & 0x400000) === 0;
    return v;
  }
  const h = cpu.f[2 * r];
  if (h >>> 16 !== 0xffff) return NaN;
  const v = fromHalf(h & 0xffff);
  if (v !== v) signaling = (h & 0x200) === 0;
  return v;
}
function write(cpu: Cpu, r: number, fmt: number, v: number): void {
  const f = cpu.f;
  if (fmt === D) {
    if (v !== v) {
      f[2 * r] = 0;
      f[2 * r + 1] = 0x7ff80000;
    } else cpu.f64[r] = v;
    return;
  }
  if (v !== v) f[2 * r] = fmt === S ? 0x7fc00000 : 0xffff7e00 | 0;
  else if (fmt === S) cpu.f32[2 * r] = v;
  else f[2 * r] = 0xffff0000 | toHalf(v);
  f[2 * r + 1] = -1;
}

function fromHalf(h: number): number {
  const e = (h >> 10) & 31;
  const m = h & 1023;
  const s = h & 0x8000 ? -1 : 1;
  if (e === 0) return s * m * 5.960464477539063e-8;
  if (e === 31) return m === 0 ? s * Infinity : NaN;
  return s * (1024 + m) * 2 ** (e - 25);
}
/** A number that is a half exactly (or infinite) as its bits. */
function toHalf(v: number): number {
  const s = v < 0 || Object.is(v, -0) ? 0x8000 : 0;
  const a = Math.abs(v);
  if (a === Infinity) return s | 0x7c00;
  if (a < 6.103515625e-5) return s | (a / 5.960464477539063e-8);
  let e = Math.floor(Math.log2(a));
  if (2 ** e > a) e--;
  if (2 ** (e + 1) <= a) e++;
  return s | (((e + 15) << 10) + (a / 2 ** e - 1) * 1024);
}
/** A number rounded to half precision. */
function roundHalf(cpu: Cpu, v: number, rm: number): number {
  const a = Math.abs(v);
  if (a === 0 || a === Infinity) return v;
  let e = Math.floor(Math.log2(a));
  if (2 ** e > a) e--;
  if (2 ** (e + 1) <= a) e++;
  const unit = 2 ** (Math.max(e, -14) - 10);
  const r = integer(v / unit, rm) * unit;
  if (r !== v) raise(cpu, NX | (a < 6.103515625e-5 && Math.abs(r) < 6.103515625e-5 ? UF : 0));
  if (Math.abs(r) >= 65536) {
    raise(cpu, OF | NX);
    const toMax = rm === RTZ || (rm === RDN && v > 0) || (rm === RUP && v < 0);
    return toMax ? Math.sign(v) * 65504 : Math.sign(v) * Infinity;
  }
  return r === 0 && v < 0 ? -0 : r;
}

/** x rounded to an integer by `rm`. */
function integer(x: number, rm: number): number {
  switch (rm) {
    case RTZ:
      return Math.trunc(x);
    case RDN:
      return Math.floor(x);
    case RUP:
      return Math.ceil(x);
    case RMM: {
      const t = Math.trunc(x);
      return Math.abs(x - t) >= 0.5 ? t + Math.sign(x) : t;
    }
    default: {
      const f = Math.floor(x);
      const frac = x - f;
      if (frac < 0.5) return f;
      if (frac > 0.5) return f + 1;
      return f % 2 === 0 ? f : f + 1;
    }
  }
}

// ------------------------------------------------------------ instructions

export function fpLoadStore(cpu: Cpu, ins: number): Exit {
  const store = (ins & 0x20) !== 0;
  const f3 = (ins >>> 12) & 7;
  const rs1 = (ins >>> 14) & 62;
  const imm = store ? ((ins >> 25) << 5) | ((ins >>> 7) & 31) : ins >> 20;
  const x = cpu.x;
  const lo = (x[rs1] + imm) | 0;
  const hi = (x[rs1 + 1] + (imm >> 31) + (lo >>> 0 < imm >>> 0 ? 1 : 0)) | 0;
  const width = 1 << f3;
  const f = cpu.f;
  if (store) {
    const r = (ins >>> 20) & 31;
    return slowStore(cpu, lo, hi, width, f[2 * r], f[2 * r + 1]) ? Exit.Fuel : Exit.Fault;
  }
  const r = (ins >>> 7) & 31;
  if (!slowLoad(cpu, lo, hi, width)) return Exit.Fault;
  f[2 * r] = width === 2 ? cpu.lo | 0xffff0000 : cpu.lo;
  f[2 * r + 1] = width === 8 ? cpu.hi : -1;
  return Exit.Fuel;
}

/** a * b + c, rounded once; not NaN in, and not infinity times 0. */
export function fma(cpu: Cpu, single: boolean, a: number, b: number, c: number, rm: number): number {
  if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c)) {
    if (Number.isFinite(a) && Number.isFinite(b)) return c;
    return a * b + c; // infinite, or inf - inf
  }
  if (single && rm === RNE) {
    // The product of two singles is exact.
    const p = a * b;
    const s = p + c;
    if (moderate32(s)) return nearest(cpu, true, s, sumError(p, c, s));
  }
  return exactFma(cpu, single, a, b, c, rm);
}

export function fusedOp(cpu: Cpu, ins: number): Exit {
  const fmt = (ins >>> 25) & 3;
  const rm = mode(cpu, ins);
  if (fmt > 1 || rm < 0) return Exit.Illegal;
  const a = read(cpu, (ins >>> 15) & 31, fmt);
  let snan = signaling;
  const b = read(cpu, (ins >>> 20) & 31, fmt);
  snan = snan || signaling;
  const c = read(cpu, ins >>> 27, fmt);
  snan = snan || signaling;
  const op = (ins >>> 2) & 3;
  const invalid = (Math.abs(a) === Infinity && b === 0) || (a === 0 && Math.abs(b) === Infinity);
  if (snan || invalid) raise(cpu, NV);
  // madd: a*b+c, msub: a*b-c, nmsub: -a*b+c, nmadd: -a*b-c.
  let r: number;
  if (a !== a || b !== b || c !== c || invalid) r = NaN;
  else {
    r = fma(cpu, fmt === S, op >= 2 ? -a : a, b, op === 1 ? -c : op === 3 ? -c : c, rm);
    if (r !== r) raise(cpu, NV);
  }
  write(cpu, (ins >>> 7) & 31, fmt, r);
  return Exit.Fuel;
}

/** a op b (0 add, 2 multiply, 3 divide), rounded: anything in. */
export function arithmetic(cpu: Cpu, single: boolean, op: number, a: number, b: number, rm: number): number {
  const r = op === 0 ? a + b : op === 2 ? a * b : a / b;
  if (r !== r) {
    if (a === a && b === b) raise(cpu, NV);
    return NaN;
  }
  if (!Number.isFinite(a) || !Number.isFinite(b)) return r;
  if (op === 3 && b === 0) {
    raise(cpu, DZ);
    return r;
  }
  if (op !== 0 && (a === 0 || b === 0)) return r;
  if (op === 0 && a === 0 && b === 0) return rm === RDN && Object.is(a, 0) !== Object.is(b, 0) ? -0 : r;
  if (rm === RNE && (single ? moderate32(r) : moderate(r))) {
    if (op === 0) return nearest(cpu, single, r, sumError(a, b, r));
    if (moderate(a) && moderate(b)) {
      if (op === 2) return nearest(cpu, single, r, single ? 0 : productError(a, b, r));
      const p = r * b;
      const rem = a - p - productError(r, b, p);
      return nearest(cpu, single, r, b > 0 ? rem : -rem);
    }
  }
  if (op === 3) return exactDivide(cpu, single, a, b, rm);
  return op === 0 ? exactFma(cpu, single, a, 1, b, rm) : exactFma(cpu, single, a, b, negative(a) !== negative(b) ? -0 : 0, rm);
}

export function squareRoot(cpu: Cpu, single: boolean, a: number, rm: number): number {
  const r = Math.sqrt(a);
  if (!Number.isFinite(r) || r === 0) return r;
  if (rm === RNE && (single ? moderate32(r) : moderate(r))) {
    const p = r * r;
    return nearest(cpu, single, r, a - p - productError(r, r, p));
  }
  return exactSqrt(cpu, single, a, rm);
}

/** A double as a single. */
export function narrow(cpu: Cpu, a: number, rm: number): number {
  if (a === 0 || !Number.isFinite(a)) return a;
  decompose(a);
  return roundExact(cpu, true, a < 0, dm, de, false, rm);
}

const FLI = [
  -1, 0, 1.52587890625e-5, 3.0517578125e-5, 0.00390625, 0.0078125, 0.0625, 0.125, 0.25, 0.3125, 0.375, 0.4375, 0.5, 0.625, 0.75, 0.875, 1, 1.25, 1.5, 1.75, 2,
  2.5, 3, 4, 8, 16, 128, 256, 32768, 65536, Infinity, NaN,
];

/** a as an integer: 0 w, 1 wu, 2 l, 3 lu; into cpu.lo, cpu.hi. */
export function toInteger(cpu: Cpu, v: number, kind: number, rm: number): void {
  const r = v === v ? integer(v, rm) : NaN;
  const [min, max] = kind === 0 ? [-2147483648, 2147483647] : kind === 1 ? [0, 4294967295] : kind === 2 ? [-9223372036854775808, 9223372036854775807] : [0, 18446744073709551615];
  const high = kind === 2 || kind === 3 ? r >= max : r > max;
  if (!(r === r) || r < min || high) {
    raise(cpu, NV);
    const top = !(r === r) || high;
    switch (kind) {
      case 0:
        cpu.lo = top ? 0x7fffffff : -2147483648;
        cpu.hi = cpu.lo >> 31;
        break;
      case 1:
        cpu.lo = top ? -1 : 0;
        cpu.hi = cpu.lo >> 31;
        break;
      case 2:
        cpu.lo = top ? -1 : 0;
        cpu.hi = top ? 0x7fffffff : -2147483648;
        break;
      default:
        cpu.lo = cpu.hi = top ? -1 : 0;
    }
    return;
  }
  if (r !== v) raise(cpu, NX);
  if (kind < 2) {
    cpu.lo = r | 0;
    cpu.hi = cpu.lo >> 31;
  } else {
    const hi = Math.floor(r / 4294967296);
    cpu.hi = hi | 0;
    cpu.lo = (r - hi * 4294967296) | 0;
  }
}

export function fpOp(cpu: Cpu, ins: number): Exit {
  const f5 = ins >>> 27;
  const fmt = (ins >>> 25) & 3;
  const f3 = (ins >>> 12) & 7;
  const rd = (ins >>> 7) & 31;
  const rs1 = (ins >>> 15) & 31;
  const rs2 = (ins >>> 20) & 31;
  const x = cpu.x;
  const f = cpu.f;
  if (fmt === 3) return Exit.Illegal;
  if (fmt === H && f5 !== 0x08 && f5 !== 0x1c && f5 !== 0x1e) return Exit.Illegal;
  const single = fmt === S;
  const setInt = (v: number): void => {
    x[2 * rd] = v;
    x[2 * rd + 1] = v >> 31;
  };
  switch (f5) {
    case 0x00:
    case 0x01:
    case 0x02:
    case 0x03: {
      const rm = mode(cpu, ins);
      if (rm < 0) return Exit.Illegal;
      const a = read(cpu, rs1, fmt);
      const s1 = signaling;
      let b = read(cpu, rs2, fmt);
      if (s1 || signaling) raise(cpu, NV);
      if (f5 === 1) b = -b;
      write(cpu, rd, fmt, arithmetic(cpu, single, f5 === 1 ? 0 : f5, a, b, rm));
      return Exit.Fuel;
    }
    case 0x0b: {
      const rm = mode(cpu, ins);
      if (rm < 0 || rs2 !== 0) return Exit.Illegal;
      const a = read(cpu, rs1, fmt);
      if (signaling || a < 0) raise(cpu, NV);
      write(cpu, rd, fmt, squareRoot(cpu, single, a, rm));
      return Exit.Fuel;
    }
    case 0x04: {
      // Sign injection, on bits (a single that isn't boxed is the canonical NaN).
      if (f3 > 2) return Exit.Illegal;
      if (fmt === D) {
        const sign = f[2 * rs2 + 1] & 0x80000000;
        const lo = f[2 * rs1];
        const hi = f[2 * rs1 + 1];
        f[2 * rd] = lo;
        f[2 * rd + 1] = f3 === 0 ? (hi & 0x7fffffff) | sign : f3 === 1 ? (hi & 0x7fffffff) | (sign ^ 0x80000000) : hi ^ sign;
      } else {
        const a = f[2 * rs1 + 1] === -1 ? f[2 * rs1] : 0x7fc00000;
        const sign = (f[2 * rs2 + 1] === -1 ? f[2 * rs2] : 0x7fc00000) & 0x80000000;
        f[2 * rd] = f3 === 0 ? (a & 0x7fffffff) | sign : f3 === 1 ? (a & 0x7fffffff) | (sign ^ 0x80000000) : a ^ sign;
        f[2 * rd + 1] = -1;
      }
      return Exit.Fuel;
    }
    case 0x05: {
      if (f3 > 3) return Exit.Illegal;
      const a = read(cpu, rs1, fmt);
      const s1 = signaling;
      const b = read(cpu, rs2, fmt);
      if (s1 || signaling) raise(cpu, NV);
      let r: number;
      if (a !== a || b !== b) r = f3 > 1 ? NaN : a !== a ? b : a;
      else r = (f3 & 1) === 0 ? Math.min(a, b) : Math.max(a, b);
      write(cpu, rd, fmt, r);
      return Exit.Fuel;
    }
    case 0x14: {
      const a = read(cpu, rs1, fmt);
      const s1 = signaling;
      const b = read(cpu, rs2, fmt);
      const nan = a !== a || b !== b;
      const quiet = f3 === 2 || f3 === 4 || f3 === 5;
      if (nan && (!quiet || s1 || signaling)) raise(cpu, NV);
      switch (f3) {
        case 0:
        case 4:
          setInt(a <= b ? 1 : 0);
          break;
        case 1:
        case 5:
          setInt(a < b ? 1 : 0);
          break;
        case 2:
          setInt(a === b ? 1 : 0);
          break;
        default:
          return Exit.Illegal;
      }
      return Exit.Fuel;
    }
    case 0x18: {
      const a = read(cpu, rs1, fmt);
      if (rs2 === 8 && fmt === D && f3 === RTZ) {
        // fcvtmod.w.d: modulo 2^32.
        const t = Math.trunc(a);
        const fits = t >= -2147483648 && t <= 2147483647;
        if (!fits) raise(cpu, NV);
        else if (t !== a) raise(cpu, NX);
        setInt(Number.isFinite(a) ? Number(BigInt.asIntN(32, BigInt(t))) : 0);
        return Exit.Fuel;
      }
      const rm = mode(cpu, ins);
      if (rm < 0 || rs2 > 3) return Exit.Illegal;
      toInteger(cpu, a, rs2, rm);
      x[2 * rd] = cpu.lo;
      x[2 * rd + 1] = cpu.hi;
      return Exit.Fuel;
    }
    case 0x1a: {
      const rm = mode(cpu, ins);
      if (rm < 0 || rs2 > 3) return Exit.Illegal;
      const lo = x[2 * rs1];
      const hi = x[2 * rs1 + 1];
      let top: number;
      if (rs2 === 0) top = lo;
      else if (rs2 === 1) top = lo >>> 0;
      else top = (rs2 === 2 ? hi : hi >>> 0) * 4294967296;
      const low = rs2 < 2 ? 0 : lo >>> 0;
      write(cpu, rd, fmt, arithmetic(cpu, single, 0, top, low, rm));
      return Exit.Fuel;
    }
    case 0x08: {
      if (rs2 === 4 || rs2 === 5) {
        // fround, froundnx
        const rm = mode(cpu, ins);
        if (rm < 0 || fmt === H) return Exit.Illegal;
        const a = read(cpu, rs1, fmt);
        if (signaling) raise(cpu, NV);
        let r = a;
        if (Math.abs(a) < 4503599627370496) {
          r = integer(a, rm);
          if (r === 0 && (a < 0 || Object.is(a, -0))) r = -0;
          if (rs2 === 5 && r !== a) raise(cpu, NX);
        }
        write(cpu, rd, fmt, r);
        return Exit.Fuel;
      }
      const rm = mode(cpu, ins);
      if (rm < 0 || rs2 > 2 || rs2 === fmt) return Exit.Illegal;
      const a = read(cpu, rs1, rs2);
      if (signaling) raise(cpu, NV);
      let r = a;
      if (a === a && Number.isFinite(a)) {
        if (fmt === S && rs2 === D) r = narrow(cpu, a, rm);
        else if (fmt === H) r = roundHalf(cpu, a, rm);
      }
      write(cpu, rd, fmt, r);
      return Exit.Fuel;
    }
    case 0x1c: {
      if (rs2 !== 0) return Exit.Illegal;
      if (f3 === 0) {
        x[2 * rd] = fmt === H ? (f[2 * rs1] << 16) >> 16 : f[2 * rs1];
        x[2 * rd + 1] = fmt === D ? f[2 * rs1 + 1] : x[2 * rd] >> 31;
        return Exit.Fuel;
      }
      if (f3 !== 1 || fmt === H) return Exit.Illegal;
      const a = read(cpu, rs1, fmt);
      let c: number;
      if (a !== a) c = signaling ? 8 : 9;
      else {
        const neg = a < 0 || Object.is(a, -0);
        const m = Math.abs(a);
        const kind = m === Infinity ? 0 : m === 0 ? 3 : m < (single ? 1.1754943508222875e-38 : 2.2250738585072014e-308) ? 2 : 1;
        c = neg ? kind : 7 - kind;
      }
      x[2 * rd] = 1 << c;
      x[2 * rd + 1] = 0;
      return Exit.Fuel;
    }
    case 0x1e: {
      if (f3 !== 0) return Exit.Illegal;
      if (rs2 === 1 && fmt !== H) {
        write(cpu, rd, fmt, rs1 === 1 ? (single ? 1.1754943508222875e-38 : 2.2250738585072014e-308) : FLI[rs1]);
        return Exit.Fuel;
      }
      if (rs2 !== 0) return Exit.Illegal;
      f[2 * rd] = fmt === H ? x[2 * rs1] | 0xffff0000 : x[2 * rs1];
      f[2 * rd + 1] = fmt === D ? x[2 * rs1 + 1] : -1;
      return Exit.Fuel;
    }
  }
  return Exit.Illegal;
}

export { RNE, RTZ, RDN, RUP, RMM, NV, fromHalf, integer, raise, roundHalf, toHalf };
