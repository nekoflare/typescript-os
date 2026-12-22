// SSE to SSE4.2, and what AVX does to each half: d = f(d, s, imm), on the state's xmm registers (and its
// temporary, where an operand from memory is). Results are the CPU's to the
// last bit, NaNs included, but for rcpps and rsqrtps, which the architecture
// only bounds: these are as near as can be. Arithmetic rounds to the nearest,
// whatever MXCSR says; conversions to integers round as it says. Of its
// exceptions' flags there are the invalid operation's and the division by zero's.
import { IMM } from "./insn.js";
import { fmaDouble, fmaDoubles, fmaSingle, fmaSingles } from "./fma.js";
import { MXCSR, TEMP2, UPPER_HALF, XMM } from "./state.js";
import { Sse, Whole } from "./sseops.js";

export type SseFunction = (d: number, s: number, imm: number) => void;

/** Words of the state for a number on its way, and for eight. */
const SCRATCH = XMM + 4 * 18;
const ASIDE = XMM + 4 * 20;

/** An immediate as the upper half of 32 bytes has it: some have bits of their own there. */
export function upperImmediate(op: Sse, imm: number): number {
  switch (op) {
    case Sse.Blendps:
    case Sse.Pblendd:
      return imm >> 4;
    case Sse.Blendpd:
    case Sse.Shufpd:
    case Sse.PermilpdImm:
      return imm >> 2;
    case Sse.Mpsadbw:
      return imm >> 3;
    // (These are a register's number.)
    case Sse.Blendvps:
    case Sse.Blendvpd:
    case Sse.Pblendvb:
      return imm + UPPER_HALF;
  }
  return imm;
}

/** What integers that can't be told are. */
const INDEFINITE = -0x80000000;

/** Rounded to an integer as MXCSR's (or the x87's) rounding control says. */
export function rounded(x: number, control: number): number {
  switch (control & 3) {
    case 1:
      return Math.floor(x);
    case 2:
      return Math.ceil(x);
    case 3:
      return Math.trunc(x);
  }
  const down = Math.floor(x);
  const rest = x - down;
  if (rest < 0.5 || (rest === 0.5 && down % 2 === 0)) return down;
  return down + 1;
}

/** A 64-bit integer as a double. */
export const toDouble = (lo: number, hi: number): number =>
  hi * 4294967296 + (lo >>> 0);
/** As a float, rounded once: what a double can't have of it is one bit that says there's more. */
export const toSingle = (lo: number, hi: number): number =>
  hi >= -0x200000 && hi < 0x200000
    ? Math.fround(hi * 4294967296 + (lo >>> 0))
    : Math.fround(
        hi * 4294967296 +
          (((lo & ~0x7ff) | ((lo & 0x7ff) !== 0 ? 0x800 : 0)) >>> 0),
      );

export function createSse(S: Int32Array): {
  run: SseFunction[];
  /** Whole's: d = f(v, s, imm). */
  all: ((d: number, v: number, s: number, imm: number) => void)[];
  fma: (d: number, v: number, s: number, how: number, long: boolean) => void;
  singles: (
    d: number,
    a: number,
    c: number,
    e: number,
    kind: number,
    long: boolean,
  ) => void;
  toHalves: (to: number, s: number, imm: number) => void;
  F: Float32Array;
  D: Float64Array;
} {
  const F = new Float32Array(S.buffer, S.byteOffset, S.length);
  const D = new Float64Array(S.buffer, S.byteOffset, S.length >> 1);
  const U16 = new Uint16Array(S.buffer, S.byteOffset, S.length * 2);
  const I16 = new Int16Array(S.buffer, S.byteOffset, S.length * 2);
  const U8 = new Uint8Array(S.buffer, S.byteOffset, S.length * 4);
  const I8 = new Int8Array(S.buffer, S.byteOffset, S.length * 4);
  const w = (n: number): number => XMM + 4 * n;
  const q = (n: number): number => (XMM >> 1) + 2 * n;
  const h = (n: number): number => 2 * XMM + 8 * n;
  const b = (n: number): number => 4 * XMM + 16 * n;
  const run: SseFunction[] = new Array<SseFunction>(Sse.Count);

  // ---------------------------------------------------- floating point

  const nan32 = (v: number): boolean => (v & 0x7fffffff) > 0x7f800000;
  const nan64 = (at: number): boolean => D[at >> 1] !== D[at >> 1];
  /** What an operation gives that has no number for its result: at words `at`, of operands at `at` and `from`. */
  function lost32(at: number, from: number): void {
    if (nan32(S[at])) S[at] |= 0x400000;
    else if (nan32(S[from])) S[at] = S[from] | 0x400000;
    else {
      S[at] = 0xffc00000 | 0;
      S[MXCSR] |= 1;
    }
  }
  function lost64(at: number, from: number): void {
    if (nan64(at)) S[at + 1] |= 0x80000;
    else if (nan64(from)) {
      S[at] = S[from];
      S[at + 1] = S[from + 1] | 0x80000;
    } else {
      S[at] = 0;
      S[at + 1] = 0xfff80000 | 0;
      S[MXCSR] |= 1;
    }
  }
  /** An operation's four forms: ps, pd, ss, sd. */
  function arithmetic(op: Sse, f: (a: number, b: number) => number): void {
    const single = (at: number, from: number): void => {
      const r = Math.fround(f(F[at], F[from]));
      if (r === r) F[at] = r;
      else lost32(at, from);
    };
    const double = (at: number, from: number): void => {
      const r = f(D[at >> 1], D[from >> 1]);
      if (r === r) D[at >> 1] = r;
      else lost64(at, from);
    };
    run[op] = (d, s) => {
      for (let i = 0; i < 4; i++) single(w(d) + i, w(s) + i);
    };
    run[op + 1] = (d, s) => {
      double(w(d), w(s));
      double(w(d) + 2, w(s) + 2);
    };
    run[op + 2] = (d, s) => single(w(d), w(s));
    run[op + 3] = (d, s) => double(w(d), w(s));
  }
  arithmetic(Sse.Addps, (a, b) => a + b);
  arithmetic(Sse.Subps, (a, b) => a - b);
  arithmetic(Sse.Mulps, (a, b) => a * b);
  arithmetic(Sse.Divps, (a, b) => {
    if (b === 0 && a !== 0 && a - a === 0) S[MXCSR] |= 4;
    return a / b;
  });

  /** What has one operand: its forms, too. */
  function unary(op: Sse, f: (a: number) => number): void {
    const single = (at: number, from: number): void => {
      const r = Math.fround(f(F[from]));
      if (r === r) F[at] = r;
      else {
        S[at] = S[from];
        lost32(at, from);
      }
    };
    const double = (at: number, from: number): void => {
      const r = f(D[from >> 1]);
      if (r === r) D[at >> 1] = r;
      else {
        S[at] = S[from];
        S[at + 1] = S[from + 1];
        lost64(at, from);
      }
    };
    run[op] = (d, s) => {
      for (let i = 0; i < 4; i++) single(w(d) + i, w(s) + i);
    };
    run[op + 1] = (d, s) => {
      double(w(d), w(s));
      double(w(d) + 2, w(s) + 2);
    };
    run[op + 2] = (d, s) => single(w(d), w(s));
    run[op + 3] = (d, s) => double(w(d), w(s));
  }
  unary(Sse.Sqrtps, (a) => Math.sqrt(a));
  {
    // (Only ps and ss: made as the others are, and put where they belong.)
    const reciprocal = (f: (a: number) => number): SseFunction[] => {
      const single = (at: number, from: number): void => {
        const r = Math.fround(f(F[from]));
        if (r === r) F[at] = r;
        else {
          S[at] = S[from];
          lost32(at, from);
        }
      };
      return [
        (d, s) => {
          for (let i = 0; i < 4; i++) single(w(d) + i, w(s) + i);
        },
        (d, s) => single(w(d), w(s)),
      ];
    };
    [run[Sse.Rcpps], run[Sse.Rcpss]] = reciprocal((a) => 1 / a);
    [run[Sse.Rsqrtps], run[Sse.Rsqrtss]] = reciprocal((a) => 1 / Math.sqrt(a));
  }

  /** The second operand, unless the first is less (or greater): NaNs and zeros too. */
  function choose(op: Sse, first: (a: number, b: number) => boolean): void {
    const single = (at: number, from: number): void => {
      if (!first(F[at], F[from])) S[at] = S[from];
    };
    const double = (at: number, from: number): void => {
      if (first(D[at >> 1], D[from >> 1])) return;
      S[at] = S[from];
      S[at + 1] = S[from + 1];
    };
    run[op] = (d, s) => {
      for (let i = 0; i < 4; i++) single(w(d) + i, w(s) + i);
    };
    run[op + 1] = (d, s) => {
      double(w(d), w(s));
      double(w(d) + 2, w(s) + 2);
    };
    run[op + 2] = (d, s) => single(w(d), w(s));
    run[op + 3] = (d, s) => double(w(d), w(s));
  }
  choose(Sse.Minps, (a, b) => a < b);
  choose(Sse.Maxps, (a, b) => a > b);

  /** (AVX's have 32: by bit 3 a NaN gives what it doesn't without it; bit 4 is about exceptions.) */
  const compare = (a: number, b: number, how: number): number => {
    let r: boolean;
    if (how & 8 && (how & 3) !== 3 && (a !== a || b !== b))
      return how & 4 ? 0 : -1;
    if ((how & 11) === 11) return how & 4 ? -1 : 0;
    how &= 7;
    switch (how & 3) {
      case 0:
        r = a === b;
        break;
      case 1:
        r = a < b;
        break;
      case 2:
        r = a <= b;
        break;
      default:
        r = a !== a || b !== b;
    }
    return r === how < 4 ? -1 : 0;
  };
  run[Sse.Cmpps] = (d, s, imm) => {
    for (let i = 0; i < 4; i++)
      S[w(d) + i] = compare(F[w(d) + i], F[w(s) + i], imm);
  };
  run[Sse.Cmpss] = (d, s, imm) => {
    S[w(d)] = compare(F[w(d)], F[w(s)], imm);
  };
  run[Sse.Cmppd] = (d, s, imm) => {
    const lo = compare(D[q(d)], D[q(s)], imm);
    const hi = compare(D[q(d) + 1], D[q(s) + 1], imm);
    S[w(d)] = S[w(d) + 1] = lo;
    S[w(d) + 2] = S[w(d) + 3] = hi;
  };
  run[Sse.Cmpsd] = (d, s, imm) => {
    S[w(d)] = S[w(d) + 1] = compare(D[q(d)], D[q(s)], imm);
  };

  // ---------------------------------------------------- conversions

  /** The float at word `from`, as a double at `at`. */
  function widen(at: number, from: number): void {
    const v = S[from];
    if (nan32(v)) {
      S[at] = v << 29;
      S[at + 1] = (v & 0x80000000) | 0x7ff80000 | ((v >>> 3) & 0x7ffff);
    } else D[at >> 1] = F[from];
  }
  function narrow(at: number, from: number): void {
    const x = D[from >> 1];
    if (x === x) F[at] = x;
    else
      S[at] =
        (S[from + 1] & 0x80000000) |
        0x7fc00000 |
        ((S[from + 1] & 0x7ffff) << 3) |
        (S[from] >>> 29);
  }
  const integer = (x: number, control: number): number => {
    const r = rounded(x, control);
    if (r >= -0x80000000 && r < 0x80000000) return r;
    S[MXCSR] |= 1;
    return INDEFINITE;
  };
  const control = (): number => S[MXCSR] >> 13;
  run[Sse.Cvtps2pd] = (d, s) => {
    const hi = S[w(s) + 1];
    widen(w(d), w(s));
    // (The first may have been written over what the second is made of.)
    S[w(d) + 2] = hi;
    const at = w(d) + 2;
    widen(at, at);
  };
  run[Sse.Cvtss2sd] = (d, s) => widen(w(d), w(s));
  run[Sse.Cvtpd2ps] = (d, s) => {
    narrow(w(d), w(s));
    narrow(w(d) + 1, w(s) + 2);
    S[w(d) + 2] = S[w(d) + 3] = 0;
  };
  run[Sse.Cvtsd2ss] = (d, s) => narrow(w(d), w(s));
  run[Sse.Cvtdq2ps] = (d, s) => {
    for (let i = 0; i < 4; i++) F[w(d) + i] = S[w(s) + i];
  };
  run[Sse.Cvtps2dq] = (d, s) => {
    for (let i = 0; i < 4; i++) S[w(d) + i] = integer(F[w(s) + i], control());
  };
  run[Sse.Cvttps2dq] = (d, s) => {
    for (let i = 0; i < 4; i++) S[w(d) + i] = integer(F[w(s) + i], 3);
  };
  run[Sse.Cvtdq2pd] = (d, s) => {
    const lo = S[w(s)];
    const hi = S[w(s) + 1];
    D[q(d)] = lo;
    D[q(d) + 1] = hi;
  };
  const toIntegers = (d: number, s: number, how: number): void => {
    const lo = integer(D[q(s)], how);
    const hi = integer(D[q(s) + 1], how);
    S[w(d)] = lo;
    S[w(d) + 1] = hi;
    S[w(d) + 2] = S[w(d) + 3] = 0;
  };
  run[Sse.Cvtpd2dq] = (d, s) => toIntegers(d, s, control());
  run[Sse.Cvttpd2dq] = (d, s) => toIntegers(d, s, 3);

  // ---------------------------------------------------- bits, and moving them about

  const words = (op: Sse, f: (a: number, b: number) => number): void => {
    run[op] = (d, s) => {
      const x = w(d);
      const y = w(s);
      S[x] = f(S[x], S[y]);
      S[x + 1] = f(S[x + 1], S[y + 1]);
      S[x + 2] = f(S[x + 2], S[y + 2]);
      S[x + 3] = f(S[x + 3], S[y + 3]);
    };
  };
  words(Sse.And, (a, b) => a & b);
  words(Sse.Andn, (a, b) => ~a & b);
  words(Sse.Or, (a, b) => a | b);
  words(Sse.Xor, (a, b) => a ^ b);

  const set = (
    d: number,
    s0: number,
    s1: number,
    s2: number,
    s3: number,
  ): void => {
    S[w(d)] = s0;
    S[w(d) + 1] = s1;
    S[w(d) + 2] = s2;
    S[w(d) + 3] = s3;
  };
  run[Sse.Shufps] = (d, s, i) =>
    set(
      d,
      S[w(d) + (i & 3)],
      S[w(d) + ((i >> 2) & 3)],
      S[w(s) + ((i >> 4) & 3)],
      S[w(s) + (i >> 6)],
    );
  run[Sse.Pshufd] = (d, s, i) =>
    set(
      d,
      S[w(s) + (i & 3)],
      S[w(s) + ((i >> 2) & 3)],
      S[w(s) + ((i >> 4) & 3)],
      S[w(s) + (i >> 6)],
    );
  run[Sse.Shufpd] = (d, s, i) => {
    const a = w(d) + 2 * (i & 1);
    const c = w(s) + (i & 2);
    set(d, S[a], S[a + 1], S[c], S[c + 1]);
  };
  const four = (d: number, s: number, i: number, half: number): void => {
    const from = h(s) + half;
    const v0 = U16[from + (i & 3)];
    const v1 = U16[from + ((i >> 2) & 3)];
    const v2 = U16[from + ((i >> 4) & 3)];
    const v3 = U16[from + (i >> 6)];
    if (d !== s) set(d, S[w(s)], S[w(s) + 1], S[w(s) + 2], S[w(s) + 3]);
    const to = h(d) + half;
    U16[to] = v0;
    U16[to + 1] = v1;
    U16[to + 2] = v2;
    U16[to + 3] = v3;
  };
  run[Sse.Pshuflw] = (d, s, i) => four(d, s, i, 0);
  run[Sse.Pshufhw] = (d, s, i) => four(d, s, i, 4);
  run[Sse.Unpcklps] = run[Sse.Punpckldq] = (d, s) =>
    set(d, S[w(d)], S[w(s)], S[w(d) + 1], S[w(s) + 1]);
  run[Sse.Unpckhps] = run[Sse.Punpckhdq] = (d, s) =>
    set(d, S[w(d) + 2], S[w(s) + 2], S[w(d) + 3], S[w(s) + 3]);
  run[Sse.Unpcklpd] = run[Sse.Punpcklqdq] = (d, s) =>
    set(d, S[w(d)], S[w(d) + 1], S[w(s)], S[w(s) + 1]);
  run[Sse.Unpckhpd] = run[Sse.Punpckhqdq] = (d, s) =>
    set(d, S[w(d) + 2], S[w(d) + 3], S[w(s) + 2], S[w(s) + 3]);
  /** Two words' lower bytes (of each half) one after another. */
  const zip = (a: number, c: number): number =>
    (a & 255) | ((c & 255) << 8) | ((a & 0xff00) << 8) | ((c & 0xff00) << 16);
  const bytes = (half: number): SseFunction => {
    return (d, s) => {
      const a0 = S[w(d) + half];
      const a1 = S[w(d) + half + 1];
      const c0 = S[w(s) + half];
      const c1 = S[w(s) + half + 1];
      set(
        d,
        zip(a0, c0),
        zip(a0 >>> 16, c0 >>> 16),
        zip(a1, c1),
        zip(a1 >>> 16, c1 >>> 16),
      );
    };
  };
  run[Sse.Punpcklbw] = bytes(0);
  run[Sse.Punpckhbw] = bytes(2);
  const halves = (half: number): SseFunction => {
    return (d, s) => {
      const a0 = S[w(d) + half];
      const a1 = S[w(d) + half + 1];
      const c0 = S[w(s) + half];
      const c1 = S[w(s) + half + 1];
      set(
        d,
        (a0 & 0xffff) | (c0 << 16),
        (a0 >>> 16) | (c0 & 0xffff0000),
        (a1 & 0xffff) | (c1 << 16),
        (a1 >>> 16) | (c1 & 0xffff0000),
      );
    };
  };
  run[Sse.Punpcklwd] = halves(0);
  run[Sse.Punpckhwd] = halves(2);

  // ---------------------------------------------------- integers

  const LOW = 0x7f7f7f7f;
  const HIGH = 0x80808080 | 0;
  words(Sse.Paddd, (a, b) => (a + b) | 0);
  words(Sse.Psubd, (a, b) => (a - b) | 0);
  words(Sse.Paddb, (a, b) => ((a & LOW) + (b & LOW)) ^ ((a ^ b) & HIGH));
  words(Sse.Psubb, (a, b) => ((a | HIGH) - (b & LOW)) ^ ((a ^ ~b) & HIGH));
  words(
    Sse.Paddw,
    (a, b) => ((a + b) & 0xffff) | (((a >>> 16) + (b >>> 16)) << 16),
  );
  words(
    Sse.Psubw,
    (a, b) => ((a - b) & 0xffff) | (((a >>> 16) - (b >>> 16)) << 16),
  );
  words(Sse.Pcmpeqd, (a, b) => (a === b ? -1 : 0));
  words(Sse.Pcmpgtd, (a, b) => (a > b ? -1 : 0));
  words(Sse.Pcmpeqb, (a, b) => {
    const x = a ^ b;
    return Math.imul(~(((x & LOW) + LOW) | x | LOW) >>> 7, 255);
  });
  words(
    Sse.Pcmpeqw,
    (a, b) =>
      (((a ^ b) & 0xffff) === 0 ? 0xffff : 0) |
      ((a ^ b) >>> 16 === 0 ? 0xffff0000 : 0),
  );
  const wide = (op: Sse, sign: 1 | -1): void => {
    run[op] = (d, s) => {
      for (let i = 0; i < 4; i += 2) {
        const x = w(d) + i;
        const y = w(s) + i;
        const a = S[x];
        const c = S[y];
        const r = (sign === 1 ? a + c : a - c) | 0;
        const carry =
          sign === 1 ? (r >>> 0 < a >>> 0 ? 1 : 0) : a >>> 0 < c >>> 0 ? -1 : 0;
        S[x + 1] =
          sign === 1
            ? S[x + 1] + S[y + 1] + carry
            : S[x + 1] - S[y + 1] + carry;
        S[x] = r;
      }
    };
  };
  wide(Sse.Paddq, 1);
  wide(Sse.Psubq, -1);

  type Lanes = { [i: number]: number };
  const lanes8 = (
    op: Sse,
    V: Lanes,
    f: (a: number, b: number) => number,
  ): void => {
    run[op] = (d, s) => {
      const x = b(d);
      const y = b(s);
      for (let i = 0; i < 16; i++) V[x + i] = f(V[x + i], V[y + i]);
    };
  };
  const lanes16 = (
    op: Sse,
    V: Lanes,
    f: (a: number, b: number) => number,
  ): void => {
    run[op] = (d, s) => {
      const x = h(d);
      const y = h(s);
      for (let i = 0; i < 8; i++) V[x + i] = f(V[x + i], V[y + i]);
    };
  };
  const clamp = (v: number, low: number, high: number): number =>
    v < low ? low : v > high ? high : v;
  lanes8(Sse.Pcmpgtb, I8, (a, b) => (a > b ? -1 : 0));
  lanes16(Sse.Pcmpgtw, I16, (a, b) => (a > b ? -1 : 0));
  lanes8(Sse.Paddsb, I8, (a, b) => clamp(a + b, -128, 127));
  lanes8(Sse.Psubsb, I8, (a, b) => clamp(a - b, -128, 127));
  lanes8(Sse.Paddusb, U8, (a, b) => clamp(a + b, 0, 255));
  lanes8(Sse.Psubusb, U8, (a, b) => clamp(a - b, 0, 255));
  lanes16(Sse.Paddsw, I16, (a, b) => clamp(a + b, -32768, 32767));
  lanes16(Sse.Psubsw, I16, (a, b) => clamp(a - b, -32768, 32767));
  lanes16(Sse.Paddusw, U16, (a, b) => clamp(a + b, 0, 65535));
  lanes16(Sse.Psubusw, U16, (a, b) => clamp(a - b, 0, 65535));
  lanes8(Sse.Pminub, U8, (a, b) => (a < b ? a : b));
  lanes8(Sse.Pmaxub, U8, (a, b) => (a > b ? a : b));
  lanes16(Sse.Pminsw, I16, (a, b) => (a < b ? a : b));
  lanes16(Sse.Pmaxsw, I16, (a, b) => (a > b ? a : b));
  lanes8(Sse.Pavgb, U8, (a, b) => (a + b + 1) >> 1);
  lanes16(Sse.Pavgw, U16, (a, b) => (a + b + 1) >> 1);
  lanes16(Sse.Pmullw, I16, (a, b) => a * b);
  lanes16(Sse.Pmulhw, I16, (a, b) => (a * b) >> 16);
  lanes16(Sse.Pmulhuw, U16, (a, b) => (a * b) >>> 16);
  run[Sse.Pmaddwd] = (d, s) => {
    for (let i = 0; i < 4; i++) {
      const x = h(d) + 2 * i;
      const y = h(s) + 2 * i;
      S[w(d) + i] = (I16[x] * I16[y] + I16[x + 1] * I16[y + 1]) | 0;
    }
  };
  run[Sse.Pmuludq] = (d, s) => {
    for (let i = 0; i < 4; i += 2) {
      const a = S[w(d) + i];
      const c = S[w(s) + i];
      const lo = Math.imul(a, c);
      S[w(d) + i] = lo;
      S[w(d) + i + 1] = upperProduct(a, c, lo);
    }
  };
  run[Sse.Psadbw] = (d, s) => {
    for (let i = 0; i < 2; i++) {
      let sum = 0;
      for (let j = 0; j < 8; j++)
        sum += Math.abs(U8[b(d) + 8 * i + j] - U8[b(s) + 8 * i + j]);
      S[w(d) + 2 * i] = sum;
      S[w(d) + 2 * i + 1] = 0;
    }
  };

  const packed = new Int32Array(4);
  const packed8 = new Uint8Array(packed.buffer);
  const packed16 = new Uint16Array(packed.buffer);
  const unpacked = (d: number): void =>
    set(d, packed[0], packed[1], packed[2], packed[3]);
  const pack16 = (op: Sse, low: number, high: number): void => {
    run[op] = (d, s) => {
      for (let i = 0; i < 8; i++) {
        packed8[i] = clamp(I16[h(d) + i], low, high);
        packed8[i + 8] = clamp(I16[h(s) + i], low, high);
      }
      unpacked(d);
    };
  };
  pack16(Sse.Packsswb, -128, 127);
  pack16(Sse.Packuswb, 0, 255);
  run[Sse.Packssdw] = (d, s) => {
    for (let i = 0; i < 4; i++) {
      packed16[i] = clamp(S[w(d) + i], -32768, 32767);
      packed16[i + 4] = clamp(S[w(s) + i], -32768, 32767);
    }
    unpacked(d);
  };

  // ---------------------------------------------------- shifts

  /** How far: `most` for everything out. */
  const count = (s: number, imm: number, most: number): number =>
    s === IMM
      ? Math.min(imm, most)
      : S[w(s) + 1] !== 0 || S[w(s)] >>> 0 > most
        ? most
        : S[w(s)];
  const shift16 = (
    op: Sse,
    most: number,
    V: Lanes,
    f: (a: number, n: number) => number,
  ): void => {
    run[op] = (d, s, imm) => {
      const n = count(s, imm, most);
      for (let i = 0; i < 8; i++) V[h(d) + i] = f(V[h(d) + i], n);
    };
  };
  shift16(Sse.Psrlw, 16, U16, (a, n) => a >>> n);
  shift16(Sse.Psllw, 16, U16, (a, n) => a << n);
  shift16(Sse.Psraw, 15, I16, (a, n) => a >> n);
  const shift32 = (
    op: Sse,
    most: number,
    f: (a: number, n: number) => number,
  ): void => {
    run[op] = (d, s, imm) => {
      const n = count(s, imm, most);
      for (let i = 0; i < 4; i++) S[w(d) + i] = f(S[w(d) + i], n);
    };
  };
  shift32(Sse.Psrld, 32, (a, n) => (n === 32 ? 0 : a >>> n));
  shift32(Sse.Pslld, 32, (a, n) => (n === 32 ? 0 : a << n));
  shift32(Sse.Psrad, 31, (a, n) => a >> n);
  run[Sse.Psrlq] = (d, s, imm) => {
    const n = count(s, imm, 64);
    for (let x = w(d); x < w(d) + 4; x += 2) {
      const lo = S[x];
      const hi = S[x + 1];
      S[x] =
        n === 0
          ? lo
          : n < 32
            ? (lo >>> n) | (hi << (32 - n))
            : n < 64
              ? hi >>> (n - 32)
              : 0;
      S[x + 1] = n < 32 ? hi >>> n : 0;
    }
  };
  run[Sse.Psllq] = (d, s, imm) => {
    const n = count(s, imm, 64);
    for (let x = w(d); x < w(d) + 4; x += 2) {
      const lo = S[x];
      const hi = S[x + 1];
      S[x + 1] =
        n === 0
          ? hi
          : n < 32
            ? (hi << n) | (lo >>> (32 - n))
            : n < 64
              ? lo << (n - 32)
              : 0;
      S[x] = n < 32 ? lo << n : 0;
    }
  };
  run[Sse.Psrldq] = (d, _s, imm) => {
    const x = b(d);
    const n = Math.min(imm, 16);
    U8.copyWithin(x, x + n, x + 16);
    U8.fill(0, x + 16 - n, x + 16);
  };
  run[Sse.Pslldq] = (d, _s, imm) => {
    const x = b(d);
    const n = Math.min(imm, 16);
    U8.copyWithin(x + n, x, x + 16 - n);
    U8.fill(0, x, x + n);
  };

  // ---------------------------------------------------- SSE3 to SSE4.2

  /** Two operands' numbers at any place, and where the result goes. */
  const pair32 = (
    to: number,
    a: number,
    c: number,
    f: (a: number, b: number) => number,
  ): void => {
    const r = Math.fround(f(F[a], F[c]));
    if (r === r) F[to] = r;
    else {
      const v = S[c];
      S[to] = S[a];
      S[SCRATCH] = v;
      lost32(to, SCRATCH);
    }
  };
  const pair64 = (
    to: number,
    a: number,
    c: number,
    f: (a: number, b: number) => number,
  ): void => {
    const r = f(D[a >> 1], D[c >> 1]);
    if (r === r) D[to >> 1] = r;
    else {
      const v = S[c];
      const vh = S[c + 1];
      const x = S[a];
      const xh = S[a + 1];
      S[to] = x;
      S[to + 1] = xh;
      S[SCRATCH] = v;
      S[SCRATCH + 1] = vh;
      lost64(to, SCRATCH);
    }
  };
  const plus = (a: number, c: number): number => a + c;
  const minus = (a: number, c: number): number => a - c;
  run[Sse.Addsubps] = (d, s) => {
    for (let i = 0; i < 4; i++)
      pair32(w(d) + i, w(d) + i, w(s) + i, i & 1 ? plus : minus);
  };
  run[Sse.Addsubpd] = (d, s) => {
    pair64(w(d), w(d), w(s), minus);
    pair64(w(d) + 2, w(d) + 2, w(s) + 2, plus);
  };
  /** Neighbours' sums, d's and then s's: made aside, then moved. */
  const across = (op: Sse, f: (a: number, b: number) => number): void => {
    run[op] = (d, s) => {
      const t = ASIDE;
      for (let i = 0; i < 2; i++) {
        pair32(t + i, w(d) + 2 * i, w(d) + 2 * i + 1, f);
        pair32(t + 2 + i, w(s) + 2 * i, w(s) + 2 * i + 1, f);
      }
      set(d, S[t], S[t + 1], S[t + 2], S[t + 3]);
    };
    run[op + 1] = (d, s) => {
      const t = ASIDE;
      pair64(t, w(d), w(d) + 2, f);
      pair64(t + 2, w(s), w(s) + 2, f);
      set(d, S[t], S[t + 1], S[t + 2], S[t + 3]);
    };
  };
  across(Sse.Haddps, plus);
  across(Sse.Hsubps, minus);
  run[Sse.Movddup] = (d, s) =>
    set(d, S[w(s)], S[w(s) + 1], S[w(s)], S[w(s) + 1]);
  run[Sse.Movsldup] = (d, s) =>
    set(d, S[w(s)], S[w(s)], S[w(s) + 2], S[w(s) + 2]);
  run[Sse.Movshdup] = (d, s) =>
    set(d, S[w(s) + 1], S[w(s) + 1], S[w(s) + 3], S[w(s) + 3]);

  run[Sse.Pshufb] = (d, s) => {
    for (let i = 0; i < 16; i++) {
      const c = U8[b(s) + i];
      packed8[i] = c & 0x80 ? 0 : U8[b(d) + (c & 15)];
    }
    unpacked(d);
  };
  const across16 = (op: Sse, f: (a: number, b: number) => number): void => {
    run[op] = (d, s) => {
      for (let i = 0; i < 4; i++) {
        packed16[i] = f(I16[h(d) + 2 * i], I16[h(d) + 2 * i + 1]);
        packed16[i + 4] = f(I16[h(s) + 2 * i], I16[h(s) + 2 * i + 1]);
      }
      unpacked(d);
    };
  };
  across16(Sse.Phaddw, plus);
  across16(Sse.Phsubw, minus);
  across16(Sse.Phaddsw, (a, c) => clamp(a + c, -32768, 32767));
  across16(Sse.Phsubsw, (a, c) => clamp(a - c, -32768, 32767));
  run[Sse.Phaddd] = (d, s) =>
    set(
      d,
      S[w(d)] + S[w(d) + 1],
      S[w(d) + 2] + S[w(d) + 3],
      S[w(s)] + S[w(s) + 1],
      S[w(s) + 2] + S[w(s) + 3],
    );
  run[Sse.Phsubd] = (d, s) =>
    set(
      d,
      S[w(d)] - S[w(d) + 1],
      S[w(d) + 2] - S[w(d) + 3],
      S[w(s)] - S[w(s) + 1],
      S[w(s) + 2] - S[w(s) + 3],
    );
  run[Sse.Pmaddubsw] = (d, s) => {
    for (let i = 0; i < 8; i++) {
      const x = b(d) + 2 * i;
      const y = b(s) + 2 * i;
      packed16[i] = clamp(U8[x] * I8[y] + U8[x + 1] * I8[y + 1], -32768, 32767);
    }
    unpacked(d);
  };
  const signed = (a: number, c: number): number => (c < 0 ? -a : c > 0 ? a : 0);
  lanes8(Sse.Psignb, I8, signed);
  lanes16(Sse.Psignw, I16, signed);
  words(Sse.Psignd, signed);
  lanes16(Sse.Pmulhrsw, I16, (a, c) => (((a * c) >> 14) + 1) >> 1);
  lanes8(Sse.Pabsb, I8, (_, c) => Math.abs(c));
  lanes16(Sse.Pabsw, I16, (_, c) => Math.abs(c));
  words(Sse.Pabsd, (_, c) => (c < 0 ? -c : c));
  run[Sse.Palignr] = (d, s, imm) => {
    // (s's 16 bytes, then d's, then nothing.)
    for (let i = 0; i < 16; i++) {
      const from = i + imm;
      packed8[i] =
        from < 16 ? U8[b(s) + from] : from < 32 ? U8[b(d) + from - 16] : 0;
    }
    unpacked(d);
  };
  run[Sse.Blendps] = run[Sse.Pblendd] = (d, s, imm) => {
    for (let i = 0; i < 4; i++) if ((imm >> i) & 1) S[w(d) + i] = S[w(s) + i];
  };
  run[Sse.Blendpd] = (d, s, imm) => {
    for (let i = 0; i < 4; i++)
      if ((imm >> (i >> 1)) & 1) S[w(d) + i] = S[w(s) + i];
  };
  run[Sse.Pblendw] = (d, s, imm) => {
    for (let i = 0; i < 8; i++)
      if ((imm >> i) & 1) U16[h(d) + i] = U16[h(s) + i];
  };
  // (Which are s's is in a register, whose number is where an immediate would be.)
  run[Sse.Blendvps] = (d, s, m) => {
    for (let i = 0; i < 4; i++)
      packed[i] = S[w(m) + i] < 0 ? S[w(s) + i] : S[w(d) + i];
    unpacked(d);
  };
  run[Sse.Blendvpd] = (d, s, m) => {
    for (let i = 0; i < 4; i++)
      packed[i] = S[w(m) + (i | 1)] < 0 ? S[w(s) + i] : S[w(d) + i];
    unpacked(d);
  };
  run[Sse.Pblendvb] = (d, s, m) => {
    for (let i = 0; i < 4; i++) {
      const k = Math.imul((S[w(m) + i] >>> 7) & 0x01010101, 255);
      packed[i] = (S[w(s) + i] & k) | (S[w(d) + i] & ~k);
    }
    unpacked(d);
  };
  run[Sse.Insertps] = (d, s, imm) => {
    S[w(d) + ((imm >> 4) & 3)] = S[w(s) + (imm >> 6)];
    for (let i = 0; i < 4; i++) if ((imm >> i) & 1) S[w(d) + i] = 0;
  };
  /** Elements of `from` bytes made longer ones: `n` of them, to words `to`. */
  function extend(
    to: number,
    s: number,
    from: number,
    size: number,
    n: number,
    signs: boolean,
  ): void {
    for (let i = n - 1; i >= 0; i--) {
      const v =
        from === 1
          ? signs
            ? I8[b(s) + i]
            : U8[b(s) + i]
          : from === 2
            ? signs
              ? I16[h(s) + i]
              : U16[h(s) + i]
            : S[w(s) + i];
      if (size === 2) U16[2 * to + i] = v;
      else if (size === 4) S[to + i] = v;
      else {
        S[to + 2 * i] = v;
        S[to + 2 * i + 1] = signs ? v >> 31 : 0;
      }
    }
  }
  [
    [1, 2],
    [1, 4],
    [1, 8],
    [2, 4],
    [2, 8],
    [4, 8],
  ].forEach(([from, size], i) => {
    for (const signs of [true, false])
      run[(signs ? Sse.Pmovsxbw : Sse.Pmovzxbw) + i] = (d, s) => {
        extend(ASIDE, s, from, size, 16 / size, signs);
        set(d, S[ASIDE], S[ASIDE + 1], S[ASIDE + 2], S[ASIDE + 3]);
      };
  });
  const wide64 = (
    op: Sse,
    f: (al: number, ah: number, cl: number, ch: number) => boolean,
  ): void => {
    run[op] = (d, s) => {
      for (let i = 0; i < 4; i += 2) {
        const x = w(d) + i;
        const y = w(s) + i;
        S[x] = S[x + 1] = f(S[x], S[x + 1], S[y], S[y + 1]) ? -1 : 0;
      }
    };
  };
  wide64(Sse.Pcmpeqq, (al, ah, cl, ch) => al === cl && ah === ch);
  wide64(Sse.Pcmpgtq, (al, ah, cl, ch) =>
    ah === ch ? al >>> 0 > cl >>> 0 : ah > ch,
  );
  const least = (a: number, c: number): number => (a < c ? a : c);
  const most = (a: number, c: number): number => (a > c ? a : c);
  lanes8(Sse.Pminsb, I8, least);
  lanes8(Sse.Pmaxsb, I8, most);
  lanes16(Sse.Pminuw, U16, least);
  lanes16(Sse.Pmaxuw, U16, most);
  words(Sse.Pminsd, least);
  words(Sse.Pmaxsd, most);
  words(Sse.Pminud, (a, c) => (a >>> 0 < c >>> 0 ? a : c));
  words(Sse.Pmaxud, (a, c) => (a >>> 0 > c >>> 0 ? a : c));
  words(Sse.Pmulld, Math.imul);
  run[Sse.Pmuldq] = (d, s) => {
    for (let i = 0; i < 4; i += 2) {
      const a = S[w(d) + i];
      const c = S[w(s) + i];
      const lo = Math.imul(a, c);
      S[w(d) + i] = lo;
      S[w(d) + i + 1] =
        upperProduct(a, c, lo) - (a < 0 ? c : 0) - (c < 0 ? a : 0);
    }
  };
  run[Sse.Packusdw] = (d, s) => {
    for (let i = 0; i < 4; i++) {
      packed16[i] = clamp(S[w(d) + i], 0, 65535);
      packed16[i + 4] = clamp(S[w(s) + i], 0, 65535);
    }
    unpacked(d);
  };
  /** To an integer that's still a float, as the immediate says, or MXCSR. */
  const whole = (x: number, imm: number): number => {
    const r = rounded(x, imm & 4 ? control() : imm);
    // (Zero has the sign of what it was made of.)
    return r === 0 && (x < 0 || Object.is(x, -0)) ? -0 : r;
  };
  const round32 = (at: number, from: number, imm: number): void => {
    const x = F[from];
    if (x - x === 0) F[at] = whole(x, imm);
    else S[at] = nan32(S[from]) ? S[from] | 0x400000 : S[from];
  };
  const round64 = (at: number, from: number, imm: number): void => {
    const x = D[from >> 1];
    if (x - x === 0) D[at >> 1] = whole(x, imm);
    else {
      const vh = S[from + 1];
      S[at] = S[from];
      S[at + 1] = x === x ? vh : vh | 0x80000;
    }
  };
  run[Sse.Roundps] = (d, s, imm) => {
    for (let i = 0; i < 4; i++) round32(w(d) + i, w(s) + i, imm);
  };
  run[Sse.Roundpd] = (d, s, imm) => {
    round64(w(d), w(s), imm);
    round64(w(d) + 2, w(s) + 2, imm);
  };
  run[Sse.Roundss] = (d, s, imm) => round32(w(d), w(s), imm);
  run[Sse.Roundsd] = (d, s, imm) => round64(w(d), w(s), imm);
  const times = (a: number, c: number): number => a * c;
  run[Sse.Dpps] = (d, s, imm) => {
    const t = ASIDE;
    for (let i = 0; i < 4; i++)
      if ((imm >> (4 + i)) & 1) pair32(t + i, w(d) + i, w(s) + i, times);
      else S[t + i] = 0;
    pair32(t, t, t + 1, plus);
    pair32(t + 2, t + 2, t + 3, plus);
    pair32(t, t, t + 2, plus);
    const r = S[t];
    for (let i = 0; i < 4; i++) S[w(d) + i] = (imm >> i) & 1 ? r : 0;
  };
  run[Sse.Dppd] = (d, s, imm) => {
    const t = ASIDE;
    for (let i = 0; i < 2; i++)
      if ((imm >> (4 + i)) & 1)
        pair64(t + 2 * i, w(d) + 2 * i, w(s) + 2 * i, times);
      else S[t + 2 * i] = S[t + 2 * i + 1] = 0;
    pair64(t, t, t + 2, plus);
    const lo = S[t];
    const hi = S[t + 1];
    set(
      d,
      imm & 1 ? lo : 0,
      imm & 1 ? hi : 0,
      imm & 2 ? lo : 0,
      imm & 2 ? hi : 0,
    );
  };
  run[Sse.Mpsadbw] = (d, s, imm) => {
    const x = b(d) + (imm & 4);
    const y = b(s) + 4 * (imm & 3);
    for (let i = 0; i < 8; i++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += Math.abs(U8[x + i + k] - U8[y + k]);
      packed16[i] = sum;
    }
    unpacked(d);
  };
  run[Sse.Phminposuw] = (d, s) => {
    let at = 0;
    for (let i = 1; i < 8; i++) if (U16[h(s) + i] < U16[h(s) + at]) at = i;
    set(d, U16[h(s) + at] | (at << 16), 0, 0, 0);
  };
  run[Sse.Permilps] = (d, s) =>
    set(
      d,
      S[w(d) + (S[w(s)] & 3)],
      S[w(d) + (S[w(s) + 1] & 3)],
      S[w(d) + (S[w(s) + 2] & 3)],
      S[w(d) + (S[w(s) + 3] & 3)],
    );
  run[Sse.Permilpd] = (d, s) => {
    const x = w(d) + (S[w(s)] & 2);
    const y = w(d) + (S[w(s) + 2] & 2);
    set(d, S[x], S[x + 1], S[y], S[y + 1]);
  };
  run[Sse.PermilpsImm] = run[Sse.Pshufd];
  run[Sse.PermilpdImm] = (d, s, imm) => {
    const x = w(s) + 2 * (imm & 1);
    const y = w(s) + (imm & 2);
    set(d, S[x], S[x + 1], S[y], S[y + 1]);
  };
  words(Sse.Psrlvd, (a, n) => (n >>> 0 > 31 ? 0 : a >>> n));
  words(Sse.Psllvd, (a, n) => (n >>> 0 > 31 ? 0 : a << n));
  words(Sse.Psravd, (a, n) => a >> (n >>> 0 > 31 ? 31 : n));
  const by = (op: Sse, shift: Sse): void => {
    // (Each of the two as if it were both.)
    run[op] = (d, s) => {
      const [x0, x1, x2, x3] = [0, 1, 2, 3].map((i) => S[w(d) + i]);
      const far = (at: number): number =>
        S[at + 1] !== 0 || S[at] >>> 0 > 64 ? 64 : S[at];
      const n = far(w(s));
      const m = far(w(s) + 2);
      set(d, x0, x1, x2, x3);
      run[shift](d, IMM, n);
      const lo = S[w(d)];
      const hi = S[w(d) + 1];
      set(d, x0, x1, x2, x3);
      run[shift](d, IMM, m);
      S[w(d)] = lo;
      S[w(d) + 1] = hi;
    };
  };
  by(Sse.Psrlvq, Sse.Psrlq);
  by(Sse.Psllvq, Sse.Psllq);

  // ---------------------------------------------------- all 32 bytes at once

  const all = new Array<(d: number, v: number, s: number, imm: number) => void>(
    Whole.Count,
  );
  const HIGHER = UPPER_HALF;
  /** Word `i` of the 8 a register has. */
  const word = (r: number, i: number): number =>
    w(r) + (i & 3) + (i >> 2) * 4 * HIGHER;
  const eight = new Int32Array(8);
  const eight8 = new Uint8Array(eight.buffer);
  const eight16 = new Uint16Array(eight.buffer);
  const put = (d: number): void => {
    for (let i = 0; i < 8; i++) S[word(d, i)] = eight[i];
  };
  all[Whole.Broadcastb] = (d, _, s) => {
    eight8.fill(U8[b(s)]);
    put(d);
  };
  all[Whole.Broadcastw] = (d, _, s) => {
    eight16.fill(U16[h(s)]);
    put(d);
  };
  all[Whole.Broadcastd] = (d, _, s) => {
    eight.fill(S[w(s)]);
    put(d);
  };
  all[Whole.Broadcastq] = (d, _, s) => {
    for (let i = 0; i < 8; i++) eight[i] = S[w(s) + (i & 1)];
    put(d);
  };
  all[Whole.Broadcast128] = (d, _, s) => {
    for (let i = 0; i < 8; i++) eight[i] = S[w(s) + (i & 3)];
    put(d);
  };
  all[Whole.Permd] = (d, v, s) => {
    for (let i = 0; i < 8; i++) eight[i] = S[word(s, S[word(v, i)] & 7)];
    put(d);
  };
  all[Whole.Permq] = (d, _, s, imm) => {
    for (let i = 0; i < 8; i++)
      eight[i] = S[word(s, 2 * ((imm >> (i & 6)) & 3) + (i & 1))];
    put(d);
  };
  all[Whole.Perm128] = (d, v, s, imm) => {
    for (let i = 0; i < 8; i++) {
      const how = (imm >> (i & 4)) & 15;
      eight[i] =
        how & 8 ? 0 : S[word(how & 2 ? s : v, 4 * (how & 1) + (i & 3))];
    }
    put(d);
  };
  all[Whole.Insert128] = (d, v, s, imm) => {
    for (let i = 0; i < 8; i++)
      eight[i] = i >> 2 === (imm & 1) ? S[w(s) + (i & 3)] : S[word(v, i)];
    put(d);
  };
  [
    [1, 2],
    [1, 4],
    [1, 8],
    [2, 4],
    [2, 8],
    [4, 8],
  ].forEach(([from, size], i) => {
    for (const signs of [true, false])
      all[(signs ? Whole.Pmovsxbw : Whole.Pmovzxbw) + i] = (d, _, s) => {
        extend(ASIDE, s, from, size, 32 / size, signs);
        for (let k = 0; k < 8; k++) S[word(d, k)] = S[ASIDE + k];
      };
  });
  // (Two at a time, by what does two.)
  const twice = (op: Sse): ((d: number, _: number, s: number) => void) => {
    return (d, _, s) => {
      const [s0, s1, s2, s3] = [0, 1, 2, 3].map((i) => S[w(s) + i]);
      const t = TEMP2;
      set(t, s2, s3, 0, 0);
      run[op](t + HIGHER, t, 0);
      set(t, s0, s1, 0, 0);
      run[op](d, t, 0);
      for (let i = 0; i < 4; i++) S[w(d + HIGHER) + i] = S[w(t + HIGHER) + i];
    };
  };
  all[Whole.Cvtps2pd] = twice(Sse.Cvtps2pd);
  all[Whole.Cvtdq2pd] = twice(Sse.Cvtdq2pd);
  const halved = (op: Sse): ((d: number, _: number, s: number) => void) => {
    return (d, _, s) => {
      const t = TEMP2;
      run[op](t, s, 0);
      run[op](t + HIGHER, s + HIGHER, 0);
      set(d, S[w(t)], S[w(t) + 1], S[w(t + HIGHER)], S[w(t + HIGHER) + 1]);
      set(d + HIGHER, 0, 0, 0, 0);
    };
  };
  all[Whole.Cvtpd2ps] = halved(Sse.Cvtpd2ps);
  all[Whole.Cvtpd2dq] = halved(Sse.Cvtpd2dq);
  all[Whole.Cvttpd2dq] = halved(Sse.Cvttpd2dq);
  all[Whole.Cvtph2ps] = (d, _, s) => {
    for (let i = 7; i >= 0; i--) eight[i] = fromHalf(U16[h(s) + i]);
    put(d);
  };
  /** A half of a float, as a float's bits. */
  function fromHalf(v: number): number {
    const sign = (v & 0x8000) << 16;
    const e = (v >> 10) & 31;
    const m = v & 1023;
    if (e === 31)
      return sign | 0x7f800000 | (m << 13) | (m !== 0 ? 0x400000 : 0);
    if (e !== 0) return sign | ((e + 112) << 23) | (m << 13);
    F[SCRATCH] = m / 16777216;
    return sign | S[SCRATCH];
  }
  /** Four floats' halves, two to a word. */
  function toHalves(to: number, s: number, imm: number): void {
    const how = imm & 4 ? control() & 3 : imm & 3;
    const r = [0, 0, 0, 0];
    for (let i = 0; i < 4; i++) {
      const v = S[w(s) + i];
      const sign = (v >>> 16) & 0x8000;
      const x = Math.abs(F[w(s) + i]);
      if (x !== x) {
        r[i] = sign | 0x7e00 | ((v >> 13) & 511);
        continue;
      }
      if (x === Infinity) {
        r[i] = sign | 0x7c00;
        continue;
      }
      // (Down and up are of the number, not of its size.)
      const mode = sign && (how === 1 || how === 2) ? 3 - how : how;
      const e = Math.max((((v >> 23) & 255) - 127) | 0, -14);
      const n = rounded(x * 2 ** (10 - e), mode);
      // (What's rounded up to the next power of 2 is, as it's added.)
      const bits = n < 1024 ? n : ((e + 14) << 10) + n;
      r[i] =
        sign |
        (bits < 0x7c00 ? bits : mode === 3 || mode === 1 ? 0x7bff : 0x7c00);
    }
    S[to] = r[0] | (r[1] << 16);
    S[to + 1] = r[2] | (r[3] << 16);
  }

  const singly = (
    d: number,
    a: number,
    c: number,
    e: number,
    kind: number,
  ): void => {
    const x = kind & 2 ? -F[a] : F[a];
    const r = fmaSingle(x, F[c], kind & 1 ? -F[e] : F[e]);
    if (r === r) F[d] = r;
    else {
      const from = nan32(S[a]) ? a : nan32(S[c]) ? c : nan32(S[e]) ? e : -1;
      if (from < 0) S[MXCSR] |= 1;
      S[d] = from < 0 ? 0xffc00000 : S[from] | 0x400000;
    }
  };
  const doubly = (
    d: number,
    a: number,
    c: number,
    e: number,
    kind: number,
  ): void => {
    const x = D[a >> 1];
    const z = D[e >> 1];
    const r = fmaDouble(kind & 2 ? -x : x, D[c >> 1], kind & 1 ? -z : z);
    if (r === r) D[d >> 1] = r;
    else {
      const from = nan64(a) ? a : nan64(c) ? c : nan64(e) ? e : -1;
      if (from < 0) S[MXCSR] |= 1;
      const lo = from < 0 ? 0 : S[from];
      S[d + 1] = from < 0 ? 0xfff80000 : S[from + 1] | 0x80000;
      S[d] = lo;
    }
  };
  const rest32 = [0, 1, 2, 3].map(
    (kind) =>
      (d: number, a: number, c: number, e: number): void =>
        singly(d, a, c, e, kind),
  );
  /** Packed floats' FMA of kinds 0 to 3, on registers. */
  function singles(
    d: number,
    a: number,
    c: number,
    e: number,
    kind: number,
    long: boolean,
  ): void {
    fmaSingles(
      F,
      w(d),
      w(a),
      w(c),
      w(e),
      4 * HIGHER,
      long,
      kind & 2 ? -1 : 1,
      kind & 1 ? -1 : 1,
      rest32[kind],
    );
  }
  const rests = [0, 1, 2, 3].map(
    (kind) =>
      (d: number, a: number, c: number, e: number): void =>
        doubly(2 * d, 2 * a, 2 * c, 2 * e, kind),
  );
  /** FMA's: `how` is VFma's `aux`; both halves if `long`. */
  function fma(
    d: number,
    v: number,
    s: number,
    how: number,
    long: boolean,
  ): void {
    const form = (how >> 3) & 3;
    const kind = how & 7;
    const [a, c, e] =
      form === 0 ? [d, s, v] : form === 1 ? [v, d, s] : [v, s, d];
    if (how & 32 && kind < 4) {
      const n = how & 64 ? 1 : 2;
      const sp = kind & 2 ? -1 : 1;
      const sc = kind & 1 ? -1 : 1;
      fmaDoubles(D, q(d), q(a), q(c), q(e), n, sp, sc, rests[kind]);
      if (long)
        fmaDoubles(
          D,
          q(d + HIGHER),
          q(a + HIGHER),
          q(c + HIGHER),
          q(e + HIGHER),
          2,
          sp,
          sc,
          rests[kind],
        );
      return;
    }
    if (!(how & 96) && kind < 4) return singles(d, a, c, e, kind, long);
    const f = how & 32 ? doubly : singly;
    const step = how & 32 ? 2 : 1;
    for (let half = 0; half <= (long ? HIGHER : 0); half += HIGHER)
      for (let i = 0; i < (how & 64 ? step : 4); i += step) {
        const odd = (i / step) & 1;
        f(
          w(d + half) + i,
          w(a + half) + i,
          w(c + half) + i,
          w(e + half) + i,
          kind < 4 ? kind : kind === 4 ? 1 - odd : odd,
        );
      }
  }

  return { run, all, fma, singles, toHalves, F, D };
}

/** The upper word of two unsigned words' product, whose lower one is `lo`: a double is off by less than half of 2^32. */
export function upperProduct(a: number, b: number, lo: number): number {
  return (
    Math.floor(((a >>> 0) * (b >>> 0) - (lo >>> 0)) / 4294967296 + 0.5) | 0
  );
}
