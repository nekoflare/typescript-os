import type { Context } from "./context.js";
import { Mb } from "./mbtypes.js";

/** blk of b4, and back. */
const BLK = new Uint8Array([
  0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15,
]);

/**
 * Intra4x4PredMode or Intra8x8PredMode of an I_NxN macroblock's blocks
 * (8.3.1.1, 8.3.2.1), of `ctx.remMode` and the neighbours' in
 * `ctx.mbs.intraMode`, into `ctx.mbs.intraMode` (of an 8x8 block into all
 * its four).
 *
 * An unavailable neighbour makes the predicted mode 2, whatever the other
 * is; so does an inter one with constrained_intra_pred_flag; one that's
 * available but not I_NxN counts as 2 (which is what's in `intraMode`).
 * An 8x8 block's neighbours are those of its top left 4x4 block
 * (`leftRow[0]` or `[2]`, `mbB`'s row 3): as every mode is there in four
 * places, that's 8.3.2.1's rule, MBAFF's exception (n = 3) included.
 */
export function deriveIntraModes(ctx: Context): void {
  const types = ctx.pic.mbType;
  const constrained = ctx.pps.constrainedIntra;
  const leftMb = ctx.leftMb;
  const leftRow = ctx.leftRow;
  // Where the modes to the left of each row are, and the four above; -1
  // where they can't be used. (Rows 0 and 1 are beside one macroblock, and
  // rows 2 and 3.)
  let upper = leftMb[0] | 0;
  let lower = leftMb[2] | 0;
  let above = ctx.mbB | 0;
  if (constrained) {
    if (upper >= 0 && (types[upper] & Mb.INTRA) === 0) upper = -1;
    if (lower >= 0 && (types[lower] & Mb.INTRA) === 0) lower = -1;
    if (above >= 0 && (types[above] & Mb.INTRA) === 0) above = -1;
  }
  const left0 = upper < 0 ? -1 : upper * 16 + leftRow[0] * 4 + 3;
  const left2 = lower < 0 ? -1 : lower * 16 + leftRow[2] * 4 + 3;
  const top = above < 0 ? -1 : above * 16 + 12;
  const modes = ctx.mbs.intraMode;
  if ((ctx.type & Mb.T8X8) !== 0)
    modes8x8(modes, ctx.mb * 16, ctx.remMode, left0, left2, top);
  else
    modes4x4(
      modes,
      ctx.mb * 16,
      ctx.remMode,
      left0,
      upper < 0 ? -1 : upper * 16 + leftRow[1] * 4 + 3,
      left2,
      lower < 0 ? -1 : lower * 16 + leftRow[3] * 4 + 3,
      top,
    );
}

/** The mode of a block between those of modes `a` (to the left) and `b` (above), -1 being "can't be used" (8-41). */
function mode(a: number, b: number, rem: number): number {
  let pred = Math.min(a | 0, b | 0) | 0;
  if (pred < 0) pred = 2;
  const r = rem | 0;
  if (r < 0) return pred;
  if (r < pred) return r;
  return (r + 1) | 0;
}

/** Raster order does as well as the coded one: a block needs only those to its left and above. */
function modes4x4(
  modes: Int8Array,
  at: number,
  rem: Int8Array,
  left0: number,
  left1: number,
  left2: number,
  left3: number,
  top: number,
): void {
  for (let b4 = 0; b4 < 16; b4++) {
    const x = b4 & 3;
    let a = -1;
    if (x > 0) a = modes[at + b4 - 1] | 0;
    else {
      let from = left0 | 0;
      if (b4 === 4) from = left1 | 0;
      else if (b4 === 8) from = left2 | 0;
      else if (b4 === 12) from = left3 | 0;
      if (from >= 0) a = modes[from] | 0;
    }
    let b = -1;
    if (b4 >= 4) b = modes[at + b4 - 4] | 0;
    else if (top >= 0) b = modes[top + x] | 0;
    modes[at + b4] = mode(a, b, rem[BLK[b4]] | 0);
  }
}

function modes8x8(
  modes: Int8Array,
  at: number,
  rem: Int8Array,
  left0: number,
  left2: number,
  top: number,
): void {
  for (let b8 = 0; b8 < 4; b8++) {
    const x = (b8 & 1) * 2;
    const to = (at + (b8 >> 1) * 8 + x) | 0;
    let a = -1;
    if (x > 0) a = modes[to - 1] | 0;
    else {
      let from = left0 | 0;
      if (b8 === 2) from = left2 | 0;
      if (from >= 0) a = modes[from] | 0;
    }
    let b = -1;
    if (b8 >= 2) b = modes[to - 4] | 0;
    else if (top >= 0) b = modes[top + x] | 0;
    const m = mode(a, b, rem[b8] | 0);
    modes[to] = m;
    modes[to + 1] = m;
    modes[to + 4] = m;
    modes[to + 5] = m;
  }
}
