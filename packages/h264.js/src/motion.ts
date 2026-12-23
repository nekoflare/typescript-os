// Motion vectors and reference indices: prediction (8.4.1.3), P_Skip,
// spatial and temporal direct prediction (8.4.1.2).
//
// A motion vector is handed about in one number here: the vertical
// component in the upper 16 bits, the horizontal one in the lower.
//
// Neighbours are of the same slice, a P or B one, so their `ref` is valid
// whatever they are: -1 for intra ones.
import { type Context } from "./context.js";
import { Mb, Pred, Sub } from "./mbtypes.js";
import { SliceType, Structure } from "./params.js";
import { Coding, type Picture } from "./picture.js";

/** How the macroblock stands to its co-located one: vertMvScale. */
const enum Col {
  ONE_TO_ONE = 0,
  /** This one is a field's, that one a frame's. */
  FRAME_TO_FIELD = 1,
  FIELD_TO_FRAME = 2,
}

/** What `predictMv` tries before the median. */
const enum Prefer {
  NONE = 0,
  A = 1,
  B = 2,
  C = 3,
}

/** b4 to blk: which of two blocks of a macroblock is decoded first. */
const ORDER = new Uint8Array([
  0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15,
]);

/** PicOrderCnt( ) of `pic`'s field or frame `structure` (8-1). */
function pocOf(pic: Picture, structure: number): number {
  if (structure === Structure.TOP) return pic.pocTop | 0;
  if (structure === Structure.BOTTOM) return pic.pocBottom | 0;
  return pic.pocTop < pic.pocBottom ? pic.pocTop | 0 : pic.pocBottom | 0;
}

function clip3(low: number, high: number, v: number): number {
  return v < low ? low : v > high ? high : v;
}

/** DistScaleFactor (8-197, 8-198, 8-201, 8-202), of the picture order counts of the current picture and the two references, which differ. */
function distScaleFactor(cur: number, poc0: number, poc1: number): number {
  const tb = clip3(-128, 127, cur - poc0) | 0;
  const td = clip3(-128, 127, poc1 - poc0) | 0;
  const tx = ((16384 + (Math.abs((td / 2) | 0) | 0)) / td) | 0;
  return clip3(-1024, 1023, (Math.imul(tb, tx) + 32) >> 6) | 0;
}

/**
 * What a P or B slice needs once, before its first macroblock: `ctx.refs`
 * is made. Implicit weights (8.4.2.3), for frame macroblocks and for both
 * fields' in MBAFF frames; for direct prediction what's asked of the
 * co-located picture, and temporal scale factors.
 */
export function startSliceMotion(ctx: Context): void {
  const m = ctx.motion;
  const sh = ctx.sh;
  const b = ctx.sliceType === SliceType.B;
  m.whole = 0;
  m.weighting = sh.explicitWeights ? 1 : b && ctx.pps.weightedB === 2 ? 2 : 0;
  // (Pictures with fields have the flag set, or they'd be no valid stream.)
  m.inference = ctx.sps.direct8x8Inference || !ctx.sps.frameMbsOnly ? 1 : 0;
  if (m.weighting === 1) findPlain(ctx);
  if (!b) return;
  const col = ctx.refs[32];
  if (col !== null) {
    m.colShort = (col.longRef & ctx.refStructure[32]) === 0 ? 1 : 0;
    if (ctx.structure === Structure.FRAME) {
      const cur = pocOf(ctx.pic, Structure.FRAME);
      m.colBottom =
        Math.abs(col.pocTop - cur) < Math.abs(col.pocBottom - cur) ? 0 : 1;
    }
  }
  if (sh.directSpatial && m.weighting !== 2) return;
  startVariant(ctx, 0);
  if (ctx.mbaff) {
    startVariant(ctx, 1);
    startVariant(ctx, 2);
  }
}

/** `MotionState.plain`. */
function findPlain(ctx: Context): void {
  const sh = ctx.sh;
  const weights = sh.weights;
  const planes = ctx.chroma !== 0 ? 3 : 1;
  for (let i = 0; i < 64; i++) {
    let plain = 1;
    for (let plane = 0; plane < planes; plane++) {
      const denom = plane === 0 ? sh.lumaLog2Denom : sh.chromaLog2Denom;
      const at = i * 6 + plane * 2;
      if (weights[at] !== 1 << denom || weights[at + 1] !== 0) plain = 0;
    }
    ctx.motion.plain[i] = plain;
  }
}

/** Scale factors and implicit weights of a variant (motionstate.ts). */
function startVariant(ctx: Context, variant: number): void {
  const m = ctx.motion;
  const twice = variant === 0 ? 0 : 1;
  const count0 = Math.min(32, ctx.sh.refCount0 << twice) | 0;
  const count1 = Math.min(32, ctx.sh.refCount1 << twice) | 0;
  const cur = pocOf(ctx.pic, variant === 0 ? ctx.structure : variant);
  for (let i = 0; i < count0; i++) {
    const pic0 = ctx.refs[i >> twice];
    if (pic0 === null) continue;
    const s0 = variantStructure(ctx.refStructure[i >> twice], variant, i);
    const poc0 = pocOf(pic0, s0);
    const long0 = (pic0.longRef & s0) !== 0;
    for (let j = 0; j < count1; j++) {
      const pic1 = ctx.refs[32 + (j >> twice)];
      if (pic1 === null) continue;
      const s1 = variantStructure(
        ctx.refStructure[32 + (j >> twice)],
        variant,
        j,
      );
      const poc1 = pocOf(pic1, s1);
      let scale = 256;
      let w1 = 32;
      if (!long0 && poc0 !== poc1) {
        scale = distScaleFactor(cur, poc0, poc1);
        w1 = scale >> 2;
        if (w1 < -64 || w1 > 128 || (pic1.longRef & s1) !== 0) w1 = 32;
      }
      if (j === 0) m.scale[variant * 32 + i] = scale;
      m.implicit[variant * 1024 + i * 32 + j] = w1;
    }
  }
}

/** The structure of the reference with index `i`, whose entry in the list has `structure`: of a field macroblock in an MBAFF frame its own parity if `i` is even, else the other. */
function variantStructure(
  structure: number,
  variant: number,
  i: number,
): number {
  if (variant === 0) return structure;
  return (i & 1) === 0 ? variant : 3 - variant;
}

/**
 * The motion of an inter macroblock, skipped ones too: of `ctx.type`,
 * `subPred`, `subShape`, `mvd` and `pic.ref` (as the parser left them; -1
 * for direct blocks, and all of a skipped macroblock) to `pic.mv`,
 * `pic.ref` and `pic.refPic` of all 16 (4) blocks of both lists. Direct
 * 8x8 blocks get their `ctx.subShape`: S8X8 if their four motion vectors
 * are the same, else S4X4.
 * 0, or a `Damage` code.
 */
export function deriveMotion(ctx: Context): number {
  const type = ctx.type;
  const pic = ctx.pic;
  ctx.motion.whole = 0;
  if ((type & Mb.B) !== 0) {
    if ((type & Mb.P8X8) !== 0) directBlocks(ctx);
    if ((type & Mb.DIRECT) === 0) {
      codedMotion(ctx, 0);
      codedMotion(ctx, 1);
    }
  } else if ((type & Mb.SKIP) !== 0) skipMotion(ctx);
  else codedMotion(ctx, 0);
  // (In a P macroblock list 1's are all -1.)
  setRefPic(pic.ref, pic.refPic, ctx.mb * 8, ctx.refId, ownParity(ctx));
  return 0;
}

// (Functions here either have `ctx`, or index their arrays: one that did
// both, or handed on an array without indexing it, jsosc would compile
// badly. context.ts, "for speed".)

/** The field a field macroblock of an MBAFF frame is of (a `Structure`); 0 for all others. */
function ownParity(ctx: Context): number {
  return ctx.mbaff && ctx.field !== 0 ? 1 + ctx.bottom : 0;
}

/** `Picture.refPic` of a macroblock, from its `ref`: both lists. */
function setRefPic(
  ref: Int8Array,
  refPic: Int32Array,
  at: number,
  refId: Int32Array,
  own: number,
): void {
  const start = at | 0;
  const parity = own | 0;
  for (let i = 0; i < 8; i++) {
    const r = ref[start + i] | 0;
    let id = -1;
    if (r >= 0) {
      const list = (i & 4) << 3;
      if (parity === 0) id = refId[list + r] | 0;
      else {
        id = (refId[list + (r >> 1)] & ~3) | parity;
        // The other field: 1 and 2 are both bits of 3.
        if ((r & 1) !== 0) id ^= 3;
      }
    }
    refPic[start + i] = id;
  }
}

/** Set the vectors of `w` by `h` 4x4 blocks from `at` in `mv` on. */
function fillMv(
  mv: Int16Array,
  at: number,
  w: number,
  h: number,
  v: number,
): void {
  const x = (v << 16) >> 16;
  const y = v >> 16;
  const cols = w | 0;
  const rows = h | 0;
  let row = at | 0;
  for (let j = 0; j < rows; j++) {
    let i = row;
    for (let k = 0; k < cols; k++) {
      mv[i] = x;
      mv[i + 1] = y;
      i = (i + 2) | 0;
    }
    row = (row + 8) | 0;
  }
}

/** `fillMv` with the vector predicted, `v`, and the difference at `from` in `mvd` (each component wraps at 16 bits). */
function fillPart(
  mv: Int16Array,
  at: number,
  mvd: Int16Array,
  from: number,
  w: number,
  h: number,
  v: number,
): void {
  const x = ((((v << 16) >> 16) + (mvd[from] | 0)) << 16) >> 16;
  const y = (((v >> 16) + (mvd[from + 1] | 0)) << 16) >> 16;
  const cols = w | 0;
  const rows = h | 0;
  let row = at | 0;
  for (let j = 0; j < rows; j++) {
    let i = row;
    for (let k = 0; k < cols; k++) {
      mv[i] = x;
      mv[i + 1] = y;
      i = (i + 2) | 0;
    }
    row = (row + 8) | 0;
  }
}

/** Predict the vector of a partition of `w` by `h` 4x4 blocks at column x, row y, with reference index `r`, and set it. */
function codePart(
  ctx: Context,
  list: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  prefer: number,
): void {
  const mv = ctx.pic.mv;
  const at = list * 32 + y * 8 + x * 2;
  const p = predict(ctx, list, x, y, w, r, prefer);
  fillPart(mv, ctx.mb * 64 + at, ctx.mvd, at, w, h, p);
}

/** The four reference indices from `at` on, a byte each, plus 1: 0 is none. */
function fourRefs(ref: Int8Array, at: number): number {
  const i = at | 0;
  return (
    (ref[i] + 1) |
    ((ref[i + 1] + 1) << 8) |
    ((ref[i + 2] + 1) << 16) |
    ((ref[i + 3] + 1) << 24)
  );
}

/** Of `pred` and `shapes`, which are of 8x8 blocks, a byte each: the shape, or 4 for a direct one. */
function fourShapes(pred: Int8Array, shapes: Int8Array): number {
  return (
    (pred[0] & 4) |
    shapes[0] |
    (((pred[1] & 4) | shapes[1]) << 8) |
    (((pred[2] & 4) | shapes[2]) << 16) |
    (((pred[3] & 4) | shapes[3]) << 24)
  );
}

/** The vectors of all partitions that have some in the stream, of one list. */
function codedMotion(ctx: Context, list: number): void {
  const type = ctx.type;
  const refs = fourRefs(ctx.pic.ref, ctx.mb * 8 + list * 4) | 0;
  if (refs === 0) return;
  const first = ((refs & 255) - 1) | 0;
  if ((type & Mb.P16X16) !== 0) {
    codePart(ctx, list, 0, 0, 4, 4, first, Prefer.NONE);
    return;
  }
  if ((type & Mb.P16X8) !== 0) {
    if (first >= 0) codePart(ctx, list, 0, 0, 4, 2, first, Prefer.B);
    const r = (((refs >> 16) & 255) - 1) | 0;
    if (r >= 0) codePart(ctx, list, 0, 2, 4, 2, r, Prefer.A);
    return;
  }
  if ((type & Mb.P8X16) !== 0) {
    if (first >= 0) codePart(ctx, list, 0, 0, 2, 4, first, Prefer.A);
    const r = (((refs >> 8) & 255) - 1) | 0;
    if (r >= 0) codePart(ctx, list, 2, 0, 2, 4, r, Prefer.C);
    return;
  }
  const shapes = fourShapes(ctx.subPred, ctx.subShape) | 0;
  for (let b8 = 0; b8 < 4; b8++) {
    const r = (((refs >> (b8 * 8)) & 255) - 1) | 0;
    const shape = (shapes >> (b8 * 8)) & 7;
    if (r < 0 || shape >= 4) continue;
    const w = shape === Sub.S4X8 || shape === Sub.S4X4 ? 1 : 2;
    const h = shape === Sub.S8X4 || shape === Sub.S4X4 ? 1 : 2;
    const x0 = (b8 & 1) * 2;
    const y0 = b8 & 2;
    for (let y = y0; y < y0 + 2; y += h)
      for (let x = x0; x < x0 + 2; x += w)
        codePart(ctx, list, x, y, w, h, r, Prefer.NONE);
  }
}

/** `predictMv` for the macroblock `ctx` has. */
function predict(
  ctx: Context,
  list: number,
  x: number,
  y: number,
  w: number,
  r: number,
  prefer: number,
): number {
  const pic = ctx.pic;
  return predictMv(
    pic.mv,
    pic.ref,
    pic.mbType,
    ctx.leftMb,
    ctx.leftRow,
    ctx.cornerMb,
    ctx.cornerRow,
    ctx.mb,
    ctx.mbB,
    ctx.mbC,
    ctx.mbaff ? ctx.fieldBit : -1,
    list,
    x,
    y,
    w,
    r,
    prefer,
  );
}

/** The reference index of a neighbour whose macroblock is of `type`, as one of this macroblock's would say it (8-218, 8-220). `field`: this one's `Mb.FIELD` bit, or -1 if it isn't an MBAFF frame. */
function convertRef(type: number, field: number, r: number): number {
  if (field < 0 || r < 0 || (type & Mb.FIELD) === field) return r;
  if (field !== 0) return r << 1;
  return r >> 1;
}

/** The vertical component of its motion vector likewise (8-217, 8-219): `/` is towards 0. */
function convertY(type: number, field: number, y: number): number {
  if (field < 0 || (type & Mb.FIELD) === field) return y;
  if (field !== 0) return (y + (y >>> 31)) >> 1;
  return y << 1;
}

function median(a: number, b: number, c: number): number {
  let low = a | 0;
  let high = b | 0;
  if (low > high) {
    low = b | 0;
    high = a | 0;
  }
  let m = c | 0;
  if (m < low) m = low;
  if (m > high) m = high;
  return m;
}

/**
 * The motion vector predictor (8.4.1.3) of the partition whose first 4x4
 * block is at `x`, `y` and which is `w` blocks wide, for the reference
 * index `r`. The macroblock's own type isn't in `types` yet, but its
 * blocks need no conversion.
 */
function predictMv(
  mv: Int16Array,
  ref: Int8Array,
  types: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  cornerMb: Int32Array,
  cornerRow: Int32Array,
  mb: number,
  mbB: number,
  mbC: number,
  field: number,
  list: number,
  x: number,
  y: number,
  w: number,
  r: number,
  prefer: number,
): number {
  const column = x | 0;
  const row = y | 0;
  const wide = w | 0;
  const of = list | 0;
  const own = mb | 0;
  const wanted = r | 0;
  const fieldBit = field | 0;
  // The macroblock and the block of each neighbour. -2: not available, and
  // -1: it doesn't use the of, or is an intra one.
  let nA = own | 0;
  let bA = (row * 4 + column - 1) | 0;
  if (column === 0) {
    nA = leftMb[row] | 0;
    bA = (leftRow[row] * 4 + 3) | 0;
  }
  let nB = own | 0;
  let bB = (row * 4 + column - 4) | 0;
  if (row === 0) {
    nB = mbB | 0;
    bB = 12 + column;
  }
  let nC = -1;
  let bC = 0;
  if (row === 0) {
    if (column + wide < 4) {
      nC = mbB | 0;
      bC = 12 + column + wide;
    } else {
      nC = mbC | 0;
      bC = 12;
    }
  } else if (column + wide < 4) {
    bC = (row * 4 + column + wide - 4) | 0;
    if (ORDER[bC] < ORDER[row * 4 + column]) nC = own | 0;
  }
  if (nC < 0) {
    // Above left instead (8-214).
    if (column === 0) {
      nC = cornerMb[row] | 0;
      bC = (cornerRow[row] * 4 + 3) | 0;
    } else if (row === 0) {
      nC = mbB | 0;
      bC = 11 + column;
    } else {
      nC = own | 0;
      bC = (row * 4 + column - 5) | 0;
    }
  }
  const listRef = of * 4;
  const listMv = of * 32;
  let rA = -2;
  let rB = -2;
  let rC = -2;
  if (nA >= 0) {
    rA = ref[nA * 8 + listRef + ((bA >> 3) << 1) + ((bA >> 1) & 1)] | 0;
    if (nA !== own) rA = convertRef(types[nA], fieldBit, rA) | 0;
  }
  if (nB >= 0) {
    rB = ref[nB * 8 + listRef + ((bB >> 3) << 1) + ((bB >> 1) & 1)] | 0;
    if (nB !== own) rB = convertRef(types[nB], fieldBit, rB) | 0;
  }
  if (nC >= 0) {
    rC = ref[nC * 8 + listRef + ((bC >> 3) << 1) + ((bC >> 1) & 1)] | 0;
    if (nC !== own) rC = convertRef(types[nC], fieldBit, rC) | 0;
  }
  // Which one it is: the preferred one, the only one with the same
  // reference, or the only one there is.
  let one: number = Prefer.NONE;
  if (prefer === Prefer.A && rA === wanted) one = Prefer.A;
  else if (prefer === Prefer.B && rB === wanted) one = Prefer.B;
  else if (prefer === Prefer.C && rC === wanted) one = Prefer.C;
  else if (rB === -2 && rC === -2) {
    if (rA < 0) return 0;
    one = Prefer.A;
  } else if (rA === wanted) {
    if (rB !== wanted && rC !== wanted) one = Prefer.A;
  } else if (rB === wanted) {
    if (rC !== wanted) one = Prefer.B;
  } else if (rC === wanted) one = Prefer.C;

  let xA = 0;
  let yA = 0;
  if (rA >= 0 && (one === Prefer.NONE || one === Prefer.A)) {
    const at = (nA * 64 + listMv + bA * 2) | 0;
    xA = mv[at] | 0;
    yA = mv[at + 1] | 0;
    if (nA !== own) yA = convertY(types[nA], fieldBit, yA) | 0;
    if (one !== Prefer.NONE) return (yA << 16) | (xA & 0xffff);
  }
  let xB = 0;
  let yB = 0;
  if (rB >= 0 && (one === Prefer.NONE || one === Prefer.B)) {
    const at = (nB * 64 + listMv + bB * 2) | 0;
    xB = mv[at] | 0;
    yB = mv[at + 1] | 0;
    if (nB !== own) yB = convertY(types[nB], fieldBit, yB) | 0;
    if (one !== Prefer.NONE) return (yB << 16) | (xB & 0xffff);
  }
  let xC = 0;
  let yC = 0;
  if (rC >= 0) {
    const at = (nC * 64 + listMv + bC * 2) | 0;
    xC = mv[at] | 0;
    yC = mv[at + 1] | 0;
    if (nC !== own) yC = convertY(types[nC], fieldBit, yC) | 0;
    if (one !== Prefer.NONE) return (yC << 16) | (xC & 0xffff);
  }
  return (median(yA, yB, yC) << 16) | (median(xA, xB, xC) & 0xffff);
}

/** Whether a neighbour of a P_Skip macroblock makes its vector 0, or both the left and the upper one aren't there: one of them has reference index 0 and doesn't move. */
function isStill(
  mv: Int16Array,
  ref: Int8Array,
  types: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  above: number,
  field: number,
): number {
  const up = above | 0;
  const own = field | 0;
  const left = leftMb[0] | 0;
  if (left < 0 || up < 0) return 1;
  for (let i = 0; i < 2; i++) {
    let n = left | 0;
    let row = leftRow[0] | 0;
    let x = 3;
    if (i !== 0) {
      n = up | 0;
      row = 3;
      x = 0;
    }
    const at = (n * 64 + row * 8 + x * 2) | 0;
    if (mv[at] !== 0) continue;
    const type = types[n] | 0;
    const r = ref[n * 8 + (row & 2) + (x >> 1)] | 0;
    if (convertRef(type, own, r) !== 0) continue;
    if (convertY(type, own, mv[at + 1] | 0) === 0) return 1;
  }
  return 0;
}

/** All of a macroblock is predicted from list 0's reference 0, by the vector `v`. */
function setSkipped(
  mv: Int16Array,
  ref: Int8Array,
  mb: number,
  v: number,
): void {
  const refAt = (mb * 8) | 0;
  for (let i = 0; i < 4; i++) ref[refAt + i] = 0;
  const x = (v << 16) >> 16;
  const y = v >> 16;
  let at = (mb * 64) | 0;
  for (let i = 0; i < 16; i++) {
    mv[at] = x;
    mv[at + 1] = y;
    at = (at + 2) | 0;
  }
}

/** P_Skip (8.4.1.1). */
function skipMotion(ctx: Context): void {
  const pic = ctx.pic;
  const mv = pic.mv;
  const ref = pic.ref;
  const still = isStill(
    mv,
    ref,
    pic.mbType,
    ctx.leftMb,
    ctx.leftRow,
    ctx.mbB,
    ctx.mbaff ? ctx.fieldBit : -1,
  );
  let v = 0;
  if (still === 0) v = predict(ctx, 0, 0, 0, 4, 0, Prefer.NONE) | 0;
  setSkipped(mv, ref, ctx.mb, v);
}

/** MinPositive (8-187): the lower of those that aren't negative. */
function minPositive(a: number, b: number): number {
  if (a >= 0 && (b < 0 || a < b)) return a;
  return b;
}

/**
 * Spatial direct prediction's reference indices (8-184, 8-185): the lowest
 * of the neighbours' of the whole macroblock; negative if none has one.
 * List 1's is in the upper 16 bits. `b`, `c`: `Context.mbB` and `mbC`.
 */
function spatialRefs(
  ref: Int8Array,
  types: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  cornerMb: Int32Array,
  cornerRow: Int32Array,
  b: number,
  c: number,
  field: number,
): number {
  let r0 = -1;
  let r1 = -1;
  for (let i = 0; i < 3; i++) {
    let n = leftMb[0] | 0;
    let b8 = (leftRow[0] & 2) + 1;
    if (i === 1) {
      n = b | 0;
      b8 = 2;
    } else if (i === 2) {
      n = c | 0;
      b8 = 2;
      if (n < 0) {
        n = cornerMb[0] | 0;
        b8 = (cornerRow[0] & 2) + 1;
      }
    }
    if (n < 0) continue;
    const at = (n * 8 + b8) | 0;
    const type = types[n] | 0;
    r0 = minPositive(r0, convertRef(type, field, ref[at] | 0)) | 0;
    r1 = minPositive(r1, convertRef(type, field, ref[at + 4] | 0)) | 0;
  }
  return (r1 << 16) | (r0 & 0xffff);
}

/** Spatial direct prediction where all blocks have the same motion: those that `blocks` has. */
function sameDirect(
  mv: Int16Array,
  ref: Int8Array,
  shapes: Int8Array,
  mb: number,
  blocks: number,
  ref0: number,
  ref1: number,
  mv0: number,
  mv1: number,
): void {
  const refAt = (mb * 8) | 0;
  const all = blocks | 0;
  for (let b8 = 0; b8 < 4; b8++) {
    if (((all >> b8) & 1) === 0) continue;
    shapes[b8] = Sub.S8X8;
    ref[refAt + b8] = ref0;
    ref[refAt + 4 + b8] = ref1;
  }
  const x0 = (mv0 << 16) >> 16;
  const y0 = mv0 >> 16;
  const x1 = (mv1 << 16) >> 16;
  const y1 = mv1 >> 16;
  // (Of a list that isn't used, they're nobody's.)
  let at = (mb * 64) | 0;
  for (let b4 = 0; b4 < 16; b4++) {
    if (((all >> (((b4 >> 2) & 2) | ((b4 >> 1) & 1))) & 1) !== 0) {
      mv[at] = x0;
      mv[at + 1] = y0;
      mv[at + 32] = x1;
      mv[at + 33] = y1;
    }
    at = (at + 2) | 0;
  }
}

/** The 8x8 blocks of `ctx` that are direct (8.4.1.2). */
function directBlocks(ctx: Context): void {
  const pic = ctx.pic;
  const mv = pic.mv;
  const ref = pic.ref;
  let blocks = 15;
  if ((ctx.type & Mb.DIRECT) === 0) {
    const pred = ctx.subPred;
    blocks = 0;
    for (let b8 = 0; b8 < 4; b8++)
      if (pred[b8] === Pred.DIRECT) blocks |= 1 << b8;
    if (blocks === 0) return;
  }
  const spatial = ctx.sh.directSpatial;
  let ref0 = 0;
  let ref1 = 0;
  let mv0 = 0;
  let mv1 = 0;
  if (spatial) {
    const refs = spatialRefs(
      ref,
      pic.mbType,
      ctx.leftMb,
      ctx.leftRow,
      ctx.cornerMb,
      ctx.cornerRow,
      ctx.mbB,
      ctx.mbC,
      ctx.mbaff ? ctx.fieldBit : -1,
    );
    ref0 = (refs << 16) >> 16;
    ref1 = refs >> 16;
    if (ref0 < 0 && ref1 < 0) {
      ref0 = 0;
      ref1 = 0;
    } else {
      if (ref0 >= 0) mv0 = predict(ctx, 0, 0, 0, 4, ref0, Prefer.NONE) | 0;
      if (ref1 >= 0) mv1 = predict(ctx, 1, 0, 0, 4, ref1, Prefer.NONE) | 0;
    }
  }

  // The co-located macroblock (8.4.1.2.1): Tables 8-6 and 8-8, whose rows
  // come down to a few as field macroblocks are stored alike in all
  // pictures (picture.ts).
  const col = ctx.refs[32];
  const needed =
    !spatial ||
    (ctx.motion.colShort !== 0 &&
      ((ref0 === 0 && mv0 !== 0) || (ref1 === 0 && mv1 !== 0)));
  if (!needed || col === null) {
    if (blocks === 15) ctx.motion.whole = 1;
    sameDirect(mv, ref, ctx.subShape, ctx.mb, blocks, ref0, ref1, mv0, mv1);
    return;
  }
  const width = ctx.mbWidth | 0;
  const mb = ctx.mb | 0;
  const row = ctx.mbRow | 0;
  const pair = (mb - (row & 1) * width) | 0;
  const types = col.mbType;
  let how: number = Col.ONE_TO_ONE;
  /** The co-located macroblock of the upper and of the lower blocks. */
  let upper = mb;
  let lower = mb;
  if (ctx.field !== 0) {
    if (col.coding === Coding.FIELDS) {
      if (ctx.structure !== Structure.FRAME) {
        upper =
          ctx.refStructure[32] === Structure.BOTTOM ? (pair + width) | 0 : pair;
        lower = upper;
      }
    } else if ((types[pair] & Mb.FIELD) === 0) {
      how = Col.FRAME_TO_FIELD;
      upper = pair;
      lower = (pair + width) | 0;
    }
  } else if (
    col.coding === Coding.FIELDS ||
    (col.coding === Coding.MBAFF && (types[mb] & Mb.FIELD) !== 0)
  ) {
    how = Col.FIELD_TO_FRAME;
    upper = (pair + ctx.motion.colBottom * width) | 0;
    lower = upper;
  }
  // (0, which is a macroblock that was never decoded, counts as intra.)
  const upperInter = (types[upper] & Mb.INTER) !== 0 ? 1 : 0;
  const lowerInter = (types[lower] & Mb.INTER) !== 0 ? 1 : 0;
  if (spatial)
    spatialBlocks(
      mv,
      ref,
      ctx.subShape,
      ctx.motion.inference,
      mb,
      row,
      blocks,
      ref0,
      ref1,
      mv0,
      mv1,
      col.mv,
      col.ref,
      how,
      upperInter !== 0 ? upper : -1,
      lowerInter !== 0 ? lower : -1,
    );
  else {
    const own = ownParity(ctx);
    temporalBlocks(
      mv,
      ref,
      ctx.subShape,
      ctx.motion.inference,
      mb,
      row,
      blocks,
      ctx.refId,
      ctx.sh.refCount0,
      ctx.structure,
      own,
      ctx.motion.scale,
      own * 32,
      col.mv,
      col.ref,
      col.refPic,
      how,
      upperInter !== 0 ? upper : -1,
      lowerInter !== 0 ? lower : -1,
    );
  }
  if (blocks === 15) ctx.motion.whole = same(mv, ref, ctx.subShape, mb);
}

/** Whether all of a macroblock of 8x8 blocks has the same motion. */
function same(
  mv: Int16Array,
  ref: Int8Array,
  shapes: Int8Array,
  mb: number,
): number {
  if ((shapes[0] | shapes[1] | shapes[2] | shapes[3]) !== 0) return 0;
  for (let list = 0; list < 2; list++) {
    const refAt = (mb * 8 + list * 4) | 0;
    const r = ref[refAt] | 0;
    if (
      ((ref[refAt + 1] ^ r) | (ref[refAt + 2] ^ r) | (ref[refAt + 3] ^ r)) !==
      0
    )
      return 0;
    if (r < 0) continue;
    const at = (mb * 64 + list * 32) | 0;
    const x = mv[at] | 0;
    const y = mv[at + 1] | 0;
    const others =
      (mv[at + 4] ^ x) |
      (mv[at + 5] ^ y) |
      (mv[at + 16] ^ x) |
      (mv[at + 17] ^ y) |
      (mv[at + 20] ^ x) |
      (mv[at + 21] ^ y);
    if (others !== 0) return 0;
  }
  return 1;
}

/** The co-located block's row, of the 4x4 row `y` of this macroblock (yM of Table 8-8; `y` is 0 or 3 but in ONE_TO_ONE). */
function colRow(how: number, y: number, row: number): number {
  if (how === Col.FRAME_TO_FIELD) return y & 2;
  if (how === Col.FIELD_TO_FRAME) return (row & 1) * 2 + (y >> 1);
  return y;
}

/**
 * Spatial direct prediction (8.4.1.2.2) of the 8x8 blocks whose bits
 * `blocks` has, all from the same references and vectors, but that a
 * vector to reference 0 is 0 where the co-located block doesn't move.
 * `upper` and `lower` are the co-located macroblocks, -1 for intra ones.
 */
function spatialBlocks(
  mv: Int16Array,
  ref: Int8Array,
  shapes: Int8Array,
  inference: number,
  mb: number,
  row: number,
  blocks: number,
  ref0: number,
  ref1: number,
  mv0: number,
  mv1: number,
  colMv: Int16Array,
  colRef: Int8Array,
  how: number,
  upper: number,
  lower: number,
): void {
  for (let b8 = 0; b8 < 4; b8++) {
    if (((blocks >> b8) & 1) === 0) continue;
    const n = b8 < 2 ? upper : lower;
    /** colZeroFlag of each of its 4x4 blocks. */
    let zero = 0;
    if (n >= 0) {
      const x0 = (b8 & 1) * (inference !== 0 ? 3 : 2);
      const y0 = (b8 >> 1) * (inference !== 0 ? 3 : 2);
      const count = inference !== 0 ? 1 : 4;
      for (let i = 0; i < count; i++) {
        const x = x0 + (i & 1);
        const y = colRow(how, y0 + (i >> 1), row) | 0;
        const c8 = (n * 8 + (y & 2) + (x >> 1)) | 0;
        let at = (n * 64 + y * 8 + x * 2) | 0;
        let r = colRef[c8] | 0;
        if (r < 0) {
          r = colRef[c8 + 4] | 0;
          at += 32;
        }
        if (r !== 0) continue;
        const cx = colMv[at] | 0;
        const cy = colMv[at + 1] | 0;
        if (cx >= -1 && cx <= 1 && cy >= -1 && cy <= 1) zero |= 1 << i;
      }
      if (inference !== 0 && zero !== 0) zero = 15;
    }
    const refAt = (mb * 8 + b8) | 0;
    const to = (mb * 64 + (b8 & 1) * 4 + (b8 & 2) * 8) | 0;
    ref[refAt] = ref0;
    ref[refAt + 4] = ref1;
    shapes[b8] = zero === 0 || zero === 15 ? Sub.S8X8 : Sub.S4X4;
    for (let i = 0; i < 4; i++) {
      const at = (to + (i & 1) * 2 + (i >> 1) * 8) | 0;
      const still = ((zero >> i) & 1) !== 0;
      if (ref0 >= 0) {
        const v = still && ref0 === 0 ? 0 : mv0;
        mv[at] = v;
        mv[at + 1] = v >> 16;
      }
      if (ref1 >= 0) {
        const v = still && ref1 === 0 ? 0 : mv1;
        mv[at + 32] = v;
        mv[at + 33] = v >> 16;
      }
    }
  }
}

/** Temporal direct prediction (8.4.1.2.3); `own` and `scaleAt` are for MBAFF's variants, the rest is as `spatialBlocks` has it. */
function temporalBlocks(
  mv: Int16Array,
  ref: Int8Array,
  shapes: Int8Array,
  inference: number,
  mb: number,
  row: number,
  blocks: number,
  refId: Int32Array,
  refCount: number,
  structure: number,
  own: number,
  scales: Int32Array,
  scaleAt: number,
  colMv: Int16Array,
  colRef: Int8Array,
  colRefPic: Int32Array,
  how: number,
  upper: number,
  lower: number,
): void {
  const count = refCount | 0;
  for (let b8 = 0; b8 < 4; b8++) {
    if (((blocks >> b8) & 1) === 0) continue;
    const n = b8 < 2 ? upper : lower;
    const x0 = (b8 & 1) * (inference !== 0 ? 3 : 2);
    const y0 = (b8 >> 1) * (inference !== 0 ? 3 : 2);
    const refAt = (mb * 8 + b8) | 0;
    const to = (mb * 64 + (b8 & 1) * 4 + (b8 & 2) * 8) | 0;
    ref[refAt + 4] = 0;
    // (An 8x8 block has one reference, so its first 4x4 block's is all's.)
    const y = colRow(how, y0, row) | 0;
    let from = (n * 64 + y * 8 + x0 * 2) | 0;
    let r0 = -1;
    if (n >= 0) {
      const c8 = (n * 8 + (y & 2) + (x0 >> 1)) | 0;
      if (colRef[c8] >= 0) r0 = colRefPic[c8] | 0;
      else if (colRef[c8 + 4] >= 0) {
        r0 = colRefPic[c8 + 4] | 0;
        from += 32;
      }
    }
    if (r0 < 0) {
      // An intra macroblock's: reference 0, no motion.
      ref[refAt] = 0;
      shapes[b8] = Sub.S8X8;
      fillMv(mv, to, 2, 2, 0);
      fillMv(mv, to + 32, 2, 2, 0);
      continue;
    }
    // MapColToList0: list 0's index of that reference (`refPic`'s kind of
    // ID). 0 if it isn't there, which can't be in a stream that's whole.
    let wanted = r0 | 3;
    if (structure !== Structure.FRAME) {
      wanted = r0 | 0;
      if (how === Col.FRAME_TO_FIELD) wanted = (r0 & ~3) | structure;
    }
    let i0 = 0;
    while (i0 < count && (refId[i0] | 0) !== wanted) i0 = (i0 + 1) | 0;
    if (i0 >= count) i0 = 0;
    else if (own !== 0) {
      i0 = i0 << 1;
      if (how === Col.ONE_TO_ONE && (r0 & 3) !== own) i0 = i0 | 1;
    }
    const scale = scales[scaleAt + i0] | 0;
    ref[refAt] = i0;
    shapes[b8] = Sub.S8X8;
    for (let i = 0; i < 4; i++) {
      const at = (to + (i & 1) * 2 + (i >> 1) * 8) | 0;
      const c =
        inference !== 0 ? from : (from + (i & 1) * 2 + (i >> 1) * 8) | 0;
      const cx = colMv[c] | 0;
      let cy = colMv[c + 1] | 0;
      if (how === Col.FRAME_TO_FIELD) cy = (cy + (cy >>> 31)) >> 1;
      else if (how === Col.FIELD_TO_FRAME) cy = cy << 1;
      const x = (Math.imul(scale, cx) + 128) >> 8;
      const y = (Math.imul(scale, cy) + 128) >> 8;
      mv[at] = x;
      mv[at + 1] = y;
      mv[at + 32] = x - cx;
      mv[at + 33] = y - cy;
      const other =
        (mv[at] ^ mv[to]) |
        (mv[at + 1] ^ mv[to + 1]) |
        (mv[at + 32] ^ mv[to + 32]) |
        (mv[at + 33] ^ mv[to + 33]);
      if (other !== 0) shapes[b8] = Sub.S4X4;
    }
  }
}
