// The loop filter's strengths, bS (8.7.2.1), of all edges of a macroblock:
// what isn't about samples.
import { Mb } from "./mbtypes.js";

/**
 * Where `findStrengths` puts them. Each entry is a whole edge, four
 * strengths of 0 to 4, a byte each, the lowest the topmost or leftmost:
 * so 0 is an edge that isn't filtered, and `ALL_4` one that's filtered
 * strongly (bS = 4 is always all of an edge's).
 */
export const enum Edge {
  /** The vertical ones, at x = 0, 4, 8, 12. */
  V = 0,
  /** The horizontal ones, at y = 0, 4, 8, 12. */
  H = 4,
  /** The left edge's second half, where it's mixed (`How.LEFT_MIXED`). */
  LEFT_2 = 8,
  /** The top edge once more, in the bottom field (`How.TOP_TWICE`). */
  TOP_2 = 9,
  COUNT = 10,

  ALL_1 = 0x01010101,
  ALL_3 = 0x03030303,
  ALL_4 = 0x04040404,
}

/** What `findStrengths` is told of the macroblock, as bits. */
export const enum How {
  /** It's a field macroblock. */
  FIELD = 1,
  /** It's a pair's bottom one. (Matters for LEFT_MIXED only.) */
  BOTTOM = 2,
  /**
   * MBAFF: the pair to the left is a field one and this is a frame
   * macroblock, or the other way round. `left` is that pair's top
   * macroblock then. In a frame macroblock V + 0 is for its even lines,
   * which are beside the top field's macroblock, and LEFT_2 for its odd
   * ones; in a field macroblock V + 0 is for its upper eight lines, which
   * are beside the pair's upper macroblock, and LEFT_2 for the lower ones.
   * Each strength is for two lines (of luma).
   */
  LEFT_MIXED = 4,
  /** MBAFF: likewise with the pair above. */
  TOP_MIXED = 8,
  /**
   * With TOP_MIXED, for a frame macroblock: its top edge is filtered twice,
   * field by field. `top` is the top field's macroblock above, and the
   * strengths with the bottom field's are TOP_2.
   */
  TOP_TWICE = 16,
}

/**
 * 1 if two 4x4 blocks are predicted from different pictures, or with vectors
 * that are a whole sample or more apart, else 0. Both are of inter
 * macroblocks, both field or both frame ones. `rp` and `rq` are where their
 * references are in `refPic`, `vp` and `vq` where their vectors are in `mv`;
 * `limit`: what's a sample vertically, 4, or 2 in a field.
 */
function motionDiffers(
  mv: Int16Array,
  refPic: Int32Array,
  rp: number,
  rq: number,
  vp: number,
  vq: number,
  limit: number,
): number {
  const refP = rp | 0;
  const refQ = rq | 0;
  const p0 = refPic[refP] | 0;
  const p1 = refPic[refP + 4] | 0;
  const q0 = refPic[refQ] | 0;
  const q1 = refPic[refQ + 4] | 0;
  const p = vp | 0;
  const q = vq | 0;
  // Two vectors are apart if neither difference's sum with `far` is within
  // 0 to twice that.
  const farY = (limit - 1) | 0;
  if (p0 === q0 && p1 === q1) {
    let apart = 0;
    if (p0 >= 0) {
      const x = ((mv[p] | 0) - (mv[q] | 0) + 3) >>> 0;
      const y = ((mv[p + 1] | 0) - (mv[q + 1] | 0) + farY) >>> 0;
      if (x > 6 || y > 2 * farY) apart = 1;
    }
    if (p1 >= 0 && apart === 0) {
      const x = ((mv[p + 32] | 0) - (mv[q + 32] | 0) + 3) >>> 0;
      const y = ((mv[p + 33] | 0) - (mv[q + 33] | 0) + farY) >>> 0;
      if (x > 6 || y > 2 * farY) apart = 1;
    }
    // Twice the same picture: it doesn't matter which list has which.
    if (apart === 0 || p0 !== p1) return apart;
  } else if (p0 !== q1 || p1 !== q0) return 1;
  if (p0 >= 0) {
    const x = ((mv[p] | 0) - (mv[q + 32] | 0) + 3) >>> 0;
    const y = ((mv[p + 1] | 0) - (mv[q + 33] | 0) + farY) >>> 0;
    if (x > 6 || y > 2 * farY) return 1;
  }
  if (p1 >= 0) {
    const x = ((mv[p + 32] | 0) - (mv[q] | 0) + 3) >>> 0;
    const y = ((mv[p + 33] | 0) - (mv[q + 1] | 0) + farY) >>> 0;
    if (x > 6 || y > 2 * farY) return 1;
  }
  return 0;
}

/** `motionDiffers` for the 4x4 blocks `bp` of macroblock `p` and `bq` of `q` (b4). */
function blocksDiffer(
  mv: Int16Array,
  refPic: Int32Array,
  p: number,
  bp: number,
  q: number,
  bq: number,
  limit: number,
): number {
  return motionDiffers(
    mv,
    refPic,
    p * 8 + ((bp >> 2) & 2) + ((bp >> 1) & 1),
    q * 8 + ((bq >> 2) & 2) + ((bq >> 1) & 1),
    p * 64 + bp * 2,
    q * 64 + bq * 2,
    limit,
  );
}

/**
 * `blocksDiffer` along an edge between two macroblocks, a bit for each of
 * its four blocks. The blocks are `bp` and `bq` and those `step` further
 * (4 down a vertical edge, 1 along a horizontal one); `shapes` is what
 * `parts` has of the two, `split` which shape has different motion along
 * such an edge.
 */
function edgeMotion(
  mv: Int16Array,
  refPic: Int32Array,
  p: number,
  bp: number,
  q: number,
  bq: number,
  step: number,
  shapes: number,
  split: number,
  limit: number,
): number {
  const first = blocksDiffer(mv, refPic, p, bp, q, bq, limit);
  if ((shapes & (split | Mb.P8X8)) === 0) return first * 15;
  const half = step * 2;
  const third = blocksDiffer(mv, refPic, p, bp + half, q, bq + half, limit);
  if ((shapes & Mb.P8X8) === 0) return first * 3 + third * 12;
  const p2 = bp + step;
  const q2 = bq + step;
  const second = blocksDiffer(mv, refPic, p, p2, q, q2, limit);
  const last = blocksDiffer(mv, refPic, p, p2 + half, q, q2 + half, limit);
  return first + second * 2 + third * 4 + last * 8;
}

/**
 * Whether two blocks have the very same motion, as most neighbours do: then
 * nothing else is to be looked at. The arguments are `motionDiffers`'s.
 * (Small enough to be compiled in place.)
 */
function sameMotion(
  mv: Int16Array,
  refPic: Int32Array,
  rp: number,
  rq: number,
  p: number,
  q: number,
): number {
  const refP = rp | 0;
  const refQ = rq | 0;
  const vP = p | 0;
  const vQ = q | 0;
  const r0 = refPic[refP] | 0;
  const r1 = refPic[refP + 4] | 0;
  if (r0 !== (refPic[refQ] | 0) || r1 !== (refPic[refQ + 4] | 0)) return 0;
  let other = 0;
  if (r0 >= 0) other = (mv[vP] ^ mv[vQ]) | (mv[vP + 1] ^ mv[vQ + 1]);
  if (r1 >= 0)
    other |= (mv[vP + 32] ^ mv[vQ + 32]) | (mv[vP + 33] ^ mv[vQ + 33]);
  return other === 0 ? 1 : 0;
}

/**
 * The inner edges of an inter macroblock with several partitions that have
 * different motion on their sides: a bit for each block, of the edge on its
 * left, and from bit 16 on of the one above it. `v2` and `h2`: those that
 * don't matter, as there are coefficients.
 */
function innerMotion(
  mv: Int16Array,
  refPic: Int32Array,
  mb: number,
  type: number,
  v2: number,
  h2: number,
  limit: number,
): number {
  const shape = type | 0;
  const vSkip = v2 | 0;
  const hSkip = h2 | 0;
  if ((shape & Mb.P16X8) !== 0)
    return (blocksDiffer(mv, refPic, mb, 0, mb, 8, limit) * 0x0f00) << 16;
  if ((shape & Mb.P8X16) !== 0)
    return blocksDiffer(mv, refPic, mb, 0, mb, 2, limit) * 0x4444;
  let v = 0;
  let h = 0;
  if ((shape & (Mb.MOTION_8X8 | Mb.T8X8)) !== 0) {
    // (An 8x8 transform's blocks have one motion each.)
    if ((vSkip & 0x0044) !== 0x0044)
      v = blocksDiffer(mv, refPic, mb, 0, mb, 2, limit) * 0x0044;
    if ((vSkip & 0x4400) !== 0x4400)
      v += blocksDiffer(mv, refPic, mb, 8, mb, 10, limit) * 0x4400;
    if ((hSkip & 0x0300) !== 0x0300)
      h = blocksDiffer(mv, refPic, mb, 0, mb, 8, limit) * 0x0300;
    if ((hSkip & 0x0c00) !== 0x0c00)
      h += blocksDiffer(mv, refPic, mb, 2, mb, 10, limit) * 0x0c00;
    return v | (h << 16);
  }
  for (let b = 1; b < 16; b++) {
    if ((b & 3) !== 0 && ((vSkip >> b) & 1) === 0)
      v |= blocksDiffer(mv, refPic, mb, b - 1, mb, b, limit) << b;
    if (b >= 4 && ((hSkip >> b) & 1) === 0)
      h |= blocksDiffer(mv, refPic, mb, b - 4, mb, b, limit) << b;
  }
  return v | (h << 16);
}

/** Four bits to four bytes: 0 or 1 each. */
function spread(bits: number): number {
  return (
    (bits & 1) | ((bits & 2) << 7) | ((bits & 4) << 14) | ((bits & 8) << 21)
  );
}

/** An edge's strengths: 2 where a bit of the lower four is set, else 1 where one of the upper four is. */
const PACKED = new Int32Array(256);
for (let i = 0; i < 256; i++)
  PACKED[i] = (spread(i & 15) << 1) | spread((i >> 4) & ~i);

function pack(two: number, one: number): number {
  return PACKED[(two | (one << 4)) & 255] | 0;
}

/** The bits 0, 4, 8, 12 (a column of blocks) as four bits: the product has them side by side. */
function column(bits: number): number {
  return (((bits & 0x1111) * 0x1248) >> 12) & 15;
}

/** Which partitions of a macroblock may have different motion: its shape (`Mb`), or 0. */
function parts(type: number): number {
  let shape = type & Mb.INTER;
  if ((type & Mb.ONE_MOTION) !== 0) shape = 0;
  return shape;
}

/**
 * The strengths of the edges of macroblock `mb`, into `out` (`Edge`).
 * `left` and `top` are the macroblocks beyond its left and top edges, -1
 * if those aren't filtered (their strengths are 0 then); `how`: `How`;
 * `width`: macroblocks a row. The inner edges are all there, also those
 * within the blocks of an 8x8 transform, which only 4:2:2's chroma has.
 * False if all are 0.
 */
export function findStrengths(
  mbType: Int32Array,
  mv: Int16Array,
  refPic: Int32Array,
  coded: Uint16Array,
  mb: number,
  left: number,
  top: number,
  width: number,
  how: number,
  out: Int32Array,
): boolean {
  const type = mbType[mb] | 0;
  out[Edge.LEFT_2] = 0;
  out[Edge.TOP_2] = 0;

  if ((type & Mb.INTRA) !== 0) {
    out[Edge.V] = left >= 0 ? Edge.ALL_4 : 0;
    out[Edge.V + 1] = Edge.ALL_3;
    out[Edge.V + 2] = Edge.ALL_3;
    out[Edge.V + 3] = Edge.ALL_3;
    out[Edge.H + 1] = Edge.ALL_3;
    out[Edge.H + 2] = Edge.ALL_3;
    out[Edge.H + 3] = Edge.ALL_3;
    if ((how & How.LEFT_MIXED) !== 0 && left >= 0)
      out[Edge.LEFT_2] = Edge.ALL_4;
    // 4 is for two frame macroblocks only.
    out[Edge.H] =
      top < 0
        ? 0
        : (how & (How.FIELD | How.TOP_MIXED)) !== 0
          ? Edge.ALL_3
          : Edge.ALL_4;
    if ((how & How.TOP_TWICE) !== 0 && top >= 0) out[Edge.TOP_2] = Edge.ALL_3;
    return true;
  }

  let limit = 4;
  if ((how & How.FIELD) !== 0) limit = 2;
  const bits = coded[mb * 3] | 0;

  // The inner edges: a bit for each block, of the edge on its left (`v`)
  // or above it (`h`).
  const v2 = (bits | (bits << 1)) & 0xeeee;
  const h2 = (bits | (bits << 4)) & 0xfff0;
  let v1 = 0;
  let h1 = 0;
  if ((type & (Mb.P16X16 | Mb.ONE_MOTION)) === 0) {
    const inner = innerMotion(mv, refPic, mb, type, v2, h2, limit) | 0;
    v1 = inner & 0xffff;
    h1 = inner >>> 16;
  }
  let any = v2 | h2 | v1 | h1;
  if (any === 0) {
    out[Edge.V + 1] = 0;
    out[Edge.V + 2] = 0;
    out[Edge.V + 3] = 0;
    out[Edge.H + 1] = 0;
    out[Edge.H + 2] = 0;
    out[Edge.H + 3] = 0;
  } else {
    out[Edge.V + 1] = pack(column(v2 >> 1), column(v1 >> 1));
    out[Edge.V + 2] = pack(column(v2 >> 2), column(v1 >> 2));
    out[Edge.V + 3] = pack(column(v2 >> 3), column(v1 >> 3));
    out[Edge.H + 1] = pack((h2 >> 4) & 15, (h1 >> 4) & 15);
    out[Edge.H + 2] = pack((h2 >> 8) & 15, (h1 >> 8) & 15);
    out[Edge.H + 3] = pack((h2 >> 12) & 15, (h1 >> 12) & 15);
  }

  // (`refPic` and `mv` have to be indexed right here for jsosc to make this
  // function fast: one that only hands an array on is slow.)
  const mb8 = mb * 8;
  const mb64 = mb * 64;
  let edge = 0;
  if (left >= 0) {
    if ((how & How.LEFT_MIXED) !== 0) {
      const mine = column(bits);
      for (let half = 0; half < 2; half++) {
        const n = (left + half * width) | 0;
        if ((mbType[n] & Mb.INTRA) !== 0) edge = Edge.ALL_4;
        else {
          const theirs = column(coded[n * 3] >> 3);
          let two: number;
          if ((how & How.FIELD) !== 0) {
            // Two lines of mine are beside four of theirs.
            const m = (mine >> (half * 2)) & 3;
            two = theirs | ((m & 1) * 3) | ((m >> 1) * 12);
          } else {
            // Four of mine have two of this field's, beside two of theirs.
            const t = (theirs >> ((how & How.BOTTOM) !== 0 ? 2 : 0)) & 3;
            two = mine | ((t & 1) * 3) | ((t >> 1) * 12);
          }
          edge = pack(two, 15);
        }
        out[half === 0 ? Edge.V : Edge.LEFT_2] = edge;
      }
    } else {
      const other = mbType[left] | 0;
      if ((other & Mb.INTRA) !== 0) edge = Edge.ALL_4;
      else {
        const two = column(bits | (coded[left * 3] >> 3));
        const shapes = parts(type) | parts(other);
        const l = left | 0;
        let one = 0;
        if (
          two !== 15 &&
          ((shapes & (Mb.P16X8 | Mb.P8X8)) !== 0 ||
            (refPic[l * 8 + 1] | 0) !== (refPic[mb8] | 0) ||
            (mv[l * 64 + 6] | 0) !== (mv[mb64] | 0) ||
            sameMotion(mv, refPic, l * 8 + 1, mb8, l * 64 + 6, mb64) === 0)
        )
          one = edgeMotion(mv, refPic, l, 3, mb, 0, 4, shapes, Mb.P16X8, limit);
        edge = pack(two, one);
      }
      out[Edge.V] = edge;
    }
    any |= edge;
  } else out[Edge.V] = 0;

  if (top >= 0) {
    const other = mbType[top] | 0;
    const two = (bits | (coded[top * 3] >> 12)) & 15;
    if ((other & Mb.INTRA) !== 0)
      edge =
        (how & (How.FIELD | How.TOP_MIXED)) !== 0 ? Edge.ALL_3 : Edge.ALL_4;
    else if ((how & How.TOP_MIXED) !== 0) edge = pack(two, 15);
    else {
      const shapes = parts(type) | parts(other);
      const t = top | 0;
      let one = 0;
      if (
        two !== 15 &&
        ((shapes & (Mb.P8X16 | Mb.P8X8)) !== 0 ||
          sameMotion(mv, refPic, t * 8 + 2, mb8, t * 64 + 24, mb64) === 0)
      )
        one = edgeMotion(mv, refPic, t, 12, mb, 0, 1, shapes, Mb.P8X16, limit);
      edge = pack(two, one);
    }
    out[Edge.H] = edge;
    any |= edge;
    if ((how & How.TOP_TWICE) !== 0) {
      const n = (top + width) | 0;
      out[Edge.TOP_2] =
        (mbType[n] & Mb.INTRA) !== 0
          ? Edge.ALL_3
          : pack((bits | (coded[n * 3] >> 12)) & 15, 15);
    }
  } else out[Edge.H] = 0;
  return any !== 0;
}
