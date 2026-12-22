// a * b + c, rounded once, as FMA's instructions have it. A double has a
// product of floats exactly; doubles' takes the errors of the product (Dekker's)
// and the sum, which are doubles themselves. Where those might overflow or be
// lost, whole numbers do it.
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
// What's added to the sum of the product and c, r, is what both lost, s. That's
// rounded itself, which only matters where r + s is just between two numbers:
// how far the result is off, twice, is a step between numbers then, and only
// then is it worked out the long way.
export function fmaSingle(a: number, b: number, c: number): number {
  const p = a * b;
  const s = p + c;
  const r = Math.fround(s);
  const d = 2 * (s - r);
  if (d === 0 || d !== d || Math.fround(r + d) !== r + d) return r;
  return s - s !== 0 || p === 0 || c === 0 ? r : Math.fround(odd(p, c));
}
export function fmaDouble(a: number, b: number, c: number): number {
  const p = a * b;
  const z = Math.abs(p);
  if (!(
    z > 1e-250 &&
    z < 1e290 &&
    Math.abs(a) < 1e290 &&
    Math.abs(b) < 1e290 &&
    Math.abs(c) < 1e290
  ))
    return rarely(a, b, c);
  let t = SPLIT * a;
  const ah = t - (t - a);
  const al = a - ah;
  t = SPLIT * b;
  const bh = t - (t - b);
  const bl = b - bh;
  const e = al * bl - (p - ah * bh - al * bh - ah * bl);
  const r = p + c;
  t = r - p;
  const s = p - (r - t) + (c - t) + e;
  const q = r + s;
  const d = 2 * (s - (q - r));
  if (d !== 0 && q + d - q === d) return exactly(a, b, c);
  return q;
}
function rarely(a: number, b: number, c: number): number {
  if (a - a !== 0 || b - b !== 0 || a === 0 || b === 0) return a * b + c;
  // (The product may only seem to be infinite.)
  if (c - c !== 0) return c;
  return exactly(a, b, c);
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

/**
 * FMA of floats in an array: four of them from `d` on, and if `long` as many
 * `half` further on, as fmaDoubles has it. A sum that isn't exact doesn't
 * matter if a little more and a little less make the same float (which NaNs
 * never do).
 */
export function fmaSingles(
  V: Float32Array,
  d: number,
  a: number,
  b: number,
  c: number,
  half: number,
  long: boolean,
  sp: number,
  sc: number,
  rest: (d: number, a: number, b: number, c: number) => void,
): void {
  for (let h = 0; h <= (long ? half : 0); h += half)
    for (let i = h; i < h + 4; i++) {
      const t = sp * V[a + i] * V[b + i] + sc * V[c + i];
      const q = Math.fround(t * 1.0000000000000002);
      if (q === Math.fround(t * 0.9999999999999998)) V[d + i] = q;
      else rest(d + i, a + i, b + i, c + i);
    }
}
/**
 * FMA of doubles in an array: `n` of them from `d` on become those at `a`
 * times those at `b` plus those at `c`, `sp` and `sc` (1 or -1) being the
 * product's and c's signs; `odd` is what's left for fmaDouble and who knows
 * NaNs. (All in one, as numbers that are passed are objects.)
 */
export function fmaDoubles(
  V: Float64Array,
  d: number,
  a: number,
  b: number,
  c: number,
  n: number,
  sp: number,
  sc: number,
  rest: (d: number, a: number, b: number, c: number) => void,
): void {
  for (let i = 0; i < n; i++) {
    const x = sp * V[a + i];
    const y = V[b + i];
    const w = sc * V[c + i];
    const p = x * y;
    const z = Math.abs(p);
    // (What's too large becomes a NaN on the way.)
    if (z > 1e-250) {
      let t = SPLIT * x;
      const xh = t - (t - x);
      const xl = x - xh;
      t = SPLIT * y;
      const yh = t - (t - y);
      const yl = y - yh;
      const e = xl * yl - (p - xh * yh - xl * yh - xh * yl);
      const r = p + w;
      t = r - p;
      const s = p - (r - t) + (w - t) + e;
      const q = r + s;
      const k = 2 * (s - (q - r));
      if (q === q && (k === 0 || q + k - q !== k)) {
        V[d + i] = q;
        continue;
      }
    }
    rest(d + i, a + i, b + i, c + i);
  }
}
