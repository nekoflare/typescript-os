// Macroblock types: what the numbers in the stream mean (Tables 7-11, 7-13,
// 7-14, 7-17 and 7-18), as flags and as what each 8x8 block does.
import type { Context } from "./context.js";

/** A macroblock's type and what else is asked about it and its neighbours, as bits: `Context.type`, `Picture.mbType`. */
export const enum Mb {
  /** Intra_4x4, or Intra_8x8 if `T8X8` is set too. */
  I_NXN = 0x1,
  I_16X16 = 0x2,
  I_PCM = 0x4,
  INTRA = 0x7,
  /** Inter: how it's partitioned. Exactly one of these, skipped and direct ones too (P_Skip P16X16; B_Skip and B_Direct_16x16 P8X8). */
  P16X16 = 0x10,
  /** Two partitions, one above the other. */
  P16X8 = 0x20,
  /** Two side by side. */
  P8X16 = 0x40,
  P8X8 = 0x80,
  INTER = 0xf0,
  /** P_Skip or B_Skip. */
  SKIP = 0x100,
  /** B_Skip or B_Direct_16x16: all four 8x8 blocks are direct (`Context.subPred` is `Pred.DIRECT` in each). */
  DIRECT = 0x200,
  /** P_8x8ref0: its reference indices aren't there, but 0. */
  REF0 = 0x400,
  /** transform_size_8x8_flag. */
  T8X8 = 0x800,
  /** A field macroblock: of a field picture, or with mb_field_decoding_flag. */
  FIELD = 0x1000,
  /** An inter macroblock of a B slice (its type is one of Table 7-14's). */
  B = 0x2000,
  /**
   * For the loop filter, which has less to compare then; both may be missing
   * where they could be set. All of an inter macroblock has the same motion,
   * whatever its partitions; each of its 8x8 blocks has one motion.
   */
  ONE_MOTION = 0x4000,
  MOTION_8X8 = 0x8000,
}

/** Which lists a partition is predicted from: `Context.subPred`. */
export const enum Pred {
  L0 = 1,
  L1 = 2,
  BI = 3,
  /** Direct: `deriveMotion` finds its references and motion vectors. */
  DIRECT = 4,
}

/** How an 8x8 block of a P8X8 macroblock is partitioned: `Context.subShape`. */
export const enum Sub {
  S8X8 = 0,
  /** Two, one above the other. */
  S8X4 = 1,
  /** Two side by side. */
  S4X8 = 2,
  S4X4 = 3,
}

/** Table 7-14's types 1 to 21: the shape, and the prediction of the first and the second partition. */
const B_SHAPE = new Uint8Array([
  0, 0x10, 0x10, 0x10, 0x20, 0x40, 0x20, 0x40, 0x20, 0x40, 0x20, 0x40, 0x20,
  0x40, 0x20, 0x40, 0x20, 0x40, 0x20, 0x40, 0x20, 0x40,
]);
const B_PRED0 = new Uint8Array([
  0, 1, 2, 3, 1, 1, 2, 2, 1, 1, 2, 2, 1, 1, 2, 2, 3, 3, 3, 3, 3, 3,
]);
const B_PRED1 = new Uint8Array([
  0, 1, 2, 3, 1, 1, 2, 2, 2, 2, 1, 1, 3, 3, 3, 3, 1, 1, 2, 2, 3, 3,
]);

/** Table 7-18's: the prediction and the shape. */
const B_SUB_PRED = new Uint8Array([4, 1, 2, 3, 1, 1, 2, 2, 3, 3, 1, 2, 3]);
const B_SUB_SHAPE = new Uint8Array([3, 0, 0, 0, 1, 2, 1, 2, 1, 2, 3, 3, 3]);

/**
 * An I macroblock of type `t` (0 to 25: in a P slice mb_type - 5, in a B
 * slice mb_type - 23): sets `ctx.type`, and for I_16x16 `ctx.i16Mode` and
 * `ctx.cbp`. `T8X8` is the parser's to add. False if there's no such type.
 */
export function setIntraType(ctx: Context, t: number): boolean {
  if (t < 0 || t > 25) return false;
  if (t === 0) ctx.type = Mb.I_NXN | ctx.fieldBit;
  else if (t === 25) ctx.type = Mb.I_PCM | ctx.fieldBit;
  else {
    const k = (t - 1) | 0;
    ctx.type = Mb.I_16X16 | ctx.fieldBit;
    ctx.i16Mode = k & 3;
    ctx.cbp = (((k >> 2) % 3) << 4) | (k >= 12 ? 15 : 0);
  }
  return true;
}

/** (Quicker than `fill` in jsosc's runtime, for so few.) */
function setFour(a: Int8Array, v: number): void {
  a[0] = v;
  a[1] = v;
  a[2] = v;
  a[3] = v;
}

/** A P macroblock of type `t` (0 to 4): sets `ctx.type`, `ctx.subPred` and `ctx.subShape` (the sub-macroblocks' shapes follow by `setSubTypeP`). */
export function setTypeP(ctx: Context, t: number): boolean {
  if (t < 0 || t > 4) return false;
  ctx.type =
    (t < 3 ? Mb.P16X16 << t : t === 3 ? Mb.P8X8 : Mb.P8X8 | Mb.REF0) |
    ctx.fieldBit;
  setFour(ctx.subPred, Pred.L0);
  setFour(ctx.subShape, Sub.S8X8);
  return true;
}

/** A B macroblock of type `t` (0 to 22), likewise. */
export function setTypeB(ctx: Context, t: number): boolean {
  if (t < 0 || t > 22) return false;
  const pred = ctx.subPred;
  setFour(ctx.subShape, Sub.S8X8);
  if (t === 0) {
    ctx.type = Mb.P8X8 | Mb.DIRECT | Mb.B | ctx.fieldBit;
    setFour(pred, Pred.DIRECT);
  } else if (t === 22) {
    ctx.type = Mb.P8X8 | Mb.B | ctx.fieldBit;
  } else {
    const shape = B_SHAPE[t];
    const first = B_PRED0[t];
    const second = B_PRED1[t];
    ctx.type = shape | Mb.B | ctx.fieldBit;
    pred[0] = first;
    pred[1] = shape === Mb.P8X16 ? second : first;
    pred[2] = shape === Mb.P16X8 ? second : first;
    pred[3] = second;
  }
  return true;
}

/** sub_mb_type `t` (0 to 3) of the 8x8 block `b8` of a P macroblock. */
export function setSubTypeP(ctx: Context, b8: number, t: number): boolean {
  if (t < 0 || t > 3) return false;
  ctx.subShape[b8] = t;
  return true;
}

/** sub_mb_type `t` (0 to 12) of the 8x8 block `b8` of a B macroblock. */
export function setSubTypeB(ctx: Context, b8: number, t: number): boolean {
  if (t < 0 || t > 12) return false;
  ctx.subPred[b8] = B_SUB_PRED[t];
  ctx.subShape[b8] = B_SUB_SHAPE[t];
  return true;
}

/** Which 8x8 blocks are predicted from a list, a bit each. (Pred.L0 and L1 are bits; DIRECT is another.) */
export function usersOf(pred: Int8Array, list: number): number {
  return (
    ((pred[0] >> list) & 1) |
    (((pred[1] >> list) & 1) << 1) |
    (((pred[2] >> list) & 1) << 2) |
    (((pred[3] >> list) & 1) << 3)
  );
}

/** Set the reference index of the partition that starts at `b8`, `at` being the list's first in the macroblock. */
export function keepRef(
  ref: Int8Array,
  at: number,
  b8: number,
  shape: number,
  value: number,
): void {
  const first = (at + b8) | 0;
  ref[first] = value;
  if ((shape & (Mb.P16X16 | Mb.P16X8)) !== 0) ref[first + 1] = value;
  if ((shape & (Mb.P16X16 | Mb.P8X16)) !== 0) ref[first + 2] = value;
  if (shape === Mb.P16X16) ref[first + 3] = value;
}
