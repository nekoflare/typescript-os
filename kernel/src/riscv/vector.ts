// The vector extension (V 1.0), Zvbb, Zvfhmin and Zvkt, with VLEN 128.
// Elements of 8 to 32 bits are numbers, of 64 bits BigInts. Agnostic tail
// and masked-off elements keep their values. What the specification calls
// reserved mostly does something harmless rather than being illegal.
import { CTX_FRM, CTX_VL, CTX_VSTART, CTX_VTYPE, CTX_VXRM, CTX_VXSAT, Exit, VLENB } from "./cpu";
import type { Cpu } from "./cpu";
import { NV, RTZ, arithmetic, fma, fromHalf, integer, narrow, raise, roundHalf, squareRoot, toHalf, toInteger } from "./fp";
import { slowLoad, slowStore } from "./interp";

// The state of the instruction being run.
let cpu_: Cpu;
let V8: Uint8Array;
let V16: Uint16Array;
let V32: Int32Array;
let F32: Float32Array;
let F64: Float64Array;
let sew = 8;
/** LMUL in eighths. */
let lmul8 = 8;
let vl = 0;
let vstart = 0;
let masked = false;

function begin(cpu: Cpu, ins: number): boolean {
  const c = cpu.ctx;
  const vtype = c[CTX_VTYPE >> 2];
  if (vtype < 0) return false;
  cpu_ = cpu;
  V8 = cpu.v8;
  V16 = new Uint16Array(V8.buffer, V8.byteOffset, 256);
  V32 = new Int32Array(V8.buffer, V8.byteOffset, 128);
  F32 = new Float32Array(V8.buffer, V8.byteOffset, 128);
  F64 = new Float64Array(V8.buffer, V8.byteOffset, 64);
  sew = 8 << ((vtype >> 3) & 7);
  const l = vtype & 7;
  lmul8 = l < 4 ? 8 << l : 8 >> (8 - l);
  vl = c[CTX_VL >> 2];
  vstart = c[CTX_VSTART >> 2];
  masked = ((ins >> 25) & 1) === 0;
  return true;
}
function done(): Exit {
  cpu_.ctx[CTX_VSTART >> 2] = 0;
  return Exit.Fuel;
}
const active = (i: number): boolean => !masked || ((V8[i >> 3] >> (i & 7)) & 1) !== 0;
const maskBit = (reg: number, i: number): number => (V8[reg * VLENB + (i >> 3)] >> (i & 7)) & 1;

// Elements: of register group `reg`, number i, `w` bits wide.
function getU(reg: number, i: number, w: number): number {
  if (w === 8) return V8[reg * 16 + i];
  if (w === 16) return V16[reg * 8 + i];
  return V32[reg * 4 + i] >>> 0;
}
function getS(reg: number, i: number, w: number): number {
  if (w === 8) return (V8[reg * 16 + i] << 24) >> 24;
  if (w === 16) return (V16[reg * 8 + i] << 16) >> 16;
  return V32[reg * 4 + i];
}
const getN = (reg: number, i: number, w: number, signed: boolean): number => (signed ? getS(reg, i, w) : getU(reg, i, w));
function putN(reg: number, i: number, w: number, v: number): void {
  if (w === 8) V8[reg * 16 + i] = v;
  else if (w === 16) V16[reg * 8 + i] = v;
  else V32[reg * 4 + i] = v;
}
function getB(reg: number, i: number, w: number, signed: boolean): bigint {
  if (w < 64) return BigInt(getN(reg, i, w, signed));
  const k = reg * 4 + 2 * i;
  return (BigInt(signed ? V32[k + 1] : V32[k + 1] >>> 0) << 32n) | BigInt(V32[k] >>> 0);
}
function putB(reg: number, i: number, w: number, v: bigint): void {
  if (w < 64) {
    putN(reg, i, w, Number(BigInt.asIntN(32, v)));
    return;
  }
  const k = reg * 4 + 2 * i;
  V32[k] = Number(BigInt.asIntN(32, v));
  V32[k + 1] = Number(BigInt.asIntN(32, v >> 32n));
}

// ------------------------------------------------------------ configuration

const VILL = 0x80000000 | 0;

/** Sets vtype and vl; the new vl. */
function configure(cpu: Cpu, vtype: number, high: boolean, avl: number | null): number {
  const c = cpu.ctx;
  const s = (vtype >> 3) & 7;
  const l = vtype & 7;
  const lm = l < 4 ? 8 << l : 8 >> (8 - l);
  const width = 8 << s;
  // Elements must fit: SEW <= LMUL * ELEN for fractional LMUL.
  if (high || vtype >>> 8 !== 0 || s > 3 || l === 4 || (lm < 8 && width * 8 > lm * 64)) {
    c[CTX_VTYPE >> 2] = VILL;
    c[CTX_VL >> 2] = 0;
    c[CTX_VSTART >> 2] = 0;
    return 0;
  }
  const max = (16 * lm) / width;
  let n = avl === null ? c[CTX_VL >> 2] : Math.min(avl, max);
  if (avl === null && n > max) n = max;
  c[CTX_VTYPE >> 2] = vtype;
  c[CTX_VL >> 2] = n;
  c[CTX_VSTART >> 2] = 0;
  return n;
}

function config(cpu: Cpu, ins: number): Exit {
  const x = cpu.x;
  const rd = (ins >>> 7) & 31;
  const rs1 = (ins >>> 15) & 31;
  const rs2 = (ins >>> 20) & 31;
  const requested = (): number | null => {
    if (rs1 === 0) return rd === 0 ? null : 1 << 30;
    const hi = x[2 * rs1 + 1];
    return hi !== 0 ? 1 << 30 : Math.min(x[2 * rs1] >>> 0, 1 << 30);
  };
  let n: number;
  if (ins >>> 30 === 3) n = configure(cpu, (ins >>> 20) & 0x3ff, false, rs1); // vsetivli
  else if (ins >>> 31 === 0) n = configure(cpu, (ins >>> 20) & 0x7ff, false, requested()); // vsetvli
  else if (ins >>> 25 === 0x40) n = configure(cpu, x[2 * rs2], x[2 * rs2 + 1] !== 0 || x[2 * rs2] < 0, requested()); // vsetvl
  else return Exit.Illegal;
  x[2 * rd] = n;
  x[2 * rd + 1] = 0;
  return Exit.Fuel;
}

// ------------------------------------------------------------ loads and stores

export function vectorLoadStore(cpu: Cpu, ins: number): Exit {
  const store = (ins & 0x20) !== 0;
  const f3 = (ins >>> 12) & 7;
  const eew = f3 === 0 ? 8 : 8 << (f3 - 4);
  if (f3 !== 0 && f3 < 5) return Exit.Illegal;
  if ((ins >>> 28) & 1) return Exit.Illegal;
  const nf = (ins >>> 29) + 1;
  const mop = (ins >>> 26) & 3;
  const rs1 = (ins >>> 15) & 31;
  const rs2 = (ins >>> 20) & 31;
  const vd = (ins >>> 7) & 31;
  const x = cpu.x;
  const baseLo = x[2 * rs1];
  const baseHi = x[2 * rs1 + 1];
  const c = cpu.ctx;
  const bytes = eew >> 3;

  /** One element of `n` bytes at base + offset. */
  const transfer = (reg: number, i: number, n: number, offLo: number, offHi: number): boolean => {
    const lo = (baseLo + offLo) | 0;
    const hi = (baseHi + offHi + (lo >>> 0 < offLo >>> 0 ? 1 : 0)) | 0;
    const at = reg * VLENB + i * n;
    if (store) {
      let a = 0;
      let b = 0;
      for (let k = 0; k < n; k++) {
        if (k < 4) a |= cpu.v8[at + k] << (8 * k);
        else b |= cpu.v8[at + k] << (8 * (k - 4));
      }
      return slowStore(cpu, lo, hi, n, a, b);
    }
    if (!slowLoad(cpu, lo, hi, n)) return false;
    for (let k = 0; k < n; k++) cpu.v8[at + k] = k < 4 ? cpu.lo >>> (8 * k) : cpu.hi >>> (8 * (k - 4));
    return true;
  };
  const fault = (i: number): Exit => {
    c[CTX_VSTART >> 2] = i;
    return Exit.Fault;
  };

  if (mop === 0 && (rs2 === 8 || rs2 === 11)) {
    // Whole registers, and masks: bytes, whatever vtype says.
    let n: number;
    if (rs2 === 8) {
      if (nf !== 1 && nf !== 2 && nf !== 4 && nf !== 8) return Exit.Illegal;
      n = (nf * VLENB) / bytes;
    } else {
      if (c[CTX_VTYPE >> 2] < 0 || f3 !== 0) return Exit.Illegal;
      n = (c[CTX_VL >> 2] + 7) >> 3;
    }
    for (let i = c[CTX_VSTART >> 2]; i < n; i++) if (!transfer(vd, i, bytes, i * bytes, 0)) return fault(i);
    c[CTX_VSTART >> 2] = 0;
    return Exit.Fuel;
  }
  if (mop === 0 && rs2 !== 0 && !(rs2 === 16 && !store)) return Exit.Illegal;
  if (!begin(cpu, ins)) return Exit.Illegal;
  if (mop === 0 || mop === 2) {
    const emul8 = (eew * lmul8) / sew;
    if (emul8 < 1 || emul8 > 64) return Exit.Illegal;
    const regs = Math.max(1, emul8 >> 3);
    if (vd % regs !== 0 || vd + nf * regs > 32) return Exit.Illegal;
    const strideLo = mop === 2 ? x[2 * rs2] : nf * bytes;
    const strideHi = mop === 2 ? x[2 * rs2 + 1] : 0;
    const unit = mop === 0;
    for (let i = vstart; i < vl; i++) {
      if (!active(i)) continue;
      // i * stride, in 64 bits (strides are small numbers or their negations, or wrap).
      let lo: number;
      let hi: number;
      if (unit) {
        lo = i * strideLo;
        hi = 0;
      } else {
        const t = (strideLo >>> 0) * i;
        lo = t | 0;
        hi = (Math.floor(t / 4294967296) + Math.imul(strideHi, i)) | 0;
      }
      for (let f = 0; f < nf; f++) {
        const ol = (lo + f * bytes) | 0;
        const oh = (hi + (ol >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
        if (!transfer(vd + f * regs, i, bytes, ol, oh)) {
          if (unit && rs2 === 16 && i > 0) {
            // Fault-only-first: what came before is the result.
            c[CTX_VL >> 2] = i;
            return done();
          }
          return fault(i);
        }
      }
    }
    return done();
  }
  // Indexed: the index's width is the instruction's, the data's SEW.
  const regs = Math.max(1, lmul8 >> 3);
  if (vd % regs !== 0 || vd + nf * regs > 32) return Exit.Illegal;
  const n = sew >> 3;
  for (let i = vstart; i < vl; i++) {
    if (!active(i)) continue;
    let lo: number;
    let hi = 0;
    if (eew === 64) {
      lo = V32[rs2 * 4 + 2 * i];
      hi = V32[rs2 * 4 + 2 * i + 1];
    } else lo = getU(rs2, i, eew) | 0;
    for (let f = 0; f < nf; f++) {
      const ol = (lo + f * n) | 0;
      const oh = (hi + (ol >>> 0 < lo >>> 0 ? 1 : 0)) | 0;
      if (!transfer(vd + f * regs, i, n, ol, oh)) return fault(i);
    }
  }
  return done();
}

// ------------------------------------------------------------ integer operations

/** An operation on two elements: on numbers (for widths up to `upTo`), on BigInts. */
type Binary = { signed: boolean; upTo: number; n: (a: number, b: number) => number; b: (a: bigint, b: bigint) => bigint };

function roundN(v: number, d: number): number {
  if (d === 0) return v;
  const unit = 2 ** d;
  const q = Math.floor(v / unit);
  const low = v - q * unit;
  return q + increment(low >= unit / 2, low !== 0, low !== 0 && low !== unit / 2, q % 2 !== 0);
}
function roundB(v: bigint, d: number): bigint {
  if (d === 0) return v;
  const q = v >> BigInt(d);
  const low = v - (q << BigInt(d));
  const half = 1n << BigInt(d - 1);
  return q + BigInt(increment(low >= half, low !== 0n, low !== 0n && low !== half, (q & 1n) === 1n));
}
/** vxrm's increment, for a discarded part at least a half, not 0, neither 0 nor exactly a half; and whether the result is odd. */
function increment(half: boolean, any: boolean, notTie: boolean, odd: boolean): number {
  switch (cpu_.ctx[CTX_VXRM >> 2]) {
    case 0:
      return half ? 1 : 0;
    case 1:
      return half && (notTie || odd) ? 1 : 0;
    case 2:
      return 0;
    default:
      return !odd && any ? 1 : 0;
  }
}
function saturated(): void {
  cpu_.ctx[CTX_VXSAT >> 2] = 1;
}
function clampN(v: number, w: number, signed: boolean): number {
  const lo = signed ? -(2 ** (w - 1)) : 0;
  const hi = signed ? 2 ** (w - 1) - 1 : 2 ** w - 1;
  if (v < lo || v > hi) {
    saturated();
    return v < lo ? lo : hi;
  }
  return v;
}
function clampB(v: bigint, w: number, signed: boolean): bigint {
  const lo = signed ? -(1n << BigInt(w - 1)) : 0n;
  const hi = signed ? (1n << BigInt(w - 1)) - 1n : (1n << BigInt(w)) - 1n;
  if (v < lo || v > hi) {
    saturated();
    return v < lo ? lo : hi;
  }
  return v;
}

const bit = (upTo: number, signed: boolean, n: Binary["n"], b: Binary["b"]): Binary => ({ signed, upTo, n, b });
const add = bit(32, false, (a, b) => a + b, (a, b) => a + b);
const sub = bit(32, false, (a, b) => a - b, (a, b) => a - b);
const and = bit(32, false, (a, b) => a & b, (a, b) => a & b);
const or = bit(32, false, (a, b) => a | b, (a, b) => a | b);
const xor = bit(32, false, (a, b) => a ^ b, (a, b) => a ^ b);
const minu = bit(32, false, (a, b) => Math.min(a, b), (a, b) => (a < b ? a : b));
const maxu = bit(32, false, (a, b) => Math.max(a, b), (a, b) => (a > b ? a : b));
const min = bit(32, true, minu.n, minu.b);
const max = bit(32, true, maxu.n, maxu.b);
const ones = (): bigint => (1n << BigInt(sew)) - 1n;

/** OPI* funct6 whose result is an element as wide as the operands. */
const OPI: (Binary | undefined)[] = new Array(64).fill(undefined);
OPI[0x00] = add;
OPI[0x01] = bit(32, false, (a, b) => a & ~b, (a, b) => a & ~b & ones());
OPI[0x02] = sub;
OPI[0x03] = bit(32, false, (a, b) => b - a, (a, b) => b - a);
OPI[0x04] = minu;
OPI[0x05] = min;
OPI[0x06] = maxu;
OPI[0x07] = max;
OPI[0x09] = and;
OPI[0x0a] = or;
OPI[0x0b] = xor;
OPI[0x14] = bit(32, false, (a, b) => rotr(a, b), (a, b) => ((a >> (b & 63n)) | (a << (64n - (b & 63n)))) & ones());
OPI[0x15] = bit(32, false, (a, b) => rotr(a, -b), (a, b) => ((a << (b & 63n)) | (a >> (64n - (b & 63n)))) & ones());
OPI[0x20] = bit(32, false, (a, b) => clampN(a + b, sew, false), (a, b) => clampB(a + b, 64, false));
OPI[0x21] = bit(32, true, (a, b) => clampN(a + b, sew, true), (a, b) => clampB(a + b, 64, true));
OPI[0x22] = bit(32, false, (a, b) => clampN(a - b, sew, false), (a, b) => clampB(a - b, 64, false));
OPI[0x23] = bit(32, true, (a, b) => clampN(a - b, sew, true), (a, b) => clampB(a - b, 64, true));
OPI[0x25] = bit(32, false, (a, b) => a << (b & (sew - 1)), (a, b) => a << (b & 63n));
OPI[0x27] = bit(16, true, (a, b) => clampN(roundN(a * b, sew - 1), sew, true), (a, b) => clampB(roundB(a * b, sew - 1), sew, true));
OPI[0x28] = bit(32, false, (a, b) => a >>> (b & (sew - 1)), (a, b) => a >> (b & 63n));
OPI[0x29] = bit(32, true, (a, b) => a >> (b & (sew - 1)), (a, b) => a >> (b & 63n));
OPI[0x2a] = bit(32, false, (a, b) => roundN(a, b & (sew - 1)), (a, b) => roundB(a, Number(b & 63n)));
OPI[0x2b] = bit(32, true, (a, b) => roundN(a, b & (sew - 1)), (a, b) => roundB(a, Number(b & 63n)));

function rotr(a: number, n: number): number {
  n &= sew - 1;
  return n === 0 ? a : sew === 32 ? (a >>> n) | (a << (32 - n)) : ((a >>> n) | (a << (sew - n))) & ((1 << sew) - 1);
}

/** OPM* likewise. */
const OPM: (Binary | undefined)[] = new Array(64).fill(undefined);
OPM[0x08] = bit(32, false, (a, b) => roundN(a + b, 1), (a, b) => roundB(a + b, 1));
OPM[0x09] = bit(32, true, OPM[0x08].n, OPM[0x08].b);
OPM[0x0a] = bit(32, false, (a, b) => roundN(a - b, 1), (a, b) => roundB(a - b, 1));
OPM[0x0b] = bit(32, true, OPM[0x0a].n, OPM[0x0a].b);
OPM[0x20] = bit(32, false, (a, b) => (b === 0 ? -1 : Math.floor(a / b)), (a, b) => (b === 0n ? -1n : a / b));
OPM[0x21] = bit(32, true, (a, b) => (b === 0 ? -1 : Math.trunc(a / b)), (a, b) => (b === 0n ? -1n : a / b));
OPM[0x22] = bit(32, false, (a, b) => (b === 0 ? a : a % b), (a, b) => (b === 0n ? a : a % b));
OPM[0x23] = bit(32, true, OPM[0x22].n, OPM[0x22].b);
OPM[0x24] = bit(16, false, (a, b) => Math.floor((a * b) / 2 ** sew), (a, b) => (a * b) >> BigInt(sew));
OPM[0x25] = bit(32, false, (a, b) => Math.imul(a, b), (a, b) => a * b);
OPM[0x27] = bit(16, true, OPM[0x24].n, OPM[0x24].b);

/** What the second operand of an instruction is: a register group, or a scalar. */
type Operand = { reg: number; n: number; un: number; b: bigint; ub: bigint };
function operand(ins: number, unsignedImm: boolean): Operand {
  const f3 = (ins >>> 12) & 7;
  const rs1 = (ins >>> 15) & 31;
  if (f3 === 0 || f3 === 1 || f3 === 2) return { reg: rs1, n: 0, un: 0, b: 0n, ub: 0n };
  let lo: number;
  let hi: number;
  if (f3 === 3) {
    lo = unsignedImm ? rs1 : (rs1 << 27) >> 27;
    hi = lo >> 31;
  } else {
    lo = cpu_.x[2 * rs1];
    hi = cpu_.x[2 * rs1 + 1];
  }
  const s = sew === 8 ? (lo << 24) >> 24 : sew === 16 ? (lo << 16) >> 16 : lo;
  const u = sew === 8 ? lo & 255 : sew === 16 ? lo & 65535 : lo >>> 0;
  const b = sew === 64 ? (BigInt(hi) << 32n) | BigInt(lo >>> 0) : BigInt(s);
  return { reg: -1, n: s, un: u, b, ub: sew === 64 ? BigInt.asUintN(64, b) : BigInt(u) };
}
const second = (o: Operand, i: number, w: number, signed: boolean): number => (o.reg >= 0 ? getN(o.reg, i, w, signed) : signed ? o.n : o.un);
const secondB = (o: Operand, i: number, w: number, signed: boolean): bigint => (o.reg >= 0 ? getB(o.reg, i, w, signed) : signed ? o.b : o.ub);

function elementwise(op: Binary, vd: number, vs2: number, o: Operand): Exit {
  if (sew <= op.upTo)
    for (let i = vstart; i < vl; i++) {
      if (active(i)) putN(vd, i, sew, op.n(getN(vs2, i, sew, op.signed), second(o, i, sew, op.signed)));
    }
  else
    for (let i = vstart; i < vl; i++) {
      if (active(i)) putB(vd, i, sew, op.b(getB(vs2, i, sew, op.signed), secondB(o, i, sew, op.signed)));
    }
  return done();
}

/** Writes a mask: bit i of vd from test(i), for the active elements (all of them if `all`). */
function maskResult(vd: number, all: boolean, test: (i: number) => boolean): Exit {
  const out = new Uint8Array(V8.subarray(vd * VLENB, vd * VLENB + VLENB));
  for (let i = vstart; i < vl; i++) {
    if (!all && !active(i)) continue;
    if (test(i)) out[i >> 3] |= 1 << (i & 7);
    else out[i >> 3] &= ~(1 << (i & 7));
  }
  V8.set(out, vd * VLENB);
  return done();
}

function compare(f6: number, vd: number, vs2: number, o: Operand): Exit {
  const signed = f6 === 0x18 || f6 === 0x19 || (f6 & 1) === 1;
  return maskResult(vd, false, (i) => {
    let c: number;
    if (sew < 64) {
      const a = getN(vs2, i, sew, signed);
      const b = second(o, i, sew, signed);
      c = a < b ? -1 : a > b ? 1 : 0;
    } else {
      const a = getB(vs2, i, sew, signed);
      const b = secondB(o, i, sew, signed);
      c = a < b ? -1 : a > b ? 1 : 0;
    }
    switch (f6) {
      case 0x18:
        return c === 0;
      case 0x19:
        return c !== 0;
      case 0x1a:
      case 0x1b:
        return c < 0;
      case 0x1c:
      case 0x1d:
        return c <= 0;
      default:
        return c > 0;
    }
  });
}

/** Adds and subtracts with carry: vadc, vmadc, vsbc, vmsbc (f6 0x10-0x13). */
function carry(f6: number, vd: number, vs2: number, o: Operand): Exit {
  const minus = f6 >= 0x12;
  const mod = 1n << BigInt(sew);
  const useCarry = f6 === 0x10 || f6 === 0x12 || masked;
  const sum = (i: number): bigint => {
    const a = getB(vs2, i, sew, false);
    const b = secondB(o, i, sew, false);
    const k = useCarry ? BigInt(maskBit(0, i)) : 0n;
    return minus ? a - b - k : a + b + k;
  };
  if (f6 === 0x10 || f6 === 0x12) {
    for (let i = vstart; i < vl; i++) putB(vd, i, sew, sum(i));
    return done();
  }
  return maskResult(vd, true, (i) => {
    const s = sum(i);
    return s < 0n || s >= mod;
  });
}

/** Widening: results of 2 * SEW from operands of SEW (the first of 2 * SEW if `wide`). */
function widening(op: Binary, vd: number, vs2: number, o: Operand, wide: boolean, signed1: boolean, signed2: boolean): Exit {
  const w = 2 * sew;
  if (w > 64) return Exit.Illegal;
  if (w <= op.upTo)
    for (let i = vstart; i < vl; i++) {
      if (active(i)) putN(vd, i, w, op.n(getN(vs2, i, wide ? w : sew, signed1), second(o, i, sew, signed2)));
    }
  else
    for (let i = vstart; i < vl; i++) {
      if (active(i)) putB(vd, i, w, op.b(getB(vs2, i, wide ? w : sew, signed1), secondB(o, i, sew, signed2)));
    }
  return done();
}
const mul = bit(32, false, (a, b) => Math.imul(a, b), (a, b) => a * b);

/** vmacc and the like: vd = ±(a * b) + c. */
function multiplyAdd(f6: number, vd: number, vs2: number, o: Operand): Exit {
  for (let i = vstart; i < vl; i++) {
    if (!active(i)) continue;
    const a = secondB(o, i, sew, false);
    const b = getB(vs2, i, sew, false);
    const d = getB(vd, i, sew, false);
    const r = f6 === 0x2d ? a * b + d : f6 === 0x2f ? d - a * b : f6 === 0x29 ? a * d + b : b - a * d;
    putB(vd, i, sew, r);
  }
  return done();
}

function reduce(op: Binary, vd: number, vs1: number, vs2: number): Exit {
  if (vl === 0) return done();
  let acc = getB(vs1, 0, sew, op.signed);
  for (let i = vstart; i < vl; i++) if (active(i)) acc = op.b(acc, getB(vs2, i, sew, op.signed));
  putB(vd, 0, sew, acc);
  return done();
}

// ------------------------------------------------------------ permutations

function slideUp(vd: number, vs2: number, offset: number): Exit {
  const n = sew >> 3;
  for (let i = Math.max(vstart, offset); i < vl; i++) if (active(i)) copy(vd, i, vs2, i - offset, n);
  return done();
}
function slideDown(vd: number, vs2: number, offset: number): Exit {
  const n = sew >> 3;
  const top = (16 * lmul8) / sew;
  for (let i = vstart; i < vl; i++) {
    if (!active(i)) continue;
    if (i + offset < top) copy(vd, i, vs2, i + offset, n);
    else V8.fill(0, vd * 16 + i * n, vd * 16 + (i + 1) * n);
  }
  return done();
}
function copy(vd: number, i: number, vs: number, j: number, n: number): void {
  for (let k = 0; k < n; k++) V8[vd * 16 + i * n + k] = V8[vs * 16 + j * n + k];
}
function gather(vd: number, vs2: number, index: (i: number) => number): Exit {
  const n = sew >> 3;
  const top = (16 * lmul8) / sew;
  for (let i = vstart; i < vl; i++) {
    if (!active(i)) continue;
    const j = index(i);
    if (j < top) copy(vd, i, vs2, j, n);
    else V8.fill(0, vd * 16 + i * n, vd * 16 + (i + 1) * n);
  }
  return done();
}
/** An unsigned index as a number, at most 2^32. */
const asIndex = (b: bigint): number => (b > 0xffffffffn ? 4294967296 : Number(b));

// ------------------------------------------------------------ OPIVV, OPIVX, OPIVI

function opi(ins: number): Exit {
  const f6 = ins >>> 26;
  const f3 = (ins >>> 12) & 7;
  const vd = (ins >>> 7) & 31;
  const vs2 = (ins >>> 20) & 31;
  const vs1 = (ins >>> 15) & 31;
  const imm = f3 === 3;
  if (imm && (f6 === 0x14 || f6 === 0x15)) {
    // vror.vi: a 6-bit amount.
    const o = operand(ins, true);
    o.un = o.n = vs1 | ((f6 & 1) << 5);
    o.ub = o.b = BigInt(o.un);
    return elementwise(OPI[0x14]!, vd, vs2, o);
  }
  if (f6 === 0x17) {
    const o = operand(ins, false);
    for (let i = vstart; i < vl; i++) {
      if (masked && maskBit(0, i) === 0) copy(vd, i, vs2, i, sew >> 3);
      else if (o.reg >= 0) copy(vd, i, o.reg, i, sew >> 3);
      else if (sew < 64) putN(vd, i, sew, o.n);
      else putB(vd, i, sew, o.b);
    }
    return done();
  }
  if (f6 === 0x27 && imm) {
    // vmv1r.v, vmv2r.v, vmv4r.v, vmv8r.v
    const n = vs1 + 1;
    if (n !== 1 && n !== 2 && n !== 4 && n !== 8) return Exit.Illegal;
    const from = (vstart * sew) >> 3;
    V8.copyWithin(vd * 16 + from, vs2 * 16 + from, vs2 * 16 + n * 16);
    return done();
  }
  const shifts = f6 === 0x25 || (f6 >= 0x28 && f6 <= 0x2f) || f6 === 0x0c || f6 === 0x0e || f6 === 0x0f || f6 === 0x35;
  const o = operand(ins, shifts);
  const op = OPI[f6];
  if (op !== undefined) return elementwise(op, vd, vs2, o);
  switch (f6) {
    case 0x0c:
      if (o.reg >= 0) return gather(vd, vs2, sew < 64 ? (i) => getU(o.reg, i, sew) : (i) => asIndex(getB(o.reg, i, 64, false)));
      {
        const j = cpu_.x[2 * vs1 + 1] !== 0 && !imm ? 4294967296 : imm ? vs1 : cpu_.x[2 * vs1] >>> 0;
        return gather(vd, vs2, () => j);
      }
    case 0x0e:
      if (f3 === 0) return gather(vd, vs2, (i) => getU(vs1, i, 16)); // vrgatherei16
      return slideUp(vd, vs2, amount(imm, vs1));
    case 0x0f:
      return slideDown(vd, vs2, amount(imm, vs1));
    case 0x10:
    case 0x11:
    case 0x12:
    case 0x13:
      return carry(f6, vd, vs2, o);
    case 0x18:
    case 0x19:
    case 0x1a:
    case 0x1b:
    case 0x1c:
    case 0x1d:
    case 0x1e:
    case 0x1f:
      return compare(f6, vd, vs2, o);
    case 0x2c:
    case 0x2d:
    case 0x2e:
    case 0x2f: {
      // Narrowing shifts and clips: from 2 * SEW.
      const w = 2 * sew;
      if (w > 64) return Exit.Illegal;
      const signed = (f6 & 1) === 1;
      const clip = f6 >= 0x2e;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        const d = second(o, i, sew, false) & (w - 1);
        if (w < 64) {
          const a = getN(vs2, i, w, signed);
          putN(vd, i, sew, clip ? clampN(roundN(a, d), sew, signed) : signed ? a >> d : a >>> d);
        } else {
          const a = getB(vs2, i, w, signed);
          putB(vd, i, sew, clip ? clampB(roundB(a, d), sew, signed) : a >> BigInt(d));
        }
      }
      return done();
    }
    case 0x30:
    case 0x31: {
      const signed = f6 === 0x31;
      if (sew > 32) return Exit.Illegal;
      if (vl === 0) return done();
      let acc = getB(vs1, 0, 2 * sew, signed);
      for (let i = vstart; i < vl; i++) if (active(i)) acc += BigInt(getN(vs2, i, sew, signed));
      putB(vd, 0, 2 * sew, acc);
      return done();
    }
    case 0x35: {
      // vwsll
      const w = 2 * sew;
      if (w > 64) return Exit.Illegal;
      for (let i = vstart; i < vl; i++) if (active(i)) putB(vd, i, w, BigInt(getU(vs2, i, sew)) << BigInt(second(o, i, sew, false) & (w - 1)));
      return done();
    }
  }
  return Exit.Illegal;
}
/** A slide's offset: an immediate or a register, as big as anything needs. */
function amount(imm: boolean, r: number): number {
  if (imm) return r;
  return cpu_.x[2 * r + 1] !== 0 ? 4294967296 : cpu_.x[2 * r] >>> 0;
}

// ------------------------------------------------------------ OPMVV, OPMVX

function popcount(v: bigint): number {
  let n = 0;
  for (; v !== 0n; v >>= 1n) if (v & 1n) n++;
  return n;
}
function reverseBits(v: number, n: number): number {
  let r = 0;
  for (let i = 0; i < n; i++) if ((v >> i) & 1) r |= 1 << (n - 1 - i);
  return r;
}

function opm(ins: number): Exit {
  const f6 = ins >>> 26;
  const vx = ((ins >>> 12) & 7) === 6;
  const vd = (ins >>> 7) & 31;
  const vs2 = (ins >>> 20) & 31;
  const vs1 = (ins >>> 15) & 31;
  const x = cpu_.x;
  const o = operand(ins, false);
  const op = OPM[f6];
  if (op !== undefined) return elementwise(op, vd, vs2, o);
  switch (f6) {
    case 0x00:
    case 0x01:
    case 0x02:
    case 0x03:
    case 0x04:
    case 0x05:
    case 0x06:
    case 0x07:
      if (vx) return Exit.Illegal;
      return reduce([add, and, or, xor, minu, min, maxu, max][f6], vd, vs1, vs2);
    case 0x0e: {
      if (!vx) return Exit.Illegal;
      for (let i = Math.max(vstart, 1); i < vl; i++) if (active(i)) copy(vd, i, vs2, i - 1, sew >> 3);
      if (vstart === 0 && vl > 0 && active(0)) putB(vd, 0, sew, o.b);
      return done();
    }
    case 0x0f: {
      if (!vx) return Exit.Illegal;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        if (i < vl - 1) copy(vd, i, vs2, i + 1, sew >> 3);
        else putB(vd, i, sew, o.b);
      }
      return done();
    }
    case 0x10: {
      if (vx) {
        // vmv.s.x
        if (vl > vstart) putB(vd, 0, sew, o.b);
        return done();
      }
      const d = 2 * vd;
      if (vs1 === 0) {
        // vmv.x.s
        if (sew < 64) {
          x[d] = getS(vs2, 0, sew);
          x[d + 1] = x[d] >> 31;
        } else {
          x[d] = V32[vs2 * 4];
          x[d + 1] = V32[vs2 * 4 + 1];
        }
        return done();
      }
      let n = vs1 === 16 ? 0 : -1;
      if (vs1 === 16) {
        for (let i = vstart; i < vl; i++) if (active(i) && maskBit(vs2, i)) n++;
      } else if (vs1 === 17) {
        for (let i = vstart; i < vl; i++)
          if (active(i) && maskBit(vs2, i)) {
            n = i;
            break;
          }
      } else return Exit.Illegal;
      x[d] = n;
      x[d + 1] = n >> 31;
      return done();
    }
    case 0x12: {
      if (vx) return Exit.Illegal;
      if (vs1 >= 2 && vs1 <= 7) {
        const from = sew / (vs1 < 4 ? 8 : vs1 < 6 ? 4 : 2);
        if (from < 8) return Exit.Illegal;
        const signed = (vs1 & 1) === 1;
        for (let i = vstart; i < vl; i++) if (active(i)) putB(vd, i, sew, getB(vs2, i, from, signed));
        return done();
      }
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        const n = sew >> 3;
        const at = vs2 * 16 + i * n;
        const to = vd * 16 + i * n;
        const b = new Uint8Array(V8.subarray(at, at + n));
        switch (vs1) {
          case 8: // vbrev8
            for (let k = 0; k < n; k++) V8[to + k] = reverseBits(b[k], 8);
            break;
          case 9: // vrev8
            for (let k = 0; k < n; k++) V8[to + k] = b[n - 1 - k];
            break;
          case 10: // vbrev
            for (let k = 0; k < n; k++) V8[to + k] = reverseBits(b[n - 1 - k], 8);
            break;
          case 12: {
            const v = getB(vs2, i, sew, false);
            let z = sew;
            for (let t = v; t !== 0n; t >>= 1n) z--;
            putB(vd, i, sew, BigInt(z));
            break;
          }
          case 13: {
            const v = getB(vs2, i, sew, false);
            let z = 0;
            while (z < sew && ((v >> BigInt(z)) & 1n) === 0n) z++;
            putB(vd, i, sew, BigInt(z));
            break;
          }
          case 14:
            putB(vd, i, sew, BigInt(popcount(getB(vs2, i, sew, false))));
            break;
          default:
            return Exit.Illegal;
        }
      }
      return done();
    }
    case 0x14: {
      if (vx) return Exit.Illegal;
      if (vs1 >= 1 && vs1 <= 3) {
        let first = -1;
        for (let i = 0; i < vl; i++)
          if (active(i) && maskBit(vs2, i)) {
            first = i;
            break;
          }
        return maskResult(vd, false, (i) => (vs1 === 2 ? i === first : first < 0 || (vs1 === 1 ? i < first : i <= first)));
      }
      let n = 0;
      for (let i = vstart; i < vl; i++) {
        if (vs1 === 16) {
          // viota
          const set = maskBit(vs2, i);
          if (!active(i)) continue;
          putB(vd, i, sew, BigInt(n));
          n += set;
        } else if (vs1 === 17) {
          if (active(i)) putB(vd, i, sew, BigInt(i));
        } else return Exit.Illegal;
      }
      return done();
    }
    case 0x17: {
      // vcompress
      if (vx) return Exit.Illegal;
      let n = 0;
      for (let i = 0; i < vl; i++) if (maskBit(vs1, i)) copy(vd, n++, vs2, i, sew >> 3);
      return done();
    }
    case 0x18:
    case 0x19:
    case 0x1a:
    case 0x1b:
    case 0x1c:
    case 0x1d:
    case 0x1e:
    case 0x1f: {
      if (vx) return Exit.Illegal;
      return maskResult(vd, true, (i) => {
        const a = maskBit(vs2, i);
        const b = maskBit(vs1, i);
        switch (f6 & 7) {
          case 0:
            return (a & ~b & 1) !== 0;
          case 1:
            return (a & b) !== 0;
          case 2:
            return (a | b) !== 0;
          case 3:
            return a !== b;
          case 4:
            return (a | (b ^ 1)) !== 0;
          case 5:
            return (a & b) === 0;
          case 6:
            return (a | b) === 0;
          default:
            return a === b;
        }
      });
    }
    case 0x26:
      // vmulhsu: signed vs2, unsigned second.
      for (let i = vstart; i < vl; i++) if (active(i)) putB(vd, i, sew, (getB(vs2, i, sew, true) * secondB(o, i, sew, false)) >> BigInt(sew));
      return done();
    case 0x29:
    case 0x2b:
    case 0x2d:
    case 0x2f:
      return multiplyAdd(f6, vd, vs2, o);
    case 0x30:
    case 0x31:
    case 0x32:
    case 0x33:
    case 0x34:
    case 0x35:
    case 0x36:
    case 0x37: {
      const signed = (f6 & 1) === 1;
      return widening(f6 & 2 ? sub : add, vd, vs2, o, (f6 & 4) !== 0, signed, signed);
    }
    case 0x38:
      return widening(mul, vd, vs2, o, false, false, false);
    case 0x3a:
      return widening(mul, vd, vs2, o, false, true, false);
    case 0x3b:
      return widening(mul, vd, vs2, o, false, true, true);
    case 0x3c:
    case 0x3d:
    case 0x3e:
    case 0x3f: {
      const w = 2 * sew;
      if (w > 64) return Exit.Illegal;
      // vwmaccu, vwmacc, vwmaccus (unsigned scalar), vwmaccsu (signed second).
      const s1 = f6 === 0x3d || f6 === 0x3f;
      const s2 = f6 === 0x3d || f6 === 0x3e;
      for (let i = vstart; i < vl; i++) if (active(i)) putB(vd, i, w, secondB(o, i, sew, s1) * getB(vs2, i, sew, s2) + getB(vd, i, w, false));
      return done();
    }
  }
  return Exit.Illegal;
}

// ------------------------------------------------------------ floating point

let snan = false;
function getF(reg: number, i: number, w: number): number {
  if (w === 64) {
    const v = F64[reg * 2 + i];
    if (v !== v && (V32[reg * 4 + 2 * i + 1] & 0x80000) === 0) snan = true;
    return v;
  }
  if (w === 32) {
    const v = F32[reg * 4 + i];
    if (v !== v && (V32[reg * 4 + i] & 0x400000) === 0) snan = true;
    return v;
  }
  const h = V16[reg * 8 + i];
  const v = fromHalf(h);
  if (v !== v && (h & 0x200) === 0) snan = true;
  return v;
}
function putF(reg: number, i: number, w: number, v: number): void {
  if (w === 64) {
    if (v !== v) {
      V32[reg * 4 + 2 * i] = 0;
      V32[reg * 4 + 2 * i + 1] = 0x7ff80000;
    } else F64[reg * 2 + i] = v;
  } else if (w === 32) {
    if (v !== v) V32[reg * 4 + i] = 0x7fc00000;
    else F32[reg * 4 + i] = v;
  } else V16[reg * 8 + i] = v !== v ? 0x7e00 : toHalf(v);
}
/** The scalar operand of a .vf instruction. */
let scalar = 0;
let scalarSnan = false;
function setScalar(r: number, w: number): void {
  const f = cpu_.f;
  scalarSnan = false;
  if (w === 64) {
    scalar = cpu_.f64[r];
    scalarSnan = scalar !== scalar && (f[2 * r + 1] & 0x80000) === 0;
  } else if (f[2 * r + 1] !== -1) scalar = NaN;
  else {
    scalar = cpu_.f32[2 * r];
    scalarSnan = scalar !== scalar && (f[2 * r] & 0x400000) === 0;
  }
}
function secondF(vf: boolean, reg: number, i: number, w: number): number {
  if (!vf) return getF(reg, i, w);
  if (scalarSnan) snan = true;
  return scalar;
}

function minMax(a: number, b: number, most: boolean): number {
  if (a !== a) return b;
  if (b !== b) return a;
  return most ? Math.max(a, b) : Math.min(a, b);
}

const RECIPROCAL = [
  127, 125, 123, 121, 119, 117, 116, 114, 112, 110, 109, 107, 105, 104, 102, 100, 99, 97, 96, 94, 93, 91, 90, 88, 87, 85, 84, 83, 81, 80, 79, 77, 76, 75, 74, 72,
  71, 70, 69, 68, 66, 65, 64, 63, 62, 61, 60, 59, 58, 57, 56, 55, 54, 53, 52, 51, 50, 49, 48, 47, 46, 45, 44, 43, 42, 41, 40, 40, 39, 38, 37, 36, 35, 35, 34, 33,
  32, 31, 31, 30, 29, 28, 28, 27, 26, 25, 25, 24, 23, 23, 22, 21, 21, 20, 19, 19, 18, 17, 17, 16, 15, 15, 14, 14, 13, 12, 12, 11, 11, 10, 9, 9, 8, 8, 7, 7, 6, 5,
  5, 4, 4, 3, 3, 2, 2, 1, 1, 0,
];
const RECIPROCAL_ROOT = [
  52, 51, 50, 48, 47, 46, 44, 43, 42, 41, 40, 39, 38, 36, 35, 34, 33, 32, 31, 30, 30, 29, 28, 27, 26, 25, 24, 23, 23, 22, 21, 20, 19, 19, 18, 17, 16, 16, 15, 14, 14,
  13, 12, 12, 11, 10, 10, 9, 9, 8, 7, 7, 6, 6, 5, 4, 4, 3, 3, 2, 2, 1, 1, 0, 127, 125, 123, 121, 119, 118, 116, 114, 113, 111, 109, 108, 106, 105, 103, 102, 100, 99,
  97, 96, 95, 93, 92, 91, 90, 88, 87, 86, 85, 84, 83, 82, 80, 79, 78, 77, 76, 75, 74, 73, 72, 71, 70, 70, 69, 68, 67, 66, 65, 64, 63, 63, 62, 61, 60, 59, 59, 58, 57,
  56, 56, 55, 54, 53,
];
const DZ = 8;
const OF_NX = 5;

/** vfrsqrt7 and vfrec7, on an element's bits. */
function estimate(v: number, bits: bigint, root: boolean): number {
  const p = sew === 64 ? 52 : 23;
  const bias = sew === 64 ? 1023 : 127;
  const neg = bits >> BigInt(sew - 1) !== 0n;
  if (v !== v) return NaN;
  if (v === 0) {
    raise(cpu_, DZ);
    return neg ? -Infinity : Infinity;
  }
  if (root && neg) {
    raise(cpu_, NV);
    return NaN;
  }
  if (!Number.isFinite(v)) return neg ? -0 : 0;
  let exp = Number((bits >> BigInt(p)) & ((1n << BigInt(sew - 1 - p)) - 1n));
  let sig = bits & ((1n << BigInt(p)) - 1n);
  if (exp === 0) {
    let zeros = 0;
    while (((sig >> BigInt(p - 1 - zeros)) & 1n) === 0n) zeros++;
    exp = -zeros;
    sig = (sig << BigInt(zeros + 1)) & ((1n << BigInt(p)) - 1n);
  }
  const top = Number(sig >> BigInt(p - 7));
  if (root) {
    const out = RECIPROCAL_ROOT[((exp & 1) << 6) | (top >> 1)];
    return (1 + out / 128) * 2 ** (Math.floor((3 * bias - 1 - exp) / 2) - bias);
  }
  const e = 2 * bias - 1 - exp;
  if (e > 2 * bias) {
    raise(cpu_, OF_NX);
    const rm = cpu_.ctx[CTX_FRM >> 2];
    const finite = rm === RTZ || (rm === 2 && !neg) || (rm === 3 && neg);
    const most = sew === 64 ? Number.MAX_VALUE : 3.4028234663852886e38;
    return (neg ? -1 : 1) * (finite ? most : Infinity);
  }
  const m = 1 + RECIPROCAL[top] / 128;
  // A subnormal result keeps all 7 bits.
  return (neg ? -1 : 1) * m * 2 ** (e - bias < -1022 ? -1022 : e - bias) * (e - bias < -1022 ? 2 ** (e - bias + 1022) : 1);
}

function opf(ins: number): Exit {
  const f6 = ins >>> 26;
  const vf = ((ins >>> 12) & 7) === 5;
  const vd = (ins >>> 7) & 31;
  const vs2 = (ins >>> 20) & 31;
  const vs1 = (ins >>> 15) & 31;
  const c = cpu_.ctx;
  const rm = c[CTX_FRM >> 2];
  if (rm > 4) return Exit.Illegal;
  // Zvfhmin: half precision only as vfwcvt's source and vfncvt's result.
  if (f6 === 0x12) return convert(ins, vd, vs2, vs1, rm);
  if (sew < 32) return Exit.Illegal;
  const single = sew === 32;
  snan = false;
  if (vf) setScalar(vs1, sew);
  const nv = (): void => {
    if (snan) raise(cpu_, NV);
    snan = false;
  };
  const each = (f: (i: number) => number): Exit => {
    for (let i = vstart; i < vl; i++)
      if (active(i)) {
        const r = f(i);
        nv();
        putF(vd, i, sew, r);
      }
    return done();
  };
  switch (f6) {
    case 0x00:
      return each((i) => arithmetic(cpu_, single, 0, getF(vs2, i, sew), secondF(vf, vs1, i, sew), rm));
    case 0x02:
      return each((i) => arithmetic(cpu_, single, 0, getF(vs2, i, sew), -secondF(vf, vs1, i, sew), rm));
    case 0x27:
      if (!vf) return Exit.Illegal;
      return each((i) => arithmetic(cpu_, single, 0, secondF(vf, vs1, i, sew), -getF(vs2, i, sew), rm));
    case 0x24:
      return each((i) => arithmetic(cpu_, single, 2, getF(vs2, i, sew), secondF(vf, vs1, i, sew), rm));
    case 0x20:
      return each((i) => arithmetic(cpu_, single, 3, getF(vs2, i, sew), secondF(vf, vs1, i, sew), rm));
    case 0x21:
      if (!vf) return Exit.Illegal;
      return each((i) => arithmetic(cpu_, single, 3, secondF(vf, vs1, i, sew), getF(vs2, i, sew), rm));
    case 0x04:
    case 0x06:
      return each((i) => minMax(getF(vs2, i, sew), secondF(vf, vs1, i, sew), f6 === 6));
    case 0x08:
    case 0x09:
    case 0x0a: {
      const step = sew >> 5;
      const signAt = (i: number): number => {
        if (!vf) return V32[vs1 * 4 + i * step + step - 1];
        if (sew === 64) return cpu_.f[2 * vs1 + 1];
        return cpu_.f[2 * vs1 + 1] === -1 ? cpu_.f[2 * vs1] : 0x7fc00000;
      };
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        const top = V32[vs2 * 4 + i * step + step - 1];
        const sign = signAt(i) & 0x80000000;
        if (step === 2) V32[vd * 4 + 2 * i] = V32[vs2 * 4 + 2 * i];
        V32[vd * 4 + i * step + step - 1] = f6 === 8 ? (top & 0x7fffffff) | sign : f6 === 9 ? (top & 0x7fffffff) | (sign ^ 0x80000000) : top ^ sign;
      }
      return done();
    }
    case 0x01:
    case 0x03:
    case 0x05:
    case 0x07: {
      if (vf) return Exit.Illegal;
      if (vl === 0) return done();
      let acc = getF(vs1, 0, sew);
      let any = false;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        any = true;
        const b = getF(vs2, i, sew);
        acc = f6 < 4 ? arithmetic(cpu_, single, 0, acc, b, rm) : minMax(acc, b, f6 === 7);
        nv();
      }
      snan = false;
      if (any) putF(vd, 0, sew, acc);
      else if (sew === 64) {
        V32[vd * 4] = V32[vs1 * 4];
        V32[vd * 4 + 1] = V32[vs1 * 4 + 1];
      } else V32[vd * 4] = V32[vs1 * 4];
      return done();
    }
    case 0x0e: {
      if (!vf) return Exit.Illegal;
      for (let i = Math.max(vstart, 1); i < vl; i++) if (active(i)) copy(vd, i, vs2, i - 1, sew >> 3);
      if (vstart === 0 && vl > 0 && active(0)) putScalarBits(vd, 0, vs1);
      return done();
    }
    case 0x0f: {
      if (!vf) return Exit.Illegal;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        if (i < vl - 1) copy(vd, i, vs2, i + 1, sew >> 3);
        else putScalarBits(vd, i, vs1);
      }
      return done();
    }
    case 0x10: {
      if (vf) {
        // vfmv.s.f
        if (vl > vstart) putScalarBits(vd, 0, vs1);
        return done();
      }
      if (vs1 !== 0) return Exit.Illegal;
      cpu_.f[2 * vd] = V32[vs2 * 4];
      cpu_.f[2 * vd + 1] = single ? -1 : V32[vs2 * 4 + 1];
      return done();
    }
    case 0x13: {
      if (vf) return Exit.Illegal;
      switch (vs1) {
        case 0:
          return each((i) => {
            const a = getF(vs2, i, sew);
            if (a < 0) raise(cpu_, NV);
            return squareRoot(cpu_, single, a, rm);
          });
        case 4:
        case 5:
          return each((i) => estimate(getF(vs2, i, sew), getB(vs2, i, sew, false), vs1 === 4));
        case 16:
          for (let i = vstart; i < vl; i++) {
            if (!active(i)) continue;
            snan = false;
            const a = getF(vs2, i, sew);
            let k: number;
            if (a !== a) k = snan ? 8 : 9;
            else {
              const m = Math.abs(a);
              const kind = m === Infinity ? 0 : m === 0 ? 3 : m < (single ? 1.1754943508222875e-38 : 2.2250738585072014e-308) ? 2 : 1;
              k = a < 0 || Object.is(a, -0) ? kind : 7 - kind;
            }
            snan = false;
            putB(vd, i, sew, BigInt(1 << k));
          }
          return done();
      }
      return Exit.Illegal;
    }
    case 0x17: {
      if (!vf) return Exit.Illegal;
      for (let i = vstart; i < vl; i++) {
        if (masked && maskBit(0, i) === 0) copy(vd, i, vs2, i, sew >> 3);
        else putScalarBits(vd, i, vs1);
      }
      return done();
    }
    case 0x18:
    case 0x19:
    case 0x1b:
    case 0x1c:
    case 0x1d:
    case 0x1f:
      return maskResult(vd, false, (i) => {
        const a = getF(vs2, i, sew);
        const b = secondF(vf, vs1, i, sew);
        const quiet = f6 === 0x18 || f6 === 0x1c;
        if (!quiet && (a !== a || b !== b)) raise(cpu_, NV);
        nv();
        switch (f6) {
          case 0x18:
            return a === b;
          case 0x19:
            return a <= b;
          case 0x1b:
            return a < b;
          case 0x1c:
            return !(a === b);
          case 0x1d:
            return a > b;
          default:
            return a >= b;
        }
      });
    case 0x28:
    case 0x29:
    case 0x2a:
    case 0x2b:
    case 0x2c:
    case 0x2d:
    case 0x2e:
    case 0x2f: {
      // madd, nmadd, msub, nmsub: vd * a ± vs2; macc, ...: a * vs2 ± vd.
      const k = f6 & 3;
      return each((i) => {
        const a = secondF(vf, vs1, i, sew);
        const b = getF(f6 < 0x2c ? vd : vs2, i, sew);
        const d = getF(f6 < 0x2c ? vs2 : vd, i, sew);
        return fused(single, k === 1 || k === 3 ? -a : a, b, k === 1 || k === 2 ? -d : d, rm);
      });
    }
    case 0x30:
    case 0x32:
    case 0x34:
    case 0x36:
    case 0x38:
      if (!single) return Exit.Illegal;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        const a = f6 === 0x34 || f6 === 0x36 ? getF(vs2, i, 64) : getF(vs2, i, 32);
        let b = secondF(vf, vs1, i, 32);
        if (f6 === 0x32 || f6 === 0x36) b = -b;
        nv();
        putF(vd, i, 64, arithmetic(cpu_, false, f6 === 0x38 ? 2 : 0, a, b, rm));
      }
      return done();
    case 0x31:
    case 0x33: {
      if (!single || vf) return Exit.Illegal;
      if (vl === 0) return done();
      let acc = getF(vs1, 0, 64);
      let any = false;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        any = true;
        const b = getF(vs2, i, 32);
        nv();
        acc = arithmetic(cpu_, false, 0, acc, b, rm);
      }
      snan = false;
      if (any) putF(vd, 0, 64, acc);
      else {
        V32[vd * 4] = V32[vs1 * 4];
        V32[vd * 4 + 1] = V32[vs1 * 4 + 1];
      }
      return done();
    }
    case 0x3c:
    case 0x3d:
    case 0x3e:
    case 0x3f: {
      if (!single) return Exit.Illegal;
      const k = f6 & 3;
      for (let i = vstart; i < vl; i++) {
        if (!active(i)) continue;
        const a = secondF(vf, vs1, i, 32);
        const b = getF(vs2, i, 32);
        const d = getF(vd, i, 64);
        nv();
        putF(vd, i, 64, fused(false, k === 1 || k === 3 ? -a : a, b, k === 1 || k === 2 ? -d : d, rm));
      }
      return done();
    }
  }
  return Exit.Illegal;
}

function fused(single: boolean, a: number, b: number, c: number, rm: number): number {
  const invalid = (Math.abs(a) === Infinity && b === 0) || (a === 0 && Math.abs(b) === Infinity);
  if (invalid) raise(cpu_, NV);
  if (a !== a || b !== b || c !== c || invalid) return NaN;
  const r = fma(cpu_, single, a, b, c, rm);
  if (r !== r) raise(cpu_, NV);
  return r;
}

function putScalarBits(vd: number, i: number, r: number): void {
  const f = cpu_.f;
  if (sew === 64) {
    V32[vd * 4 + 2 * i] = f[2 * r];
    V32[vd * 4 + 2 * i + 1] = f[2 * r + 1];
  } else V32[vd * 4 + i] = f[2 * r + 1] === -1 ? f[2 * r] : 0x7fc00000;
}

/** VFUNARY0: conversions. */
function convert(ins: number, vd: number, vs2: number, kind: number, frm: number): Exit {
  if (((ins >>> 12) & 7) !== 1) return Exit.Illegal;
  const op = kind & 7;
  const rm = op === 6 || op === 7 ? RTZ : frm;
  const size = kind >> 3;
  if (size === 3) return Exit.Illegal;
  // Source and result widths: same, widening, narrowing (vtype's SEW is the narrower one).
  const from = size === 2 ? 2 * sew : sew;
  const to = size === 1 ? 2 * sew : sew;
  if (from > 64 || to > 64) return Exit.Illegal;
  const fromFloat = op === 0 || op === 1 || op >= 4;
  const toFloat = op === 2 || op === 3 || op === 4 || op === 5;
  if ((fromFloat && from < 32 && !(size === 1 && op === 4 && from === 16)) || (toFloat && to < 32 && !(size === 2 && op === 4 && to === 16))) return Exit.Illegal;
  if (size === 0 && (op === 4 || op === 5)) return Exit.Illegal;
  for (let i = vstart; i < vl; i++) {
    if (!active(i)) continue;
    snan = false;
    if (!toFloat) {
      const unsigned = (op & 1) === 0;
      const v = getF(vs2, i, from);
      snan = false;
      if (to === 64) {
        toInteger(cpu_, v, unsigned ? 3 : 2, rm);
        V32[vd * 4 + 2 * i] = cpu_.lo;
        V32[vd * 4 + 2 * i + 1] = cpu_.hi;
      } else if (to === 32) {
        toInteger(cpu_, v, unsigned ? 1 : 0, rm);
        V32[vd * 4 + i] = cpu_.lo;
      } else {
        // To 16 bits.
        const r = v === v ? integer(v, rm) : NaN;
        const low = unsigned ? 0 : -32768;
        const high = unsigned ? 65535 : 32767;
        if (!(r >= low && r <= high)) {
          raise(cpu_, NV);
          putN(vd, i, 16, r < low ? low : high);
        } else {
          if (r !== v) raise(cpu_, 1);
          putN(vd, i, 16, r);
        }
      }
      continue;
    }
    let r: number;
    if (fromFloat) {
      const v = getF(vs2, i, from);
      if (snan) raise(cpu_, NV);
      snan = false;
      if (v !== v || !Number.isFinite(v) || to > from) r = v;
      else if (to === 32) r = op === 5 ? toOdd(v) : narrow(cpu_, v, rm);
      else r = roundHalf(cpu_, v, rm);
    } else {
      const signed = op === 3;
      if (from === 64) {
        const hi = signed ? V32[vs2 * 4 + 2 * i + 1] : V32[vs2 * 4 + 2 * i + 1] >>> 0;
        r = arithmetic(cpu_, to === 32, 0, hi * 4294967296, V32[vs2 * 4 + 2 * i] >>> 0, rm);
      } else r = arithmetic(cpu_, to === 32, 0, getN(vs2, i, from, signed), 0, rm);
    }
    putF(vd, i, to, r);
  }
  return done();
}
/** A double as a single, rounded to odd. */
function toOdd(v: number): number {
  const down = narrow(cpu_, v, RTZ);
  if (down === v) return down;
  const scratch = new Float32Array([down]);
  const bits = new Int32Array(scratch.buffer);
  bits[0] |= 1;
  return scratch[0];
}

export function vectorOp(cpu: Cpu, ins: number): Exit {
  const f3 = (ins >>> 12) & 7;
  if (f3 === 7) return config(cpu, ins);
  if (!begin(cpu, ins)) return Exit.Illegal;
  if (f3 === 0 || f3 === 3 || f3 === 4) return opi(ins);
  if (f3 === 2 || f3 === 6) return opm(ins);
  return opf(ins);
}
