// Unsigned 64-bit integers for AML, as two unsigned 32-bit halves: not
// BigInt, which not every engine has, nor doubles, which stop being exact
// at 2^53. Values are immutable; every operation wraps modulo 2^64.

const TWO_32 = 4294967296;

/** ObjectType's number for an Integer (objects.ts has the others). */
export const INTEGER = 1;

/**
 * A U64 is AML's Integer object as it is (objects.ts's Integer): with the
 * type, and itself as its value. An Integer that was an object of its own,
 * around a U64, would make every result two allocations.
 */
export class U64 {
  /** On the prototype (see below), not in each of the many U64s. */
  declare readonly type: typeof INTEGER;
  /**
   * The halves, kept as signed 32-bit numbers: V8 keeps those in the
   * object itself, where an unsigned one of 2^31 or more (without pointer
   * compression, as in node) would be a heap number of its own.
   */
  private readonly h: number;
  private readonly l: number;
  constructor(hi: number, lo: number) {
    this.h = hi | 0;
    this.l = lo | 0;
  }
  /** The high 32 bits, unsigned. */
  get hi(): number {
    return this.h >>> 0;
  }
  /** The low 32 bits, unsigned. */
  get lo(): number {
    return this.l >>> 0;
  }
  /** As an Integer: its value, itself. */
  get v(): U64 {
    return this;
  }
}

Object.defineProperty(U64.prototype, "type", { value: INTEGER });

export const ZERO = new U64(0, 0);
export const ONE = new U64(0, 1);
export const ONES = new U64(0xffffffff, 0xffffffff);

/** 0-255, made once: bytes, small constants and counts are most of AML's integers. */
const SMALL: U64[] = [ZERO, ONE];
for (let i = 2; i < 256; i++) SMALL.push(new U64(0, i));

/** From a number (wrapped modulo 2^64; exact for |n| < 2^53). */
export function u64(n: number): U64 {
  if (n < 0) return neg(u64(-n));
  if (n < 256 && (n | 0) === n) return SMALL[n];
  if (n < TWO_32) return new U64(0, n >>> 0);
  const hi = Math.floor(n / TWO_32);
  return new U64((hi % TWO_32) >>> 0, (n - hi * TWO_32) >>> 0);
}

/** As a number: exact below 2^53. */
export function num(a: U64): number {
  return a.hi * TWO_32 + a.lo;
}

export function isZero(a: U64): boolean {
  return a.hi === 0 && a.lo === 0;
}

export function eq(a: U64, b: U64): boolean {
  return a.hi === b.hi && a.lo === b.lo;
}

/** -1, 0 or 1, unsigned. */
export function cmp(a: U64, b: U64): number {
  if (a.hi !== b.hi) return a.hi < b.hi ? -1 : 1;
  if (a.lo !== b.lo) return a.lo < b.lo ? -1 : 1;
  return 0;
}

export function add(a: U64, b: U64): U64 {
  const lo = a.lo + b.lo;
  const carry = lo >= TWO_32 ? 1 : 0;
  return new U64((a.hi + b.hi + carry) >>> 0, lo >>> 0);
}

export function not(a: U64): U64 {
  return new U64(~a.hi >>> 0, ~a.lo >>> 0);
}

// The constructor takes its halves modulo 2^32: a sum's carry out of the
// top, or a difference below zero, wraps there.

export function neg(a: U64): U64 {
  return new U64(~a.hi + (a.lo === 0 ? 1 : 0), -a.lo);
}

export function sub(a: U64, b: U64): U64 {
  const lo = a.lo - b.lo;
  return new U64(a.hi - b.hi - (lo < 0 ? 1 : 0), lo);
}

export function and(a: U64, b: U64): U64 {
  return new U64((a.hi & b.hi) >>> 0, (a.lo & b.lo) >>> 0);
}
export function or(a: U64, b: U64): U64 {
  return new U64((a.hi | b.hi) >>> 0, (a.lo | b.lo) >>> 0);
}
export function xor(a: U64, b: U64): U64 {
  return new U64((a.hi ^ b.hi) >>> 0, (a.lo ^ b.lo) >>> 0);
}

export function shl(a: U64, n: number): U64 {
  if (n <= 0) return a;
  if (n >= 64) return ZERO;
  if (n >= 32) return new U64((a.lo << (n - 32)) >>> 0, 0);
  return new U64(((a.hi << n) | (a.lo >>> (32 - n))) >>> 0, (a.lo << n) >>> 0);
}

export function shr(a: U64, n: number): U64 {
  if (n <= 0) return a;
  if (n >= 64) return ZERO;
  if (n >= 32) return new U64(0, a.hi >>> (n - 32));
  return new U64(a.hi >>> n, ((a.lo >>> n) | (a.hi << (32 - n))) >>> 0);
}

export function mul(a: U64, b: U64): U64 {
  if (a.hi === 0 && b.hi === 0 && a.lo < 0x200000 && b.lo < 0x200000) {
    return u64(a.lo * b.lo);
  }
  // By 16-bit limbs, least significant first: a product of two is below
  // 2^32, and a column's sum of up to four, with the carry, below 2^53.
  const a0 = a.lo & 0xffff;
  const a1 = a.lo >>> 16;
  const a2 = a.hi & 0xffff;
  const a3 = a.hi >>> 16;
  const b0 = b.lo & 0xffff;
  const b1 = b.lo >>> 16;
  const b2 = b.hi & 0xffff;
  const b3 = b.hi >>> 16;
  let t = a0 * b0;
  const r0 = t % 65536;
  t = Math.floor(t / 65536) + a0 * b1 + a1 * b0;
  const r1 = t % 65536;
  t = Math.floor(t / 65536) + a0 * b2 + a1 * b1 + a2 * b0;
  const r2 = t % 65536;
  t = Math.floor(t / 65536) + a0 * b3 + a1 * b2 + a2 * b1 + a3 * b0;
  return new U64(r2 + (t % 65536) * 65536, r0 + r1 * 65536);
}

// What divide() leaves: the quotient's halves and the remainder's,
// unsigned. Numbers, not U64s, so that div() and mod() make only theirs.
let qHi = 0;
let qLo = 0;
let rHi = 0;
let rLo = 0;

/**
 * Sets qHi, qLo, rHi, rLo; the divisor must not be zero, and one of the
 * operands 2^53 or more (div(), mod() and divmod() divide those below as
 * doubles, exactly).
 */
function divide(a: U64, b: U64): void {
  const ah = a.hi;
  const al = a.lo;
  const bh = b.hi;
  const bl = b.lo;
  if (bh === 0 && bl < 0x200000) {
    // A divisor below 2^21: a 32-bit digit at a time, each step's
    // dividend (remainder * 2^32 + digit) below 2^53.
    qHi = Math.floor(ah / bl);
    const t = (ah - qHi * bl) * TWO_32 + al;
    qLo = Math.floor(t / bl);
    rHi = 0;
    rLo = t - qLo * bl;
    return;
  }
  // A bit at a time, on the halves.
  let qh = 0;
  let ql = 0;
  let rh = 0;
  let rl = 0;
  for (let i = 63; i >= 0; i--) {
    // The remainder shifted out of 64 bits is past any divisor.
    const out = rh >>> 31;
    rh = ((rh << 1) | (rl >>> 31)) >>> 0;
    rl = ((rl << 1) | (i >= 32 ? (ah >>> (i - 32)) & 1 : (al >>> i) & 1)) >>> 0;
    if (out !== 0 || rh > bh || (rh === bh && rl >= bl)) {
      const lo = rl - bl;
      rh = (rh - bh - (lo < 0 ? 1 : 0)) >>> 0;
      rl = lo >>> 0;
      if (i >= 32) qh = (qh | (1 << (i - 32))) >>> 0;
      else {
        ql = (ql | (1 << i)) >>> 0;
      }
    }
  }
  qHi = qh;
  qLo = ql;
  rHi = rh;
  rLo = rl;
}

/** The quotient; the divisor must not be zero. */
export function div(a: U64, b: U64): U64 {
  if (a.hi < 0x200000 && b.hi < 0x200000) {
    return u64(Math.floor(num(a) / num(b)));
  }
  divide(a, b);
  return qHi === 0 && qLo < 256 ? SMALL[qLo] : new U64(qHi, qLo);
}

/** The remainder; the divisor must not be zero. */
export function mod(a: U64, b: U64): U64 {
  if (a.hi < 0x200000 && b.hi < 0x200000) {
    const x = num(a);
    const y = num(b);
    return u64(x - Math.floor(x / y) * y);
  }
  divide(a, b);
  return rHi === 0 && rLo < 256 ? SMALL[rLo] : new U64(rHi, rLo);
}

/** [quotient, remainder]; the divisor must not be zero. */
export function divmod(a: U64, b: U64): [U64, U64] {
  if (a.hi < 0x200000 && b.hi < 0x200000) {
    const x = num(a);
    const y = num(b);
    const q = Math.floor(x / y);
    return [u64(q), u64(x - q * y)];
  }
  divide(a, b);
  return [
    qHi === 0 && qLo < 256 ? SMALL[qLo] : new U64(qHi, qLo),
    rHi === 0 && rLo < 256 ? SMALL[rLo] : new U64(rHi, rLo),
  ];
}

/** Bit `i` (0-63). */
export function testBit(a: U64, i: number): boolean {
  return (i >= 32 ? (a.hi >>> (i - 32)) & 1 : (a.lo >>> i) & 1) === 1;
}

/** Upper-case hex digits, no prefix, no leading zeros. */
export function hexDigits(a: U64): string {
  const hi = a.hi;
  const lo = a.lo;
  if (hi === 0) return hex8(lo, digits32(lo));
  return hex8(hi, digits32(hi)) + hex8(lo, 8);
}

/** Hex digits a 32-bit number has, without zeros in front (0 has one). */
function digits32(v: number): number {
  return v === 0 ? 1 : 8 - (Math.clz32(v) >>> 2);
}

/**
 * The character code of the upper-case hex digit `d` (0-15).
 * @internal
 */
export function hexChar(d: number): number {
  return d + (d < 10 ? 0x30 : 0x37);
}

/**
 * The last `n` of a 32-bit number's 8 hex digits, upper case: made as
 * character codes, as Number's toString(16) is a call into V8's runtime
 * (and toUpperCase another string).
 */
function hex8(v: number, n: number): string {
  const s = String.fromCharCode(
    hexChar(v >>> 28),
    hexChar((v >>> 24) & 15),
    hexChar((v >>> 20) & 15),
    hexChar((v >>> 16) & 15),
    hexChar((v >>> 12) & 15),
    hexChar((v >>> 8) & 15),
    hexChar((v >>> 4) & 15),
    hexChar(v & 15),
  );
  return n === 8 ? s : s.slice(8 - n);
}

export function decimal(a: U64): string {
  if (a.hi < 0x200000) return num(a).toString();
  const [q, r] = divmod(a, u64(1000000000));
  let low = num(r).toString();
  while (low.length < 9) low = "0" + low;
  return decimal(q) + low;
}

/** The low `n` bytes, little-endian. */
export function toBytes(a: U64, n: number): Uint8Array {
  const out = new Uint8Array(n);
  for (let i = 0; i < n && i < 8; i++) {
    out[i] =
      i < 4 ? (a.lo >>> (8 * i)) & 0xff : (a.hi >>> (8 * (i - 4))) & 0xff;
  }
  return out;
}

/** Up to 8 bytes of `b` from `off`, little-endian (missing ones are 0). */
export function fromBytes(b: Uint8Array, off: number, n: number): U64 {
  let lo = 0;
  let hi = 0;
  for (let i = 0; i < n && i < 8 && off + i < b.length; i++) {
    if (i < 4) lo |= b[off + i] << (8 * i);
    else {
      hi |= b[off + i] << (8 * (i - 4));
    }
  }
  return new U64(hi >>> 0, lo >>> 0);
}
