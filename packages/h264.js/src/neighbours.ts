// The macroblocks around the current one (6.4.8 to 6.4.12), as `Context`
// keeps them.
import { Avail, type Context } from "./context.js";
import { Mb } from "./mbtypes.js";

/** `n` if it's a macroblock of slice `slice`, else -1. */
function inSlice(slices: Int32Array, n: number, slice: number): number {
  if (n < 0 || (slices[n] | 0) !== slice) return -1;
  return n | 0;
}

/** Which of its neighbours `setAround` found, as bits. */
const enum Found {
  B = 1,
  C = 2,
}

/** Set the neighbour fields for `ctx.mb` (a macroblock whose `mbX`, `mbRow` and `field` are set). Not for MBAFF frames. */
export function findNeighbours(ctx: Context): void {
  const width = ctx.mbWidth | 0;
  const mb = ctx.mb | 0;
  let b = (mb - width) | 0;
  if (ctx.structure !== 3) b = (b - width) | 0;
  const found =
    setAround(
      ctx.mbs.slice,
      ctx.leftMb,
      ctx.leftRow,
      ctx.cornerMb,
      ctx.cornerRow,
      mb,
      b,
      ctx.mbX,
      width,
      ctx.slice,
    ) | 0;
  let c = -1;
  if ((found & Found.C) !== 0) c = (b + 1) | 0;
  if ((found & Found.B) === 0) b = -1;
  ctx.mbB = b;
  ctx.mbC = c;
}

/** `findNeighbours`' arrays, for macroblock `mb` in column `x` with `b` above it; `Found` for the others. */
function setAround(
  slices: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  cornerMb: Int32Array,
  cornerRow: Int32Array,
  mb: number,
  b: number,
  x: number,
  width: number,
  slice: number,
): number {
  const at = mb | 0;
  const up = b | 0;
  const column = x | 0;
  const own = slice | 0;
  let left = -1;
  let corner = -1;
  let found = 0;
  if (column > 0 && (slices[at - 1] | 0) === own) left = (at - 1) | 0;
  if (up >= 0) {
    if ((slices[up] | 0) === own) found = Found.B;
    if (column > 0 && (slices[up - 1] | 0) === own) corner = (up - 1) | 0;
    if (column + 1 < width && (slices[up + 1] | 0) === own) found |= Found.C;
  }
  for (let r = 0; r < 4; r++) {
    leftMb[r] = left;
    leftRow[r] = r;
    cornerMb[r] = left;
    cornerRow[r] = r - 1;
  }
  cornerMb[0] = corner;
  cornerRow[0] = 3;
  return found;
}

/** The left neighbour is one macroblock, whose rows are beside this one's. (The first corner is for others to set.) */
function setLeft(
  leftMb: Int32Array,
  leftRow: Int32Array,
  cornerMb: Int32Array,
  cornerRow: Int32Array,
  left: number,
): void {
  for (let r = 0; r < 4; r++) {
    leftMb[r] = left;
    leftRow[r] = r;
    cornerMb[r] = left;
    cornerRow[r] = r - 1;
  }
}

/**
 * The pairs around the pair of `ctx.mb`: sets `ctx.pairA` and `pairB`.
 * MBAFF frames only; doesn't need `ctx.field`.
 */
export function findPairs(ctx: Context): void {
  const slices = ctx.mbs.slice;
  const top = ctx.mb - (ctx.mbRow & 1) * ctx.mbWidth;
  ctx.pairA = ctx.mbX > 0 ? inSlice(slices, top - 1, ctx.slice) : -1;
  ctx.pairB = inSlice(slices, top - 2 * ctx.mbWidth, ctx.slice);
}

/** As `findNeighbours`, for MBAFF frames (Table 6-4), after `findPairs`. */
export function findNeighboursMbaff(ctx: Context): void {
  const slices = ctx.mbs.slice;
  const types = ctx.pic.mbType;
  const slice = ctx.slice;
  const w = ctx.mbWidth;
  const x = ctx.mbX;
  const bottom = ctx.mbRow & 1;
  const top = ctx.mb - bottom * w;
  const field = ctx.field;
  const a = ctx.pairA;
  const b = ctx.pairB;
  const c = x + 1 === w ? -1 : inSlice(slices, top - 2 * w + 1, slice);
  const d = x > 0 ? inSlice(slices, top - 2 * w - 1, slice) : -1;
  const leftMb = ctx.leftMb;
  const leftRow = ctx.leftRow;
  const cornerMb = ctx.cornerMb;
  const cornerRow = ctx.cornerRow;
  const aField = a >= 0 && (types[a] & Mb.FIELD) !== 0 ? 1 : 0;

  // Above, and above right: the last row of one of the pair's two.
  if (field === 0) {
    ctx.mbB = bottom !== 0 ? top : b < 0 ? -1 : b + w;
    ctx.mbC = bottom !== 0 || c < 0 ? -1 : c + w;
  } else {
    ctx.mbB =
      b < 0 ? -1 : bottom !== 0 || (types[b] & Mb.FIELD) === 0 ? b + w : b;
    ctx.mbC =
      c < 0 ? -1 : bottom !== 0 || (types[c] & Mb.FIELD) === 0 ? c + w : c;
  }

  // To the left.
  if (a < 0) setLeft(leftMb, leftRow, cornerMb, cornerRow, -1);
  else if (aField === field)
    setLeft(leftMb, leftRow, cornerMb, cornerRow, a + bottom * w);
  else if (field === 0) {
    // A frame macroblock beside a field pair: its lines are both fields'
    // by turns. Line 4 * r is an even one, the top field's; line 4 * r - 1
    // an odd one, the bottom field's.
    const base = bottom * 2;
    for (let r = 0; r < 4; r++) {
      leftMb[r] = a;
      leftRow[r] = base + (r >> 1);
      cornerMb[r] = a + w;
      cornerRow[r] = base + ((r - 1) >> 1);
    }
  } else {
    // A field macroblock beside a frame pair: every other line of all 32.
    for (let r = 0; r < 4; r++) {
      leftMb[r] = r < 2 ? a : a + w;
      leftRow[r] = (r & 1) * 2;
      const line = 8 * r - 2 + bottom;
      cornerMb[r] = line < 16 ? a : a + w;
      cornerRow[r] = (line & 15) >> 2;
    }
  }

  // Above left.
  if (field === 0 && bottom !== 0) {
    if (a >= 0) {
      // Line 15 of the pair to the left: the bottom field's line 7.
      cornerMb[0] = aField !== 0 ? a + w : a;
      cornerRow[0] = aField !== 0 ? 1 : 3;
    } else cornerMb[0] = -1;
  } else {
    cornerMb[0] =
      d < 0
        ? -1
        : field !== 0 && bottom === 0 && (types[d] & Mb.FIELD) !== 0
          ? d
          : d + w;
    cornerRow[0] = 3;
  }
}

/** Set `ctx.intraAvail`, once it's known that the macroblock is an intra one. */
export function findIntraAvail(ctx: Context): void {
  const types = ctx.pic.mbType;
  const constrained = ctx.pps.constrainedIntra;
  const mbB = ctx.mbB;
  const mbC = ctx.mbC;
  const mbD = ctx.cornerMb[0];
  let avail = 0;
  if (mbB >= 0 && (!constrained || (types[mbB] & Mb.INTRA) !== 0))
    avail |= Avail.TOP;
  if (mbC >= 0 && (!constrained || (types[mbC] & Mb.INTRA) !== 0))
    avail |= Avail.TOP_RIGHT;
  if (mbD >= 0 && (!constrained || (types[mbD] & Mb.INTRA) !== 0))
    avail |= Avail.TOP_LEFT;
  const upper = ctx.leftMb[0];
  if (upper >= 0) {
    const lower = ctx.leftMb[2];
    if (!constrained) avail |= Avail.LEFT | Avail.LEFT_LOWER;
    else if (ctx.mbaff && ctx.field === 0 && (types[upper] & Mb.FIELD) !== 0) {
      // Beside a field pair: each four lines are of both its macroblocks,
      // the odd ones of the bottom field's.
      if ((types[upper + ctx.mbWidth] & Mb.INTRA) !== 0) {
        avail |= Avail.LEFT_MIDDLE;
        if ((types[upper] & Mb.INTRA) !== 0)
          avail |= Avail.LEFT | Avail.LEFT_LOWER;
      }
    } else {
      if ((types[upper] & Mb.INTRA) !== 0) avail |= Avail.LEFT;
      if ((types[lower] & Mb.INTRA) !== 0) avail |= Avail.LEFT_LOWER;
    }
  }
  ctx.intraAvail = avail;
}
