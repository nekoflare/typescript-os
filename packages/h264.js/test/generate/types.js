// Macroblock types as numbers and what they mean (Tables 7-13, 7-14, 7-17
// and 7-18), and where blocks are.

/** Table 7-14's 1 to 21, and 7-13's 0 to 2: [the partitions' width, height, and each one's lists (1: 0, 2: 1, 3: both)]. */
export const P_TYPES = [
  [16, 16, [1]],
  [16, 8, [1, 1]],
  [8, 16, [1, 1]],
];
const PAIRS = [
  [1, 1],
  [2, 2],
  [1, 2],
  [2, 1],
  [1, 3],
  [2, 3],
  [3, 1],
  [3, 2],
  [3, 3],
];
export const B_TYPES = [
  null,
  [16, 16, [1]],
  [16, 16, [2]],
  [16, 16, [3]],
  ...PAIRS.flatMap((p) => [
    [16, 8, p],
    [8, 16, p],
  ]),
];

/** sub_mb_type: [width, height, lists]; null: direct. */
const P_SUB = [
  [8, 8, 1],
  [8, 4, 1],
  [4, 8, 1],
  [4, 4, 1],
];
const B_SUB = [
  null,
  [8, 8, 1],
  [8, 8, 2],
  [8, 8, 3],
  [8, 4, 1],
  [4, 8, 1],
  [8, 4, 2],
  [4, 8, 2],
  [8, 4, 3],
  [4, 8, 3],
  [4, 4, 1],
  [4, 4, 2],
  [4, 4, 3],
];
export const subInter = (type, number) =>
  (type === "P" ? P_SUB : B_SUB)[number];

/** luma4x4BlkIdx to where it is, in samples. */
export const BLOCK_AT = Array.from({ length: 16 }, (_, i) => [
  ((i & 1) + ((i >> 2) & 1) * 2) * 4,
  (((i >> 1) & 1) + ((i >> 3) & 1) * 2) * 4,
]);
/** And back. */
export const blockAt = (x, y) =>
  ((x >> 2) & 1) | (((y >> 2) & 1) << 1) | ((x >> 3) << 2) | ((y >> 3) << 3);
