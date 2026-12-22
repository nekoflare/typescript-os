// The x87 FPU: 80-bit floating point, which long double is. A number is its
// sign and exponent (16 bits) and its significand (64 bits, a BigInt here);
// arithmetic is exact and rounded once, as the control word says (precision
// and direction). Transcendental functions are a double's (JavaScript's own),
// which is less than the real one gives. No exception is ever unmasked: their
// flags are the invalid operation's and the division by zero's.
import { CF, PF, ZF } from "./insn.js";
import { Access } from "./memory.js";
import type { Memory } from "./memory.js";

/** A register: what's in it. `m`'s top bit is the integer one. */
type Float80 = { se: number; m: bigint };

const TOP = 1n << 63n;
const QUIET = 1n << 62n;
const BIAS = 16383;
const SPECIAL = 0x7fff;
const ONES = (1n << 64n) - 1n;

const zero = (sign: number): Float80 => ({ se: sign << 15, m: 0n });
const infinity = (sign: number): Float80 => ({
  se: (sign << 15) | SPECIAL,
  m: TOP,
});
/** The real indefinite. */
const NAN: Float80 = { se: 0xffff, m: TOP | QUIET };

const sign = (x: Float80): number => x.se >> 15;
const exponent = (x: Float80): number => x.se & SPECIAL;
const isZero = (x: Float80): boolean => x.m === 0n;
const isNan = (x: Float80): boolean => exponent(x) === SPECIAL && x.m !== TOP;
const isInfinite = (x: Float80): boolean =>
  exponent(x) === SPECIAL && x.m === TOP;
/** What no CPU since the 387 takes: an integer bit that isn't as the exponent has it. */
const unsupported = (x: Float80): boolean =>
  exponent(x) !== 0 && (x.m & TOP) === 0n;
const negated = (x: Float80): Float80 => ({ se: x.se ^ 0x8000, m: x.m });

const bits = (v: bigint): number => {
  const hi = Number(v >> 64n);
  if (hi !== 0 || v >> 64n !== 0n) return v.toString(2).length;
  const h = Number(v >> 32n);
  return h !== 0
    ? 64 - Math.clz32(h)
    : 32 - Math.clz32(Number(v & 0xffffffffn));
};

/** v's lower n bits go, the rest rounded: control's rounding (0 nearest, 1 down, 2 up, 3 to zero); `more`: there was more below. */
function shifted(
  v: bigint,
  n: number,
  negative: number,
  rounding: number,
  more: boolean,
): bigint {
  if (n <= 0) {
    const r = v << BigInt(-n);
    return more && rounding === (negative ? 1 : 2) ? r + 1n : r;
  }
  const b = BigInt(n);
  const r = v >> b;
  const rest = v - (r << b);
  if (rest === 0n && !more) return r;
  if (rounding === 0) {
    const half = 1n << (b - 1n);
    return rest > half || (rest === half && (more || (r & 1n) !== 0n))
      ? r + 1n
      : r;
  }
  return rounding === (negative ? 1 : 2) ? r + 1n : r;
}

export type X87 = ReturnType<typeof createX87>;

export function createX87(M: Memory) {
  const stack: Float80[] = new Array<Float80>(8).fill(zero(0));
  /** Which registers are in use, a bit each (by their numbers, not ST's). */
  let used = 0;
  let top = 0;
  let control = 0x37f;
  /** Without TOP: the condition codes and the exceptions' flags. */
  let status = 0;

  const f64 = new Float64Array(1);
  const f64w = new Int32Array(f64.buffer);
  const f64b = new BigUint64Array(f64.buffer);
  const f32 = new Float32Array(1);
  const f32w = new Int32Array(f32.buffer);

  const rounding = (): number => (control >> 10) & 3;
  /** The bits of a significand the control word asks for. */
  const precision = (): number => [24, 64, 53, 64][(control >> 8) & 3];

  /** ±v * 2^e (and a little more, if `more`), rounded to `p` bits. */
  function make(
    negative: number,
    v: bigint,
    e: number,
    p = 64,
    more = false,
  ): Float80 {
    if (v === 0n) return zero(negative);
    const n = bits(v);
    let down = n - p;
    // (Where the exponent ends, so does the significand: denormals.)
    const lowest = 1 - BIAS - 63;
    down = Math.max(down, lowest + 64 - p - e);
    let r = shifted(v, down, negative, rounding(), more);
    let at = e + down;
    if (r === 0n) return zero(negative);
    let size = bits(r);
    if (size > 64) {
      r >>= 1n;
      at++;
      size--;
    }
    // Up against the top, as far as the exponent goes.
    const up = Math.min(64 - size, at - lowest);
    r <<= BigInt(up);
    at -= up;
    const exp = (r & TOP) !== 0n ? at + 63 + BIAS : 0;
    if (exp >= SPECIAL) {
      status |= 8;
      const how = rounding();
      if (how === 3 || how === (negative ? 2 : 1))
        return {
          se: (negative << 15) | 0x7ffe,
          m: ONES ^ ((1n << BigInt(64 - p)) - 1n),
        };
      return infinity(negative);
    }
    return { se: (negative << 15) | exp, m: r };
  }
  /** The power of two its significand's last bit is. */
  const scale = (x: Float80): number => Math.max(1, exponent(x)) - BIAS - 63;

  /** What comes of two operands when one is no number. */
  function nan(a: Float80, b: Float80): Float80 {
    if (unsupported(a) || unsupported(b)) return invalid();
    const quiet = (x: Float80): Float80 => ({ se: x.se, m: x.m | QUIET });
    if (signaling(a) || signaling(b)) status |= 1;
    if (isNan(a) && isNan(b))
      return quiet(b.m > a.m || (b.m === a.m && sign(a) !== 0) ? b : a);
    return quiet(isNan(a) ? a : b);
  }
  function invalid(): Float80 {
    status |= 1;
    return NAN;
  }
  function add(a: Float80, b: Float80): Float80 {
    if (unsupported(a) || unsupported(b)) return invalid();
    if (isNan(a) || isNan(b)) return nan(a, b);
    if (isInfinite(a))
      return isInfinite(b) && sign(a) !== sign(b) ? invalid() : a;
    if (isInfinite(b)) return b;
    if (isZero(a) && isZero(b))
      return zero(sign(a) === sign(b) ? sign(a) : rounding() === 1 ? 1 : 0);
    const ea = scale(a);
    const eb = scale(b);
    // (Too far apart: the smaller one is only what tips the rounding.)
    const far = 140;
    let e = Math.min(ea, eb);
    let x = a.m;
    let y = b.m;
    if (ea - eb > far && !isZero(a) && !isZero(b)) {
      e = ea - far;
      x <<= BigInt(far);
      y = 1n;
    } else if (eb - ea > far && !isZero(a) && !isZero(b)) {
      e = eb - far;
      y <<= BigInt(far);
      x = 1n;
    } else {
      x <<= BigInt(ea - e);
      y <<= BigInt(eb - e);
    }
    const r = (sign(a) ? -x : x) + (sign(b) ? -y : y);
    if (r === 0n) return zero(rounding() === 1 ? 1 : 0);
    return r < 0n ? make(1, -r, e, precision()) : make(0, r, e, precision());
  }
  function multiply(a: Float80, b: Float80): Float80 {
    if (unsupported(a) || unsupported(b)) return invalid();
    if (isNan(a) || isNan(b)) return nan(a, b);
    const s = sign(a) ^ sign(b);
    if (isInfinite(a) || isInfinite(b))
      return isZero(a) || isZero(b) ? invalid() : infinity(s);
    return make(s, a.m * b.m, scale(a) + scale(b), precision());
  }
  function divide(a: Float80, b: Float80): Float80 {
    if (unsupported(a) || unsupported(b)) return invalid();
    if (isNan(a) || isNan(b)) return nan(a, b);
    const s = sign(a) ^ sign(b);
    if (isInfinite(a)) return isInfinite(b) ? invalid() : infinity(s);
    if (isInfinite(b)) return zero(s);
    if (isZero(b)) {
      if (isZero(a)) return invalid();
      status |= 4;
      return infinity(s);
    }
    if (isZero(a)) return zero(s);
    const n = BigInt(66 + bits(b.m) - bits(a.m) + 1);
    const x = a.m << n;
    const q = x / b.m;
    return make(
      s,
      q,
      scale(a) - scale(b) - Number(n),
      precision(),
      q * b.m !== x,
    );
  }
  function root(a: Float80): Float80 {
    if (unsupported(a)) return invalid();
    if (isNan(a)) return nan(a, a);
    if (isZero(a)) return a;
    if (sign(a)) return invalid();
    if (isInfinite(a)) return a;
    const n = 134 - bits(a.m);
    let e = scale(a) - n;
    let v = a.m << BigInt(n);
    if (e & 1) {
      v <<= 1n;
      e--;
    }
    // Newton's, from above.
    let r = 1n << BigInt((bits(v) + 1) >> 1);
    for (;;) {
      const t = (r + v / r) >> 1n;
      if (t >= r) break;
      r = t;
    }
    return make(0, r, e / 2, precision(), r * r !== v);
  }
  /** To an integer, still a float. */
  function whole(a: Float80, how: number): Float80 {
    if (unsupported(a)) return invalid();
    const e = scale(a);
    if (exponent(a) === SPECIAL || isZero(a) || e >= 0) return a;
    const v = shifted(a.m, -e, sign(a), how, false);
    return v === 0n ? zero(sign(a)) : normal(sign(a), v, 0);
  }
  /** Exactly ±v * 2^e, which fits. */
  function normal(negative: number, v: bigint, e: number): Float80 {
    if (v === 0n) return zero(negative);
    const up = 64 - bits(v);
    return {
      se: (negative << 15) | (e - up + 63 + BIAS),
      m: v << BigInt(up),
    };
  }
  /** -1, 0, 1, or NaN if they can't be compared. */
  function compare(a: Float80, b: Float80): number {
    if (isNan(a) || isNan(b) || unsupported(a) || unsupported(b)) return NaN;
    if (isZero(a) && isZero(b)) return 0;
    if (sign(a) !== sign(b)) return sign(a) ? -1 : 1;
    const d =
      exponent(a) !== exponent(b)
        ? exponent(a) - exponent(b)
        : a.m === b.m
          ? 0
          : a.m > b.m
            ? 1
            : -1;
    return d === 0 ? 0 : d > 0 === (sign(a) === 0) ? 1 : -1;
  }

  // ---------------------------------------------------- other formats

  function fromDouble(): Float80 {
    const v = f64b[0];
    const s = Number(v >> 63n);
    const e = Number((v >> 52n) & 0x7ffn);
    const m = v & 0xfffffffffffffn;
    if (e === 0x7ff && m !== 0n && !(m >> 51n)) status |= 1;
    if (e === 0x7ff)
      return m === 0n
        ? infinity(s)
        : { se: (s << 15) | SPECIAL, m: TOP | QUIET | (m << 11n) };
    if (e === 0) return normal(s, m, -1074);
    return { se: (s << 15) | (e - 1023 + BIAS), m: TOP | (m << 11n) };
  }
  function fromSingle(): Float80 {
    const v = f32w[0];
    const s = v >>> 31;
    const e = (v >> 23) & 255;
    const m = BigInt(v & 0x7fffff);
    if (e === 255 && m !== 0n && !(m >> 22n)) status |= 1;
    if (e === 255)
      return m === 0n
        ? infinity(s)
        : { se: (s << 15) | SPECIAL, m: TOP | QUIET | (m << 40n) };
    if (e === 0) return normal(s, m, -149);
    return { se: (s << 15) | (e - 127 + BIAS), m: TOP | (m << 40n) };
  }
  /** The bits of a narrower float: `p` of a significand, `eb` of an exponent. */
  function narrow(a: Float80, p: number, eb: number): bigint {
    if (unsupported(a)) a = invalid();
    else if (signaling(a)) status |= 1;
    const s = BigInt(sign(a)) << BigInt(p - 1 + eb);
    const special = BigInt((1 << eb) - 1) << BigInt(p - 1);
    if (isNan(a))
      return (
        s |
        special |
        (((a.m | QUIET) >> BigInt(64 - p)) & ((1n << BigInt(p - 1)) - 1n))
      );
    if (isInfinite(a)) return s | special;
    if (isZero(a)) return s;
    const bias = (1 << (eb - 1)) - 1;
    const lowest = 2 - bias - p;
    const e = scale(a);
    const down = Math.max(bits(a.m) - p, lowest - e);
    const r = shifted(a.m, down, sign(a), rounding(), false);
    if (r === 0n) return s;
    // (One up may carry into the exponent, which is as it should be.)
    const at = e + down;
    const biased = r >> BigInt(p - 1) !== 0n ? at - lowest + 1 : 0;
    const v = biased === 0 ? r : (BigInt(biased - 1) << BigInt(p - 1)) + r;
    if (v >= special) {
      status |= 8;
      const how = rounding();
      return how === 3 || how === (sign(a) ? 2 : 1)
        ? s | (special - 1n)
        : s | special;
    }
    return s | v;
  }
  function fromInteger(v: bigint): Float80 {
    return v < 0n ? normal(1, -v, 0) : normal(0, v, 0);
  }
  /** As an integer of so many bits; the least one if it isn't one. */
  function toInteger(a: Float80, n: number, how: number): bigint {
    const least = -(1n << BigInt(n - 1));
    if (unsupported(a) || exponent(a) === SPECIAL || exponent(a) > BIAS + 64) {
      status |= 1;
      return least;
    }
    const e = scale(a);
    const v =
      e >= 0
        ? a.m << BigInt(e)
        : shifted(a.m, Math.min(-e, 200), sign(a), how, false);
    const r = sign(a) ? -v : v;
    if (r < least || r >= -least) {
      status |= 1;
      return least;
    }
    return r;
  }
  /** As a double, for what's worked out with those. */
  function approximate(a: Float80): number {
    const [c, s] = [control, status];
    control = 0x37f;
    f64b[0] = narrow(a, 53, 11);
    [control, status] = [c, s];
    return f64[0];
  }
  function approximated(x: number): Float80 {
    f64[0] = x;
    return fromDouble();
  }

  // ---------------------------------------------------- the stack

  const st = (i: number): Float80 => stack[(top + i) & 7];
  function get(i: number): Float80 {
    if (((used >> ((top + i) & 7)) & 1) !== 0) return st(i);
    // Nothing's there: a stack underflow.
    status = (status | 0x41) & ~0x200;
    return NAN;
  }
  function set(i: number, v: Float80): void {
    const r = (top + i) & 7;
    stack[r] = v;
    used |= 1 << r;
  }
  function push(v: Float80): void {
    top = (top - 1) & 7;
    if ((used >> top) & 1) {
      status |= 0x241;
      v = NAN;
    }
    set(0, v);
  }
  function pop(): void {
    used &= ~(1 << top);
    top = (top + 1) & 7;
  }

  // ---------------------------------------------------- memory

  const upper = M.upper;
  function loadSingle(lo: number, hi: number): Float80 {
    f32w[0] = M.read32(lo, hi);
    return fromSingle();
  }
  function loadDouble(lo: number, hi: number): Float80 {
    f64w[0] = M.read64(lo, hi);
    f64w[1] = upper[0];
    return fromDouble();
  }
  const long = (lo: number, hi: number): bigint =>
    (BigInt(hi) << 32n) | BigInt(lo >>> 0);
  function loadLong(lo: number, hi: number): bigint {
    const v = M.read64(lo, hi);
    return long(v, upper[0]);
  }
  function storeLong(lo: number, hi: number, v: bigint): void {
    M.write64(
      lo,
      hi,
      Number(v & 0xffffffffn) | 0,
      Number((v >> 32n) & 0xffffffffn) | 0,
    );
  }
  const beyond = (lo: number, hi: number, n: number): [number, number] => {
    const to = (lo + n) | 0;
    return [to, to >>> 0 < lo >>> 0 ? hi + 1 : hi];
  };

  // ---------------------------------------------------- instructions

  /** d op s, by the number the opcode has it. */
  function arithmetic(op: number, a: Float80, b: Float80): Float80 {
    switch (op) {
      case 0:
        return add(a, b);
      case 1:
        return multiply(a, b);
      case 4:
        return add(a, isNan(b) ? b : negated(b));
      case 5:
        return add(b, isNan(a) ? a : negated(a));
      case 6:
        return divide(a, b);
    }
    return divide(b, a);
  }
  /** C3, C2 and C0. */
  function compared(a: Float80, b: Float80, quiet: boolean): void {
    const r = compare(a, b);
    if (r !== r && (!quiet || signaling(a) || signaling(b))) status |= 1;
    status =
      (status & ~0x4700) |
      (r !== r ? 0x4500 : r > 0 ? 0 : r < 0 ? 0x100 : 0x4000);
  }
  const signaling = (x: Float80): boolean =>
    (isNan(x) && (x.m & QUIET) === 0n) || unsupported(x);
  function basic(op: number, b: Float80): void {
    if (op === 2 || op === 3) {
      compared(get(0), b, false);
      if (op === 3) pop();
    } else set(0, arithmetic(op, get(0), b));
  }
  /** fprem (truncating) and fprem1 (to the nearest). */
  function remainder(nearest: boolean): void {
    const a = get(0);
    const b = get(1);
    status &= ~0x4700;
    if (unsupported(a) || unsupported(b)) return set(0, invalid());
    if (isNan(a) || isNan(b)) return set(0, nan(a, b));
    if (isInfinite(a) || isZero(b)) return set(0, invalid());
    if (isInfinite(b) || isZero(a)) return set(0, make(sign(a), a.m, scale(a)));
    const ea = scale(a);
    const eb = scale(b);
    const e = Math.min(ea, eb);
    // (All at once, however far apart: programs see it done.)
    const x = a.m << BigInt(ea - e);
    const y = b.m << BigInt(eb - e);
    let q = x / y;
    let r = x - q * y;
    let negative = sign(a);
    if (nearest && (2n * r > y || (2n * r === y && (q & 1n) !== 0n))) {
      r = y - r;
      q++;
      negative ^= 1;
    }
    const n = Number(q & 7n);
    status |= (n & 1 ? 0x200 : 0) | (n & 2 ? 0x4000 : 0) | (n & 4 ? 0x100 : 0);
    set(0, r === 0n ? zero(sign(a)) : make(negative, r, e));
  }
  function examine(): void {
    const a = st(0);
    let c = 0;
    if (((used >> top) & 1) === 0) c = 0x4100;
    else if (unsupported(a)) c = 0;
    else if (isNan(a)) c = 0x100;
    else if (isInfinite(a)) c = 0x500;
    else if (isZero(a)) c = 0x4000;
    else if (exponent(a) === 0) c = 0x4400;
    else c = 0x400;
    status = (status & ~0x4700) | c | (sign(a) ? 0x200 : 0);
  }
  /** Constants: 1, and log2(10), log2(e), pi, log10(2) and ln(2) with 32 bits more than there's room for, to be rounded as anything. */
  const CONSTANTS: [number, bigint][] = [
    [BIAS, 0x800000000000000000000000n],
    [BIAS + 1, 0xd49a784bcd1b8afe492bf6ffn],
    [BIAS, 0xb8aa3b295c17f0bbbe87fed0n],
    [BIAS + 1, 0xc90fdaa22168c234c4c6628bn],
    [BIAS - 2, 0x9a209a84fbcff7988f8959acn],
    [BIAS - 1, 0xb17217f7d1cf79abc9e3b398n],
    [0, 0n],
  ];
  const constant = (n: number): Float80 => ({
    se: CONSTANTS[n][0],
    m: shifted(CONSTANTS[n][1], 32, 0, rounding(), false),
  });
  function reset(): void {
    control = 0x37f;
    status = 0;
    top = 0;
    used = 0;
  }
  const word = (): number => (status & ~0x3800) | (top << 11);
  /** Two bits a register: 3 is empty. */
  function tags(): number {
    let t = 0;
    for (let r = 0; r < 8; r++) {
      const v = stack[r];
      const tag =
        ((used >> r) & 1) === 0
          ? 3
          : isZero(v)
            ? 1
            : exponent(v) === SPECIAL || exponent(v) === 0
              ? 2
              : 0;
      t |= tag << (2 * r);
    }
    return t;
  }
  const single = (f: (x: number) => number): void => {
    const a = get(0);
    set(0, isNan(a) ? nan(a, a) : approximated(f(approximate(a))));
    status &= ~0x400;
  };

  /** D9 with a register: by its ModRM byte's lower 6 bits. */
  function plain(op: number): boolean {
    if (op >= 0x28 && op < 0x2f) {
      push(constant(op - 0x28));
      return true;
    }
    switch (op) {
      case 0x10: // fnop
        return true;
      case 0x20: // fchs
        set(0, negated(get(0)));
        return true;
      case 0x21: // fabs
        set(0, { se: get(0).se & SPECIAL, m: get(0).m });
        return true;
      case 0x24: // ftst
        compared(get(0), zero(0), false);
        return true;
      case 0x25:
        examine();
        return true;
      case 0x30: // f2xm1
        single((x) => Math.expm1(x * Math.LN2));
        return true;
      case 0x31: // fyl2x
      case 0x39: {
        // fyl2xp1
        const x = approximate(get(0));
        const l = op === 0x31 ? Math.log2(x) : Math.log1p(x) / Math.LN2;
        const y = get(1);
        const r =
          op === 0x31 && x < 0 ? invalid() : multiply(approximated(l), y);
        pop();
        set(0, r);
        return true;
      }
      case 0x32: // fptan
        single(Math.tan);
        push(constant(0));
        return true;
      case 0x33: {
        // fpatan
        const r = Math.atan2(approximate(get(1)), approximate(get(0)));
        pop();
        set(0, approximated(r));
        return true;
      }
      case 0x34: {
        // fxtract
        const a = get(0);
        if (unsupported(a) || isNan(a)) {
          const v = nan(a, a);
          set(0, v);
          push(v);
          return true;
        }
        if (isInfinite(a) || isZero(a)) {
          if (isZero(a)) status |= 4;
          set(0, infinity(isZero(a) ? 1 : 0));
          push(a);
          return true;
        }
        const n = bits(a.m);
        set(0, fromInteger(BigInt(scale(a) + n - 1)));
        push({
          se: (a.se & 0x8000) | BIAS,
          m: a.m << BigInt(64 - n),
        });
        return true;
      }
      case 0x35:
      case 0x38:
        remainder(op === 0x35);
        return true;
      case 0x36: // fdecstp
        top = (top - 1) & 7;
        return true;
      case 0x37: // fincstp
        top = (top + 1) & 7;
        return true;
      case 0x3a:
        set(0, root(get(0)));
        return true;
      case 0x3b: {
        // fsincos
        const x = approximate(get(0));
        set(0, approximated(Math.sin(x)));
        push(approximated(Math.cos(x)));
        status &= ~0x400;
        return true;
      }
      case 0x3c: {
        // frndint
        const a = get(0);
        set(0, isNan(a) ? nan(a, a) : whole(a, rounding()));
        return true;
      }
      case 0x3d: {
        // fscale
        const a = get(0);
        const b = get(1);
        if (unsupported(a) || unsupported(b)) set(0, invalid());
        else if (isNan(a) || isNan(b)) set(0, nan(a, b));
        else if (isInfinite(b))
          set(
            0,
            sign(b)
              ? isInfinite(a)
                ? invalid()
                : zero(sign(a))
              : isZero(a)
                ? invalid()
                : infinity(sign(a)),
          );
        else if (!isZero(a) && !isInfinite(a)) {
          const by = Number(sign(b) ? -integral(b) : integral(b));
          set(0, make(sign(a), a.m, scale(a) + by));
        }
        return true;
      }
      case 0x3e:
        single(Math.sin);
        return true;
      case 0x3f:
        single(Math.cos);
        return true;
    }
    return false;
  }
  /** Its size without its fraction, 2^17 at the most. */
  function integral(a: Float80): bigint {
    const e = scale(a);
    const v = e >= 0 ? 1n << 17n : a.m >> BigInt(Math.min(-e, 100));
    return v > 1n << 17n ? 1n << 17n : v;
  }

  /** Does what the opcode's lower 3 bits (above) and ModRM's reg (below) say, with ST(i) or memory; whether there is such an instruction. */
  function run(
    op: number,
    mem: boolean,
    i: number,
    lo: number,
    hi: number,
    flags: () => number,
    setFlags: (f: number) => void,
  ): boolean {
    const which = op >> 3;
    const reg = op & 7;
    if (mem) return memory(which, reg, lo, hi);
    switch (which) {
      case 0:
        basic(reg, get(i));
        return true;
      case 1:
        if (reg === 0) push(get(i));
        else if (reg === 1) {
          const a = get(0);
          set(0, get(i));
          set(i, a);
        } else return plain((reg << 3) | i);
        return true;
      case 2:
        if (reg < 4) {
          // fcmovb, e, be, u
          if (flags() & [CF, ZF, CF | ZF, PF][reg]) set(0, get(i));
        } else if (reg === 5 && i === 1) {
          compared(get(0), get(1), true);
          pop();
          pop();
        } else return false;
        return true;
      case 3:
        if (reg < 4) {
          if (!(flags() & [CF, ZF, CF | ZF, PF][reg])) set(0, get(i));
        } else if (reg === 4 && i === 2) status &= 0x7f00;
        else if (reg === 4 && i === 3) reset();
        else if (reg === 5 || reg === 6) comi(i, reg === 5, setFlags);
        else return false;
        return true;
      case 4:
        if (reg === 2 || reg === 3) basic(reg, get(i));
        // (ST(i) is the destination: the opcodes for reversed are the other way round.)
        else set(i, arithmetic(reg < 2 ? reg : reg ^ 1, get(i), get(0)));
        return true;
      case 5:
        if (reg === 0) used &= ~(1 << ((top + i) & 7));
        else if (reg === 2 || reg === 3) {
          set(i, get(0));
          if (reg === 3) pop();
        } else if (reg === 4 || reg === 5) {
          compared(get(0), get(i), true);
          if (reg === 5) pop();
        } else return false;
        return true;
      case 6:
        if (reg === 3) {
          if (i !== 1) return false;
          compared(get(0), get(1), false);
          pop();
          pop();
          return true;
        }
        if (reg === 2) return false;
        set(i, arithmetic(reg < 2 ? reg : reg ^ 1, get(i), get(0)));
        pop();
        return true;
      case 7:
        if (reg === 4 && i === 0) {
          status_ = word();
          return true;
        }
        if (reg === 5 || reg === 6) {
          comi(i, reg === 5, setFlags);
          pop();
          return true;
        }
    }
    return false;
  }
  function comi(
    i: number,
    quiet: boolean,
    setFlags: (f: number) => void,
  ): void {
    const a = get(0);
    const b = get(i);
    const r = compare(a, b);
    if (r !== r && (!quiet || signaling(a) || signaling(b))) status |= 1;
    setFlags(r !== r ? ZF | PF | CF : r > 0 ? 0 : r < 0 ? CF : ZF);
  }
  /** What fnstsw ax has for the interpreter; -1: nothing. */
  let status_ = -1;

  function memory(which: number, reg: number, lo: number, hi: number): boolean {
    switch (which) {
      case 0:
        basic(reg, loadSingle(lo, hi));
        return true;
      case 4:
        basic(reg, loadDouble(lo, hi));
        return true;
      case 2:
        basic(reg, fromInteger(BigInt(M.read32(lo, hi))));
        return true;
      case 6:
        basic(reg, fromInteger(BigInt((M.read16(lo, hi) << 16) >> 16)));
        return true;
      case 1:
        switch (reg) {
          case 0:
            push(loadSingle(lo, hi));
            return true;
          case 2:
          case 3:
            M.write32(lo, hi, Number(narrow(get(0), 24, 8)) | 0);
            if (reg === 3) pop();
            return true;
          case 4:
            loadEnvironment(lo, hi);
            return true;
          case 5:
            control = (M.read16(lo, hi) & 0x1f7f) | 0x40;
            return true;
          case 6:
            storeEnvironment(lo, hi);
            // (And every exception is masked.)
            control |= 0x3f;
            return true;
          case 7:
            M.write16(lo, hi, control);
            return true;
        }
        return false;
      case 5:
        switch (reg) {
          case 0:
            push(loadDouble(lo, hi));
            return true;
          case 1:
            storeLong(lo, hi, toInteger(get(0), 64, 3));
            pop();
            return true;
          case 2:
          case 3:
            storeLong(lo, hi, narrow(get(0), 53, 11));
            if (reg === 3) pop();
            return true;
          case 4: {
            loadEnvironment(lo, hi);
            for (let i = 0; i < 8; i++)
              stack[(top + i) & 7] = loadTen(...beyond(lo, hi, 28 + 10 * i));
            return true;
          }
          case 6: {
            M.writable(lo, hi, 108);
            storeEnvironment(lo, hi);
            for (let i = 0; i < 8; i++)
              storeTen(...beyond(lo, hi, 28 + 10 * i), st(i));
            reset();
            return true;
          }
          case 7:
            M.write16(lo, hi, word());
            return true;
        }
        return false;
      case 3:
        switch (reg) {
          case 0:
            push(fromInteger(BigInt(M.read32(lo, hi))));
            return true;
          case 1:
          case 2:
          case 3:
            M.write32(
              lo,
              hi,
              Number(toInteger(get(0), 32, reg === 1 ? 3 : rounding())),
            );
            if (reg !== 2) pop();
            return true;
          case 5:
            push(loadTen(lo, hi));
            return true;
          case 7:
            M.writable(lo, hi, 10);
            storeTen(lo, hi, get(0));
            pop();
            return true;
        }
        return false;
      case 7:
        switch (reg) {
          case 0:
            push(fromInteger(BigInt((M.read16(lo, hi) << 16) >> 16)));
            return true;
          case 1:
          case 2:
          case 3:
            M.write16(
              lo,
              hi,
              Number(toInteger(get(0), 16, reg === 1 ? 3 : rounding())),
            );
            if (reg !== 2) pop();
            return true;
          case 5:
            push(fromInteger(loadLong(lo, hi)));
            return true;
          case 7:
            storeLong(lo, hi, toInteger(get(0), 64, rounding()));
            pop();
            return true;
        }
        return false;
    }
    return false;
  }
  function loadTen(lo: number, hi: number): Float80 {
    M.at(lo, hi, Access.Read);
    const m = BigInt.asUintN(64, loadLong(lo, hi));
    return { se: M.read16(...beyond(lo, hi, 8)), m };
  }
  function storeTen(lo: number, hi: number, v: Float80): void {
    storeLong(lo, hi, v.m);
    M.write16(...beyond(lo, hi, 8), v.se);
  }
  function storeEnvironment(lo: number, hi: number): void {
    M.writable(lo, hi, 28);
    const v = [
      control | 0xffff0000,
      word() | 0xffff0000,
      tags() | 0xffff0000,
      0,
      0,
      0,
      0xffff0000,
    ];
    v.forEach((x, k) => M.write32(...beyond(lo, hi, 4 * k), x));
  }
  function loadEnvironment(lo: number, hi: number): void {
    const c = M.read16(lo, hi);
    const s = M.read16(...beyond(lo, hi, 4));
    const t = M.read16(...beyond(lo, hi, 8));
    M.read32(...beyond(lo, hi, 24));
    control = (c & 0x1f7f) | 0x40;
    status = s & ~0x3800;
    top = (s >> 11) & 7;
    used = 0;
    for (let r = 0; r < 8; r++) if (((t >> (2 * r)) & 3) !== 3) used |= 1 << r;
  }

  /** The first 160 bytes of FXSAVE's area. */
  function save(area: Uint8Array): void {
    const v = new DataView(area.buffer, area.byteOffset);
    v.setUint16(0, control, true);
    v.setUint16(2, word(), true);
    v.setUint16(4, used, true);
    for (let i = 0; i < 8; i++) {
      v.setBigUint64(32 + 16 * i, st(i).m, true);
      v.setUint16(40 + 16 * i, st(i).se, true);
    }
  }
  function restore(area: Uint8Array): void {
    const v = new DataView(area.buffer, area.byteOffset);
    control = (v.getUint16(0, true) & 0x1f7f) | 0x40;
    const s = v.getUint16(2, true);
    status = s & ~0x3800;
    top = (s >> 11) & 7;
    used = v.getUint16(4, true) & 255;
    for (let i = 0; i < 8; i++)
      stack[(top + i) & 7] = {
        se: v.getUint16(40 + 16 * i, true),
        m: v.getBigUint64(32 + 16 * i, true),
      };
  }

  return {
    run,
    save,
    restore,
    reset,
    /** The status word, if the last instruction was one that wants it in AX; or -1. */
    takeStatus(): number {
      const s = status_;
      status_ = -1;
      return s;
    },
  };
}
