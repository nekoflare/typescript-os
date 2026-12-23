// The scaling matrices as sequence and picture parameter sets have them:
// scaling_list( ) (7.3.2.1.1.1), the default lists (Tables 7-3 and 7-4),
// and what stands for lists that aren't there (Table 7-2). For sps.ts and
// pps.ts.
import { readBit, readSe } from "./bits.js";

/** Default_4x4_Intra, Default_4x4_Inter: in zigzag order, as all lists here. */
const DEFAULT4_INTRA = new Uint8Array([
  6, 13, 13, 20, 20, 20, 28, 28, 28, 28, 32, 32, 32, 37, 37, 42,
]);
const DEFAULT4_INTER = new Uint8Array([
  10, 14, 14, 20, 20, 20, 24, 24, 24, 24, 27, 27, 27, 30, 30, 34,
]);
/** Default_8x8_Intra, Default_8x8_Inter. */
const DEFAULT8_INTRA = new Uint8Array([
  6, 10, 10, 13, 11, 13, 16, 16, 16, 16, 18, 18, 18, 18, 18, 23, 23, 23, 23, 23,
  23, 25, 25, 25, 25, 25, 25, 25, 27, 27, 27, 27, 27, 27, 27, 27, 29, 29, 29,
  29, 29, 29, 29, 31, 31, 31, 31, 31, 31, 33, 33, 33, 33, 33, 36, 36, 36, 36,
  38, 38, 38, 40, 40, 42,
]);
const DEFAULT8_INTER = new Uint8Array([
  9, 13, 13, 15, 13, 15, 17, 17, 17, 17, 19, 19, 19, 19, 19, 21, 21, 21, 21, 21,
  21, 22, 22, 22, 22, 22, 22, 22, 24, 24, 24, 24, 24, 24, 24, 24, 25, 25, 25,
  25, 25, 25, 25, 27, 27, 27, 27, 27, 27, 28, 28, 28, 28, 28, 30, 30, 30, 30,
  32, 32, 32, 33, 33, 35,
]);

/**
 * What follows seq_scaling_matrix_present_flag or
 * pic_scaling_matrix_present_flag where that's 1: for each of the first
 * `count` lists (6 + 2, 6 + 6 in 4:4:4; a PPS without
 * transform_8x8_mode_flag has only the 6) the flag that says whether it's
 * there, and the list. All twelve are set, into `lists4` and `lists8`,
 * which are laid out as `Sps.scaling4` and `scaling8`: those that aren't
 * there by the fall-back rule.
 *
 * `base4` and `base8`: null for rule A (an SPS's lists; a PPS's whose
 * SPS has no matrix), or the SPS's lists for rule B. False if a
 * delta_scale is out of range.
 */
export function readScalingLists(
  data: Uint8Array,
  bits: Int32Array,
  count: number,
  lists4: Uint8Array,
  lists8: Uint8Array,
  base4: Uint8Array | null,
  base8: Uint8Array | null,
): boolean {
  for (let i = 0; i < 12; i++) {
    const big = i >= 6;
    const size = big ? 64 : 16;
    const lists = big ? lists8 : lists4;
    const at = (big ? i - 6 : i) * size;
    const usual = big
      ? (i & 1) === 0
        ? DEFAULT8_INTRA
        : DEFAULT8_INTER
      : i < 3
        ? DEFAULT4_INTRA
        : DEFAULT4_INTER;
    if (i < count && readBit(data, bits) !== 0) {
      const read = readList(data, bits, lists, at, size);
      if (read < 0) return false;
      if (read === 0) lists.set(usual, at);
      continue;
    }
    // Not there. The first list of each kind (Y's) falls back to the
    // default or the SPS's, the others to the one before of their kind.
    const base = big ? base8 : base4;
    if (big ? i < 8 : i % 3 === 0) {
      if (base === null) lists.set(usual, at);
      else lists.set(base.subarray(at, at + size), at);
    } else {
      const from = big ? at - 2 * size : at - size;
      lists.copyWithin(at, from, from + size);
    }
  }
  return true;
}

/** scaling_list( ): 1; 0 if it only says to use the default one; -1 if it's damaged. */
function readList(
  data: Uint8Array,
  bits: Int32Array,
  lists: Uint8Array,
  at: number,
  size: number,
): number {
  let last = 8;
  let next = 8;
  for (let j = 0; j < size; j++) {
    if (next !== 0) {
      const delta = readSe(data, bits);
      if (delta < -128 || delta > 127) return -1;
      next = (last + delta + 256) & 255;
      if (j === 0 && next === 0) return 0;
    }
    if (next !== 0) last = next;
    lists[at + j] = last;
  }
  return 1;
}
