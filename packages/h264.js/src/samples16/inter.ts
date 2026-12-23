// Made from ../samples/inter.ts by scripts/samples16.mjs: change that instead.
// Inter prediction of samples (8.4.2): interpolation, weighted prediction.
//
// A block is predicted from list 0 right into the picture; if it's from
// two references, from list 1 into `SECOND`, and then the two are put
// together. The filters are loops of their own for each of the 16 places
// between samples, and read each sample once a row or column: six
// neighbours are in locals, `a` to `f`, that move on by one.
import type { Context } from "../context.js";
import { Mb, Sub } from "../mbtypes.js";
import { Structure } from "../params.js";

/** The prediction from list 1: three planes of 16 by 16. */
const SECOND = new Uint16Array(3 * 256);
/** A block of a reference, with what's around it, that reaches out of the picture: 21 by 21, 24 a line; or two of chroma, 9 by 17 at most, the second at `Edge.CR`. */
const EDGE = new Uint16Array(24 * 34);
const enum Edge {
  CR = 24 * 17,
}
/** Sums of the first of two filters, not rounded; 24 a line. */
const MID = new Int32Array(24 * 21);

/** What `predictInter` finds out once for a macroblock, where all its blocks have it at hand: `HERE`'s entries. */
const enum Here {
  /** Its first sample, in luma samples of the picture or field. */
  X = 0,
  Y,
  /** Where its planes start in the picture, and from line to line. */
  AT_Y,
  AT_CB,
  AT_CR,
  STEP_Y,
  STEP_C,
  /** Where its entries of `Picture.ref` and `mv` start. */
  REF,
  MV,
  /** What's so of all references: where the chroma planes start, from a line of theirs to the next, their sizes. */
  FROM_CB,
  FROM_CR,
  LINE_Y,
  LINE_C,
  WIDTH_Y,
  HEIGHT_Y,
  WIDTH_C,
  HEIGHT_C,
  CHROMA,
  MAX_Y,
  MAX_C,
  /** The field (`Structure`) this macroblock is of, or TOP. */
  OWN,
  /** 1 for a field macroblock of an MBAFF frame. */
  PAIR,
  /** `MotionState.weighting`, and where its implicit weights start. */
  WEIGHTING,
  VARIANT,

  // `takeMotion`'s, of a partition, for each list (list 1's further by
  // Here.LIST):

  /** The reference index, or -1. */
  INDEX,
  /** Its entry in `Context.refs`, and the `Structure` that's referred to. */
  ENTRY,
  STRUCTURE,
  /** The vector. */
  VX,
  VY,
  LIST = 5,
  COUNT = INDEX + 2 * LIST,
}
const HERE = new Int32Array(Here.COUNT);

/**
 * Predict all planes of an inter macroblock into the picture, from the
 * motion `deriveMotion` left in `ctx.pic` (`mv`, `ref`) by the partitions
 * of `ctx.type` and `ctx.subShape`. References: `ctx.refs`, whose pictures
 * are all of the current one's size. There's no padding around them:
 * blocks that reach out of the reference (field or frame) are taken from a
 * copy whose coordinates were clamped (8-239 on); others straight from its
 * `px`, which may be `ctx.pic.px` itself (the second field's reference to
 * the first).
 */
export function predictInter(ctx: Context): void {
  const pic = ctx.pic;
  const type = ctx.type;
  const mb = ctx.mb | 0;
  const field = ctx.field | 0;
  const chroma = ctx.chroma | 0;
  HERE[Here.X] = ctx.mbX * 16;
  HERE[Here.Y] = ctx.posY;
  HERE[Here.STEP_Y] = ctx.stepY;
  HERE[Here.REF] = mb * 8;
  HERE[Here.MV] = mb * 64;
  HERE[Here.LINE_Y] = pic.strideY << field;
  HERE[Here.WIDTH_Y] = pic.width;
  HERE[Here.HEIGHT_Y] = pic.height >> field;
  HERE[Here.CHROMA] = chroma;
  HERE[Here.MAX_Y] = ctx.maxY;
  if (chroma !== 0) {
    HERE[Here.STEP_C] = ctx.stepC;
    HERE[Here.LINE_C] = pic.strideC << field;
    HERE[Here.WIDTH_C] = pic.widthC;
    HERE[Here.HEIGHT_C] = pic.heightC >> field;
    HERE[Here.MAX_C] = ctx.maxC;
  }
  takePlanes(ctx.at, pic.planeAt);
  const pair = ctx.mbaff ? field : 0;
  const bottom = ctx.bottom | 0;
  HERE[Here.OWN] = 1 + bottom;
  HERE[Here.PAIR] = pair;
  HERE[Here.WEIGHTING] = ctx.motion.weighting;
  HERE[Here.VARIANT] = pair !== 0 ? (1 + bottom) * 1024 : 0;

  if ((type & Mb.P16X16) !== 0 || ctx.motion.whole !== 0) {
    predictPart(ctx, 0, 0, 16, 16);
  } else if ((type & Mb.P16X8) !== 0) {
    predictPart(ctx, 0, 0, 16, 8);
    predictPart(ctx, 0, 8, 16, 8);
  } else if ((type & Mb.P8X16) !== 0) {
    predictPart(ctx, 0, 0, 8, 16);
    predictPart(ctx, 8, 0, 8, 16);
  } else {
    const shapes = ctx.subShape;
    for (let b8 = 0; b8 < 4; b8++) {
      const x = (b8 & 1) * 8;
      const y = (b8 >> 1) * 8;
      const shape = shapes[b8] | 0;
      if (shape === Sub.S8X8) predictPart(ctx, x, y, 8, 8);
      else if (shape === Sub.S8X4) {
        predictPart(ctx, x, y, 8, 4);
        predictPart(ctx, x, y + 4, 8, 4);
      } else if (shape === Sub.S4X8) {
        predictPart(ctx, x, y, 4, 8);
        predictPart(ctx, x + 4, y, 4, 8);
      } else {
        predictPart(ctx, x, y, 4, 4);
        predictPart(ctx, x + 4, y, 4, 4);
        predictPart(ctx, x, y + 4, 4, 4);
        predictPart(ctx, x + 4, y + 4, 4, 4);
      }
    }
  }
}

function takePlanes(at: Int32Array, planeAt: Int32Array): void {
  HERE[Here.AT_Y] = at[0];
  HERE[Here.AT_CB] = at[1];
  HERE[Here.AT_CR] = at[2];
  HERE[Here.FROM_CB] = planeAt[1];
  HERE[Here.FROM_CR] = planeAt[2];
}

/** Take the motion of the partition whose first sample is at `x`, `y`: its references (8.4.2.1) and vectors. */
function takeMotion(
  ref: Int8Array,
  mv: Int16Array,
  structures: Int8Array,
  x: number,
  y: number,
): void {
  const column = x | 0;
  const row = y | 0;
  const refAt = (HERE[Here.REF] + (row >> 3) * 2 + (column >> 3)) | 0;
  const mvAt = (HERE[Here.MV] + row * 2 + (column >> 2) * 2) | 0;
  const pair = HERE[Here.PAIR] | 0;
  for (let list = 0; list < 2; list++) {
    const to = Here.INDEX + list * Here.LIST;
    const r = ref[refAt + list * 4] | 0;
    HERE[to] = r;
    if (r < 0) continue;
    const entry = (list * 32 + (r >> pair)) | 0;
    let structure = structures[entry] | 0;
    if (pair !== 0) {
      structure = HERE[Here.OWN] | 0;
      if ((r & 1) !== 0) structure = (3 - structure) | 0;
    }
    const at = (mvAt + list * 32) | 0;
    HERE[to + 1] = entry;
    HERE[to + 2] = structure;
    HERE[to + 3] = mv[at];
    HERE[to + 4] = mv[at + 1];
  }
}

/** Predict one partition, all planes: the `w` by `h` luma samples at `x`, `y` of the macroblock. */
function predictPart(
  ctx: Context,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const pic = ctx.pic;
  const px = pic.px as Uint16Array;
  const refs = ctx.refs;
  takeMotion(pic.ref, pic.mv, ctx.refStructure, x, y);
  const chroma = HERE[Here.CHROMA] | 0;
  const stepY = HERE[Here.STEP_Y] | 0;
  const stepC = HERE[Here.STEP_C] | 0;
  // Where and how big the block is in the chroma planes.
  const sx = chroma === 3 ? 0 : 1;
  const sy = chroma === 1 ? 1 : 0;
  const wC = w >> sx;
  const hC = h >> sy;
  const inC = (Math.imul(y >> sy, stepC) + (x >> sx)) | 0;
  const at0 = (HERE[Here.AT_Y] + Math.imul(y, stepY) + x) | 0;
  const at1 = (HERE[Here.AT_CB] + inC) | 0;
  const at2 = (HERE[Here.AT_CR] + inC) | 0;
  const own = HERE[Here.OWN] | 0;
  const lineY = HERE[Here.LINE_Y] | 0;
  const lineC = HERE[Here.LINE_C] | 0;
  const blockX = (HERE[Here.X] + x) | 0;
  const blockY = (HERE[Here.Y] + y) | 0;
  const r0 = HERE[Here.INDEX] | 0;
  const r1 = HERE[Here.INDEX + Here.LIST] | 0;

  for (let list = 0; list < 2; list++) {
    const motion = Here.INDEX + list * Here.LIST;
    if (HERE[motion] < 0) continue;
    const structure = HERE[motion + 2] | 0;
    const vx = HERE[motion + 3] | 0;
    const vy = HERE[motion + 4] | 0;
    const src = refs[HERE[motion + 1]]!.px as Uint16Array;
    // Into the picture; from list 1, if there's one from list 0 already,
    // into SECOND.
    let dst = px;
    let to0 = at0 | 0;
    let to1 = at1 | 0;
    let to2 = at2 | 0;
    let toStepY = stepY | 0;
    let toStepC = stepC | 0;
    if (list !== 0 && r0 >= 0) {
      dst = SECOND;
      to0 = 0;
      to1 = 256;
      to2 = 512;
      toStepY = 16;
      toStepC = 16;
    }
    // (The bottom field's lines start one further, in a frame's distance.)
    let below = 0;
    if (structure === Structure.BOTTOM) below = 1;
    const lx = (blockX + (vx >> 2)) | 0;
    const ly = (blockY + (vy >> 2)) | 0;
    const place = (vx & 3) + (vy & 3) * 4;
    predictLuma(
      src,
      below * (lineY >> 1),
      lineY,
      HERE[Here.WIDTH_Y],
      HERE[Here.HEIGHT_Y],
      lx,
      ly,
      place,
      dst,
      to0,
      toStepY,
      w,
      h,
      HERE[Here.MAX_Y],
    );
    if (chroma === 0) continue;
    const from1 = (HERE[Here.FROM_CB] + below * (lineC >> 1)) | 0;
    const from2 = (HERE[Here.FROM_CR] + below * (lineC >> 1)) | 0;
    const width = HERE[Here.WIDTH_C] | 0;
    const height = HERE[Here.HEIGHT_C] | 0;
    if (chroma === 3) {
      const max = HERE[Here.MAX_C] | 0;
      predictLuma(
        src,
        from1,
        lineC,
        width,
        height,
        lx,
        ly,
        place,
        dst,
        to1,
        toStepC,
        w,
        h,
        max,
      );
      predictLuma(
        src,
        from2,
        lineC,
        width,
        height,
        lx,
        ly,
        place,
        dst,
        to2,
        toStepC,
        w,
        h,
        max,
      );
      continue;
    }
    // The vector in eighths of a sample, but in whole ones 4:2:2's rows are
    // luma's (8-227 to 8-234); between fields of different parity 4:2:0's
    // are a quarter of a line off (Table 8-10).
    let cy = ly | 0;
    let fy = (vy & 3) << 1;
    if (chroma === 1) {
      let v = vy | 0;
      if (structure !== Structure.FRAME && structure !== own)
        v = (vy + own * 4 - 6) | 0;
      cy = ((blockY >> 1) + (v >> 3)) | 0;
      fy = v & 7;
    }
    predictChroma(
      src,
      from1,
      from2,
      lineC,
      width,
      height,
      (blockX >> 1) + (vx >> 3),
      cy,
      vx & 7,
      fy,
      dst,
      to1,
      to2,
      toStepC,
      wC,
      hC,
    );
  }

  const weighting = HERE[Here.WEIGHTING] | 0;
  if (weighting === 1) {
    const pair = HERE[Here.PAIR] | 0;
    const plain = ctx.motion.plain;
    if (
      (r0 >= 0 && plain[r0 >> pair] === 0) ||
      (r1 >= 0 && plain[32 + (r1 >> pair)] === 0)
    ) {
      weightExplicit(ctx, px, r0, r1, w, h, wC, hC, at0, at1, at2);
      return;
    }
  }
  if (r0 < 0 || r1 < 0) return;
  let w1 = 32;
  if (weighting === 2)
    w1 = ctx.motion.implicit[HERE[Here.VARIANT] + r0 * 32 + r1] | 0;
  if (w1 === 32) {
    let cols = wC | 0;
    if (chroma === 0) cols = 0;
    average(px, at0, at1, at2, stepY, stepC, w, h, cols, hC);
  } else {
    const w0 = 64 - w1;
    weightTwo(px, at0, stepY, SECOND, 0, w, h, 5, w0, w1, 0, ctx.maxY);
    if (chroma !== 0) {
      weightTwo(px, at1, stepC, SECOND, 256, wC, hC, 5, w0, w1, 0, ctx.maxC);
      weightTwo(px, at2, stepC, SECOND, 512, wC, hC, 5, w0, w1, 0, ctx.maxC);
    }
  }
}

/** Weigh all planes of a block that's been predicted, by the slice header's weights: the prediction from list 0 or list 1 alone is in the picture, or list 1's in `SECOND` if there are both (8.4.2.3.2). */
function weightExplicit(
  ctx: Context,
  px: Uint16Array,
  r0: number,
  r1: number,
  w: number,
  h: number,
  wC: number,
  hC: number,
  at0: number,
  at1: number,
  at2: number,
): void {
  const sh = ctx.sh;
  const weights = sh.weights;
  const half = ctx.mbaff ? ctx.field : 0;
  const planes = ctx.chroma !== 0 ? 3 : 1;
  const i0 = ((r0 >> half) * 6) | 0;
  const i1 = ((32 + (r1 >> half)) * 6) | 0;
  for (let plane = 0; plane < planes; plane++) {
    const luma = plane === 0;
    const denom = (luma ? sh.lumaLog2Denom : sh.chromaLog2Denom) | 0;
    const depth = (luma ? ctx.pic.bitDepthY : ctx.pic.bitDepthC) | 0;
    const max = (luma ? ctx.maxY : ctx.maxC) | 0;
    const step = (luma ? ctx.stepY : ctx.stepC) | 0;
    const at = luma ? at0 : plane === 1 ? at1 : at2;
    const pw = luma ? w : wC;
    const ph = luma ? h : hC;
    if (r0 >= 0 && r1 >= 0) {
      const o0 = weights[i0 + plane * 2 + 1] << (depth - 8);
      const o1 = weights[i1 + plane * 2 + 1] << (depth - 8);
      weightTwo(
        px,
        at,
        step,
        SECOND,
        plane * 256,
        pw,
        ph,
        denom,
        weights[i0 + plane * 2],
        weights[i1 + plane * 2],
        (o0 + o1 + 1) >> 1,
        max,
      );
    } else {
      const i = ((r0 >= 0 ? i0 : i1) + plane * 2) | 0;
      const weight = weights[i] | 0;
      const offset = weights[i + 1] << (depth - 8);
      if (weight !== 1 << denom || offset !== 0)
        weightOne(px, at, step, pw, ph, denom, weight, offset, max);
    }
  }
}

/** Copy the `w` by `h` samples at `x`, `y` of a plane, of `width` by `height` samples from `base` on, to `dst` from `start` on, 24 a line: those outside are the nearest ones inside. */
function copyEdge(
  dst: Uint16Array,
  start: number,
  src: Uint16Array,
  base: number,
  stride: number,
  width: number,
  height: number,
  x: number,
  y: number,
  w: number,
  h: number,
): void {
  const cols = w | 0;
  const rows = h | 0;
  const line = stride | 0;
  const right = (width - 1) | 0;
  const below = (height - 1) | 0;
  const first = base | 0;
  const x0 = x | 0;
  const y0 = y | 0;
  // How many columns are left of the plane, and which is the first to the
  // right of it.
  let inside = (0 - x0) | 0;
  if (inside < 0) inside = 0;
  if (inside > cols) inside = cols | 0;
  let beyond = (right + 1 - x0) | 0;
  if (beyond < inside) beyond = inside | 0;
  if (beyond > cols) beyond = cols | 0;
  let to = start | 0;
  for (let j = 0; j < rows; j++) {
    let v = (y0 + j) | 0;
    if (v < 0) v = 0;
    if (v > below) v = below | 0;
    const lineAt = (first + Math.imul(v, line)) | 0;
    const from = (lineAt + x0) | 0;
    const t = to | 0;
    const l = src[lineAt] | 0;
    const r = src[lineAt + right] | 0;
    for (let i = 0; i < inside; i++) dst[t + i] = l;
    for (let i = inside; i < beyond; i++) dst[t + i] = src[from + i];
    for (let i = beyond; i < cols; i++) dst[t + i] = r;
    to = (to + 24) | 0;
  }
}

/**
 * A luma block (8.4.2.2.1): at the whole sample `x`, `y` of the reference
 * and the quarters `place` & 3 and `place` >> 2; the 16 places between
 * samples have Figure 8-4's letters.
 */
function predictLuma(
  ref: Uint16Array,
  base: number,
  line: number,
  width: number,
  height: number,
  x: number,
  y: number,
  place: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  // What the filters reach: two samples before the block and three after it.
  let before = 2;
  let above = 2;
  if ((place & 3) === 0) before = 0;
  if (place < 4) above = 0;
  const x0 = (x - before) | 0;
  const y0 = (y - above) | 0;
  let allW = w | 0;
  let allH = h | 0;
  if (before !== 0) allW = (allW + 5) | 0;
  if (above !== 0) allH = (allH + 5) | 0;
  let src = ref;
  let stride = line | 0;
  let from = (base + Math.imul(y, stride) + x) | 0;
  if (x0 < 0 || y0 < 0 || x0 + allW > width || y0 + allH > height) {
    copyEdge(EDGE, 0, ref, base, line, width, height, x0, y0, allW, allH);
    src = EDGE;
    stride = 24;
    from = above * 24 + before;
  }
  switch (place) {
    case 0: // G
      copyBlock(src, from, stride, dst, to, step, w, h);
      break;
    case 1: // a: G and b
      acrossLeft(src, from, stride, dst, to, step, w, h, max);
      break;
    case 2: // b
      across(src, from, stride, dst, to, step, w, h, max);
      break;
    case 3: // c: b and H
      acrossRight(src, from, stride, dst, to, step, w, h, max);
      break;
    case 4: // d: G and h
      downUpper(src, from, stride, dst, to, step, w, h, max);
      break;
    case 5: // e: b and h
      across(src, from, stride, dst, to, step, w, h, max);
      downOnto(src, from, stride, dst, to, step, w, h, max);
      break;
    case 6: // f: b and j
      sumsAcross(src, from, stride, MID, w, h);
      centreUpper(MID, dst, to, step, w, h, max);
      break;
    case 7: // g: b and m
      across(src, from, stride, dst, to, step, w, h, max);
      downOnto(src, from + 1, stride, dst, to, step, w, h, max);
      break;
    case 8: // h
      down(src, from, stride, dst, to, step, w, h, max);
      break;
    case 9: // i: h and j
      sumsDown(src, from, stride, MID, w, h);
      centreLeft(MID, dst, to, step, w, h, max);
      break;
    case 10: // j
      sumsAcross(src, from, stride, MID, w, h);
      centre(MID, dst, to, step, w, h, max);
      break;
    case 11: // k: j and m
      sumsDown(src, from, stride, MID, w, h);
      centreRight(MID, dst, to, step, w, h, max);
      break;
    case 12: // n: h and M
      downLower(src, from, stride, dst, to, step, w, h, max);
      break;
    case 13: // p: h and s
      across(src, from + stride, stride, dst, to, step, w, h, max);
      downOnto(src, from, stride, dst, to, step, w, h, max);
      break;
    case 14: // q: j and s
      sumsAcross(src, from, stride, MID, w, h);
      centreLower(MID, dst, to, step, w, h, max);
      break;
    default: // r: m and s
      across(src, from + stride, stride, dst, to, step, w, h, max);
      downOnto(src, from + 1, stride, dst, to, step, w, h, max);
      break;
  }
}

/** Clip1. (Not with `?:`, which jsosc has no number of.) */
function clip(v: number, max: number): number {
  let r = v | 0;
  if (r < 0) r = 0;
  if (r > max) r = max | 0;
  return r;
}

/** The six-tap filter (8-241). */
function tap(
  a: number,
  b: number,
  c: number,
  d: number,
  e: number,
  f: number,
): number {
  return (a + f + (c + d) * 20 - (b + e) * 5) | 0;
}

function copyBlock(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  let sAt = from | 0;
  let tAt = to | 0;
  for (let y = 0; y < rows; y++) {
    const s = sAt;
    const t = tAt;
    for (let x = 0; x < cols; x++) dst[t + x] = src[s + x];
    sAt = (sAt + ss) | 0;
    tAt = (tAt + ts) | 0;
  }
}

/** b. */
function across(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let sAt = from | 0;
  let tAt = to | 0;
  for (let y = 0; y < rows; y++) {
    const s = sAt;
    const t = tAt;
    let a = src[s - 2] | 0;
    let b = src[s - 1] | 0;
    let c = src[s] | 0;
    let d = src[s + 1] | 0;
    let e = src[s + 2] | 0;
    const s3 = (s + 3) | 0;
    for (let x = 0; x < cols; x++) {
      const f = src[s3 + x] | 0;
      dst[t + x] = clip((tap(a, b, c, d, e, f) + 16) >> 5, m);
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
    }
    sAt = (sAt + ss) | 0;
    tAt = (tAt + ts) | 0;
  }
}

/** a. */
function acrossLeft(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let sAt = from | 0;
  let tAt = to | 0;
  for (let y = 0; y < rows; y++) {
    const s = sAt;
    const t = tAt;
    let a = src[s - 2] | 0;
    let b = src[s - 1] | 0;
    let c = src[s] | 0;
    let d = src[s + 1] | 0;
    let e = src[s + 2] | 0;
    const s3 = (s + 3) | 0;
    for (let x = 0; x < cols; x++) {
      const f = src[s3 + x] | 0;
      dst[t + x] = (clip((tap(a, b, c, d, e, f) + 16) >> 5, m) + c + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
    }
    sAt = (sAt + ss) | 0;
    tAt = (tAt + ts) | 0;
  }
}

/** c. */
function acrossRight(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let sAt = from | 0;
  let tAt = to | 0;
  for (let y = 0; y < rows; y++) {
    const s = sAt;
    const t = tAt;
    let a = src[s - 2] | 0;
    let b = src[s - 1] | 0;
    let c = src[s] | 0;
    let d = src[s + 1] | 0;
    let e = src[s + 2] | 0;
    const s3 = (s + 3) | 0;
    for (let x = 0; x < cols; x++) {
      const f = src[s3 + x] | 0;
      dst[t + x] = (clip((tap(a, b, c, d, e, f) + 16) >> 5, m) + d + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
    }
    sAt = (sAt + ss) | 0;
    tAt = (tAt + ts) | 0;
  }
}

/** h. */
function down(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const s0 = from | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let s = (s0 + x) | 0;
    let t = (t0 + x) | 0;
    let a = src[s - 2 * ss] | 0;
    let b = src[s - ss] | 0;
    let c = src[s] | 0;
    let d = src[s + ss] | 0;
    let e = src[s + 2 * ss] | 0;
    s = (s + 3 * ss) | 0;
    for (let y = 0; y < rows; y++) {
      const f = src[s] | 0;
      dst[t] = clip((tap(a, b, c, d, e, f) + 16) >> 5, m);
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      s = (s + ss) | 0;
      t = (t + ts) | 0;
    }
  }
}

/** d. */
function downUpper(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const s0 = from | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let s = (s0 + x) | 0;
    let t = (t0 + x) | 0;
    let a = src[s - 2 * ss] | 0;
    let b = src[s - ss] | 0;
    let c = src[s] | 0;
    let d = src[s + ss] | 0;
    let e = src[s + 2 * ss] | 0;
    s = (s + 3 * ss) | 0;
    for (let y = 0; y < rows; y++) {
      const f = src[s] | 0;
      dst[t] = (clip((tap(a, b, c, d, e, f) + 16) >> 5, m) + c + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      s = (s + ss) | 0;
      t = (t + ts) | 0;
    }
  }
}

/** n. */
function downLower(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const s0 = from | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let s = (s0 + x) | 0;
    let t = (t0 + x) | 0;
    let a = src[s - 2 * ss] | 0;
    let b = src[s - ss] | 0;
    let c = src[s] | 0;
    let d = src[s + ss] | 0;
    let e = src[s + 2 * ss] | 0;
    s = (s + 3 * ss) | 0;
    for (let y = 0; y < rows; y++) {
      const f = src[s] | 0;
      dst[t] = (clip((tap(a, b, c, d, e, f) + 16) >> 5, m) + d + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      s = (s + ss) | 0;
      t = (t + ts) | 0;
    }
  }
}

/** h, averaged with what `dst` has: the second half of e, g, p and r. */
function downOnto(
  src: Uint16Array,
  from: number,
  stride: number,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const s0 = from | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let s = (s0 + x) | 0;
    let t = (t0 + x) | 0;
    let a = src[s - 2 * ss] | 0;
    let b = src[s - ss] | 0;
    let c = src[s] | 0;
    let d = src[s + ss] | 0;
    let e = src[s + 2 * ss] | 0;
    s = (s + 3 * ss) | 0;
    for (let y = 0; y < rows; y++) {
      const f = src[s] | 0;
      dst[t] = (clip((tap(a, b, c, d, e, f) + 16) >> 5, m) + dst[t] + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      s = (s + ss) | 0;
      t = (t + ts) | 0;
    }
  }
}

/** b1 of the rows -2 to h + 2, for what `centre` and its like do then. */
function sumsAcross(
  src: Uint16Array,
  from: number,
  stride: number,
  mid: Int32Array,
  w: number,
  h: number,
): void {
  const ss = stride | 0;
  const cols = w | 0;
  const rows = h | 0;
  let sAt = (from - 2 * ss) | 0;
  for (let y = 0; y < rows + 5; y++) {
    const s = sAt;
    const t = (y * 24) | 0;
    let a = src[s - 2] | 0;
    let b = src[s - 1] | 0;
    let c = src[s] | 0;
    let d = src[s + 1] | 0;
    let e = src[s + 2] | 0;
    const s3 = (s + 3) | 0;
    for (let x = 0; x < cols; x++) {
      const f = src[s3 + x] | 0;
      mid[t + x] = tap(a, b, c, d, e, f);
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
    }
    sAt = (sAt + ss) | 0;
  }
}

/** h1 of the columns -2 to w + 2. */
function sumsDown(
  src: Uint16Array,
  from: number,
  stride: number,
  mid: Int32Array,
  w: number,
  h: number,
): void {
  const ss = stride | 0;
  const cols = w | 0;
  const rows = h | 0;
  const s0 = (from - 2) | 0;
  for (let x = 0; x < cols + 5; x++) {
    let s = (s0 + x) | 0;
    let t = x | 0;
    let a = src[s - 2 * ss] | 0;
    let b = src[s - ss] | 0;
    let c = src[s] | 0;
    let d = src[s + ss] | 0;
    let e = src[s + 2 * ss] | 0;
    s = (s + 3 * ss) | 0;
    for (let y = 0; y < rows; y++) {
      const f = src[s] | 0;
      mid[t] = tap(a, b, c, d, e, f);
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      s = (s + ss) | 0;
      t = (t + 24) | 0;
    }
  }
}

/** j, of `sumsAcross`. */
function centre(
  mid: Int32Array,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let t = (t0 + x) | 0;
    let a = mid[x] | 0;
    let b = mid[x + 24] | 0;
    let c = mid[x + 48] | 0;
    let d = mid[x + 72] | 0;
    let e = mid[x + 96] | 0;
    let s = (x + 120) | 0;
    for (let y = 0; y < rows; y++) {
      const f = mid[s] | 0;
      s = (s + 24) | 0;
      dst[t] = clip((tap(a, b, c, d, e, f) + 512) >> 10, m);
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      t = (t + ts) | 0;
    }
  }
}

/** f, of `sumsAcross`. */
function centreUpper(
  mid: Int32Array,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let t = (t0 + x) | 0;
    let a = mid[x] | 0;
    let b = mid[x + 24] | 0;
    let c = mid[x + 48] | 0;
    let d = mid[x + 72] | 0;
    let e = mid[x + 96] | 0;
    let s = (x + 120) | 0;
    for (let y = 0; y < rows; y++) {
      const f = mid[s] | 0;
      s = (s + 24) | 0;
      const j = clip((tap(a, b, c, d, e, f) + 512) >> 10, m);
      dst[t] = (j + clip((c + 16) >> 5, m) + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      t = (t + ts) | 0;
    }
  }
}

/** q, of `sumsAcross`. */
function centreLower(
  mid: Int32Array,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  const t0 = to | 0;
  for (let x = 0; x < cols; x++) {
    let t = (t0 + x) | 0;
    let a = mid[x] | 0;
    let b = mid[x + 24] | 0;
    let c = mid[x + 48] | 0;
    let d = mid[x + 72] | 0;
    let e = mid[x + 96] | 0;
    let s = (x + 120) | 0;
    for (let y = 0; y < rows; y++) {
      const f = mid[s] | 0;
      s = (s + 24) | 0;
      const j = clip((tap(a, b, c, d, e, f) + 512) >> 10, m);
      dst[t] = (j + clip((d + 16) >> 5, m) + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
      t = (t + ts) | 0;
    }
  }
}

/** i, of `sumsDown`. */
function centreLeft(
  mid: Int32Array,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let tAt = to | 0;
  for (let y = 0; y < rows; y++) {
    const s = (y * 24) | 0;
    const t = tAt;
    let a = mid[s] | 0;
    let b = mid[s + 1] | 0;
    let c = mid[s + 2] | 0;
    let d = mid[s + 3] | 0;
    let e = mid[s + 4] | 0;
    const s5 = (s + 5) | 0;
    for (let x = 0; x < cols; x++) {
      const f = mid[s5 + x] | 0;
      const j = clip((tap(a, b, c, d, e, f) + 512) >> 10, m);
      dst[t + x] = (j + clip((c + 16) >> 5, m) + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
    }
    tAt = (tAt + ts) | 0;
  }
}

/** k, of `sumsDown`. */
function centreRight(
  mid: Int32Array,
  dst: Uint16Array,
  to: number,
  step: number,
  w: number,
  h: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let tAt = to | 0;
  for (let y = 0; y < rows; y++) {
    const s = (y * 24) | 0;
    const t = tAt;
    let a = mid[s] | 0;
    let b = mid[s + 1] | 0;
    let c = mid[s + 2] | 0;
    let d = mid[s + 3] | 0;
    let e = mid[s + 4] | 0;
    const s5 = (s + 5) | 0;
    for (let x = 0; x < cols; x++) {
      const f = mid[s5 + x] | 0;
      const j = clip((tap(a, b, c, d, e, f) + 512) >> 10, m);
      dst[t + x] = (j + clip((d + 16) >> 5, m) + 1) >> 1;
      a = b;
      b = c;
      c = d;
      d = e;
      e = f;
    }
    tAt = (tAt + ts) | 0;
  }
}

/** A block of both chroma planes, of 4:2:0 or 4:2:2 (8.4.2.2.2): at the whole sample `x`, `y` and the eighths `fx`, `fy`. `base1` and `base2`: where the reference's planes start. */
function predictChroma(
  ref: Uint16Array,
  base1: number,
  base2: number,
  line: number,
  width: number,
  height: number,
  x: number,
  y: number,
  fx: number,
  fy: number,
  dst: Uint16Array,
  to1: number,
  to2: number,
  step: number,
  w: number,
  h: number,
): void {
  let allW = w | 0;
  let allH = h | 0;
  if (fx !== 0) allW = (allW + 1) | 0;
  if (fy !== 0) allH = (allH + 1) | 0;
  if (x < 0 || y < 0 || x + allW > width || y + allH > height) {
    copyEdge(EDGE, 0, ref, base1, line, width, height, x, y, allW, allH);
    copyEdge(EDGE, Edge.CR, ref, base2, line, width, height, x, y, allW, allH);
    filterChroma(EDGE, 0, Edge.CR, 24, fx, fy, dst, to1, to2, step, w, h);
    return;
  }
  const at = (Math.imul(y, line) + x) | 0;
  const from1 = (base1 + at) | 0;
  const from2 = (base2 + at) | 0;
  filterChroma(ref, from1, from2, line, fx, fy, dst, to1, to2, step, w, h);
}

/** (8-270), and what it comes to where a fraction is 0; both planes. */
function filterChroma(
  src: Uint16Array,
  from1: number,
  from2: number,
  stride: number,
  fx: number,
  fy: number,
  dst: Uint16Array,
  to1: number,
  to2: number,
  step: number,
  w: number,
  h: number,
): void {
  const ss = stride | 0;
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const x1 = fx & 7;
  const y1 = fy & 7;
  for (let plane = 0; plane < 2; plane++) {
    let sAt = from1 | 0;
    let tAt = to1 | 0;
    if (plane !== 0) {
      sAt = from2 | 0;
      tAt = to2 | 0;
    }
    if (x1 + y1 === 0) {
      for (let y = 0; y < rows; y++) {
        const s = sAt;
        const t = tAt;
        for (let x = 0; x < cols; x++) dst[t + x] = src[s + x];
        sAt = (sAt + ss) | 0;
        tAt = (tAt + ts) | 0;
      }
    } else if (x1 === 0 || y1 === 0) {
      // Between two samples, beside or above each other.
      let other = ss;
      if (y1 === 0) other = 1;
      const k1 = x1 + y1;
      const k0 = 8 - k1;
      for (let y = 0; y < rows; y++) {
        const a = sAt;
        const b = (a + other) | 0;
        const t = tAt;
        for (let x = 0; x < cols; x++)
          dst[t + x] =
            (k0 * (src[a + x] & 0xffff) + k1 * (src[b + x] & 0xffff) + 4) >> 3;
        sAt = (sAt + ss) | 0;
        tAt = (tAt + ts) | 0;
      }
    } else {
      const kA = (8 - x1) * (8 - y1);
      const kB = x1 * (8 - y1);
      const kC = (8 - x1) * y1;
      const kD = x1 * y1;
      for (let y = 0; y < rows; y++) {
        const a = sAt;
        const b = (a + 1) | 0;
        const c = (a + ss) | 0;
        const d = (c + 1) | 0;
        const t = tAt;
        for (let x = 0; x < cols; x++)
          dst[t + x] =
            (kA * (src[a + x] & 0xffff) +
              kB * (src[b + x] & 0xffff) +
              kC * (src[c + x] & 0xffff) +
              kD * (src[d + x] & 0xffff) +
              32) >>
            6;
        sAt = (sAt + ss) | 0;
        tAt = (tAt + ts) | 0;
      }
    }
  }
}

/** (8-273), in all planes: `SECOND`'s and the picture's. `wC` is 0 if there's no chroma. */
function average(
  px: Uint16Array,
  at0: number,
  at1: number,
  at2: number,
  stepY: number,
  stepC: number,
  w: number,
  h: number,
  wC: number,
  hC: number,
): void {
  for (let plane = 0; plane < 3; plane++) {
    let step = stepY | 0;
    let cols = w | 0;
    let rows = h | 0;
    let tAt = at0 | 0;
    let sAt = plane << 8;
    if (plane !== 0) {
      step = stepC | 0;
      cols = wC | 0;
      rows = hC | 0;
      tAt = at1 | 0;
      if (plane === 2) tAt = at2 | 0;
    }
    if (cols === 0) return;
    for (let y = 0; y < rows; y++) {
      const t = tAt;
      const s = sAt;
      for (let x = 0; x < cols; x++)
        px[t + x] = ((px[t + x] & 0xffff) + (SECOND[s + x] & 0xffff) + 1) >> 1;
      sAt = (sAt + 16) | 0;
      tAt = (tAt + step) | 0;
    }
  }
}

/** (8-274), (8-275). */
function weightOne(
  px: Uint16Array,
  at: number,
  step: number,
  w: number,
  h: number,
  denom: number,
  weight: number,
  offset: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let tAt = at | 0;
  const k = weight | 0;
  const plus = offset | 0;
  const shift = denom | 0;
  const round = (1 << shift) >> 1;
  for (let y = 0; y < rows; y++) {
    const t = tAt;
    for (let x = 0; x < cols; x++)
      px[t + x] = clip(
        (((Math.imul(px[t + x], k) | 0) + round) >> shift) + plus,
        m,
      );
    tAt = (tAt + ts) | 0;
  }
}

/** (8-276): `offset` is both offsets' mean. */
function weightTwo(
  px: Uint16Array,
  at: number,
  step: number,
  second: Uint16Array,
  from: number,
  w: number,
  h: number,
  denom: number,
  w0: number,
  w1: number,
  offset: number,
  max: number,
): void {
  const ts = step | 0;
  const cols = w | 0;
  const rows = h | 0;
  const m = max | 0;
  let sAt = from | 0;
  let tAt = at | 0;
  const k0 = w0 | 0;
  const k1 = w1 | 0;
  const plus = offset | 0;
  const round = 1 << denom;
  const shift = (denom + 1) | 0;
  for (let y = 0; y < rows; y++) {
    const t = tAt;
    const s = sAt;
    for (let x = 0; x < cols; x++)
      px[t + x] = clip(
        (((Math.imul(px[t + x], k0) | 0) +
          (Math.imul(second[s + x], k1) | 0) +
          round) >>
          shift) +
          plus,
        m,
      );
    sAt = (sAt + 16) | 0;
    tAt = (tAt + ts) | 0;
  }
}
