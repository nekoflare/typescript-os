// Made from ../samples/conceal.ts by scripts/samples16.mjs: change that instead.
// Concealment: what's done about macroblocks that no slice brought.
import type { Context } from "../context.js";
import { Filter } from "../mbinfo.js";
import { Mb } from "../mbtypes.js";
import { Structure } from "../params.js";
import type { Picture } from "../picture.js";

/**
 * Fill every macroblock of the picture (`ctx.structure` of `ctx.pic`)
 * whose `ctx.mbs.slice` is -1: with the samples at the same place in
 * `from`, or with grey if there's none. And make them ones that were
 * decoded: a slice number (`slice`), `Mb.P16X16`, `ref` 0 and `mv` 0 with
 * `refPic` `from`'s id (intra 16x16 without one), a `filter` that's off.
 * How many it were.
 */
export function concealPicture(
  ctx: Context,
  from: Picture | null,
  slice: number,
): number {
  const pic = ctx.pic;
  const slices = ctx.mbs.slice;
  const width = pic.mbWidth;
  const structure = ctx.structure;
  let missing = 0;
  // Field pictures: every other row (picture.ts).
  const step = structure === Structure.FRAME ? 1 : 2;
  const first = structure === Structure.BOTTOM ? 1 : 0;
  for (let row = first; row < pic.mbHeight; row += step)
    for (let x = 0; x < width; x++) {
      const mb = row * width + x;
      if (slices[mb] >= 0) continue;
      missing++;
      let field = structure !== Structure.FRAME;
      if (ctx.mbaff) {
        // The other one of its pair may be there, and a field macroblock.
        const other = mb + ((row & 1) !== 0 ? -width : width);
        field = slices[other] >= 0 && (pic.mbType[other] & Mb.FIELD) !== 0;
      }
      concealSamples(pic, from, x, row, field);
      concealInfo(ctx, from, mb, slice, field);
    }
  return missing;
}

/** What's kept of the macroblock. */
function concealInfo(
  ctx: Context,
  from: Picture | null,
  mb: number,
  slice: number,
  field: boolean,
): void {
  const pic = ctx.pic;
  const mbs = ctx.mbs;
  mbs.slice[mb] = slice;
  mbs.qp[mb] = ctx.qp;
  mbs.filter[mb] = (ctx.filter & ~Filter.IDC_MASK) | 1;
  mbs.cbp[mb] = 0;
  mbs.codedDc[mb] = 0;
  mbs.coded.fill(0, mb * 3, mb * 3 + 3);
  mbs.direct[mb] = 0;
  mbs.chromaMode[mb] = 0;
  const bits = field ? Mb.FIELD : 0;
  const ref = pic.ref;
  const refPic = pic.refPic;
  const at = mb * 8;
  if (from === null) {
    pic.mbType[mb] = Mb.I_16X16 | bits;
    ref.fill(-1, at, at + 8);
    refPic.fill(-1, at, at + 8);
    return;
  }
  const parity =
    ((mb / pic.mbWidth) & 1) !== 0 ? Structure.BOTTOM : Structure.TOP;
  pic.mbType[mb] = Mb.P16X16 | bits;
  pic.mv.fill(0, mb * 64, mb * 64 + 64);
  ref.fill(0, at, at + 4);
  ref.fill(-1, at + 4, at + 8);
  refPic.fill(from.id * 4 + (field ? parity : Structure.FRAME), at, at + 4);
  refPic.fill(-1, at + 4, at + 8);
}

/** Its samples, in all planes. */
function concealSamples(
  pic: Picture,
  from: Picture | null,
  x: number,
  row: number,
  field: boolean,
): void {
  const px = pic.px as Uint16Array;
  const old = from === null ? px : (from.px as Uint16Array);
  for (let plane = 0; plane < 3; plane++) {
    if (plane !== 0 && pic.chroma === 0) break;
    const w = plane === 0 || pic.chroma === 3 ? 16 : 8;
    const h = plane === 0 || pic.chroma !== 1 ? 16 : 8;
    const stride = plane === 0 ? pic.strideY : pic.strideC;
    const line = field ? (row >> 1) * 2 * h + (row & 1) : row * h;
    const at = pic.planeAt[plane] + line * stride + x * w;
    const step = field ? stride * 2 : stride;
    if (from === null) {
      const depth = plane === 0 ? pic.bitDepthY : pic.bitDepthC;
      greyBlock(px, at, step, w, h, 1 << (depth - 1));
    } else copyBlock(px, old, at, step, w, h);
  }
}

function copyBlock(
  px: Uint16Array,
  old: Uint16Array,
  at: number,
  step: number,
  w: number,
  h: number,
): void {
  for (let y = 0; y < h; y++) {
    const line = (at + Math.imul(y, step)) | 0;
    for (let i = 0; i < w; i++) px[line + i] = old[line + i];
  }
}

function greyBlock(
  px: Uint16Array,
  at: number,
  step: number,
  w: number,
  h: number,
  grey: number,
): void {
  for (let y = 0; y < h; y++) {
    const line = (at + Math.imul(y, step)) | 0;
    for (let i = 0; i < w; i++) px[line + i] = grey;
  }
}

/** Give a frame that has only the field `have` its other one: each line of that is made the same as the one of `have` next to it. */
export function fillField(pic: Picture, have: number): void {
  const px = pic.px as Uint16Array;
  const to = have === Structure.TOP ? 1 : 0;
  for (let plane = 0; plane < 3; plane++) {
    const stride = plane === 0 ? pic.strideY : pic.strideC;
    const height = plane === 0 ? pic.height : pic.heightC;
    const start = pic.planeAt[plane];
    for (let y = 0; y < height; y += 2) {
      const line = start + (y + 1 - to) * stride;
      px.copyWithin(start + (y + to) * stride, line, line + stride);
    }
  }
}
