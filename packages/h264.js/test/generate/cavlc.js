// The macroblock layer in CAVLC, written (7.3.5, 9.1, 9.2). The codes are
// the decoder's own tables: a wrong one would be a stream that ffmpeg can't
// read.
import { load } from "../dist.js";

const T = await load("cavlc-tables.js");

/** coeff_token's codes: [column][TotalCoeff * 4 + TrailingOnes]. */
const TOKENS = T.COEFF_TOKEN.map((column) => {
  const codes = column.split(" ");
  const table = [];
  let i = 0;
  for (let total = 0; i < codes.length; total++)
    for (let ones = 0; ones <= Math.min(3, total); ones++)
      table[total * 4 + ones] = codes[i++];
  return table;
});
const split = (columns) => columns.map((c) => c.split(" "));
const ZEROS = split(T.TOTAL_ZEROS);
const ZEROS_420 = split(T.TOTAL_ZEROS_DC420);
const ZEROS_422 = split(T.TOTAL_ZEROS_DC422);
const RUNS = split(T.RUN_BEFORE);

export class Cavlc {
  constructor(out) {
    this.w = out;
    this.run = 0;
  }
  start() {
    this.run = 0;
  }
  /** mb_skip_flag is counted here. */
  skip(s, mb, skipped) {
    if (skipped) this.run++;
    else {
      this.w.ue(this.run);
      this.run = 0;
    }
  }
  fieldFlag(s, mb) {
    this.w.bit(mb.field);
  }
  endOfSlice(s, last) {
    if (!last) return;
    if (this.run > 0) this.w.ue(this.run);
    this.w.end();
  }
  mbType(s, mb) {
    const base = mb.intra ? { I: 0, P: 5, B: 23 }[s.type] : 0;
    this.w.ue(base + mb.number);
  }
  pcm(s, mb) {
    this.w.align(0);
    for (const v of mb.pcm) this.w.bits(v, s.depth);
  }
  subType(s, mb, i) {
    this.w.ue(mb.sub[i]);
  }
  transform8(s, mb) {
    this.w.bit(mb.t8);
  }
  /** prev_intra_pred_mode_flag and rem_intra_pred_mode (-1: the flag alone). */
  mode(rem) {
    this.w.bit(rem < 0);
    if (rem >= 0) this.w.bits(rem, 3);
  }
  chromaMode(s, mb) {
    this.w.ue(mb.chromaMode);
  }
  ref(s, mb, list, b8, value, most) {
    this.w.te(value, most);
  }
  mvd(s, mb, list, x, y, value) {
    this.w.se(value[0]);
    this.w.se(value[1]);
  }
  cbp(s, mb) {
    const table =
      s.chroma === 1 || s.chroma === 2
        ? mb.intra
          ? T.CBP_INTRA
          : T.CBP_INTER
        : mb.intra
          ? T.CBP_INTRA_LUMA
          : T.CBP_INTER_LUMA;
    this.w.ue(table.indexOf(mb.cbpLuma | (mb.cbpChroma << 4)));
  }
  qpDelta(s, mb) {
    this.w.se(mb.qpDelta);
  }

  /** The blocks around the 4x4 block at (x, y), in samples, of `plane`: nC. */
  nC(s, mb, plane, x, y) {
    const [w, h] = plane === 0 || s.chroma === 3 ? [16, 16] : [8, s.chroma * 8];
    const of = (n) =>
      n === null ? -1 : n.mb.total[plane][(n.y >> 2) * (w >> 2) + (n.x >> 2)];
    const a = of(s.neighbour(mb, x - 1, y, w, h));
    const b = of(s.neighbour(mb, x, y - 1, w, h));
    if (a >= 0 && b >= 0) return (a + b + 1) >> 1;
    return Math.max(a, b, 0);
  }
  lumaDc(s, mb, plane, levels) {
    this.block(levels, this.nC(s, mb, plane, 0, 0));
  }
  /** A 4x4 block's levels: 16, or Intra_16x16's 15. */
  luma4(s, mb, plane, x, y, levels) {
    const total = this.block(levels, this.nC(s, mb, plane, x, y));
    mb.total[plane][(y >> 2) * 4 + (x >> 2)] = total;
  }
  /** An 8x8 block's 64, as four blocks. */
  luma8(s, mb, plane, x, y, levels) {
    for (let i = 0; i < 4; i++) {
      const part = levels.filter((_, k) => (k & 3) === i);
      this.luma4(s, mb, plane, x + (i & 1) * 4, y + (i >> 1) * 4, part);
    }
  }
  chromaDc(s, mb, plane, levels) {
    this.block(levels, s.chroma === 1 ? -1 : -2);
  }
  chromaAc(s, mb, plane, x, y, levels) {
    const total = this.block(levels, this.nC(s, mb, plane, x, y));
    mb.total[plane][(y >> 2) * 2 + (x >> 2)] = total;
  }

  /** residual_block_cavlc: `levels` in the order of their scan. Returns TotalCoeff. */
  block(levels, nC) {
    const w = this.w;
    const at = [];
    levels.forEach((v, i) => v !== 0 && at.push(i));
    const total = at.length;
    const found = at.map((i) => levels[i]).reverse();
    let ones = 0;
    while (ones < 3 && ones < total && Math.abs(found[ones]) === 1) ones++;
    const column = nC < 0 ? 3 - nC : nC < 2 ? 0 : nC < 4 ? 1 : nC < 8 ? 2 : 3;
    w.code(TOKENS[column][total * 4 + ones]);
    if (total === 0) return 0;
    for (let i = 0; i < ones; i++) w.bit(found[i] < 0);
    let suffix = total > 10 && ones < 3 ? 1 : 0;
    for (let i = ones; i < total; i++) {
      const v = found[i];
      let code = v > 0 ? 2 * v - 2 : -2 * v - 1;
      if (i === ones && ones < 3) code -= 2;
      this.level(code, suffix);
      if (suffix === 0) suffix = 1;
      if (Math.abs(v) > 3 << (suffix - 1) && suffix < 6) suffix++;
    }
    let left = at[total - 1] + 1 - total;
    if (total < levels.length) {
      const tables =
        levels.length === 4
          ? ZEROS_420
          : levels.length === 8
            ? ZEROS_422
            : ZEROS;
      w.code(tables[total - 1][left]);
    }
    for (let i = total - 1; i > 0 && left > 0; i--) {
      const run = at[i] - at[i - 1] - 1;
      w.code(RUNS[Math.min(left, 7) - 1][run]);
      left -= run;
    }
    return total;
  }

  /** level_prefix and level_suffix of a levelCode. */
  level(code, suffix) {
    const w = this.w;
    const put = (prefix, value, size) => {
      w.bits(0, prefix);
      w.bit(1);
      w.bits(value, size);
    };
    if (suffix === 0 && code < 14) return put(code, 0, 0);
    if (suffix === 0 && code < 30) return put(14, code - 14, 4);
    if (suffix > 0 && code < 15 << suffix)
      return put(code >> suffix, code & ((1 << suffix) - 1), suffix);
    for (let prefix = 15; ; prefix++) {
      const base =
        (15 << suffix) +
        (suffix === 0 ? 15 : 0) +
        (prefix > 15 ? (1 << (prefix - 3)) - 4096 : 0);
      if (code - base < 1 << (prefix - 3))
        return put(prefix, code - base, prefix - 3);
    }
  }
}
