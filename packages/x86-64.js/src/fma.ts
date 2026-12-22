// a * b + c, rounded once, as FMA's instructions have it. A double has a
// product of floats exactly; doubles' takes the errors of the product and the
// sums, which are doubles themselves, and rounding what's left to odd (Boldo
// and Melquiond). Where those might overflow or be lost, whole numbers do it.
//
// VFma's `aux`: bits 0-2 say how (0 a * b + c, 1 a * b - c, 2 -(a * b) + c,
// 3 -(a * b) - c, 4 minus and plus by turns, 5 plus and minus), 3 and 4 which
// operands are which (0: d * s + v, 1: v * d + s, 2: v * s + d), 5 that they're
// doubles, 6 that it's only the first.

const D = new Float64Array(1);
const W = new Int32Array(D.buffer);
const B = new BigUint64Array(D.buffer);
const SPLIT = 134217729;

/** The sum of two doubles, its last bit telling whether there was more to it. */
function odd(x: number, y: number): number {
  const s = x + y;
  const t = s - x;
  const e = x - (s - t) + (y - t);
  if (e === 0) return s;
  D[0] = s;
  if (W[0] & 1) return s;
  if (e > 0 === s > 0) W[0] |= 1;
  else {
    if (W[0] === 0) W[1]--;
    W[0]--;
  }
  return D[0];
}
export function fmaSingle(a: number, b: number, c: number): number {
  const p = a * b;
  const s = p + c;
  if (s - s !== 0 || p === 0 || c === 0) return Math.fround(s);
  return Math.fround(odd(p, c));
}
export function fmaDouble(a: number, b: number, c: number): number {
  const p = a * b;
  if (a - a !== 0 || b - b !== 0 || a === 0 || b === 0) return p + c;
  // (The product may only seem to be infinite.)
  if (c - c !== 0) return c;
  const [x, y, z, w] = [Math.abs(a), Math.abs(b), Math.abs(p), Math.abs(c)];
  if (!(
    x < 1e290 &&
    y < 1e290 &&
    z < 1e290 &&
    z > 1e-250 &&
    w < 1e290 &&
    (w > 1e-250 || c === 0)
  ))
    return exactly(a, b, c);
  // The product's error.
  let t = SPLIT * a;
  const ah = t - (t - a);
  const al = a - ah;
  t = SPLIT * b;
  const bh = t - (t - b);
  const bl = b - bh;
  const e = al * bl - (p - ah * bh - al * bh - ah * bl);
  // c and that, then the product and what comes of it.
  const h = c + e;
  let u = h - c;
  const l = c - (h - u) + (e - u);
  const r = p + h;
  u = r - p;
  const m = p - (r - u) + (h - u);
  return r + odd(l, m);
}

/** A double as a whole number times a power of 2. */
function apart(x: number): [bigint, number] {
  D[0] = x;
  const e = Number((B[0] >> 52n) & 2047n);
  const f = B[0] & 0xfffffffffffffn;
  const m = e === 0 ? f : f | 0x10000000000000n;
  return [x < 0 ? -m : m, (e === 0 ? 1 : e) - 1075];
}
function exactly(a: number, b: number, c: number): number {
  const [am, ae] = apart(a);
  const [bm, be] = apart(b);
  const [cm, ce] = apart(c);
  let m = am * bm;
  let e = ae + be;
  if (cm !== 0n) {
    if (ce < e) {
      m = (m << BigInt(e - ce)) + cm;
      e = ce;
    } else m += cm << BigInt(ce - e);
  }
  if (m === 0n) return 0;
  const negative = m < 0n;
  if (negative) m = -m;
  // To 53 bits, or as many as there are that far down.
  const length = m.toString(2).length;
  const drop = Math.max(length - 53, -1074 - e);
  if (drop > 0) {
    const n = BigInt(drop);
    const rest = m & ((1n << n) - 1n);
    const half = 1n << (n - 1n);
    m >>= n;
    if (rest > half || (rest === half && m & 1n)) m++;
    e += drop;
  }
  // (Two steps: 2^e alone may be too small or too large.)
  const step = Math.trunc(e / 2);
  const r = Number(m) * 2 ** step * 2 ** (e - step);
  return negative ? -r : r;
}
