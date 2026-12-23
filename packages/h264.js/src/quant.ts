// Quantisation: which tables a macroblock's coefficients are scaled by
// (8.5.8, 8.5.9), and the tables.
import type { Context } from "./context.js";
import { Mb } from "./mbtypes.js";
import type { Pps } from "./params.js";
import { CHROMA_QP, ZIGZAG_4X4, ZIGZAG_8X8 } from "./tables.js";

/**
 * How the tables `Pps.dequant4` and `Pps.dequant8` are laid out: for each
 * of six scaling lists `ROWS` rows, one for each qP from 0 (QP'Y or QP'C,
 * and QP'C,dc = QP'C + 3 at most 51 + 36 + 3), each of 16 (or 64) factors,
 * raster (x + 4 * y, x + 8 * y): entry [(list * ROWS + qP) * 16 + p] is
 *
 *     LevelScale4x4(qP % 6, i, j) << (qP / 6)
 *
 * (8.5.9: weightScale * normAdjust, i the row, j the column), which
 * context.ts tells how to scale with. After them all, at `FLAT4` (`FLAT8`),
 * one more row, all 16 (all 64), which leaves levels as they are: for
 * lossless macroblocks.
 *
 * Lists: of 4x4 plane + 3 for inter; of 8x8 plane * 2 + 1 for inter.
 */
export const enum Quant {
  ROWS = 91,
  FLAT4 = 8736,
  FLAT8 = 34944,
}

/** normAdjust4x4 (8-315): of qP % 6, the three factors of a 4x4 block's places. */
const NORM4 = new Uint8Array([
  10, 16, 13, 11, 18, 14, 13, 20, 16, 14, 23, 18, 16, 25, 20, 18, 29, 23,
]);
/** normAdjust8x8 (8-318), six factors each. */
const NORM8 = new Uint8Array([
  20, 18, 32, 19, 25, 24, 22, 19, 35, 21, 28, 26, 26, 23, 42, 24, 33, 31, 28,
  25, 45, 26, 35, 33, 32, 28, 51, 30, 40, 38, 36, 32, 58, 34, 46, 43,
]);

/** Which of `NORM4`'s factors row `i`, column `j` has (8-314). */
function norm4(i: number, j: number): number {
  const odd = (i & 1) + (j & 1);
  return odd === 0 ? 0 : odd === 2 ? 1 : 2;
}

/** Which of `NORM8`'s (8-317). */
function norm8(i: number, j: number): number {
  const odd = (i & 1) + (j & 1);
  if (odd === 2) return 1;
  // One of them odd: 3 where the even one is a multiple of 4, else 5.
  if (odd === 1) return (((i & 1) !== 0 ? j : i) & 3) === 0 ? 3 : 5;
  const half = ((i & 3) >> 1) + ((j & 3) >> 1);
  return half === 0 ? 0 : half === 2 ? 2 : 4;
}

/** Make `pps.dequant4` and `pps.dequant8` of `pps.scaling4` and `scaling8` (which are in zigzag order), if they aren't made yet. */
export function buildDequant(pps: Pps): void {
  if (pps.dequant4.length !== 0) return;
  const four = new Int32Array(Quant.FLAT4 + 16);
  const eight = new Int32Array(Quant.FLAT8 + 64);
  for (let list = 0; list < 6; list++) {
    for (let k = 0; k < 16; k++) {
      const p = ZIGZAG_4X4[k];
      const norm = norm4(p >> 2, p & 3);
      const weight = pps.scaling4[list * 16 + k];
      for (let qp = 0; qp < Quant.ROWS; qp++)
        four[(list * Quant.ROWS + qp) * 16 + p] =
          (weight * NORM4[(qp % 6) * 3 + norm]) << ((qp / 6) | 0);
    }
    for (let k = 0; k < 64; k++) {
      const p = ZIGZAG_8X8[k];
      const norm = norm8(p >> 3, p & 7);
      const weight = pps.scaling8[list * 64 + k];
      for (let qp = 0; qp < Quant.ROWS; qp++)
        eight[(list * Quant.ROWS + qp) * 64 + p] =
          (weight * NORM8[(qp % 6) * 6 + norm]) << ((qp / 6) | 0);
    }
  }
  four.fill(16, Quant.FLAT4);
  eight.fill(64, Quant.FLAT8);
  pps.dequant4 = four;
  pps.dequant8 = eight;
}

/** (An array of this file's own: jsosc reads only those quickly.) */
const QPC = new Uint8Array(CHROMA_QP);

/**
 * mb_qp_delta (0 for an Intra_16x16 macroblock's that's 0, too): the parser
 * calls it once `ctx.type` is set and before it reads the residual, which
 * is scaled by what this sets: `ctx.qp`, `bypass`, `dq4At`, `dq8At`,
 * `dcScale`. False if it's out of range.
 */
export function addQpDelta(ctx: Context, delta: number): boolean {
  // QpBdOffsetY and QpBdOffsetC.
  const bd = 6 * (ctx.sps.bitDepthY - 8);
  const bdC = 6 * (ctx.sps.bitDepthC - 8);
  if (delta < -26 - (bd >> 1) || delta > 25 + (bd >> 1)) return false;
  ctx.qp = ((ctx.qp + delta + 52 + 2 * bd) % (52 + bd)) - bd;
  const inter = (ctx.type & Mb.INTRA) === 0 ? 1 : 0;
  const pps = ctx.pps;
  const qp = ctx.qp + bd;
  ctx.bypass = ctx.sps.lossless && qp === 0;
  if (ctx.bypass) {
    ctx.dq4At.fill(Quant.FLAT4);
    ctx.dq8At.fill(Quant.FLAT8);
    ctx.dcScale.fill(16);
    return true;
  }
  setTables(
    pps.dequant4,
    ctx.dq4At,
    ctx.dq8At,
    ctx.dcScale,
    inter,
    qp,
    ctx.chroma,
    ctx.qp + pps.chromaQpOffsetCb,
    ctx.qp + pps.chromaQpOffsetCr,
    bdC,
  );
  return true;
}

/** `Context.dq4At`, `dq8At` and `dcScale`, for QP'Y `qp`; `cb` and `cr` are QPY with the planes' offsets (chroma_qp_index_offset and second_...), `bdC` QpBdOffsetC. */
function setTables(
  tables: Int32Array,
  dq4At: Int32Array,
  dq8At: Int32Array,
  dcScale: Int32Array,
  inter: number,
  qp: number,
  chroma: number,
  cb: number,
  cr: number,
  bdC: number,
): void {
  let row = (3 * inter * Quant.ROWS + qp) | 0;
  dq4At[0] = row * 16;
  dq8At[0] = (inter * Quant.ROWS + qp) * 64;
  dcScale[0] = tables[row * 16];
  if (chroma === 0) return;
  for (let plane = 1; plane < 3; plane++) {
    let i = cb | 0;
    if (plane === 2) i = cr | 0;
    if (i < 0 - bdC) i = 0 - bdC;
    if (i > 51) i = 51;
    if (i >= 30) i = QPC[i - 30] | 0;
    const qpc = (i + bdC) | 0;
    row = ((plane + 3 * inter) * Quant.ROWS + qpc) | 0;
    dq4At[plane] = row * 16;
    dq8At[plane] = ((plane * 2 + inter) * Quant.ROWS + qpc) * 64;
    if (chroma === 2) row = (row + 3) | 0;
    dcScale[plane] = tables[row * 16];
  }
}
