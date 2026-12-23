// Made from ../samples/reconstruct.ts by scripts/samples16.mjs: change that instead.
// A macroblock's samples: prediction, and the residual added to it.
import { Avail, type Context } from "../context.js";
import {
  transformDc16,
  transformDc420,
  transformDc422,
  placeDc,
} from "../dc.js";
import { Damage } from "../errors.js";
import { Mb } from "../mbtypes.js";
import { predictInter } from "./inter.js";
import {
  Edge,
  predict16x16,
  predict4x4,
  predict8x8,
  predictChroma,
} from "./intra.js";
import {
  addBlock4x4,
  addBlock8x8,
  addLossless,
  addLosslessPlane,
  putPcm,
} from "./residual.js";

/** The columns and rows of each blk, in samples. */
const BLK_X = new Int32Array([
  0, 4, 0, 4, 8, 12, 8, 12, 0, 4, 0, 4, 8, 12, 8, 12,
]);
const BLK_Y = new Int32Array([
  0, 0, 4, 4, 0, 0, 4, 4, 8, 8, 12, 12, 8, 8, 12, 12,
]);
/** The blks inside the macroblock (not in its first row) whose above right neighbour is decoded already: a bit each. */
const HAS_TOP_RIGHT = 0x5744;

/** Which samples around 4x4 block `blk` are available, as `Edge`s: [avail * 16 + blk], for each `Avail` (without LEFT_MIDDLE, which only 8x8 blocks ask for). */
const EDGES_4X4 = new Int8Array(32 * 16);
for (let i = 0; i < 32 * 16; i++) EDGES_4X4[i] = edges4x4(i >> 4, i & 15);

function edges4x4(avail: number, blk: number): number {
  const x = BLK_X[blk] | 0;
  const y = BLK_Y[blk] | 0;
  let out = 0;
  if (x > 0 || (avail & (y < 8 ? Avail.LEFT : Avail.LEFT_LOWER)) !== 0)
    out |= Edge.LEFT;
  if (y > 0) {
    out |= Edge.TOP;
    if (((HAS_TOP_RIGHT >> blk) & 1) !== 0) out |= Edge.TOP_RIGHT;
    if (x > 0 || (avail & (y <= 8 ? Avail.LEFT : Avail.LEFT_LOWER)) !== 0)
      out |= Edge.TOP_LEFT;
  } else {
    if ((avail & Avail.TOP) !== 0) out |= Edge.TOP;
    if ((avail & (x < 12 ? Avail.TOP : Avail.TOP_RIGHT)) !== 0)
      out |= Edge.TOP_RIGHT;
    if ((avail & (x > 0 ? Avail.TOP : Avail.TOP_LEFT)) !== 0)
      out |= Edge.TOP_LEFT;
  }
  return out;
}

/** Predict and reconstruct the macroblock `ctx` has. 0, or a `Damage` code. */
export function reconstruct(ctx: Context): number {
  const px = ctx.pic.px as Uint16Array;
  const type = ctx.type;
  const chroma = ctx.chroma;
  if ((type & Mb.INTRA) === 0) {
    predictInter(ctx);
    if (ctx.cbp !== 0) addInterResidual(ctx, px);
    return Damage.NONE;
  }
  if ((type & Mb.I_PCM) !== 0) {
    putPcm(px, ctx.at[0], ctx.stepY, ctx.coeffs, 0, 16, 16);
    if (chroma !== 0) {
      const w = chroma === 3 ? 16 : 8;
      const h = chroma === 1 ? 8 : 16;
      putPcm(px, ctx.at[1], ctx.stepC, ctx.coeffs, 256, w, h);
      putPcm(px, ctx.at[2], ctx.stepC, ctx.coeffs, 512, w, h);
    }
    return Damage.NONE;
  }
  let bad = intraPlane(ctx, px, 0, ctx.stepY, ctx.maxY);
  if (chroma === 3) {
    bad |= intraPlane(ctx, px, 1, ctx.stepC, ctx.maxC);
    bad |= intraPlane(ctx, px, 2, ctx.stepC, ctx.maxC);
  } else if (chroma !== 0) {
    const height = chroma === 1 ? 8 : 16;
    const avail = edges(ctx.intraAvail);
    for (let plane = 1; plane < 3; plane++) {
      bad |= predictChroma(
        px,
        ctx.at[plane],
        ctx.stepC,
        height,
        ctx.chromaMode,
        avail,
        ctx.maxC,
      );
      addChroma(ctx, px, plane, height);
    }
  }
  return bad !== 0 ? Damage.INTRA_MODE : Damage.NONE;
}

/** The macroblock's own `Avail` as `Edge`s, for whole planes. */
function edges(avail: number): number {
  return (
    ((avail & Avail.LEFT) !== 0 ? Edge.LEFT : 0) |
    ((avail & Avail.LEFT_LOWER) !== 0 ? Edge.LEFT_LOWER : 0) |
    ((avail & Avail.TOP) !== 0 ? Edge.TOP : 0) |
    ((avail & Avail.TOP_LEFT) !== 0 ? Edge.TOP_LEFT : 0)
  );
}

/** Luma, or in 4:4:4 a plane that's coded as luma is. */
function intraPlane(
  ctx: Context,
  px: Uint16Array,
  plane: number,
  step: number,
  max: number,
): number {
  const type = ctx.type;
  const at = ctx.at[plane];
  const coded = ctx.mbs.coded[ctx.mb * 3 + plane];
  const bypass = ctx.bypass ? 1 : 0;
  if ((type & Mb.I_NXN) !== 0) {
    const modes = ctx.mbs.intraMode;
    const upper = packModes(modes, ctx.mb * 16) | 0;
    const lower = packModes(modes, ctx.mb * 16 + 8) | 0;
    return (type & Mb.T8X8) !== 0
      ? intra8x8(
          px,
          at,
          step,
          upper,
          lower,
          ctx.intraAvail,
          coded,
          ctx.coeffs,
          plane * 256,
          bypass,
          max,
        )
      : intra4x4(
          px,
          at,
          step,
          upper,
          lower,
          ctx.intraAvail,
          coded,
          ctx.coeffs,
          plane * 256,
          bypass,
          max,
        );
  }
  const bad = predict16x16(
    px,
    at,
    step,
    ctx.i16Mode,
    edges(ctx.intraAvail),
    max,
  );
  const dc = (ctx.mbs.codedDc[ctx.mb] >> plane) & 1;
  if (coded === 0 && dc === 0) return bad;
  if (bypass !== 0) {
    placeDc(ctx.dc, plane * 16, ctx.coeffs, plane * 256, 16);
    addLosslessPlane(
      px,
      at,
      step,
      ctx.coeffs,
      plane * 256,
      16,
      16,
      ctx.i16Mode < 2 ? ctx.i16Mode : -1,
      max,
    );
  } else {
    let some = coded | 0;
    if (dc !== 0)
      some |= transformDc16(
        ctx.dc,
        plane * 16,
        ctx.coeffs,
        plane * 256,
        ctx.dcScale[plane],
      );
    addLuma4x4(px, at, step, ctx.coeffs, plane * 256, some, max);
  }
  return bad;
}

/** Which samples around 8x8 block `b8` are available, as `Edge`s. */
function edges8x8(avail: number, b8: number): number {
  let out = 0;
  if (
    (b8 & 1) !== 0 ||
    (avail & (b8 < 2 ? Avail.LEFT : Avail.LEFT_LOWER)) !== 0
  )
    out |= Edge.LEFT;
  if (b8 >= 2) {
    out |= Edge.TOP;
    if (b8 === 2) out |= Edge.TOP_RIGHT;
    if (b8 === 3 || (avail & (Avail.LEFT | Avail.LEFT_MIDDLE)) !== 0)
      out |= Edge.TOP_LEFT;
  } else {
    if ((avail & Avail.TOP) !== 0) out |= Edge.TOP;
    if ((avail & (b8 === 0 ? Avail.TOP : Avail.TOP_RIGHT)) !== 0)
      out |= Edge.TOP_RIGHT;
    if ((avail & (b8 === 0 ? Avail.TOP_LEFT : Avail.TOP)) !== 0)
      out |= Edge.TOP_LEFT;
  }
  return out;
}

/** Eight prediction modes from `at` on, four bits each. */
function packModes(modes: Int8Array, at: number): number {
  let out = 0;
  for (let i = 0; i < 8; i++) out |= (modes[at + i] & 15) << (i * 4);
  return out;
}

/** Sixteen 4x4 blocks, each predicted from those before it. */
function intra4x4(
  px: Uint16Array,
  at: number,
  step: number,
  upper: number,
  lower: number,
  avail: number,
  coded: number,
  coeffs: Int32Array,
  coeffAt: number,
  bypass: number,
  max: number,
): number {
  let bad = 0;
  const s = step | 0;
  const at0 = at | 0;
  const edgesAt = (avail & 31) << 4;
  for (let blk = 0; blk < 16; blk++) {
    const x = BLK_X[blk] | 0;
    const y = BLK_Y[blk] | 0;
    const b4 = ((x >> 2) + y) | 0;
    let mode = upper >> (b4 * 4);
    if (b4 >= 8) mode = lower >> ((b4 - 8) * 4);
    mode = mode & 15;
    const to = (at0 + Math.imul(y, s) + x) | 0;
    bad |= predict4x4(px, to, s, mode, EDGES_4X4[edgesAt + blk], max);
    if (((coded >> b4) & 1) !== 0) {
      if (bypass !== 0)
        addLossless(
          px,
          to,
          step,
          coeffs,
          coeffAt + blk * 16,
          4,
          mode < 2 ? mode : -1,
          max,
        );
      else addBlock4x4(px, to, s, coeffs, coeffAt + blk * 16, max);
    }
  }
  return bad;
}

/** Four 8x8 ones. */
function intra8x8(
  px: Uint16Array,
  at: number,
  step: number,
  upper: number,
  lower: number,
  avail: number,
  coded: number,
  coeffs: Int32Array,
  coeffAt: number,
  bypass: number,
  max: number,
): number {
  let bad = 0;
  for (let b8 = 0; b8 < 4; b8++) {
    const x = (b8 & 1) * 8;
    const y = (b8 >> 1) * 8;
    const b4 = ((x >> 2) + y) | 0;
    let mode = upper >> (b4 * 4);
    if (b4 >= 8) mode = lower >> ((b4 - 8) * 4);
    mode = mode & 15;
    const to = (at + y * step + x) | 0;
    bad |= predict8x8(px, to, step, mode, edges8x8(avail, b8), max);
    if (((coded >> b4) & 1) !== 0) {
      if (bypass !== 0)
        addLossless(
          px,
          to,
          step,
          coeffs,
          coeffAt + b8 * 64,
          8,
          mode < 2 ? mode : -1,
          max,
        );
      else addBlock8x8(px, to, step, coeffs, coeffAt + b8 * 64, max);
    }
  }
  return bad;
}

/** Add the 4x4 blocks of a plane coded as luma that have coefficients, those with a bit in `coded`. */
function addLuma4x4(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  coded: number,
  max: number,
): void {
  const s = step | 0;
  const at0 = at | 0;
  const from0 = coeffAt | 0;
  const bits = coded | 0;
  for (let blk = 0; blk < 16; blk++) {
    const x = BLK_X[blk] | 0;
    const y = BLK_Y[blk] | 0;
    const from = (from0 + blk * 16) | 0;
    const to = (at0 + Math.imul(y, s) + x) | 0;
    if (((bits >> ((x >> 2) + y)) & 1) !== 0)
      addBlock4x4(px, to, s, coeffs, from, max);
  }
}

/** Add the 8x8 blocks that have coefficients. */
function addLuma8x8(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  coded: number,
  max: number,
): void {
  for (let b8 = 0; b8 < 4; b8++) {
    const x = (b8 & 1) * 8;
    const y = (b8 >> 1) * 8;
    if (((coded >> ((x >> 2) + y)) & 1) !== 0)
      addBlock8x8(
        px,
        (at + y * step + x) | 0,
        step,
        coeffs,
        (coeffAt + b8 * 64) | 0,
        max,
      );
  }
}

/** Lossless inter blocks: `size` 4 or 8. */
function addLumaLossless(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  coded: number,
  size: number,
  max: number,
): void {
  const blocks = size === 8 ? 4 : 16;
  for (let i = 0; i < blocks; i++) {
    const blk = size === 8 ? i * 4 : i;
    const x = BLK_X[blk] | 0;
    const y = BLK_Y[blk] | 0;
    if (((coded >> ((x >> 2) + y)) & 1) !== 0)
      addLossless(
        px,
        (at + y * step + x) | 0,
        step,
        coeffs,
        (coeffAt + blk * 16) | 0,
        size,
        -1,
        max,
      );
  }
}

/** The residual of an inter macroblock, on its prediction. */
function addInterResidual(ctx: Context, px: Uint16Array): void {
  const t8x8 = (ctx.type & Mb.T8X8) !== 0;
  const planes = ctx.chroma === 3 ? 3 : 1;
  for (let plane = 0; plane < planes; plane++) {
    const coded = ctx.mbs.coded[ctx.mb * 3 + plane];
    if (coded === 0) continue;
    const step = plane === 0 ? ctx.stepY : ctx.stepC;
    const max = plane === 0 ? ctx.maxY : ctx.maxC;
    if (ctx.bypass)
      addLumaLossless(
        px,
        ctx.at[plane],
        step,
        ctx.coeffs,
        plane * 256,
        coded,
        t8x8 ? 8 : 4,
        max,
      );
    else if (t8x8)
      addLuma8x8(px, ctx.at[plane], step, ctx.coeffs, plane * 256, coded, max);
    else
      addLuma4x4(px, ctx.at[plane], step, ctx.coeffs, plane * 256, coded, max);
  }
  if (ctx.chroma === 1 || ctx.chroma === 2) {
    const height = ctx.chroma === 1 ? 8 : 16;
    addChroma(ctx, px, 1, height);
    addChroma(ctx, px, 2, height);
  }
}

/** The residual of one plane of 4:2:0's or 4:2:2's chroma. */
function addChroma(
  ctx: Context,
  px: Uint16Array,
  plane: number,
  height: number,
): void {
  const coded = ctx.mbs.coded[ctx.mb * 3 + plane];
  const dc = (ctx.mbs.codedDc[ctx.mb] >> plane) & 1;
  if (coded === 0 && dc === 0) return;
  const from = plane * 256;
  if (ctx.bypass) {
    placeDc(ctx.dc, plane * 16, ctx.coeffs, from, height >> 1);
    // intra_chroma_pred_mode 1 is horizontal, 2 vertical.
    const mode = (ctx.type & Mb.INTRA) !== 0 ? ctx.chromaMode : 0;
    const direction = mode === 1 ? 1 : mode === 2 ? 0 : -1;
    addLosslessPlane(
      px,
      ctx.at[plane],
      ctx.stepC,
      ctx.coeffs,
      from,
      8,
      height,
      direction,
      ctx.maxC,
    );
    return;
  }
  let some = coded | 0;
  if (dc !== 0) {
    const scale = ctx.dcScale[plane];
    if (height === 8)
      some |= transformDc420(ctx.dc, plane * 16, ctx.coeffs, from, scale);
    else some |= transformDc422(ctx.dc, plane * 16, ctx.coeffs, from, scale);
  }
  addChroma4x4(
    px,
    ctx.at[plane],
    ctx.stepC,
    ctx.coeffs,
    from,
    some,
    height >> 1,
    ctx.maxC,
  );
}

/** Its `blocks` 4x4 blocks, two a row, those with coefficients. */
function addChroma4x4(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  coded: number,
  blocks: number,
  max: number,
): void {
  const s = step | 0;
  const at0 = at | 0;
  const from0 = coeffAt | 0;
  const bits = coded | 0;
  const count = blocks | 0;
  for (let i = 0; i < count; i++) {
    const from = (from0 + i * 16) | 0;
    const to = (at0 + Math.imul((i >> 1) * 4, s) + (i & 1) * 4) | 0;
    if (((bits >> i) & 1) !== 0) addBlock4x4(px, to, s, coeffs, from, max);
  }
}
