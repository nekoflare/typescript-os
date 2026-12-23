// The transforms of DC coefficients.
//
// `dc` from `dcAt` on has the levels as the parser left them (context.ts);
// each function writes the scaled results into entry 0 of their blocks in
// `coeffs` (at coeffAt + 16 * block) and sets the levels it read to 0. It
// returns which blocks got one that isn't 0, a bit each, as `MbInfo.coded`.
//
// `scale` being LevelScale4x4(qP % 6, 0, 0) << (qP / 6), the two cases of
// each scaling (qP from 36 on, and below) are one: a shift to the left by
// n - 6 is one by n, then 6 to the right, whose rounding does nothing.

/** Where the DC level read at index k goes: blocks of 4:2:2's chroma, two a row (8-305). */
const BLOCK_422 = new Uint8Array([0, 2, 1, 4, 6, 3, 5, 7]);

/** Intra_16x16's sixteen (8.5.10): `dc` raster by blocks (b4), blocks in `coeffs` by blk. `scale`: `Context.dcScale`. */
export function transformDc16(
  dc: Int32Array,
  dcAt: number,
  coeffs: Int32Array,
  coeffAt: number,
  scale: number,
): number {
  const k = scale | 0;
  let some = 0;
  // The matrix of 8-320 on both sides: the columns first, in place, ...
  for (let i = 0; i < 4; i++) {
    const at = (dcAt + i) | 0;
    const c0 = dc[at] | 0;
    const c1 = dc[at + 4] | 0;
    const c2 = dc[at + 8] | 0;
    const c3 = dc[at + 12] | 0;
    const a = (c0 + c1) | 0;
    const b = (c2 + c3) | 0;
    const c = (c0 - c1) | 0;
    const d = (c2 - c3) | 0;
    dc[at] = a + b;
    dc[at + 4] = a - b;
    dc[at + 8] = c - d;
    dc[at + 12] = c + d;
  }
  // ... then each row, whose four blocks are blk 0, 1, 4, 5 on from its first.
  for (let i = 0; i < 4; i++) {
    const at = (dcAt + i * 4) | 0;
    const to = (coeffAt + ((i & 1) * 2 + (i >> 1) * 8) * 16) | 0;
    const c0 = dc[at] | 0;
    const c1 = dc[at + 1] | 0;
    const c2 = dc[at + 2] | 0;
    const c3 = dc[at + 3] | 0;
    dc[at] = 0;
    dc[at + 1] = 0;
    dc[at + 2] = 0;
    dc[at + 3] = 0;
    const a = (c0 + c1) | 0;
    const b = (c2 + c3) | 0;
    const c = (c0 - c1) | 0;
    const d = (c2 - c3) | 0;
    const v0 = (Math.imul(a + b, k) + 32) >> 6;
    const v1 = (Math.imul(a - b, k) + 32) >> 6;
    const v2 = (Math.imul(c - d, k) + 32) >> 6;
    const v3 = (Math.imul(c + d, k) + 32) >> 6;
    coeffs[to] = v0;
    coeffs[to + 16] = v1;
    coeffs[to + 64] = v2;
    coeffs[to + 80] = v3;
    let four = 0;
    if (v0 !== 0) four = 1;
    if (v1 !== 0) four |= 2;
    if (v2 !== 0) four |= 4;
    if (v3 !== 0) four |= 8;
    some |= four << (i * 4);
  }
  return some;
}

/** 4:2:0's four (8.5.11), in the order they're read. */
export function transformDc420(
  dc: Int32Array,
  dcAt: number,
  coeffs: Int32Array,
  coeffAt: number,
  scale: number,
): number {
  const c0 = dc[dcAt] | 0;
  const c1 = dc[dcAt + 1] | 0;
  const c2 = dc[dcAt + 2] | 0;
  const c3 = dc[dcAt + 3] | 0;
  dc[dcAt] = 0;
  dc[dcAt + 1] = 0;
  dc[dcAt + 2] = 0;
  dc[dcAt + 3] = 0;
  const a = (c0 + c2) | 0;
  const b = (c1 + c3) | 0;
  const c = (c0 - c2) | 0;
  const d = (c1 - c3) | 0;
  const v0 = Math.imul(a + b, scale) >> 5;
  const v1 = Math.imul(a - b, scale) >> 5;
  const v2 = Math.imul(c + d, scale) >> 5;
  const v3 = Math.imul(c - d, scale) >> 5;
  coeffs[coeffAt] = v0;
  coeffs[coeffAt + 16] = v1;
  coeffs[coeffAt + 32] = v2;
  coeffs[coeffAt + 48] = v3;
  let some = 0;
  if (v0 !== 0) some = 1;
  if (v1 !== 0) some |= 2;
  if (v2 !== 0) some |= 4;
  if (v3 !== 0) some |= 8;
  return some;
}

/** 4:2:2's eight, in the order they're read (equation 8-305 says where each goes). `scale` is QP'C,dc's. */
export function transformDc422(
  dc: Int32Array,
  dcAt: number,
  coeffs: Int32Array,
  coeffAt: number,
  scale: number,
): number {
  const k = scale | 0;
  let some = 0;
  for (let column = 0; column < 2; column++) {
    // 8-325's right matrix: the sums of its two columns, and the differences.
    const sign = 1 - 2 * column;
    const c0 = (dc[dcAt] + Math.imul(dc[dcAt + 2], sign)) | 0;
    const c1 = (dc[dcAt + 1] + Math.imul(dc[dcAt + 5], sign)) | 0;
    const c2 = (dc[dcAt + 3] + Math.imul(dc[dcAt + 6], sign)) | 0;
    const c3 = (dc[dcAt + 4] + Math.imul(dc[dcAt + 7], sign)) | 0;
    // Its left one, and the scaling.
    const a = (c0 + c1) | 0;
    const b = (c2 + c3) | 0;
    const c = (c0 - c1) | 0;
    const d = (c2 - c3) | 0;
    for (let row = 0; row < 4; row++) {
      let v = (a + b) | 0;
      if (row === 1) v = (a - b) | 0;
      else if (row === 2) v = (c - d) | 0;
      else if (row === 3) v = (c + d) | 0;
      v = (Math.imul(v, k) + 32) >> 6;
      const block = row * 2 + column;
      coeffs[coeffAt + block * 16] = v;
      if (v !== 0) some |= 1 << block;
    }
  }
  for (let i = 0; i < 8; i++) dc[dcAt + i] = 0;
  return some;
}

/** Lossless macroblocks': only put in their places. `count`: 16 (Intra_16x16), 8 (4:2:2) or 4 (4:2:0). */
export function placeDc(
  dc: Int32Array,
  dcAt: number,
  coeffs: Int32Array,
  coeffAt: number,
  count: number,
): void {
  for (let k = 0; k < count; k++) {
    // b4 to blk: the middle two bits change places.
    const block =
      count === 16
        ? (k & 9) | ((k & 2) << 1) | ((k & 4) >> 1)
        : count === 8
          ? BLOCK_422[k]
          : k;
    coeffs[coeffAt + block * 16] = dc[dcAt + k];
    dc[dcAt + k] = 0;
  }
}
