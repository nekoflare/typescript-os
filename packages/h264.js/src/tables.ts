// Where blocks are in a macroblock, and in which order. (Loops over these
// read them as parameters, or have a copy in their own file: see the rules
// in context.ts.)
//
// Two numberings of a macroblock's sixteen 4x4 blocks are in use, never
// mixed under one name:
//
//   blk  the specification's luma4x4BlkIdx, the order they're coded in:
//        four by four, the 8x8 block they're in being blk >> 2
//   b4   raster: x + 4 * y, x and y counted in blocks
//
//   blk  0  1  4  5     b4  0  1  2  3
//        2  3  6  7         4  5  6  7
//        8  9 12 13         8  9 10 11
//       10 11 14 15        12 13 14 15
//
// 8x8 blocks (b8) are the same in both. Chroma's 4x4 blocks (4:2:0's four,
// 4:2:2's eight) are numbered raster, two a row, in the coded order as well.

/** blk to b4 (and back: it's its own inverse). */
export const BLK_TO_B4 = new Uint8Array([
  0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15,
]);

/** b4 to the 8x8 block it's in. */
export const B4_TO_B8 = new Uint8Array([
  0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3,
]);

/** b8 to the first (top left) b4 in it. */
export const B8_TO_B4 = new Uint8Array([0, 2, 8, 10]);

/** The scans: from a coefficient's index to its place in the block, raster (x + 4 * y, or x + 8 * y), x the horizontal frequency (Tables 8-13 and 8-14). */
export const ZIGZAG_4X4 = new Uint8Array([
  0, 1, 4, 8, 5, 2, 3, 6, 9, 12, 13, 10, 7, 11, 14, 15,
]);
export const FIELD_4X4 = new Uint8Array([
  0, 4, 1, 8, 12, 5, 9, 13, 2, 6, 10, 14, 3, 7, 11, 15,
]);
export const ZIGZAG_8X8 = new Uint8Array([
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40,
  48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29,
  22, 15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54,
  47, 55, 62, 63,
]);
export const FIELD_8X8 = new Uint8Array([
  0, 8, 16, 1, 9, 24, 32, 17, 2, 25, 40, 48, 56, 33, 10, 3, 18, 41, 49, 57, 26,
  11, 4, 19, 34, 42, 50, 58, 27, 12, 5, 20, 35, 43, 51, 59, 28, 13, 6, 21, 36,
  44, 52, 60, 29, 14, 22, 37, 45, 53, 61, 30, 7, 15, 38, 46, 54, 62, 23, 31, 39,
  47, 55, 63,
]);

/** Coefficients kept in the order they're read: chroma DC's. */
export const IN_ORDER = new Uint8Array([
  0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
]);

/** QPC of qPI from 30 on (Table 8-15); below, it's qPI itself. */
export const CHROMA_QP = new Uint8Array([
  29, 30, 31, 32, 32, 33, 34, 34, 35, 35, 36, 36, 37, 37, 37, 38, 38, 38, 39,
  39, 39, 39,
]);
