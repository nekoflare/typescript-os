// The macroblock layer in CABAC, written (9.3): the binarizations, the
// contexts, and the arithmetic encoder (9.3.4). The contexts' first values
// are the decoder's own table: a wrong one would be a stream that ffmpeg
// can't read.
import { load } from "../dist.js";

const T = await load("cabac-tables.js");
const FIRST = { I: T.CONTEXTS_I, 0: T.CONTEXTS_0, 1: T.CONTEXTS_1 };
FIRST[2] = T.CONTEXTS_2;

/** Table 9-44, a string of four for each pStateIdx. */
const RANGE_LPS = (
  "128,176,208,240 128,167,197,227 128,158,187,216 123,150,178,205 " +
  "116,142,169,195 111,135,160,185 105,128,152,175 100,122,144,166 " +
  "95,116,137,158 90,110,130,150 85,104,123,142 81,99,117,135 " +
  "77,94,111,128 73,89,105,122 69,85,100,116 66,80,95,110 62,76,90,104 " +
  "59,72,86,99 56,69,81,94 53,65,77,89 51,62,73,85 48,59,69,80 " +
  "46,56,66,76 43,53,63,72 41,50,59,69 39,48,56,65 37,45,54,62 " +
  "35,43,51,59 33,41,48,56 32,39,46,53 30,37,43,50 29,35,41,48 " +
  "27,33,39,45 26,31,37,43 24,30,35,41 23,28,33,39 22,27,32,37 " +
  "21,26,30,35 20,24,29,33 19,23,27,31 18,22,26,30 17,21,25,28 " +
  "16,20,23,27 15,19,22,25 14,18,21,24 14,17,20,23 13,16,19,22 " +
  "12,15,18,21 12,14,17,20 11,14,16,19 11,13,15,18 10,12,15,17 " +
  "10,12,14,16 9,11,13,15 9,11,12,14 8,10,12,14 8,9,11,13 7,9,11,12 " +
  "7,9,10,12 7,8,10,11 6,8,9,11 6,7,9,10 6,7,8,9 2,2,2,2"
)
  .split(" ")
  .map((s) => s.split(",").map(Number));
/** Table 9-45: transIdxLPS. */
const AFTER_LPS = [
  0, 0, 1, 2, 2, 4, 4, 5, 6, 7, 8, 9, 9, 11, 11, 12, 13, 13, 15, 15, 16, 16, 18,
  18, 19, 19, 21, 21, 22, 22, 23, 24, 24, 25, 26, 26, 27, 27, 28, 29, 29, 30,
  30, 30, 31, 32, 32, 33, 33, 33, 34, 34, 35, 35, 35, 36, 36, 36, 37, 37, 37,
  38, 38, 63,
];
/** Table 9-43: significant_coeff_flag's of frame and of field macroblocks, last_significant_coeff_flag's. */
const FRAME_8X8 = [
  0, 1, 2, 3, 4, 5, 5, 4, 4, 3, 3, 4, 4, 4, 5, 5, 4, 4, 4, 4, 3, 3, 6, 7, 7, 7,
  8, 9, 10, 9, 8, 7, 7, 6, 11, 12, 13, 11, 6, 7, 8, 9, 14, 10, 9, 8, 6, 11, 12,
  13, 11, 6, 9, 14, 10, 9, 11, 12, 13, 11, 14, 10, 12,
];
const FIELD_8X8 = [
  0, 1, 1, 2, 2, 3, 3, 4, 5, 6, 7, 7, 7, 8, 4, 5, 6, 9, 10, 10, 8, 11, 12, 11,
  9, 9, 10, 10, 8, 11, 12, 11, 9, 9, 10, 10, 8, 11, 12, 11, 9, 9, 10, 10, 8, 13,
  13, 9, 9, 10, 10, 8, 13, 13, 9, 9, 10, 10, 14, 14, 14, 14, 14,
];
const LAST_8X8 = [
  0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5,
  6, 6, 6, 6, 7, 7, 7, 7, 8, 8, 8,
];

// ctxIdxOffset + ctxIdxBlockCatOffset of each ctxBlockCat (Tables 9-34 and
// 9-40): of coded_block_flag, significant_coeff_flag and
// last_significant_coeff_flag ([frame, field]), coeff_abs_level_minus1.
const add = (base, offsets) => offsets.map((o) => base + o);
const CODED = [
  ...add(85, [0, 4, 8, 12, 16]),
  1012,
  ...add(460, [0, 4, 8]),
  1016,
  ...add(472, [0, 4, 8]),
  1020,
];
const blocks = (a, b, c, d, e, f) => [
  ...add(a, [0, 15, 29, 44, 47]),
  b,
  ...add(c, [0, 15, 29]),
  d,
  ...add(e, [0, 15, 29]),
  f,
];
const SIGNIFICANT = [
  blocks(105, 402, 484, 660, 528, 718),
  blocks(277, 436, 776, 675, 820, 733),
];
const LAST = [
  blocks(166, 417, 572, 690, 616, 748),
  blocks(338, 451, 864, 699, 908, 757),
];
const LEVEL = [
  ...add(227, [0, 10, 20, 30, 39]),
  426,
  ...add(952, [0, 10, 20]),
  708,
  ...add(982, [0, 10, 20]),
  766,
];

// Tables 9-37 and 9-38, as strings.
const P_TYPE = ["000", "011", "010", "001"];
const B_TYPE = (
  "0 100 101 110000 110001 110010 110011 110100 110101 110110 110111 " +
  "111110 1110000 1110001 1110010 1110011 1110100 1110101 1110110 1110111 " +
  "1111000 1111001 111111"
).split(" ");
const P_SUB = ["1", "00", "011", "010"];
const B_SUB =
  "0 100 101 11000 11001 11010 11011 111000 111001 111010 111011 11110 11111".split(
    " ",
  );

export class Cabac {
  constructor(out) {
    this.w = out;
    this.states = new Array(1024);
  }

  // ---- The arithmetic encoder

  start(s) {
    this.w.align(1);
    const first = FIRST[s.type === "I" ? "I" : s.cabacInitIdc];
    const qp = Math.max(0, Math.min(51, s.qp));
    for (let i = 0; i < 1024; i++) {
      const pre = Math.max(
        1,
        Math.min(126, ((first[2 * i] * qp) >> 4) + first[2 * i + 1]),
      );
      this.states[i] =
        pre <= 63 ? { state: 63 - pre, mps: 0 } : { state: pre - 64, mps: 1 };
    }
    this.begin();
  }
  begin() {
    this.low = 0;
    this.range = 510;
    this.first = true;
    this.outstanding = 0;
  }
  putBit(b) {
    if (this.first) this.first = false;
    else this.w.bit(b);
    for (; this.outstanding > 0; this.outstanding--) this.w.bit(1 - b);
  }
  renorm() {
    while (this.range < 256) {
      if (this.low < 256) this.putBit(0);
      else if (this.low >= 512) {
        this.low -= 512;
        this.putBit(1);
      } else {
        this.low -= 256;
        this.outstanding++;
      }
      this.range <<= 1;
      this.low <<= 1;
    }
  }
  bin(ctx, b) {
    const c = this.states[ctx];
    const lps = RANGE_LPS[c.state][(this.range >> 6) & 3];
    this.range -= lps;
    if ((b ? 1 : 0) !== c.mps) {
      this.low += this.range;
      this.range = lps;
      if (c.state === 0) c.mps = 1 - c.mps;
      c.state = AFTER_LPS[c.state];
    } else c.state = Math.min(62, c.state + 1);
    this.renorm();
  }
  bypass(b) {
    this.low <<= 1;
    if (b) this.low += this.range;
    if (this.low >= 1024) {
      this.putBit(1);
      this.low -= 1024;
    } else if (this.low < 512) this.putBit(0);
    else {
      this.low -= 512;
      this.outstanding++;
    }
  }
  terminate(b) {
    this.range -= 2;
    if (b) {
      this.low += this.range;
      this.range = 2;
      this.renorm();
      this.putBit((this.low >> 9) & 1);
      this.w.bits(((this.low >> 7) & 3) | 1, 2);
    } else this.renorm();
  }
  /** Bins with a context each, by `contexts(binIdx)`. */
  string(text, contexts) {
    for (let i = 0; i < text.length; i++)
      this.bin(contexts(i, text), text[i] === "1");
  }
  /** The k-th order Exp-Golomb suffix, in bypass bins. */
  suffix(value, k) {
    while (value >= 1 << k) {
      this.bypass(1);
      value -= 1 << k;
      k++;
    }
    this.bypass(0);
    while (k-- > 0) this.bypass((value >> k) & 1);
  }

  // ---- The syntax elements

  /** Counts for how many of the macroblocks to the left and above (6.4.11.1) `test` is true: [A, B]. */
  around(s, mb, test) {
    const a = s.neighbour(mb, -1, 0, 16, 16);
    const b = s.neighbour(mb, 0, -1, 16, 16);
    return [a !== null && test(a.mb) ? 1 : 0, b !== null && test(b.mb) ? 1 : 0];
  }
  skip(s, mb, skipped) {
    const [a, b] = this.around(s, mb, (n) => !n.skip);
    this.bin((s.type === "P" ? 11 : 24) + a + b, skipped);
  }
  fieldFlag(s, mb) {
    const [a, b] = s
      .pairsAround(mb)
      .map((p) => (p !== null && p.field ? 1 : 0));
    this.bin(70 + a + b, mb.field);
  }
  endOfSlice(s, last) {
    this.terminate(last);
    // The encoder's last bit is the rbsp_stop_one_bit.
    if (last) this.w.align(0);
  }
  mbType(s, mb) {
    if (mb.intra) {
      if (s.type === "P") this.bin(14, 1);
      if (s.type === "B")
        this.string("111101", (i, t) => this.bType(s, mb, i, t));
      const [a, b] = this.around(
        s,
        mb,
        (n) => n.kind !== "I4" && n.kind !== "I8",
      );
      const base = s.type === "I" ? 3 + a + b : s.type === "P" ? 17 : 32;
      this.bin(base, mb.number !== 0);
      if (mb.number === 0) return;
      this.terminate(mb.kind === "PCM");
      if (mb.kind === "PCM") return;
      const n = mb.number - 1;
      const ac = n >= 12 ? 1 : 0;
      const chroma = (n >> 2) % 3;
      const mode = n & 3;
      const at =
        s.type === "I"
          ? [6, 7, 8, 9, 10]
          : [1, 2, 2, 3, 3].map((c) => base + c);
      this.bin(at[0], ac);
      this.bin(at[1], chroma !== 0);
      if (chroma !== 0) this.bin(at[2], chroma === 2);
      this.bin(at[3], mode >> 1);
      this.bin(at[4], mode & 1);
      return;
    }
    if (s.type === "P")
      this.string(P_TYPE[mb.number], (i, t) =>
        i < 2 ? 14 + i : t[1] !== "1" ? 16 : 17,
      );
    else this.string(B_TYPE[mb.number], (i, t) => this.bType(s, mb, i, t));
  }
  bType(s, mb, i, text) {
    if (i === 0) {
      const [a, b] = this.around(s, mb, (n) => !n.skip && n.kind !== "direct");
      return 27 + a + b;
    }
    if (i === 1) return 30;
    if (i === 2) return text[1] !== "0" ? 31 : 32;
    return 32;
  }
  pcm(s, mb) {
    this.w.align(0);
    for (const v of mb.pcm) this.w.bits(v, s.depth);
    this.begin();
  }
  subType(s, mb, i) {
    const n = mb.sub[i];
    if (s.type === "P") this.string(P_SUB[n], (k) => 21 + k);
    else
      this.string(B_SUB[n], (k, t) =>
        k < 2 ? 36 + k : k === 2 ? (t[1] !== "0" ? 38 : 39) : 39,
      );
  }
  transform8(s, mb) {
    const [a, b] = this.around(s, mb, (n) => n.t8);
    this.bin(399 + a + b, mb.t8);
  }
  mode(rem) {
    this.bin(68, rem < 0);
    if (rem >= 0) for (let i = 0; i < 3; i++) this.bin(69, (rem >> i) & 1);
  }
  chromaMode(s, mb) {
    const [a, b] = this.around(
      s,
      mb,
      (n) => n.intra && n.kind !== "PCM" && n.chromaMode !== 0,
    );
    const v = mb.chromaMode;
    this.bin(64 + a + b, v > 0);
    if (v > 0) this.bin(67, v > 1);
    if (v > 1) this.bin(67, v > 2);
  }
  ref(s, mb, list, b8, value) {
    const x = (b8 & 1) * 8;
    const y = (b8 >> 1) * 8;
    const of = (n) => {
      if (n === null) return 0;
      const r = n.mb.refCoded[list][(n.y >> 3) * 2 + (n.x >> 3)];
      const more = s.mbaff && !mb.field && n.mb.field ? 1 : 0;
      return r > more ? 1 : 0;
    };
    const a = of(s.neighbour(mb, x - 1, y, 16, 16));
    const b = of(s.neighbour(mb, x, y - 1, 16, 16));
    let ctx = 54 + a + 2 * b;
    for (let i = 0; i < value; i++) {
      this.bin(ctx, 1);
      ctx = i === 0 ? 58 : 59;
    }
    this.bin(ctx, 0);
  }
  mvd(s, mb, list, x, y, value) {
    const of = (n, c) => {
      if (n === null) return 0;
      const v = Math.abs(n.mb.mvd[list][(n.y >> 2) * 4 + (n.x >> 2)][c]);
      if (c === 0 || !s.mbaff || n.mb.field === mb.field) return v;
      return n.mb.field ? v * 2 : v >> 1;
    };
    const a = s.neighbour(mb, x - 1, y, 16, 16);
    const b = s.neighbour(mb, x, y - 1, 16, 16);
    for (let c = 0; c < 2; c++) {
      const base = c === 0 ? 40 : 47;
      const sum = of(a, c) + of(b, c);
      const v = Math.abs(value[c]);
      const prefix = Math.min(9, v);
      for (let i = 0; i < prefix; i++) this.bin(ctxAt(i), 1);
      if (prefix < 9) this.bin(ctxAt(prefix), 0);
      else this.suffix(v - 9, 3);
      if (v !== 0) this.bypass(value[c] < 0);
      function ctxAt(i) {
        if (i === 0) return base + (sum < 3 ? 0 : sum > 32 ? 2 : 1);
        return base + Math.min(6, 2 + i);
      }
    }
  }
  cbp(s, mb) {
    let done = 0;
    for (let i = 0; i < 4; i++) {
      const x = (i & 1) * 8;
      const y = (i >> 1) * 8;
      const of = (n) => {
        if (n === null || n.mb.kind === "PCM") return 0;
        const b = (n.y >> 3) * 2 + (n.x >> 3);
        const bits = n.mb === mb ? done : n.mb.cbpLuma;
        return (bits >> b) & 1 ? 0 : 1;
      };
      const a = of(s.neighbour(mb, x - 1, y, 16, 16));
      const b = of(s.neighbour(mb, x, y - 1, 16, 16));
      const bit = (mb.cbpLuma >> i) & 1;
      this.bin(73 + a + 2 * b, bit);
      done |= bit << i;
    }
    if (s.chroma !== 1 && s.chroma !== 2) return;
    let [a, b] = this.around(s, mb, (n) => n.kind === "PCM" || n.cbpChroma > 0);
    this.bin(77 + a + 2 * b, mb.cbpChroma > 0);
    if (mb.cbpChroma === 0) return;
    [a, b] = this.around(s, mb, (n) => n.kind === "PCM" || n.cbpChroma === 2);
    this.bin(81 + a + 2 * b, mb.cbpChroma === 2);
  }
  qpDelta(s, mb) {
    // Of the macroblock before in the slice; 0 if it had none.
    let ctx = 60 + (s.lastQpDelta !== 0 ? 1 : 0);
    const d = mb.qpDelta;
    const v = d > 0 ? 2 * d - 1 : -2 * d;
    for (let i = 0; i < v; i++) {
      this.bin(ctx, 1);
      ctx = i === 0 ? 62 : 63;
    }
    this.bin(ctx, 0);
  }

  // ---- Coefficients

  /** ctxIdxInc of coded_block_flag: `of(mb, x, y)` is a neighbour's flag, 0 where it has no such block. */
  coded(s, mb, a, b, of) {
    const flag = (n) => {
      if (n === null) return mb.intra ? 1 : 0;
      if (n.mb.kind === "PCM") return 1;
      return of(n);
    };
    return flag(a) + 2 * flag(b);
  }
  lumaDc(s, mb, plane, levels) {
    const inc = this.coded(
      s,
      mb,
      s.neighbour(mb, -1, 0, 16, 16),
      s.neighbour(mb, 0, -1, 16, 16),
      (n) => (n.mb.kind === "I16" ? n.mb.codedDc[plane] : 0),
    );
    mb.codedDc[plane] = this.block(s, mb, levels, [0, 6, 10][plane], inc);
  }
  luma4(s, mb, plane, x, y, levels) {
    const cat = (mb.kind === "I16" ? 1 : 2) + [0, 6, 10][plane];
    const inc = this.coded(
      s,
      mb,
      s.neighbour(mb, x - 1, y, 16, 16),
      s.neighbour(mb, x, y - 1, 16, 16),
      (n) => n.mb.coded[plane][(n.y >> 2) * 4 + (n.x >> 2)],
    );
    const at = (y >> 2) * 4 + (x >> 2);
    mb.coded[plane][at] = this.block(s, mb, levels, cat, inc);
  }
  luma8(s, mb, plane, x, y, levels) {
    const cat = [5, 9, 13][plane];
    let inc = -1;
    if (s.chroma === 3)
      inc = this.coded(
        s,
        mb,
        s.neighbour(mb, x - 1, y, 16, 16),
        s.neighbour(mb, x, y - 1, 16, 16),
        (n) => (n.mb.t8 ? n.mb.coded[plane][(n.y >> 2) * 4 + (n.x >> 2)] : 0),
      );
    const flag = this.block(s, mb, levels, cat, inc);
    const at = (y >> 2) * 4 + (x >> 2);
    for (const k of [0, 1, 4, 5]) mb.coded[plane][at + k] = flag;
  }
  chromaDc(s, mb, plane, levels) {
    const inc = this.coded(
      s,
      mb,
      s.neighbour(mb, -1, 0, 16, 16),
      s.neighbour(mb, 0, -1, 16, 16),
      (n) => n.mb.codedDc[plane],
    );
    mb.codedDc[plane] = this.block(s, mb, levels, 3, inc);
  }
  chromaAc(s, mb, plane, x, y, levels) {
    const h = s.chroma * 8;
    const inc = this.coded(
      s,
      mb,
      s.neighbour(mb, x - 1, y, 8, h),
      s.neighbour(mb, x, y - 1, 8, h),
      (n) => n.mb.coded[plane][(n.y >> 2) * 2 + (n.x >> 2)],
    );
    const at = (y >> 2) * 2 + (x >> 2);
    mb.coded[plane][at] = this.block(s, mb, levels, 4, inc);
  }

  /** residual_block_cabac. `inc`: coded_block_flag's context, or -1 where it isn't written. Returns the flag. */
  block(s, mb, levels, cat, inc) {
    const last = levels.findLastIndex((v) => v !== 0);
    if (inc >= 0) this.bin(CODED[cat] + inc, last >= 0);
    else if (last < 0) throw new Error("an 8x8 block without coefficients");
    if (last < 0) return 0;
    const field = mb.field || s.fieldPic ? 1 : 0;
    const place = (table, i) => {
      if (cat === 3) return Math.min(Math.floor(i / s.chroma), 2);
      return levels.length === 64 ? table[i] : i;
    };
    const significant = SIGNIFICANT[field][cat];
    const lastAt = LAST[field][cat];
    for (let i = 0; i < levels.length - 1; i++) {
      const v = levels[i] !== 0;
      this.bin(significant + place(field ? FIELD_8X8 : FRAME_8X8, i), v);
      if (!v) continue;
      this.bin(lastAt + place(LAST_8X8, i), i === last);
      if (i === last) break;
    }
    let ones = 0;
    let more = 0;
    for (let i = last; i >= 0; i--) {
      const v = Math.abs(levels[i]);
      if (v === 0) continue;
      const base = LEVEL[cat];
      let ctx = base + (more !== 0 ? 0 : Math.min(4, 1 + ones));
      const next = base + 5 + Math.min(4 - (cat === 3 ? 1 : 0), more);
      const prefix = Math.min(14, v - 1);
      for (let k = 0; k < prefix; k++) {
        this.bin(ctx, 1);
        ctx = next;
      }
      if (prefix < 14) this.bin(ctx, 0);
      else this.suffix(v - 1 - 14, 0);
      this.bypass(levels[i] < 0);
      if (v === 1) ones++;
      else more++;
    }
    return 1;
  }
}
