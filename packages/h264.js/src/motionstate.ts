/**
 * What motion.ts and samples/inter.ts keep: made by `startSliceMotion` for
 * a slice, but for `whole`, which is of a macroblock. Nobody
 * else reads it.
 *
 * A "variant" is whose picture order counts are meant: 0 frame macroblocks,
 * and all of a field picture's; 1 and 2 the top and the bottom field
 * macroblocks of MBAFF frames, whose reference indices count fields.
 */
export class MotionState {
  /** Implicit weights: w1 of [variant * 1024 + refIdxL0 * 32 + refIdxL1]; w0 is 64 less that. Set where `weighting` is 2. */
  readonly implicit = new Int16Array(3 * 1024);
  /** Temporal direct prediction's DistScaleFactor: [variant * 32 + refIdxL0]. 256, which leaves a vector as it is and makes list 1's 0, where nothing's scaled (8-195). */
  readonly scale = new Int32Array(3 * 32);
  /** Explicit weights that leave a prediction as it is: 1 for [list * 32 + the reference's index in the list]. Two such are averaged. Set where `weighting` is 1. */
  readonly plain = new Uint8Array(64);
  /** 0: predictions are used as they are, and two averaged; 1: explicit weights; 2: implicit ones, where there are two. */
  weighting = 0;
  /** Where the co-located picture is a pair of fields, or its macroblock a field one, and this one is a frame's: 1 if it's the bottom field that's looked at (8-182, Table 8-6). */
  colBottom = 0;
  /** RefPicList1[0] is a short-term reference: colZeroFlag needs that. */
  colShort = 0;
  /** direct_8x8_inference_flag. */
  inference = 0;
  /** 1 if all of a direct macroblock has the same motion: it's predicted as one block then. */
  whole = 0;
}
