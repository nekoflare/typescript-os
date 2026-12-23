// Made from ../samples/residual.ts by scripts/samples16.mjs: change that instead.
// The inverse transforms, and what adds them to the prediction (8.5.12.2,
// 8.5.13.2, 8.5.14, 8.5.15).
//
// `coeffs` from `coeffAt` on has the block's coefficients, scaled, raster
// (context.ts). Every function here sets to 0 again what it has read.

// Clipping is "if ((v & ~m) !== 0) v = v < 0 ? 0 : m" throughout, `m` being
// all ones: what's in range has no other bits. (Not a function, and
// parameters are made integers first: jsosc keeps it all in registers so.)

/** Add `d` to `size` * `size` samples: a block that only has a DC coefficient. */
function addFlat(
  px: Uint16Array,
  at: number,
  step: number,
  size: number,
  d: number,
  max: number,
): void {
  const m = max | 0;
  const s = step | 0;
  const n = size | 0;
  const e = d | 0;
  let line = at | 0;
  for (let y = 0; y < n; y++) {
    const l = line;
    for (let x = 0; x < n; x++) {
      let v = ((px[l + x] | 0) + e) | 0;
      if ((v & ~m) !== 0) v = v < 0 ? 0 : m;
      px[l + x] = v;
    }
    line = (line + s) | 0;
  }
}

/** A 4x4 block: transform, round ((x + 32) >> 6), add to `px`, clip. Quick for blocks that only have a DC coefficient. */
export function addBlock4x4(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  max: number,
): void {
  const m = max | 0;
  const s = step | 0;
  const from = coeffAt | 0;
  let rest = 0;
  for (let i = 1; i < 16; i++) rest |= coeffs[from + i];
  if (rest === 0) {
    const dc = coeffs[from] | 0;
    coeffs[from] = 0;
    addFlat(px, at, s, 4, (dc + 32) >> 6, m);
    return;
  }
  // The rows, in place (8-338 to 8-345).
  for (let i = 0; i < 16; i += 4) {
    const c = (from + i) | 0;
    const d0 = coeffs[c] | 0;
    const d1 = coeffs[c + 1] | 0;
    const d2 = coeffs[c + 2] | 0;
    const d3 = coeffs[c + 3] | 0;
    const e0 = (d0 + d2) | 0;
    const e1 = (d0 - d2) | 0;
    const e2 = ((d1 >> 1) - d3) | 0;
    const e3 = (d1 + (d3 >> 1)) | 0;
    coeffs[c] = e0 + e3;
    coeffs[c + 1] = e1 + e2;
    coeffs[c + 2] = e1 - e2;
    coeffs[c + 3] = e0 - e3;
  }
  // The columns, and into the picture.
  const line0 = at | 0;
  const line1 = (line0 + s) | 0;
  const line2 = (line1 + s) | 0;
  const line3 = (line2 + s) | 0;
  for (let x = 0; x < 4; x++) {
    const c = (from + x) | 0;
    const f0 = coeffs[c] | 0;
    const f1 = coeffs[c + 4] | 0;
    const f2 = coeffs[c + 8] | 0;
    const f3 = coeffs[c + 12] | 0;
    coeffs[c] = 0;
    coeffs[c + 4] = 0;
    coeffs[c + 8] = 0;
    coeffs[c + 12] = 0;
    const g0 = (f0 + f2 + 32) | 0;
    const g1 = (f0 - f2 + 32) | 0;
    const g2 = ((f1 >> 1) - f3) | 0;
    const g3 = (f1 + (f3 >> 1)) | 0;
    let v0 = ((px[line0 + x] | 0) + ((g0 + g3) >> 6)) | 0;
    if ((v0 & ~m) !== 0) v0 = v0 < 0 ? 0 : m;
    px[line0 + x] = v0;
    let v1 = ((px[line1 + x] | 0) + ((g1 + g2) >> 6)) | 0;
    if ((v1 & ~m) !== 0) v1 = v1 < 0 ? 0 : m;
    px[line1 + x] = v1;
    let v2 = ((px[line2 + x] | 0) + ((g1 - g2) >> 6)) | 0;
    if ((v2 & ~m) !== 0) v2 = v2 < 0 ? 0 : m;
    px[line2 + x] = v2;
    let v3 = ((px[line3 + x] | 0) + ((g0 - g3) >> 6)) | 0;
    if ((v3 & ~m) !== 0) v3 = v3 < 0 ? 0 : m;
    px[line3 + x] = v3;
  }
}

/** An 8x8 block, of 64 coefficients. */
export function addBlock8x8(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  max: number,
): void {
  const m = max | 0;
  const s = step | 0;
  const from = coeffAt | 0;
  // The rows, from the last up, in place; rows of zeros stay as they are.
  let below = 0;
  for (let y = 7; y >= 0; y--) {
    const c = (from + y * 8) | 0;
    const d0 = coeffs[c] | 0;
    const d1 = coeffs[c + 1] | 0;
    const d2 = coeffs[c + 2] | 0;
    const d3 = coeffs[c + 3] | 0;
    const d4 = coeffs[c + 4] | 0;
    const d5 = coeffs[c + 5] | 0;
    const d6 = coeffs[c + 6] | 0;
    const d7 = coeffs[c + 7] | 0;
    const rest = d1 | d2 | d3 | d4 | d5 | d6 | d7;
    if (rest === 0) {
      if (y === 0 && below === 0) {
        coeffs[c] = 0;
        addFlat(px, at, s, 8, (d0 + 32) >> 6, m);
        return;
      }
      below |= d0;
      if (d0 !== 0) for (let i = 1; i < 8; i++) coeffs[c + i] = d0;
      continue;
    }
    below |= rest;
    const e0 = (d0 + d4) | 0;
    const e1 = (d5 - d3 - d7 - (d7 >> 1)) | 0;
    const e2 = (d0 - d4) | 0;
    const e3 = (d1 + d7 - d3 - (d3 >> 1)) | 0;
    const e4 = ((d2 >> 1) - d6) | 0;
    const e5 = (d7 - d1 + d5 + (d5 >> 1)) | 0;
    const e6 = (d2 + (d6 >> 1)) | 0;
    const e7 = (d3 + d5 + d1 + (d1 >> 1)) | 0;
    const f0 = (e0 + e6) | 0;
    const f1 = (e1 + (e7 >> 2)) | 0;
    const f2 = (e2 + e4) | 0;
    const f3 = (e3 + (e5 >> 2)) | 0;
    const f4 = (e2 - e4) | 0;
    const f5 = ((e3 >> 2) - e5) | 0;
    const f6 = (e0 - e6) | 0;
    const f7 = (e7 - (e1 >> 2)) | 0;
    coeffs[c] = f0 + f7;
    coeffs[c + 1] = f2 + f5;
    coeffs[c + 2] = f4 + f3;
    coeffs[c + 3] = f6 + f1;
    coeffs[c + 4] = f6 - f1;
    coeffs[c + 5] = f4 - f3;
    coeffs[c + 6] = f2 - f5;
    coeffs[c + 7] = f0 - f7;
  }
  // The columns: the same, and into the picture.
  const line0 = at | 0;
  const line1 = (line0 + s) | 0;
  const line2 = (line1 + s) | 0;
  const line3 = (line2 + s) | 0;
  const line4 = (line3 + s) | 0;
  const line5 = (line4 + s) | 0;
  const line6 = (line5 + s) | 0;
  const line7 = (line6 + s) | 0;
  for (let x = 0; x < 8; x++) {
    const c = (from + x) | 0;
    const g0 = coeffs[c] | 0;
    const g1 = coeffs[c + 8] | 0;
    const g2 = coeffs[c + 16] | 0;
    const g3 = coeffs[c + 24] | 0;
    const g4 = coeffs[c + 32] | 0;
    const g5 = coeffs[c + 40] | 0;
    const g6 = coeffs[c + 48] | 0;
    const g7 = coeffs[c + 56] | 0;
    coeffs[c] = 0;
    coeffs[c + 8] = 0;
    coeffs[c + 16] = 0;
    coeffs[c + 24] = 0;
    coeffs[c + 32] = 0;
    coeffs[c + 40] = 0;
    coeffs[c + 48] = 0;
    coeffs[c + 56] = 0;
    // (With what rounds them all.)
    const h0 = (g0 + g4 + 32) | 0;
    const h1 = (g5 - g3 - g7 - (g7 >> 1)) | 0;
    const h2 = (g0 - g4 + 32) | 0;
    const h3 = (g1 + g7 - g3 - (g3 >> 1)) | 0;
    const h4 = ((g2 >> 1) - g6) | 0;
    const h5 = (g7 - g1 + g5 + (g5 >> 1)) | 0;
    const h6 = (g2 + (g6 >> 1)) | 0;
    const h7 = (g3 + g5 + g1 + (g1 >> 1)) | 0;
    const k0 = (h0 + h6) | 0;
    const k1 = (h1 + (h7 >> 2)) | 0;
    const k2 = (h2 + h4) | 0;
    const k3 = (h3 + (h5 >> 2)) | 0;
    const k4 = (h2 - h4) | 0;
    const k5 = ((h3 >> 2) - h5) | 0;
    const k6 = (h0 - h6) | 0;
    const k7 = (h7 - (h1 >> 2)) | 0;
    let v0 = ((px[line0 + x] | 0) + ((k0 + k7) >> 6)) | 0;
    if ((v0 & ~m) !== 0) v0 = v0 < 0 ? 0 : m;
    px[line0 + x] = v0;
    let v1 = ((px[line1 + x] | 0) + ((k2 + k5) >> 6)) | 0;
    if ((v1 & ~m) !== 0) v1 = v1 < 0 ? 0 : m;
    px[line1 + x] = v1;
    let v2 = ((px[line2 + x] | 0) + ((k4 + k3) >> 6)) | 0;
    if ((v2 & ~m) !== 0) v2 = v2 < 0 ? 0 : m;
    px[line2 + x] = v2;
    let v3 = ((px[line3 + x] | 0) + ((k6 + k1) >> 6)) | 0;
    if ((v3 & ~m) !== 0) v3 = v3 < 0 ? 0 : m;
    px[line3 + x] = v3;
    let v4 = ((px[line4 + x] | 0) + ((k6 - k1) >> 6)) | 0;
    if ((v4 & ~m) !== 0) v4 = v4 < 0 ? 0 : m;
    px[line4 + x] = v4;
    let v5 = ((px[line5 + x] | 0) + ((k4 - k3) >> 6)) | 0;
    if ((v5 & ~m) !== 0) v5 = v5 < 0 ? 0 : m;
    px[line5 + x] = v5;
    let v6 = ((px[line6 + x] | 0) + ((k2 - k5) >> 6)) | 0;
    if ((v6 & ~m) !== 0) v6 = v6 < 0 ? 0 : m;
    px[line6 + x] = v6;
    let v7 = ((px[line7 + x] | 0) + ((k0 - k7) >> 6)) | 0;
    if ((v7 & ~m) !== 0) v7 = v7 < 0 ? 0 : m;
    px[line7 + x] = v7;
  }
}

/**
 * A lossless block, 4x4 or 8x8 (`size`): the "coefficients" are the
 * residual itself. `direction`: the sums of 8.5.15, 0 vertical (each
 * line adds to the one before), 1 horizontal, -1 none.
 */
export function addLossless(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  size: number,
  direction: number,
  max: number,
): void {
  const m = max | 0;
  for (let y = 0; y < size; y++) {
    const line = (at + Math.imul(y, step)) | 0;
    const from = (coeffAt + y * size) | 0;
    let sum = 0;
    for (let x = 0; x < size; x++) {
      let r = coeffs[from + x] | 0;
      if (direction === 1) {
        sum = (sum + r) | 0;
        r = sum;
      } else if (direction === 0 && y > 0) {
        // What it adds to is kept where the line before was.
        r = (r + coeffs[from + x - size]) | 0;
        coeffs[from + x - size] = 0;
      }
      coeffs[from + x] = direction === 0 && y + 1 < size ? r : 0;
      let v = ((px[line + x] | 0) + r) | 0;
      if ((v & ~m) !== 0) v = v < 0 ? 0 : m;
      px[line + x] = v;
    }
  }
}

/** The running sums of `addLosslessPlane`'s columns. */
const SUMS = new Int32Array(16);

/**
 * A lossless plane of a macroblock, Intra_16x16's or chroma's, `width` *
 * `height` (16x16, 8x8, 8x16), made of 4x4 blocks in `coeffs` in the order
 * they're coded (16x16's by blk; chroma's two a row), its sums going over
 * the whole of it. `direction` as above.
 */
export function addLosslessPlane(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  width: number,
  height: number,
  direction: number,
  max: number,
): void {
  const m = max | 0;
  for (let x = 0; x < 16; x++) SUMS[x] = 0;
  for (let y = 0; y < height; y++) {
    const line = (at + Math.imul(y, step)) | 0;
    const by = y >> 2;
    let sum = 0;
    for (let x = 0; x < width; x++) {
      const bx = x >> 2;
      const block =
        width === 16
          ? (bx & 1) | ((by & 1) << 1) | ((bx & 2) << 1) | ((by & 2) << 2)
          : by * 2 + bx;
      const from = (coeffAt + block * 16 + (y & 3) * 4 + (x & 3)) | 0;
      let r = coeffs[from] | 0;
      coeffs[from] = 0;
      if (direction === 1) {
        sum = (sum + r) | 0;
        r = sum;
      } else if (direction === 0) {
        r = (r + SUMS[x]) | 0;
        SUMS[x] = r;
      }
      let v = ((px[line + x] | 0) + r) | 0;
      if ((v & ~m) !== 0) v = v < 0 ? 0 : m;
      px[line + x] = v;
    }
  }
}

/** A plane of an I_PCM macroblock: `coeffs` has its samples, raster, `width` a line. */
export function putPcm(
  px: Uint16Array,
  at: number,
  step: number,
  coeffs: Int32Array,
  coeffAt: number,
  width: number,
  height: number,
): void {
  const w = width | 0;
  for (let y = 0; y < height; y++) {
    const line = (at + Math.imul(y, step)) | 0;
    const from = (coeffAt + y * w) | 0;
    for (let x = 0; x < w; x++) {
      px[line + x] = coeffs[from + x];
      coeffs[from + x] = 0;
    }
  }
}
