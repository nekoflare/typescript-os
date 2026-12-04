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

export function neg(a: U64): U64 {
  return add(not(a), ONE);
}

export function sub(a: U64, b: U64): U64 {
  return add(a, neg(b));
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

/** 16-bit limbs, least significant first. */
function limbs(a: U64): number[] {
  return [a.lo & 0xffff, a.lo >>> 16, a.hi & 0xffff, a.hi >>> 16];
}

export function mul(a: U64, b: U64): U64 {
  if (a.hi === 0 && b.hi === 0 && a.lo < 0x200000 && b.lo < 0x200000) {
    return u64(a.lo * b.lo);
  }
  const x = limbs(a);
  const y = limbs(b);
  const r = [0, 0, 0, 0];
  for (let i = 0; i < 4; i++) {
    let carry = 0;
    for (let j = 0; i + j < 4; j++) {
      const t = r[i + j] + x[i] * y[j] + carry;
      r[i + j] = t % 65536;
      carry = Math.floor(t / 65536);
    }
  }
  return new U64((r[2] + r[3] * 65536) >>> 0, (r[0] + r[1] * 65536) >>> 0);
}

/** [quotient, remainder]; the divisor must not be zero. */
export function divmod(a: U64, b: U64): [U64, U64] {
  if (a.hi < 0x200000 && b.hi < 0x200000) {
    const x = num(a);
    const y = num(b);
    const q = Math.floor(x / y);
    return [u64(q), u64(x - q * y)];
  }
  let q = ZERO;
  let r = ZERO;
  for (let i = 63; i >= 0; i--) {
    r = shl(r, 1);
    const bitSet = i >= 32 ? (a.hi >>> (i - 32)) & 1 : (a.lo >>> i) & 1;
    if (bitSet) r = new U64(r.hi, (r.lo | 1) >>> 0);
    if (cmp(r, b) >= 0) {
      r = sub(r, b);
      q =
        i >= 32
          ? new U64((q.hi | (1 << (i - 32))) >>> 0, q.lo)
          : new U64(q.hi, (q.lo | (1 << i)) >>> 0);
    }
  }
  return [q, r];
}

/** Bit `i` (0-63). */
export function testBit(a: U64, i: number): boolean {
  return (i >= 32 ? (a.hi >>> (i - 32)) & 1 : (a.lo >>> i) & 1) === 1;
}

/** Upper-case hex digits, no prefix, no leading zeros. */
export function hexDigits(a: U64): string {
  if (a.hi === 0) return a.lo.toString(16).toUpperCase();
  let lo = a.lo.toString(16);
  while (lo.length < 8) lo = "0" + lo;
  return (a.hi.toString(16) + lo).toUpperCase();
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
