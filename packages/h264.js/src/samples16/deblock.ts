// Made from ../samples/deblock.ts by scripts/samples16.mjs: change that instead.
// The deblocking filter (8.7), of a whole picture. (What doesn't
// touch samples, the strengths, is ../strength.ts.)
//
// Macroblock by macroblock, in the order of their addresses: its strengths
// first, all edges', then its edges, a plane at a time (planes know nothing
// of each other), the vertical ones from left to right, then the horizontal
// ones from top to bottom. The order matters: samples are filtered several
// times.
import { Filter, type MbInfo } from "../mbinfo.js";
import { Mb } from "../mbtypes.js";
import { Structure } from "../params.js";
import { Coding, type Picture } from "../picture.js";
import { Edge, findStrengths, How } from "../strength.js";
import { CHROMA_QP } from "../tables.js";

/** Table 8-16, by indexA and indexB. */
const ALPHA = new Int32Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 4, 4, 5, 6, 7, 8, 9, 10, 12,
  13, 15, 17, 20, 22, 25, 28, 32, 36, 40, 45, 50, 56, 63, 71, 80, 90, 101, 113,
  127, 144, 162, 182, 203, 226, 255, 255,
]);
const BETA = new Int32Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4,
  6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13, 14, 14, 15, 15, 16,
  16, 17, 17, 18, 18,
]);
/** Table 8-17: [indexA * 4 + bS]. */
const TC0 = new Int32Array([
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
  0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0,
  0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1, 0, 1, 1, 1,
  0, 1, 1, 1, 0, 1, 1, 2, 0, 1, 1, 2, 0, 1, 1, 2, 0, 1, 1, 2, 0, 1, 2, 3, 0, 1,
  2, 3, 0, 2, 2, 3, 0, 2, 2, 4, 0, 2, 3, 4, 0, 2, 3, 4, 0, 3, 3, 5, 0, 3, 4, 6,
  0, 3, 4, 6, 0, 4, 5, 7, 0, 4, 5, 8, 0, 4, 6, 9, 0, 5, 7, 10, 0, 6, 8, 11, 0,
  6, 8, 13, 0, 7, 10, 14, 0, 8, 11, 16, 0, 9, 12, 18, 0, 10, 13, 20, 0, 11, 15,
  23, 0, 13, 17, 25,
]);

/** The macroblock's strengths (`Edge`). (Here rather than a parameter: jsosc is slow with functions that index one array and hand on another.) */
const STRENGTHS = new Int32Array(Edge.COUNT);

/** What `lookAround` finds out, in `AROUND`. */
const enum Around {
  TYPE = 0,
  HOW,
  /** The macroblocks beyond the edges (`findStrengths`), or -1. */
  LEFT,
  TOP,
  QP,
  FILTER,
  /** QPY of those, and of the second ones of edges in two halves; from QP_LEFT + 4 on their `MbInfo.filter`. */
  QP_LEFT = 8,
  QP_LEFT_2,
  QP_TOP,
  QP_TOP_2,
  COUNT = 16,
}
const AROUND = new Int32Array(Around.COUNT);

/**
 * Filter what was decoded: a frame (MBAFF if `pic.coding` says so), or one
 * field, as `structure` says; every macroblock, in the order of their
 * addresses. Of each: `pic.mbType`, `mv`, `ref`, `refPic`; `mbs.slice`,
 * `qp`, `filter`, `coded`. All were decoded or concealed: none has slice
 * -1 (concealed macroblocks are in slices of their own numbers).
 */
export function deblockPicture(
  pic: Picture,
  mbs: MbInfo,
  structure: number,
): void {
  // (One loop, with all that's asked of the objects before it.)
  const px = pic.px as Uint16Array;
  const mbType = pic.mbType;
  const mv = pic.mv;
  const refPic = pic.refPic;
  const coded = mbs.coded;
  const slices = mbs.slice;
  const qpOf = mbs.qp;
  const filterOf = mbs.filter;
  const width = pic.mbWidth | 0;
  const strideY = pic.strideY | 0;
  const strideC = pic.strideC | 0;
  const startCb = pic.planeAt[1] | 0;
  const startCr = pic.planeAt[2] | 0;
  const maxY = ((1 << pic.bitDepthY) - 1) | 0;
  const maxC = ((1 << pic.bitDepthC) - 1) | 0;
  const bd = (6 * (pic.bitDepthC - 8)) | 0;
  const chroma = pic.chroma | 0;
  const w = chroma === 3 ? 16 : 8;
  const h = chroma === 1 ? 8 : 16;
  const frame = structure === Structure.FRAME;
  const mbaff = frame && pic.coding === Coding.MBAFF;
  const first = structure === Structure.BOTTOM ? 1 : 0;
  const fields = frame ? 0 : 1;
  // Rows of macroblocks, of the frame or the field; of pairs in MBAFF ones,
  // whose top and bottom macroblocks take turns.
  const single = frame && !mbaff;
  const rows = single ? pic.mbHeight | 0 : pic.mbHeight >> 1;
  const across = mbaff ? width * 2 : width;
  for (let y = 0; y < rows; y++) {
    for (let n = 0; n < across; n++) {
      let x = n | 0;
      let row = y | 0;
      if (!single) row = (y * 2 + first) | 0;
      if (mbaff) {
        x = n >> 1;
        row = (row + (n & 1)) | 0;
      }
      const mb = (Math.imul(row, width) + x) | 0;
      if (
        lookAround(
          mbType,
          slices,
          qpOf,
          filterOf,
          mb,
          x,
          row,
          width,
          fields,
          mbaff,
        ) === 0
      )
        continue;
      const how = AROUND[Around.HOW] | 0;
      const left = AROUND[Around.LEFT] | 0;
      const top = AROUND[Around.TOP] | 0;
      if (
        !findStrengths(
          mbType,
          mv,
          refPic,
          coded,
          mb,
          left,
          top,
          width,
          how,
          STRENGTHS,
        )
      )
        continue;

      const field = how & How.FIELD;
      const filter = AROUND[Around.FILTER] | 0;
      const qp = AROUND[Around.QP] | 0;
      const mbY = row >> field;
      const parity = field & row;
      const inner8 = (AROUND[Around.TYPE] & Mb.T8X8) !== 0;
      filterPlane(
        px,
        Math.imul(((mbY * 16) << field) + parity, strideY) + x * 16,
        strideY << field,
        how,
        inner8,
        qp,
        (qp + AROUND[Around.QP_LEFT] + 1) >> 1,
        (qp + AROUND[Around.QP_LEFT_2] + 1) >> 1,
        (qp + AROUND[Around.QP_TOP] + 1) >> 1,
        (qp + AROUND[Around.QP_TOP_2] + 1) >> 1,
        filter,
        maxY,
      );
      if (chroma === 0) continue;

      const at =
        (Math.imul(((mbY * h) << field) + parity, strideC) + x * w) | 0;
      for (let plane = 1; plane < 3; plane++) {
        let shift: number = Filter.CB_SHIFT;
        let start = startCb;
        if (plane === 2) {
          shift = Filter.CR_SHIFT;
          start = startCr;
        }
        const qpc = planeQp(qp, filter, shift, bd) | 0;
        const l1 = Around.QP_LEFT;
        const l2 = Around.QP_LEFT_2;
        const t1 = Around.QP_TOP;
        const t2 = Around.QP_TOP_2;
        const qpLeft = (qpc + beyondQp(l1, shift, bd) + 1) >> 1;
        const qpLeft2 = (qpc + beyondQp(l2, shift, bd) + 1) >> 1;
        const qpTop = (qpc + beyondQp(t1, shift, bd) + 1) >> 1;
        const qpTop2 = (qpc + beyondQp(t2, shift, bd) + 1) >> 1;
        if (chroma === 3)
          filterPlane(
            px,
            start + at,
            strideC << field,
            how,
            inner8,
            qpc,
            qpLeft,
            qpLeft2,
            qpTop,
            qpTop2,
            filter,
            maxC,
          );
        else
          filterChroma(
            px,
            start + at,
            strideC << field,
            how,
            h,
            qpc,
            qpLeft,
            qpLeft2,
            qpTop,
            qpTop2,
            filter,
            maxC,
          );
      }
    }
  }
}

/** (An array of this file's own: jsosc reads only those quickly.) */
const QPC = new Int32Array(CHROMA_QP);

/** QPC (without QpBdOffsetC: it may be negative) of a macroblock, by its QPY and its own slice's offsets. */
function planeQp(
  qp: number,
  filter: number,
  shift: number,
  bdOffset: number,
): number {
  let i = (qp + ((filter >> shift) & Filter.MASK) - Filter.BIAS) | 0;
  if (i < 0 - bdOffset) i = 0 - bdOffset;
  if (i > 51) i = 51;
  if (i >= 30) i = QPC[i - 30] | 0;
  return i;
}

/** `planeQp` of a macroblock beyond an edge, `at` being where `AROUND` has its QPY; its filter settings are four further. */
function beyondQp(at: number, shift: number, bdOffset: number): number {
  return planeQp(AROUND[at], AROUND[at + 4], shift, bdOffset);
}

/**
 * What the loop below asks of a macroblock and those beyond its left and
 * top edges, into `AROUND`. `fields`: it's a field that's filtered. 0 if
 * the macroblock isn't to be filtered.
 */
function lookAround(
  mbType: Int32Array,
  slices: Int32Array,
  qps: Int8Array,
  filters: Int32Array,
  mb: number,
  x: number,
  row: number,
  width: number,
  fields: number,
  mbaff: boolean,
): number {
  const at = mb | 0;
  const column = x | 0;
  const line = row | 0;
  const across = width | 0;
  const filter = filters[at] | 0;
  const idc = filter & Filter.IDC_MASK;
  if (idc === 1) return 0;
  const type = mbType[at] | 0;
  let field = fields | 0;
  if (mbaff && (type & Mb.FIELD) !== 0) field = 1;
  let how = 0;
  if (field !== 0) how = How.FIELD;
  let left = -1;
  if (column > 0) left = (at - 1) | 0;
  let top = (at - (across << field)) | 0;
  // The second ones, where they're mixed.
  let next = 0;
  let below = 0;
  if (mbaff) {
    const own = type & Mb.FIELD;
    const pair = (at - (line & 1) * across) | 0;
    if (column > 0 && (mbType[pair - 1] & Mb.FIELD) !== own) {
      left = (pair - 1) | 0;
      next = across | 0;
      how |= How.LEFT_MIXED;
      if ((line & 1) !== 0) how |= How.BOTTOM;
    }
    if (line >= 2 && (field !== 0 || (line & 1) === 0)) {
      const above = (pair - 2 * across) | 0;
      if ((mbType[above] & Mb.FIELD) !== own) {
        how |= How.TOP_MIXED;
        top = above;
        if (field !== 0) top = (above + across) | 0;
        else {
          how |= How.TOP_TWICE;
          below = across | 0;
        }
      }
    }
  }
  if (top < 0) top = -1;
  if (idc === 2) {
    const slice = slices[at] | 0;
    if (left >= 0 && (slices[left] | 0) !== slice) left = -1;
    if (top >= 0 && (slices[top] | 0) !== slice) top = -1;
  }
  // (What isn't there is as this one is, and nobody looks at it.)
  let l1 = at | 0;
  let l2 = at | 0;
  let t1 = at | 0;
  let t2 = at | 0;
  if (left >= 0) {
    l1 = left | 0;
    l2 = (left + next) | 0;
  }
  if (top >= 0) {
    t1 = top | 0;
    t2 = (top + below) | 0;
  }
  AROUND[Around.TYPE] = type;
  AROUND[Around.HOW] = how;
  AROUND[Around.LEFT] = left;
  AROUND[Around.TOP] = top;
  AROUND[Around.QP] = qps[at];
  AROUND[Around.FILTER] = filter;
  AROUND[Around.QP_LEFT] = qps[l1];
  AROUND[Around.QP_LEFT_2] = qps[l2];
  AROUND[Around.QP_TOP] = qps[t1];
  AROUND[Around.QP_TOP_2] = qps[t2];
  AROUND[Around.QP_LEFT + 4] = filters[l1];
  AROUND[Around.QP_LEFT_2 + 4] = filters[l2];
  AROUND[Around.QP_TOP + 4] = filters[t1];
  AROUND[Around.QP_TOP_2 + 4] = filters[t2];
  return 1;
}

/**
 * The edges of a macroblock's luma, or of a plane of 4:4:4's chroma, which
 * is filtered as luma is. `at`: its first sample; `step`: from a line of it
 * to the next (their strengths are in `STRENGTHS`); `inner8`: only the inner edges of 8x8 blocks; the averaged
 * quantisers of the inner edges, of the left one and its second half, and
 * of the top one and the one that's filtered after it (`How`).
 */
function filterPlane(
  px: Uint16Array,
  at: number,
  step: number,
  how: number,
  inner8: boolean,
  qp: number,
  qpLeft: number,
  qpLeft2: number,
  qpTop: number,
  qpTop2: number,
  filter: number,
  max: number,
): void {
  if ((how & How.LEFT_MIXED) === 0)
    lumaEdge(px, at, 1, step, 4, STRENGTHS[Edge.V], qpLeft, filter, max);
  else {
    // Every other line, or the upper and the lower half.
    const along = (how & How.FIELD) !== 0 ? step : step * 2;
    const second = (how & How.FIELD) !== 0 ? step * 8 : step;
    const s2 = STRENGTHS[Edge.LEFT_2];
    lumaEdge(px, at, 1, along, 2, STRENGTHS[Edge.V], qpLeft, filter, max);
    lumaEdge(px, at + second, 1, along, 2, s2, qpLeft2, filter, max);
  }
  if (!inner8 && STRENGTHS[Edge.V + 1] !== 0)
    lumaEdge(px, at + 4, 1, step, 4, STRENGTHS[Edge.V + 1], qp, filter, max);
  if (STRENGTHS[Edge.V + 2] !== 0)
    lumaEdge(px, at + 8, 1, step, 4, STRENGTHS[Edge.V + 2], qp, filter, max);
  if (!inner8 && STRENGTHS[Edge.V + 3] !== 0)
    lumaEdge(px, at + 12, 1, step, 4, STRENGTHS[Edge.V + 3], qp, filter, max);

  if ((how & How.TOP_TWICE) === 0)
    lumaEdge(px, at, step, 1, 4, STRENGTHS[Edge.H], qpTop, filter, max);
  else {
    const across = step * 2;
    const s2 = STRENGTHS[Edge.TOP_2];
    lumaEdge(px, at, across, 1, 4, STRENGTHS[Edge.H], qpTop, filter, max);
    lumaEdge(px, at + step, across, 1, 4, s2, qpTop2, filter, max);
  }
  const at4 = at + step * 4;
  const at8 = at + step * 8;
  const at12 = at + step * 12;
  if (!inner8 && STRENGTHS[Edge.H + 1] !== 0)
    lumaEdge(px, at4, step, 1, 4, STRENGTHS[Edge.H + 1], qp, filter, max);
  if (STRENGTHS[Edge.H + 2] !== 0)
    lumaEdge(px, at8, step, 1, 4, STRENGTHS[Edge.H + 2], qp, filter, max);
  if (!inner8 && STRENGTHS[Edge.H + 3] !== 0)
    lumaEdge(px, at12, step, 1, 4, STRENGTHS[Edge.H + 3], qp, filter, max);
}

/** Likewise a plane of 4:2:0's or 4:2:2's chroma, 8 wide and `height` high. */
function filterChroma(
  px: Uint16Array,
  at: number,
  step: number,
  how: number,
  height: number,
  qp: number,
  qpLeft: number,
  qpLeft2: number,
  qpTop: number,
  qpTop2: number,
  filter: number,
  max: number,
): void {
  const n = height >> 2;
  if ((how & How.LEFT_MIXED) === 0)
    chromaEdge(px, at, 1, step, n, STRENGTHS[Edge.V], qpLeft, filter, max);
  else {
    const along = (how & How.FIELD) !== 0 ? step : step * 2;
    const second = (how & How.FIELD) !== 0 ? step * (height >> 1) : step;
    const s2 = STRENGTHS[Edge.LEFT_2];
    const m = n >> 1;
    chromaEdge(px, at, 1, along, m, STRENGTHS[Edge.V], qpLeft, filter, max);
    chromaEdge(px, at + second, 1, along, m, s2, qpLeft2, filter, max);
  }
  if (STRENGTHS[Edge.V + 2] !== 0)
    chromaEdge(px, at + 4, 1, step, n, STRENGTHS[Edge.V + 2], qp, filter, max);

  if ((how & How.TOP_TWICE) === 0)
    chromaEdge(px, at, step, 1, 2, STRENGTHS[Edge.H], qpTop, filter, max);
  else {
    const across = step * 2;
    const s2 = STRENGTHS[Edge.TOP_2];
    chromaEdge(px, at, across, 1, 2, STRENGTHS[Edge.H], qpTop, filter, max);
    chromaEdge(px, at + step, across, 1, 2, s2, qpTop2, filter, max);
  }
  const at4 = at + step * 4;
  if (height === 8)
    chromaEdge(px, at4, step, 1, 2, STRENGTHS[Edge.H + 2], qp, filter, max);
  else {
    // 4:2:2's chroma has luma's lines, and 4x4 blocks always.
    const at8 = at + step * 8;
    const at12 = at + step * 12;
    chromaEdge(px, at4, step, 1, 2, STRENGTHS[Edge.H + 1], qp, filter, max);
    chromaEdge(px, at8, step, 1, 2, STRENGTHS[Edge.H + 2], qp, filter, max);
    chromaEdge(px, at12, step, 1, 2, STRENGTHS[Edge.H + 3], qp, filter, max);
  }
}

/** indexA or indexB (8.7.2.2). */
function tableIndex(qp: number, offset: number): number {
  const i = (qp + offset - Filter.BIAS) | 0;
  return i < 0 ? 0 : i > 51 ? 51 : i;
}

// The loops below are the hottest of the filter. They're written so that
// jsosc keeps to integers: every parameter goes through `| 0` once, and
// |a - b| < limit is two comparisons, as Math.abs, min and max are done in
// doubles, and so is -x (0 - x isn't).

/**
 * Filter an edge of luma: `at` is its first sample below or to the right of
 * it (q0), `across` goes to q1, `along` to the next one along the edge.
 * `strengths` has its four strengths (`Edge`), each for `lines` samples.
 */
function lumaEdge(
  px: Uint16Array,
  at: number,
  across: number,
  along: number,
  lines: number,
  strengths: number,
  qp: number,
  filter: number,
  max: number,
): void {
  if (strengths === 0) return;
  const a = tableIndex(qp, (filter >> Filter.ALPHA_SHIFT) & Filter.MASK);
  const b = tableIndex(qp, (filter >> Filter.BETA_SHIFT) & Filter.MASK);
  const scale = (max + 1) >> 8;
  const alpha = Math.imul(ALPHA[a], scale) | 0;
  const beta = Math.imul(BETA[b], scale) | 0;
  if (alpha === 0 || beta === 0) return;
  if (strengths === Edge.ALL_4)
    lumaStrong(px, at, across, along, lines * 4, alpha, beta);
  else
    lumaNormal(
      px,
      at,
      across,
      along,
      lines,
      strengths,
      alpha,
      beta,
      a * 4,
      scale,
      max,
    );
}

/** bS of 1 to 3 (8.7.2.3). `tc0Row`: indexA's row of TC0. */
function lumaNormal(
  px: Uint16Array,
  start: number,
  across: number,
  along: number,
  lines: number,
  strengths: number,
  alpha: number,
  beta: number,
  tc0Row: number,
  scale: number,
  max: number,
): void {
  const d1 = across | 0;
  const d2 = (d1 * 2) | 0;
  const d3 = (d1 * 3) | 0;
  const next = along | 0;
  const count = lines | 0;
  const all = strengths | 0;
  const al = alpha | 0;
  const be = beta | 0;
  const nal = (0 - al) | 0;
  const nbe = (0 - be) | 0;
  const top = max | 0;
  const row = tc0Row | 0;
  const units = scale | 0;
  let at = start | 0;
  for (let k = 0; k < 32; k = (k + 8) | 0) {
    const strength = (all >> k) & 7;
    if (strength === 0) {
      at = (at + next * count) | 0;
      continue;
    }
    const tc0 = Math.imul(TC0[row + strength], units) | 0;
    const ntc0 = (0 - tc0) | 0;
    for (let i = 0; i < count; i = (i + 1) | 0, at = (at + next) | 0) {
      const p0 = px[at - d1] | 0;
      const q0 = px[at] | 0;
      const e = (q0 - p0) | 0;
      if (e >= al || e <= nal) continue;
      const p1 = px[at - d2] | 0;
      const ep = (p1 - p0) | 0;
      if (ep >= be || ep <= nbe) continue;
      const q1 = px[at + d1] | 0;
      const eq = (q1 - q0) | 0;
      if (eq >= be || eq <= nbe) continue;
      const p2 = px[at - d3] | 0;
      const q2 = px[at + d2] | 0;
      const ap = (p2 - p0) | 0;
      const aq = (q2 - q0) | 0;
      const middle = (p0 + q0 + 1) >> 1;
      let tc = tc0 | 0;
      if (ap < be && ap > nbe) {
        tc = (tc + 1) | 0;
        let d = (p2 + middle - p1 * 2) >> 1;
        if (d > tc0) d = tc0 | 0;
        if (d < ntc0) d = ntc0 | 0;
        px[at - d2] = (p1 + d) | 0;
      }
      if (aq < be && aq > nbe) {
        tc = (tc + 1) | 0;
        let d = (q2 + middle - q1 * 2) >> 1;
        if (d > tc0) d = tc0 | 0;
        if (d < ntc0) d = ntc0 | 0;
        px[at + d1] = (q1 + d) | 0;
      }
      const ntc = (0 - tc) | 0;
      let d = (e * 4 + (p1 - q1) + 4) >> 3;
      if (d > tc) d = tc | 0;
      if (d < ntc) d = ntc | 0;
      let p = (p0 + d) | 0;
      let q = (q0 - d) | 0;
      if (p < 0) p = 0;
      if (p > top) p = top | 0;
      if (q < 0) q = 0;
      if (q > top) q = top | 0;
      px[at - d1] = p;
      px[at] = q;
    }
  }
}

/** bS = 4 (8.7.2.4), all `count` samples of the edge. */
function lumaStrong(
  px: Uint16Array,
  start: number,
  across: number,
  along: number,
  count: number,
  alpha: number,
  beta: number,
): void {
  const d1 = across | 0;
  const d2 = (d1 * 2) | 0;
  const d3 = (d1 * 3) | 0;
  const d4 = (d1 * 4) | 0;
  const next = along | 0;
  const n = count | 0;
  const al = alpha | 0;
  const be = beta | 0;
  const nal = (0 - al) | 0;
  const nbe = (0 - be) | 0;
  const near = ((al >> 2) + 2) | 0;
  const far = (0 - near) | 0;
  let at = start | 0;
  for (let i = 0; i < n; i = (i + 1) | 0, at = (at + next) | 0) {
    const p0 = px[at - d1] | 0;
    const q0 = px[at] | 0;
    const e = (q0 - p0) | 0;
    if (e >= al || e <= nal) continue;
    const p1 = px[at - d2] | 0;
    const ep = (p1 - p0) | 0;
    if (ep >= be || ep <= nbe) continue;
    const q1 = px[at + d1] | 0;
    const eq = (q1 - q0) | 0;
    if (eq >= be || eq <= nbe) continue;
    const p2 = px[at - d3] | 0;
    const q2 = px[at + d2] | 0;
    const ap = (p2 - p0) | 0;
    const aq = (q2 - q0) | 0;
    const flat = e < near && e > far;
    if (flat && ap < be && ap > nbe) {
      const p3 = px[at - d4] | 0;
      px[at - d1] = (p2 + 2 * (p1 + p0 + q0) + q1 + 4) >> 3;
      px[at - d2] = (p2 + p1 + p0 + q0 + 2) >> 2;
      px[at - d3] = (2 * p3 + 3 * p2 + p1 + p0 + q0 + 4) >> 3;
    } else px[at - d1] = (2 * p1 + p0 + q1 + 2) >> 2;
    if (flat && aq < be && aq > nbe) {
      const q3 = px[at + d3] | 0;
      px[at] = (p1 + 2 * (p0 + q0 + q1) + q2 + 4) >> 3;
      px[at + d1] = (p0 + q0 + q1 + q2 + 2) >> 2;
      px[at + d2] = (2 * q3 + 3 * q2 + q1 + q0 + p0 + 4) >> 3;
    } else px[at] = (2 * q1 + q0 + p1 + 2) >> 2;
  }
}

/** As `lumaEdge`, an edge of 4:2:0's or 4:2:2's chroma: only p0 and q0 change. */
function chromaEdge(
  px: Uint16Array,
  start: number,
  across: number,
  along: number,
  lines: number,
  strengths: number,
  qp: number,
  filter: number,
  max: number,
): void {
  if (strengths === 0) return;
  const a = tableIndex(qp, (filter >> Filter.ALPHA_SHIFT) & Filter.MASK);
  const b = tableIndex(qp, (filter >> Filter.BETA_SHIFT) & Filter.MASK);
  const scale = (max + 1) >> 8;
  const al = Math.imul(ALPHA[a], scale) | 0;
  const be = Math.imul(BETA[b], scale) | 0;
  if (al === 0 || be === 0) return;
  const nal = (0 - al) | 0;
  const nbe = (0 - be) | 0;
  const d1 = across | 0;
  const d2 = (d1 * 2) | 0;
  const next = along | 0;
  const count = lines | 0;
  const all = strengths | 0;
  const top = max | 0;
  let at = start | 0;
  for (let k = 0; k < 32; k = (k + 8) | 0) {
    const strength = (all >> k) & 7;
    if (strength === 0) {
      at = (at + next * count) | 0;
      continue;
    }
    const tc = (Math.imul(TC0[a * 4 + (strength & 3)], scale) + 1) | 0;
    const ntc = (0 - tc) | 0;
    for (let i = 0; i < count; i = (i + 1) | 0, at = (at + next) | 0) {
      const p0 = px[at - d1] | 0;
      const q0 = px[at] | 0;
      const e = (q0 - p0) | 0;
      if (e >= al || e <= nal) continue;
      const p1 = px[at - d2] | 0;
      const ep = (p1 - p0) | 0;
      if (ep >= be || ep <= nbe) continue;
      const q1 = px[at + d1] | 0;
      const eq = (q1 - q0) | 0;
      if (eq >= be || eq <= nbe) continue;
      if (strength === 4) {
        px[at - d1] = (2 * p1 + p0 + q1 + 2) >> 2;
        px[at] = (2 * q1 + q0 + p1 + 2) >> 2;
      } else {
        let d = (e * 4 + (p1 - q1) + 4) >> 3;
        if (d > tc) d = tc | 0;
        if (d < ntc) d = ntc | 0;
        let p = (p0 + d) | 0;
        let q = (q0 - d) | 0;
        if (p < 0) p = 0;
        if (p > top) p = top | 0;
        if (q < 0) q = 0;
        if (q > top) q = top | 0;
        px[at - d1] = p;
        px[at] = q;
      }
    }
  }
}
