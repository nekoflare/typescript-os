// The macroblock layer in CABAC (7.3.5, 9.3).
//
// The loop calls startCabac, and then for each macroblock readSkipFlag (P
// and B slices), readFieldFlag (where MBAFF has one), readMacroblockCabac
// (if it isn't skipped) and readEndOfSlice.
//
// THE ENGINE. The specification's has codIRange and a 9-bit codIOffset,
// into which every renormalisation shifts bits. Here the bits to come are
// in the same register already: `value` is codIOffset with `bits` more bits
// after it, so what it's compared with is range << bits, and to renormalise
// is to make `bits` less. When that would be negative, 16 more bits are
// taken from the data; it's 0 to 15 between bins, and `value` below 2^25.
// A bin is decoded without branches (whether it's the less probable symbol
// is what processors can't foresee): `lps` is -1 if it is, else 0.
//
// The same few lines are written out again in `readBlock`, where the
// registers are locals: it's the decoder's hottest loop.
import {
  CONTEXTS_0,
  CONTEXTS_1,
  CONTEXTS_2,
  CONTEXTS_I,
} from "./cabac-tables.js";
import { Bits, type Context } from "./context.js";
import { Damage } from "./errors.js";
import {
  keepRef,
  Mb,
  Pred,
  setIntraType,
  setSubTypeB,
  setSubTypeP,
  setTypeB,
  setTypeP,
  Sub,
  usersOf,
} from "./mbtypes.js";
import { SliceType } from "./params.js";
import { addQpDelta } from "./quant.js";

/** `CabacState.engine`. */
const enum Reg {
  /** codIRange: 256 to 510. */
  RANGE = 0,
  VALUE = 1,
  BITS = 2,
  /** The next byte of the data to be taken into VALUE. */
  POS = 3,
  /** What POS can't be beyond in a slice that isn't damaged. (Reading goes on in the zeros after the data; no block starts there.) */
  END = 14,

  // What kind of residual blocks `readBlock` reads:

  /** The ctxIdx its significant_coeff_flag, last_significant_coeff_flag and coeff_abs_level_minus1 start from. */
  SIGNIFICANT = 4,
  LAST = 5,
  LEVEL = 6,
  /** Where its row of `SIGNIFICANT_AT` and `LAST_AT` starts. */
  MAP = 7,
  /** maxNumCoeff - 1. */
  COUNT = 8,
  /** Its first coefficient's index in the scan: 1 for AC blocks, else 0. */
  FIRST = 9,
  /** 5 + the most numDecodAbsLevelGt1 counts for: 4, or 3 for chroma DC. */
  GREATER = 10,
  /** Where its factors start; what's added to the products, and the shift. */
  FACTORS = 11,
  ROUND = 12,
  SHIFT = 13,
}

/** Bounds of what damaged data could make endless: Exp-Golomb suffixes have at most this order (2^24 is beyond any level). */
const enum Limit {
  ORDER = 24,
  QP_DELTA = 200,
}

/** Table 9-44: rangeTabLPS[pStateIdx * 4 + qCodIRangeIdx]. */
const RANGE_TAB_LPS = new Uint8Array([
  128, 176, 208, 240, 128, 167, 197, 227, 128, 158, 187, 216, 123, 150, 178,
  205, 116, 142, 169, 195, 111, 135, 160, 185, 105, 128, 152, 175, 100, 122,
  144, 166, 95, 116, 137, 158, 90, 110, 130, 150, 85, 104, 123, 142, 81, 99,
  117, 135, 77, 94, 111, 128, 73, 89, 105, 122, 69, 85, 100, 116, 66, 80, 95,
  110, 62, 76, 90, 104, 59, 72, 86, 99, 56, 69, 81, 94, 53, 65, 77, 89, 51, 62,
  73, 85, 48, 59, 69, 80, 46, 56, 66, 76, 43, 53, 63, 72, 41, 50, 59, 69, 39,
  48, 56, 65, 37, 45, 54, 62, 35, 43, 51, 59, 33, 41, 48, 56, 32, 39, 46, 53,
  30, 37, 43, 50, 29, 35, 41, 48, 27, 33, 39, 45, 26, 31, 37, 43, 24, 30, 35,
  41, 23, 28, 33, 39, 22, 27, 32, 37, 21, 26, 30, 35, 20, 24, 29, 33, 19, 23,
  27, 31, 18, 22, 26, 30, 17, 21, 25, 28, 16, 20, 23, 27, 15, 19, 22, 25, 14,
  18, 21, 24, 14, 17, 20, 23, 13, 16, 19, 22, 12, 15, 18, 21, 12, 14, 17, 20,
  11, 14, 16, 19, 11, 13, 15, 18, 10, 12, 15, 17, 10, 12, 14, 16, 9, 11, 13, 15,
  9, 11, 12, 14, 8, 10, 12, 14, 8, 9, 11, 13, 7, 9, 11, 12, 7, 9, 10, 12, 7, 8,
  10, 11, 6, 8, 9, 11, 6, 7, 9, 10, 6, 7, 8, 9, 2, 2, 2, 2,
]);

/** Table 9-45: transIdxLPS. (transIdxMPS is one more, up to 62.) */
const TRANS_IDX_LPS = new Uint8Array([
  0, 0, 1, 2, 2, 4, 4, 5, 6, 7, 8, 9, 9, 11, 11, 12, 13, 13, 15, 15, 16, 16, 18,
  18, 19, 19, 21, 21, 22, 22, 23, 24, 24, 25, 26, 26, 27, 27, 28, 29, 29, 30,
  30, 30, 31, 32, 32, 33, 33, 33, 34, 34, 35, 35, 35, 36, 36, 36, 37, 37, 37,
  38, 38, 63,
]);

/** codIRangeLPS: [state * 4 + ((codIRange >> 6) & 3)], the state packed as in `CabacState.states`. */
const RANGE_LPS = new Uint8Array(512);
/** The state after a bin: [state] if it was the more probable symbol, [128 + state] if not. */
const NEXT = new Uint8Array(256);
/** How far a range is to be shifted to be 256 or more: [range >> 3]. (The smallest is 6.) */
const SHIFT = new Uint8Array(64);

/** ctxIdxInc of significant_coeff_flag at each levelListIdx, a row of 64 for each `Kind` (9.3.3.1.3, Table 9-43). */
const SIGNIFICANT_AT = new Uint8Array(5 * 64);
/** And of last_significant_coeff_flag. */
const LAST_AT = new Uint8Array(5 * 64);

/** The rows of `SIGNIFICANT_AT` and `LAST_AT`, where each starts. */
const enum Kind {
  /** Blocks of up to 16 coefficients. */
  SMALL = 0,
  /** 8x8 blocks, of frame and of field macroblocks. */
  FRAME_8X8 = 64,
  FIELD_8X8 = 128,
  /** Chroma DC in 4:2:0 and in 4:2:2. */
  DC_420 = 192,
  DC_422 = 256,
}

const FRAME_SIGNIFICANT = new Uint8Array([
  0, 1, 2, 3, 4, 5, 5, 4, 4, 3, 3, 4, 4, 4, 5, 5, 4, 4, 4, 4, 3, 3, 6, 7, 7, 7,
  8, 9, 10, 9, 8, 7, 7, 6, 11, 12, 13, 11, 6, 7, 8, 9, 14, 10, 9, 8, 6, 11, 12,
  13, 11, 6, 9, 14, 10, 9, 11, 12, 13, 11, 14, 10, 12,
]);
const FIELD_SIGNIFICANT = new Uint8Array([
  0, 1, 1, 2, 2, 3, 3, 4, 5, 6, 7, 7, 7, 8, 4, 5, 6, 9, 10, 10, 8, 11, 12, 11,
  9, 9, 10, 10, 8, 11, 12, 11, 9, 9, 10, 10, 8, 11, 12, 11, 9, 9, 10, 10, 8, 13,
  13, 9, 9, 10, 10, 8, 13, 13, 9, 9, 10, 10, 14, 14, 14, 14, 14,
]);
const LAST_8X8 = new Uint8Array([
  0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2,
  2, 2, 2, 2, 2, 2, 3, 3, 3, 3, 3, 3, 3, 3, 4, 4, 4, 4, 4, 4, 4, 4, 5, 5, 5, 5,
  6, 6, 6, 6, 7, 7, 7, 7, 8, 8, 8,
]);

function makeTables(): void {
  for (let s = 0; s < 128; s++) {
    const p = s >> 1;
    const mps = s & 1;
    for (let q = 0; q < 4; q++) RANGE_LPS[s * 4 + q] = RANGE_TAB_LPS[p * 4 + q];
    NEXT[s] = (p < 62 ? p + 1 : p) * 2 + mps;
    NEXT[128 + s] = TRANS_IDX_LPS[p] * 2 + (p === 0 ? 1 - mps : mps);
  }
  for (let i = 0; i < 64; i++) SHIFT[i] = i === 0 ? 6 : Math.clz32(i) - 26;
  for (let i = 0; i < 16; i++) {
    SIGNIFICANT_AT[Kind.SMALL + i] = i;
    LAST_AT[Kind.SMALL + i] = i;
    SIGNIFICANT_AT[Kind.DC_420 + i] = Math.min(i, 2);
    LAST_AT[Kind.DC_420 + i] = Math.min(i, 2);
    SIGNIFICANT_AT[Kind.DC_422 + i] = Math.min(i >> 1, 2);
    LAST_AT[Kind.DC_422 + i] = Math.min(i >> 1, 2);
  }
  SIGNIFICANT_AT.set(FRAME_SIGNIFICANT, Kind.FRAME_8X8);
  SIGNIFICANT_AT.set(FIELD_SIGNIFICANT, Kind.FIELD_8X8);
  LAST_AT.set(LAST_8X8, Kind.FRAME_8X8);
  LAST_AT.set(LAST_8X8, Kind.FIELD_8X8);
}
makeTables();

// Where the contexts of each ctxBlockCat start (Tables 9-34, 9-40, 9-42):
// ctxIdxOffset + ctxIdxBlockCatOffset. 0 to 2 luma's DC, AC and 4x4 blocks,
// 3 and 4 chroma's DC and AC, 5 luma's 8x8; 6 to 8 and 9 Cb's as luma's,
// 10 to 12 and 13 Cr's (4:4:4).
const CODED = new Int32Array([
  85, 89, 93, 97, 101, 1012, 460, 464, 468, 1016, 472, 476, 480, 1020,
]);
const LEVEL = new Int32Array([
  227, 237, 247, 257, 266, 426, 952, 962, 972, 708, 982, 992, 1002, 766,
]);
/** Those of frame macroblocks, then from 14 on of field ones. */
const SIGNIFICANT = new Int32Array([
  105, 120, 134, 149, 152, 402, 484, 499, 513, 660, 528, 543, 557, 718, 277,
  292, 306, 321, 324, 436, 776, 791, 805, 675, 820, 835, 849, 733,
]);
const LAST = new Int32Array([
  166, 181, 195, 210, 213, 417, 572, 587, 601, 690, 616, 631, 645, 748, 338,
  353, 367, 382, 385, 451, 864, 879, 893, 699, 908, 923, 937, 757,
]);

/** The indices of a block's significant coefficients: `readBlock`'s. */
const FOUND = new Uint8Array(64);
/** Factors for levels that are kept as they are. */
const ONES = new Int32Array(16).fill(1);

/** blk's x and y in 4x4 blocks. */
const BLK_X = new Uint8Array([0, 1, 0, 1, 2, 3, 2, 3, 0, 1, 0, 1, 2, 3, 2, 3]);
const BLK_Y = new Uint8Array([0, 0, 1, 1, 0, 0, 1, 1, 2, 2, 3, 3, 2, 2, 3, 3]);

// ---- The engine

/** Initialise it (9.3.1.2): the data goes on at byte `pos`. */
function startEngine(e: Int32Array, data: Uint8Array, pos: number): void {
  e[Reg.RANGE] = 510;
  e[Reg.VALUE] = (data[pos] << 16) | (data[pos + 1] << 8) | data[pos + 2];
  e[Reg.BITS] = 15;
  e[Reg.POS] = pos + 3;
}

/**
 * DecodeDecision (9.3.3.2.1): a bin, by the context variable `ctxIdx`.
 * Where `bits` gets below 0, 16 more go into the register: written out in
 * each of these, as a function that indexes one array and only hands on
 * another is slow in jsosc.
 */
function decision(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  ctxIdx: number,
): number {
  const s = states[ctxIdx] | 0;
  const before = e[Reg.RANGE] | 0;
  let value = e[Reg.VALUE] | 0;
  let bits = e[Reg.BITS] | 0;
  const rangeLps = RANGE_LPS[(s << 2) | ((before >> 6) & 3)] | 0;
  const rangeMps = (before - rangeLps) | 0;
  const scaled = rangeMps << bits;
  const lps = (scaled - value - 1) >> 31;
  value = (value - (scaled & lps)) | 0;
  const range = (rangeMps + ((rangeLps - rangeMps) & lps)) | 0;
  states[ctxIdx] = NEXT[s + (lps & 128)];
  const shift = SHIFT[range >> 3] | 0;
  bits = (bits - shift) | 0;
  if (bits < 0) {
    const pos = e[Reg.POS] | 0;
    value = (value << 16) | (data[pos] << 8) | data[pos + 1];
    bits = (bits + 16) | 0;
    e[Reg.POS] = pos + 2;
  }
  e[Reg.RANGE] = range << shift;
  e[Reg.VALUE] = value;
  e[Reg.BITS] = bits;
  return (s ^ lps) & 1;
}

/** DecodeBypass (9.3.3.2.3). */
function bypass(e: Int32Array, data: Uint8Array): number {
  let value = e[Reg.VALUE] | 0;
  let bits = (e[Reg.BITS] - 1) | 0;
  if (bits < 0) {
    const pos = e[Reg.POS] | 0;
    value = (value << 16) | (data[pos] << 8) | data[pos + 1];
    bits = (bits + 16) | 0;
    e[Reg.POS] = pos + 2;
  }
  e[Reg.BITS] = bits;
  const scaled = e[Reg.RANGE] << bits;
  const one = ~((value - scaled) >> 31);
  e[Reg.VALUE] = value - (scaled & one);
  return one & 1;
}

/** DecodeTerminate (9.3.3.2.4). */
function terminate(e: Int32Array, data: Uint8Array): number {
  const range = e[Reg.RANGE] - 2;
  if (e[Reg.VALUE] >= range << e[Reg.BITS]) return 1;
  if (range < 256) {
    e[Reg.RANGE] = range << 1;
    let bits = (e[Reg.BITS] - 1) | 0;
    if (bits < 0) {
      const pos = e[Reg.POS] | 0;
      e[Reg.VALUE] = (e[Reg.VALUE] << 16) | (data[pos] << 8) | data[pos + 1];
      bits = (bits + 16) | 0;
      e[Reg.POS] = pos + 2;
    }
    e[Reg.BITS] = bits;
  } else e[Reg.RANGE] = range;
  return 0;
}

/** How many bits the specification's decoder would have read by now. */
function bitPosition(e: Int32Array): number {
  return e[Reg.POS] * 8 - e[Reg.BITS];
}

// ---- What the loop calls

/** At the start of a slice's data: skip cabac_alignment_one_bits, initialise the context variables (for SliceQPY and cabac_init_idc) and the engine. */
export function startCabac(ctx: Context): void {
  const idc = ctx.sh.cabacInitIdc;
  const table =
    ctx.sliceType === SliceType.I
      ? CONTEXTS_I
      : idc === 0
        ? CONTEXTS_0
        : idc === 1
          ? CONTEXTS_1
          : CONTEXTS_2;
  initStates(ctx.cabac.states, table, Math.max(0, Math.min(51, ctx.sh.qp)) | 0);
  startEngine(ctx.cabac.engine, ctx.rbsp, (ctx.bits[Bits.POS] + 7) >> 3);
  ctx.cabac.engine[Reg.END] = (ctx.bits[Bits.END] >> 3) + 3;
}

/** 9.3.1.1, for all ctxIdx. */
function initStates(states: Uint8Array, table: Int8Array, qp: number): void {
  for (let i = 0; i < 1024; i++) {
    const pre =
      Math.max(
        1,
        Math.min(126, (Math.imul(table[i * 2], qp) >> 4) + table[i * 2 + 1]),
      ) | 0;
    states[i] = pre <= 63 ? (63 - pre) << 1 : ((pre - 64) << 1) | 1;
  }
}

/** How many of the macroblocks to the left (`leftMb`'s first) and above, those that are there, have none of `bits` in their types: a ctxIdxInc of many flags. */
function countWithout(
  types: Int32Array,
  leftMb: Int32Array,
  above: number,
  bits: number,
): number {
  const b = above | 0;
  const mask = bits | 0;
  const a = leftMb[0] | 0;
  let count = 0;
  if (a >= 0 && (types[a] & mask) === 0) count = 1;
  if (b >= 0 && (types[b] & mask) === 0) count = (count + 1) | 0;
  return count;
}

/** And how many have one. */
function countWith(
  types: Int32Array,
  leftMb: Int32Array,
  above: number,
  bits: number,
): number {
  const b = above | 0;
  const mask = bits | 0;
  const a = leftMb[0] | 0;
  let count = 0;
  if (a >= 0 && (types[a] & mask) !== 0) count = 1;
  if (b >= 0 && (types[b] & mask) !== 0) count = (count + 1) | 0;
  return count;
}

/** mb_skip_flag of `ctx.mb`, whose neighbours are set (in MBAFF frames for the inferred `ctx.field`): 0 or 1. */
export function readSkipFlag(ctx: Context): number {
  const inc = countWithout(ctx.pic.mbType, ctx.leftMb, ctx.mbB, Mb.SKIP);
  const at = ctx.sliceType === SliceType.B ? 24 : 11;
  return decision(ctx.cabac.engine, ctx.cabac.states, ctx.rbsp, at + inc);
}

/** mb_field_decoding_flag: 0 or 1. Its context goes by `ctx.pairA` and `ctx.pairB`. */
export function readFieldFlag(ctx: Context): number {
  const types = ctx.pic.mbType;
  const a = ctx.pairA;
  const b = ctx.pairB;
  const inc =
    (a >= 0 && (types[a] & Mb.FIELD) !== 0 ? 1 : 0) +
    (b >= 0 && (types[b] & Mb.FIELD) !== 0 ? 1 : 0);
  return decision(ctx.cabac.engine, ctx.cabac.states, ctx.rbsp, 70 + inc);
}

/** end_of_slice_flag: 0 or 1; or -1 if it's 0, and the engine has read beyond the data (`cabacOverrun`). */
export function readEndOfSlice(ctx: Context): number {
  const e = ctx.cabac.engine;
  if (terminate(e, ctx.rbsp) !== 0) return 1;
  return bitPosition(e) > ctx.bits[Bits.END] + 1 ? -1 : 0;
}

/**
 * Whether the engine has read beyond the data (`ctx.bits[Bits.END]`): the
 * slice is damaged. (It reads up to the rbsp_stop_one_bit, that included.)
 */
export function cabacOverrun(ctx: Context): boolean {
  return bitPosition(ctx.cabac.engine) > ctx.bits[Bits.END] + 1;
}

/**
 * macroblock_layer( ), from mb_type on: writes what context.ts says a
 * parser writes, and `ctx.lastQpDelta`. After I_PCM's samples the engine
 * starts anew (9.3.1.2). 0, or a `Damage` code.
 */
export function readMacroblockCabac(ctx: Context): number {
  const e = ctx.cabac.engine;
  const states = ctx.cabac.states;
  const data = ctx.rbsp;
  const pps = ctx.pps;
  let valid: boolean;
  if (ctx.sliceType === SliceType.I) {
    valid = setIntraType(ctx, intraType(e, states, data, 3, intraInc(ctx)));
  } else if (ctx.sliceType === SliceType.P) {
    const t = typeP(e, states, data);
    valid =
      t === 5
        ? setIntraType(ctx, intraType(e, states, data, 17, 0))
        : setTypeP(ctx, t);
  } else {
    const t = typeB(e, states, data, typeInc(ctx));
    valid =
      t === 23
        ? setIntraType(ctx, intraType(e, states, data, 32, 0))
        : setTypeB(ctx, t);
  }
  if (!valid) return Damage.MB_TYPE;
  const type = ctx.type;

  if ((type & Mb.I_PCM) !== 0) return readPcm(ctx);

  /** Whether transform_size_8x8_flag comes after the coded block pattern, if that has luma. */
  let may8x8 = false;
  if ((type & Mb.INTRA) !== 0) {
    if ((type & Mb.I_NXN) !== 0) {
      if (pps.transform8x8 && readTransformFlag(ctx) !== 0) ctx.type |= Mb.T8X8;
      const rem = ctx.remMode;
      const count = (ctx.type & Mb.T8X8) !== 0 ? 4 : 16;
      for (let i = 0; i < count; i++) rem[i] = readMode(e, states, data);
    }
    if (ctx.chroma === 1 || ctx.chroma === 2) readChromaMode(ctx);
  } else {
    may8x8 = pps.transform8x8;
    if ((type & Mb.DIRECT) !== 0) may8x8 = may8x8 && ctx.sps.direct8x8Inference;
    else {
      if ((type & Mb.P8X8) !== 0) {
        const b = ctx.sliceType === SliceType.B;
        for (let b8 = 0; b8 < 4; b8++) {
          valid = b
            ? setSubTypeB(ctx, b8, subTypeB(e, states, data))
            : setSubTypeP(ctx, b8, subTypeP(e, states, data));
          if (!valid) return Damage.SUB_MB_TYPE;
          if (
            ctx.subPred[b8] === Pred.DIRECT
              ? !ctx.sps.direct8x8Inference
              : ctx.subShape[b8] !== Sub.S8X8
          )
            may8x8 = false;
        }
      }
      let damage = readRefs(ctx, 0, ctx.refLimit0);
      if (damage === Damage.NONE && ctx.sliceType === SliceType.B)
        damage = readRefs(ctx, 1, ctx.refLimit1);
      if (damage === Damage.NONE) damage = readMotion(ctx, 0);
      if (damage === Damage.NONE && ctx.sliceType === SliceType.B)
        damage = readMotion(ctx, 1);
      if (damage !== Damage.NONE) return damage;
    }
  }

  if ((type & Mb.I_16X16) === 0) {
    ctx.cbp = readCodedBlockPattern(ctx);
    if (may8x8 && (ctx.cbp & 15) !== 0 && readTransformFlag(ctx) !== 0)
      ctx.type |= Mb.T8X8;
    if (ctx.cbp === 0) {
      ctx.lastQpDelta = 0;
      addQpDelta(ctx, 0);
      return Damage.NONE;
    }
  }
  const delta = readQpDelta(e, states, data, ctx.lastQpDelta !== 0 ? 1 : 0);
  ctx.lastQpDelta = delta;
  if (!addQpDelta(ctx, delta)) return Damage.QP_DELTA;
  return readResidual(ctx);
}

// ---- Types

/** ctxIdxInc of the first bin of mb_type in I slices. */
function intraInc(ctx: Context): number {
  return countWithout(ctx.pic.mbType, ctx.leftMb, ctx.mbB, Mb.I_NXN);
}

/** And in B slices. */
function typeInc(ctx: Context): number {
  return countWithout(ctx.pic.mbType, ctx.leftMb, ctx.mbB, Mb.DIRECT);
}

/**
 * An I macroblock's type, 0 to 25 (Table 9-36). `at` is where its contexts
 * start: 3 in I slices, whose first bin has a ctxIdxInc by its neighbours,
 * `inc`; 17 and 32 in P and B slices, which have fewer of them.
 */
function intraType(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  at: number,
  inc: number,
): number {
  if (decision(e, states, data, at + inc) === 0) return 0;
  if (terminate(e, data) !== 0) return 25;
  const own = at === 3 ? 1 : 0;
  // (In I slices the contexts from the third bin on are 3, 4, 5 or 6, 6 or
  // 7, 7; in the others 1, 2, 2 or 3, 3, 3.)
  const c = at + (own !== 0 ? 3 : 1);
  let t = decision(e, states, data, c) !== 0 ? 13 : 1;
  if (decision(e, states, data, c + 1) !== 0)
    t += decision(e, states, data, c + 1 + own) !== 0 ? 8 : 4;
  t += decision(e, states, data, c + 2 + own) << 1;
  return t + decision(e, states, data, c + 2 + own + own);
}

/** A P macroblock's type, 0 to 3, or 5 for an I macroblock's prefix (Table 9-37). */
function typeP(e: Int32Array, states: Uint8Array, data: Uint8Array): number {
  if (decision(e, states, data, 14) !== 0) return 5;
  if (decision(e, states, data, 15) === 0)
    return decision(e, states, data, 16) !== 0 ? 3 : 0;
  return decision(e, states, data, 17) !== 0 ? 1 : 2;
}

/** A B macroblock's type, 0 to 22, or 23 for an I macroblock's prefix (Table 9-37). */
function typeB(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  inc: number,
): number {
  if (decision(e, states, data, 27 + inc) === 0) return 0;
  if (decision(e, states, data, 30) === 0)
    return 1 + decision(e, states, data, 32);
  let v = decision(e, states, data, 31);
  v = (v << 1) | decision(e, states, data, 32);
  v = (v << 1) | decision(e, states, data, 32);
  v = (v << 1) | decision(e, states, data, 32);
  if (v < 8) return 3 + v;
  if (v === 13) return 23;
  if (v === 14) return 11;
  if (v === 15) return 22;
  return 12 + ((v - 8) << 1) + decision(e, states, data, 32);
}

/** sub_mb_type in P macroblocks (Table 9-38). */
function subTypeP(e: Int32Array, states: Uint8Array, data: Uint8Array): number {
  if (decision(e, states, data, 21) !== 0) return 0;
  if (decision(e, states, data, 22) === 0) return 1;
  return decision(e, states, data, 23) !== 0 ? 2 : 3;
}

/** sub_mb_type in B macroblocks. */
function subTypeB(e: Int32Array, states: Uint8Array, data: Uint8Array): number {
  if (decision(e, states, data, 36) === 0) return 0;
  if (decision(e, states, data, 37) === 0)
    return 1 + decision(e, states, data, 39);
  let t = 3;
  if (decision(e, states, data, 38) !== 0) {
    if (decision(e, states, data, 39) !== 0)
      return 11 + decision(e, states, data, 39);
    t = 7;
  }
  t += decision(e, states, data, 39) << 1;
  return t + decision(e, states, data, 39);
}

/** transform_size_8x8_flag. */
function readTransformFlag(ctx: Context): number {
  const inc = countWith(ctx.pic.mbType, ctx.leftMb, ctx.mbB, Mb.T8X8);
  return decision(ctx.cabac.engine, ctx.cabac.states, ctx.rbsp, 399 + inc);
}

// ---- Intra prediction modes

/** prev_intra4x4_pred_mode_flag and rem_intra4x4_pred_mode (or 8x8's) of a block, as `Context.remMode` has them. */
function readMode(e: Int32Array, states: Uint8Array, data: Uint8Array): number {
  if (decision(e, states, data, 68) !== 0) return -1;
  const low = decision(e, states, data, 69);
  const middle = decision(e, states, data, 69);
  return low | (middle << 1) | (decision(e, states, data, 69) << 2);
}

/** intra_chroma_pred_mode, into `ctx.chromaMode`. */
function readChromaMode(ctx: Context): void {
  const e = ctx.cabac.engine;
  const states = ctx.cabac.states;
  const data = ctx.rbsp;
  const modes = ctx.mbs.chromaMode;
  const a = ctx.leftMb[0];
  const b = ctx.mbB;
  const inc =
    (a >= 0 && modes[a] !== 0 ? 1 : 0) + (b >= 0 && modes[b] !== 0 ? 1 : 0);
  let mode = decision(e, states, data, 64 + inc);
  if (mode !== 0 && decision(e, states, data, 67) !== 0)
    mode = 2 + decision(e, states, data, 67);
  ctx.chromaMode = mode;
}

// ---- Motion

/** The reference indices of one list, into `Picture.ref`: of all partitions that use it, -1 staying for the others. */
function readRefs(ctx: Context, list: number, limit: number): number {
  const ref = ctx.pic.ref;
  const shape = ctx.type & Mb.INTER;
  const uses = usersOf(ctx.subPred, list) | 0;
  if (uses === 0) return Damage.NONE;
  const at = ctx.mb * 8 + list * 4;
  for (let b8 = 0; b8 < 4; b8++) {
    // (What's next in a partition is the next one's first.)
    if (shape === Mb.P16X16 && b8 > 0) break;
    if (shape === Mb.P8X16 && b8 > 1) break;
    if (shape === Mb.P16X8 && (b8 & 1) !== 0) continue;
    if (((uses >> b8) & 1) === 0) continue;
    let value = 0;
    if (limit > 1) {
      const inc = refInc(
        ref,
        ctx.mbs.direct,
        ctx.pic.mbType,
        ctx.leftMb,
        ctx.leftRow,
        ctx.mb,
        ctx.mbB,
        ctx.field,
        list,
        b8,
      );
      value = refIndex(ctx.cabac.engine, ctx.cabac.states, ctx.rbsp, inc) | 0;
      if (value >= limit) return Damage.REF_INDEX;
    }
    keepRef(ref, at, b8, shape, value);
  }
  return Damage.NONE;
}

/**
 * ctxIdxInc of ref_idx's first bin (9.3.3.1.1.6) for the partition that
 * starts at `b8`: whether the blocks to its left and above have reference
 * indices above 0; `b` is `Context.mbB`.
 * Of a field macroblock's beside a frame one (`field` is 0 then) 1 counts
 * as 0, too.
 */
function refInc(
  ref: Int8Array,
  direct: Uint8Array,
  types: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  mb: number,
  b: number,
  field: number,
  list: number,
  b8: number,
): number {
  const at = mb | 0;
  const above = b | 0;
  const block = b8 | 0;
  const of = list | 0;
  const own = (at * 8 + of * 4 + block) | 0;
  let inc = 0;
  if ((block & 1) !== 0) {
    if (ref[own - 1] > 0) inc = 1;
  } else {
    const a = leftMb[block] | 0;
    if (a >= 0) {
      const nb8 = (leftRow[block] & 2) + 1;
      let zero = 0;
      if (field === 0 && (types[a] & Mb.FIELD) !== 0) zero = 1;
      if (((direct[a] >> nb8) & 1) === 0 && ref[a * 8 + of * 4 + nb8] > zero)
        inc = 1;
    }
  }
  if (block >= 2) {
    if (ref[own - 2] > 0) inc += 2;
  } else if (above >= 0) {
    const nb8 = block + 2;
    let zero = 0;
    if (field === 0 && (types[above] & Mb.FIELD) !== 0) zero = 1;
    if (
      ((direct[above] >> nb8) & 1) === 0 &&
      ref[above * 8 + of * 4 + nb8] > zero
    )
      inc += 2;
  }
  return inc;
}

/** ref_idx_l0 or l1: unary. 32 for all that's too much. */
function refIndex(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  inc: number,
): number {
  if (decision(e, states, data, 54 + inc) === 0) return 0;
  let value = 1;
  let ctxIdx = 58;
  while (value < 32 && decision(e, states, data, ctxIdx) !== 0) {
    value++;
    ctxIdx = 59;
  }
  return value;
}

/** The motion vector differences of one list, into `ctx.mvd`, and what's kept of them for contexts into `MbInfo.mvd`. */
function readMotion(ctx: Context, list: number): number {
  const pred = ctx.subPred;
  const uses = 1 << list;
  const type = ctx.type;
  if ((type & Mb.P16X16) !== 0)
    return (pred[0] & uses) !== 0
      ? readVector(ctx, list, 0, 0, 4, 4)
      : Damage.NONE;
  if ((type & Mb.P16X8) !== 0) {
    if ((pred[0] & uses) !== 0) {
      const damage = readVector(ctx, list, 0, 0, 4, 2);
      if (damage !== Damage.NONE) return damage;
    }
    return (pred[2] & uses) !== 0
      ? readVector(ctx, list, 0, 2, 4, 2)
      : Damage.NONE;
  }
  if ((type & Mb.P8X16) !== 0) {
    if ((pred[0] & uses) !== 0) {
      const damage = readVector(ctx, list, 0, 0, 2, 4);
      if (damage !== Damage.NONE) return damage;
    }
    return (pred[1] & uses) !== 0
      ? readVector(ctx, list, 2, 0, 2, 4)
      : Damage.NONE;
  }
  for (let b8 = 0; b8 < 4; b8++) {
    if ((pred[b8] & uses) === 0) continue;
    const shape = ctx.subShape[b8];
    const w = shape === Sub.S8X8 || shape === Sub.S8X4 ? 2 : 1;
    const h = shape === Sub.S8X8 || shape === Sub.S4X8 ? 2 : 1;
    const x0 = (b8 & 1) * 2;
    const y0 = b8 & 2;
    for (let y = 0; y < 2; y += h) {
      for (let x = 0; x < 2; x += w) {
        const damage = readVector(ctx, list, x0 + x, y0 + y, w, h);
        if (damage !== Damage.NONE) return damage;
      }
    }
  }
  return Damage.NONE;
}

/** mvd_l0 or mvd_l1, both components, of the partition of `w` by `h` 4x4 blocks at column x, row y. */
function readVector(
  ctx: Context,
  list: number,
  x: number,
  y: number,
  w: number,
  h: number,
): number {
  const kept = ctx.mbs.mvd;
  const mb = ctx.mb;
  const e = ctx.cabac.engine;
  const states = ctx.cabac.states;
  const data = ctx.rbsp;
  const sums = aroundVector(
    kept,
    ctx.pic.mbType,
    ctx.leftMb,
    ctx.leftRow,
    mb,
    ctx.mbB,
    ctx.mbaff ? ctx.fieldBit : -1,
    list,
    x,
    y,
  );
  const dx = difference(e, states, data, 40, sums & 0xffff);
  const dy = difference(e, states, data, 47, sums >> 16);
  if (dx === TOO_LONG || dy === TOO_LONG) return Damage.MOTION;
  keep(kept, ctx.mvd, mb * 64, list * 32 + (y * 4 + x) * 2, w, h, dx, dy);
  return Damage.NONE;
}

/**
 * absMvdComp's sums (9.3.3.1.1.7) of the blocks to the left of and above
 * the block at column x, row y: the vertical one in the upper 16 bits.
 * `field`: this macroblock's `Mb.FIELD` bit, or -1 if it isn't an MBAFF
 * frame; there, neighbours of the other kind count twice or half vertically.
 */
function aroundVector(
  kept: Uint8Array,
  types: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  mb: number,
  above: number,
  field: number,
  list: number,
  x: number,
  y: number,
): number {
  const cur = mb | 0;
  const of = list | 0;
  const column = x | 0;
  const row = y | 0;
  const ourField = field | 0;
  const own = (cur * 64 + of * 32 + (row * 4 + column) * 2) | 0;
  let sumX = 0;
  let sumY = 0;
  let n = cur | 0;
  let at = (own - 2) | 0;
  if (column === 0) {
    n = leftMb[row] | 0;
    at = (n * 64 + of * 32 + leftRow[row] * 8 + 6) | 0;
  }
  if (n >= 0) {
    sumX = kept[at] | 0;
    sumY = kept[at + 1] | 0;
    if (ourField >= 0 && n !== cur)
      sumY = asOurs(types[n] | 0, ourField, sumY) | 0;
  }
  n = cur | 0;
  at = (own - 8) | 0;
  if (row === 0) {
    n = above | 0;
    at = (n * 64 + of * 32 + 24 + column * 2) | 0;
  }
  if (n >= 0) {
    let v = kept[at + 1] | 0;
    if (ourField >= 0 && n !== cur) v = asOurs(types[n] | 0, ourField, v) | 0;
    sumX = (sumX + kept[at]) | 0;
    sumY = (sumY + v) | 0;
  }
  return (sumY << 16) | sumX;
}

/** A vertical difference of a macroblock of `type`, as one of this macroblock, whose `Mb.FIELD` bit is `field`. */
function asOurs(type: number, field: number, v: number): number {
  if ((type & Mb.FIELD) === field) return v;
  if (field === 0) return v << 1;
  return v >> 1;
}

/** Keep a partition's difference, `at` being where its first 4x4 block's is in the macroblock: itself in `mvd`, and |mvd|, at most 255, for each 4x4 block in `kept`. */
function keep(
  kept: Uint8Array,
  mvd: Int16Array,
  mbAt: number,
  at: number,
  w: number,
  h: number,
  dx: number,
  dy: number,
): void {
  mvd[at] = dx;
  mvd[at + 1] = dy;
  let ax = dx | 0;
  let ay = dy | 0;
  if (ax < 0) ax = (0 - ax) | 0;
  if (ay < 0) ay = (0 - ay) | 0;
  if (ax > 255) ax = 255;
  if (ay > 255) ay = 255;
  const cols = w | 0;
  const rows = h | 0;
  let row = (mbAt + at) | 0;
  for (let r = 0; r < rows; r++) {
    let i = row;
    for (let c = 0; c < cols; c++) {
      kept[i] = ax;
      kept[i + 1] = ay;
      i = (i + 2) | 0;
    }
    row = (row + 8) | 0;
  }
}

/** What `difference` gives for one that doesn't end. */
const TOO_LONG = 0x40000000;

/** A component of a motion vector difference: UEG3, signed, uCoff 9; its contexts start at `at`, `sum` is absMvdCompA + absMvdCompB. */
function difference(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  at: number,
  sum: number,
): number {
  const first = at | 0;
  let inc = 1;
  if (sum < 3) inc = 0;
  else if (sum > 32) inc = 2;
  if (decision(e, states, data, first + inc) === 0) return 0;
  let value = 1;
  let ctxIdx = (first + 3) | 0;
  while (value < 9 && decision(e, states, data, ctxIdx) !== 0) {
    value++;
    if (ctxIdx < first + 6) ctxIdx = (ctxIdx + 1) | 0;
  }
  if (value === 9) {
    let k = 3;
    while (bypass(e, data) !== 0) {
      value += 1 << k;
      k++;
      if (k > 16) return TOO_LONG;
    }
    let rest = 0;
    while (k > 0) {
      rest = (rest << 1) | bypass(e, data);
      k--;
    }
    value += rest;
  }
  return bypass(e, data) !== 0 ? -value : value;
}

// ---- The coded block pattern, the quantiser

function readCodedBlockPattern(ctx: Context): number {
  const e = ctx.cabac.engine;
  const states = ctx.cabac.states;
  const data = ctx.rbsp;
  const near =
    cbpAround(ctx.mbs.cbp, ctx.leftMb, ctx.leftRow, ctx.mbB, ctx.chroma) | 0;
  // Luma: a context counts the neighbours that are there and have nothing.
  const bin0 = decision(e, states, data, 76 - (near & 3)) | 0;
  const bin1 = decision(e, states, data, 76 - bin0 - ((near >> 3) & 2)) | 0;
  const bin2 = decision(e, states, data, 76 - ((near >> 2) & 1) - 2 * bin0) | 0;
  const bin3 = decision(e, states, data, 76 - bin2 - 2 * bin1) | 0;
  const cbp = bin0 | (bin1 << 1) | (bin2 << 2) | (bin3 << 3);
  if (near < 0x100) return cbp;
  if (decision(e, states, data, 77 + ((near >> 5) & 3)) === 0) return cbp;
  if (decision(e, states, data, 81 + ((near >> 9) & 3)) === 0)
    return cbp | 0x10;
  return cbp | 0x20;
}

/**
 * What `readCodedBlockPattern`'s contexts ask of the neighbours. Whether
 * they have luma (what isn't there is as if it had): bits 0 and 2 to the
 * left of 8x8 blocks 0 and 2, 1 and 4 above blocks 0 and 1. If there's
 * chroma that the pattern tells of, bit 8, and whether they have any of it:
 * bits 5 and 6, and AC: bits 9 and 10, to the left and above.
 */
function cbpAround(
  cbps: Uint8Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  above: number,
  chroma: number,
): number {
  const a0 = leftMb[0] | 0;
  const a2 = leftMb[2] | 0;
  const b = above | 0;
  let cbp0 = 0x0f;
  let cbp2 = 0x0f;
  let cbpB = 0x0f;
  if (a0 >= 0) cbp0 = cbps[a0] | 0;
  if (a2 >= 0) cbp2 = cbps[a2] | 0;
  if (b >= 0) cbpB = cbps[b] | 0;
  let out =
    ((cbp0 >> ((leftRow[0] & 2) + 1)) & 1) |
    (((cbpB >> 2) & 1) << 1) |
    (((cbp2 >> ((leftRow[2] & 2) + 1)) & 1) << 2) |
    (((cbpB >> 3) & 1) << 4);
  if (chroma === 1 || chroma === 2) {
    out |= 0x100;
    if (cbp0 >> 4 !== 0) out |= 0x20;
    if (cbpB >> 4 !== 0) out |= 0x40;
    if (cbp0 >> 4 === 2) out |= 0x200;
    if (cbpB >> 4 === 2) out |= 0x400;
  }
  return out;
}

/** mb_qp_delta. `inc`: whether the macroblock before had one that's not 0. */
function readQpDelta(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  inc: number,
): number {
  if (decision(e, states, data, 60 + inc) === 0) return 0;
  let k = 1;
  let ctxIdx = 62;
  while (k < Limit.QP_DELTA && decision(e, states, data, ctxIdx) !== 0) {
    k++;
    ctxIdx = 63;
  }
  // Table 9-3: 1, -1, 2, -2, ...
  return (k & 1) !== 0 ? (k + 1) >> 1 : -(k >> 1);
}

// ---- I_PCM

/** I_PCM's samples (its mb_type is read), and the engine's new start after them. */
function readPcm(ctx: Context): number {
  const e = ctx.cabac.engine;
  const mbs = ctx.mbs;
  const mb = ctx.mb;
  const start = (bitPosition(e) + 7) >> 3;
  const count = ctx.chroma === 0 ? 0 : ctx.chroma === 3 ? 256 : 64 * ctx.chroma;
  const bitsY = ctx.sps.bitDepthY;
  const bitsC = ctx.sps.bitDepthC;
  const size = (256 * bitsY + 2 * count * bitsC) | 0;
  if (start * 8 + size > ctx.bits[Bits.END]) return Damage.ENDED;
  let pos = start * 8;
  pos = pcmSamples(ctx.rbsp, ctx.coeffs, 0, 256, bitsY, pos);
  pos = pcmSamples(ctx.rbsp, ctx.coeffs, 256, count, bitsC, pos);
  pos = pcmSamples(ctx.rbsp, ctx.coeffs, 512, count, bitsC, pos);
  startEngine(e, ctx.rbsp, (pos + 7) >> 3);
  ctx.cbp = 0x2f;
  ctx.lastQpDelta = 0;
  mbs.codedDc[mb] = 7;
  mbs.coded.fill(0xffff, mb * 3, mb * 3 + 3);
  return Damage.NONE;
}

/** `count` samples of `depth` bits (8 to 14), from bit `pos` on; the position after them. */
function pcmSamples(
  data: Uint8Array,
  out: Int32Array,
  at: number,
  count: number,
  depth: number,
  pos: number,
): number {
  const mask = (1 << depth) - 1;
  for (let i = 0; i < count; i++) {
    const p = pos + i * depth;
    const byte = p >> 3;
    const three = (data[byte] << 16) | (data[byte + 1] << 8) | data[byte + 2];
    out[at + i] = (three >> (24 - depth - (p & 7))) & mask;
  }
  return pos + count * depth;
}

// ---- The residual

/** Set `Reg` up for blocks of ctxBlockCat `cat`. */
function setBlocks(
  e: Int32Array,
  cat: number,
  field: number,
  map: number,
  count: number,
  first: number,
): void {
  e[Reg.SIGNIFICANT] = SIGNIFICANT[field * 14 + cat];
  e[Reg.LAST] = LAST[field * 14 + cat];
  e[Reg.LEVEL] = LEVEL[cat];
  e[Reg.MAP] = map;
  e[Reg.COUNT] = count - 1;
  e[Reg.FIRST] = first;
  e[Reg.GREATER] = cat === 3 ? 8 : 9;
}

/** Set `Reg` up for how levels are scaled (context.ts). */
function setScale(
  e: Int32Array,
  factors: number,
  round: number,
  shift: number,
): void {
  e[Reg.FACTORS] = factors;
  e[Reg.ROUND] = round;
  e[Reg.SHIFT] = shift;
}

/** residual( ). */
function readResidual(ctx: Context): number {
  let damage = readPlane(ctx, 0);
  if (damage !== Damage.NONE) return damage;
  if (ctx.chroma === 3) {
    damage = readPlane(ctx, 1);
    if (damage === Damage.NONE) damage = readPlane(ctx, 2);
  } else if (ctx.cbp >> 4 !== 0 && ctx.chroma !== 0) {
    damage = readChromaDc(ctx);
    if (damage === Damage.NONE && ctx.cbp >> 4 === 2) {
      damage = readChromaAc(ctx, 1);
      if (damage === Damage.NONE) damage = readChromaAc(ctx, 2);
    }
  }
  return damage;
}

/** ctxIdxInc of the coded_block_flag of a DC block of `plane`: an Intra_16x16 macroblock's, or chroma's. */
function dcInc(ctx: Context, plane: number): number {
  const codedDc = ctx.mbs.codedDc;
  const a = ctx.leftMb[0] | 0;
  const b = ctx.mbB | 0;
  const intra = (ctx.type & Mb.INTRA) !== 0 ? 1 : 0;
  return (
    (a >= 0 ? (codedDc[a] >> plane) & 1 : intra) +
    2 * (b >= 0 ? (codedDc[b] >> plane) & 1 : intra)
  );
}

/**
 * Which 4x4 blocks around the macroblock have coefficients in `plane`, for
 * `readPlane`'s map of 5 by 5 bits: bit (y + 1) * 5 for row y's to the
 * left, bit x + 1 for column x's above. For 8x8 blocks' own flags (`whole`)
 * only 8x8 blocks count (and I_PCM). `missing`: what a macroblock that
 * isn't there counts as, 1 for intra ones.
 */
function around(
  coded: Uint16Array,
  types: Int32Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  above: number,
  plane: number,
  whole: boolean,
  missing: number,
): number {
  const p = plane | 0;
  const none = missing | 0;
  let map = 0;
  for (let y = 0; y < 4; y++) {
    const n = leftMb[y] | 0;
    let bit = 0;
    if (n < 0) bit = none;
    else if (!whole || (types[n] & (Mb.T8X8 | Mb.I_PCM)) !== 0)
      bit = (coded[(n * 3 + p) | 0] >> ((leftRow[y] | 0) * 4 + 3)) & 1;
    map |= bit << ((y + 1) * 5);
  }
  const b = above | 0;
  let row = 0;
  if (b < 0) row = none * 15;
  else if (!whole || (types[b] & (Mb.T8X8 | Mb.I_PCM)) !== 0)
    row = coded[(b * 3 + p) | 0] >> 12;
  return map | (row << 1);
}

/** residual_luma( ): luma's blocks, or in 4:4:4 Cb's or Cr's. */
function readPlane(ctx: Context, plane: number): number {
  const e = ctx.cabac.engine;
  const states = ctx.cabac.states;
  const data = ctx.rbsp;
  const mbs = ctx.mbs;
  const mb = ctx.mb;
  const field = ctx.field;
  const type = ctx.type;
  const cbp = ctx.cbp & 15;
  // ctxBlockCat of the DC blocks; those of AC and 4x4 ones follow it.
  const cat = plane === 0 ? 0 : plane === 1 ? 6 : 10;
  const whole = (type & Mb.T8X8) !== 0;
  let damage = 0;
  if ((type & Mb.I_16X16) !== 0) {
    if (decision(e, states, data, CODED[cat] + dcInc(ctx, plane)) !== 0) {
      mbs.codedDc[mb] |= 1 << plane;
      setBlocks(e, cat, field, Kind.SMALL, 16, 0);
      setScale(e, 0, 0, 0);
      damage = readBlock(e, states, data, ctx.dc, plane * 16, ctx.scan4, ONES);
    }
  }
  if (cbp === 0 || damage !== 0) return damage;
  let coded = 0;
  const map =
    whole && ctx.chroma !== 3
      ? 0
      : around(
          mbs.coded,
          ctx.pic.mbType,
          ctx.leftMb,
          ctx.leftRow,
          ctx.mbB,
          plane,
          whole,
          (type & Mb.INTRA) !== 0 ? 1 : 0,
        );
  if (whole) {
    setBlocks(
      e,
      plane === 0 ? 5 : cat + 3,
      field,
      field !== 0 ? Kind.FIELD_8X8 : Kind.FRAME_8X8,
      64,
      0,
    );
    setScale(e, ctx.dq8At[plane], 32, 6);
    coded = read8x8(
      e,
      states,
      data,
      ctx.coeffs,
      plane * 256,
      ctx.scan8,
      ctx.pps.dequant8,
      cbp,
      ctx.chroma === 3 ? CODED[plane === 0 ? 5 : cat + 3] : -1,
      map,
    );
  } else {
    const ac = (type & Mb.I_16X16) !== 0 ? 1 : 0;
    setBlocks(e, cat + 2 - ac, field, Kind.SMALL, 16 - ac, ac);
    setScale(e, ctx.dq4At[plane], 8, 4);
    coded = read4x4(
      e,
      states,
      data,
      ctx.coeffs,
      plane * 256,
      ctx.scan4,
      ctx.pps.dequant4,
      cbp,
      CODED[cat + 2 - ac],
      map,
    );
  }
  if (coded < 0) return coded;
  mbs.coded[mb * 3 + plane] = coded;
  return Damage.NONE;
}

/** The sixteen 4x4 (or AC) blocks of a plane. `map`: `around`'s. `MbInfo.coded`'s bits, or a `Damage` code. */
function read4x4(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  out: Int32Array,
  at: number,
  scan: Uint8Array,
  factors: Int32Array,
  cbp: number,
  flagAt: number,
  map: number,
): number {
  const to = at | 0;
  const luma = cbp | 0;
  const flags = flagAt | 0;
  let around = map | 0;
  for (let blk = 0; blk < 16; blk++) {
    if (((luma >> (blk >> 2)) & 1) === 0) {
      blk += 3;
      continue;
    }
    const bit = (BLK_Y[blk] | 0) * 5 + (BLK_X[blk] | 0) + 6;
    const inc = ((around >> (bit - 1)) & 1) + ((around >> (bit - 5)) & 1) * 2;
    if (decision(e, states, data, flags + inc) === 0) continue;
    around |= 1 << bit;
    const damage = readBlock(
      e,
      states,
      data,
      out,
      to + blk * 16,
      scan,
      factors,
    );
    if (damage !== 0) return damage;
  }
  return inside(around);
}

/** The four 8x8 blocks of a plane, likewise. `flagAt` is -1 where they have no coded_block_flag (all but 4:4:4): then it's 1. */
function read8x8(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  out: Int32Array,
  at: number,
  scan: Uint8Array,
  factors: Int32Array,
  cbp: number,
  flagAt: number,
  map: number,
): number {
  let around = map;
  for (let b8 = 0; b8 < 4; b8++) {
    if (((cbp >> b8) & 1) === 0) continue;
    const bit = (b8 >> 1) * 10 + (b8 & 1) * 2 + 6;
    if (flagAt >= 0) {
      const inc = ((around >> (bit - 1)) & 1) + ((around >> (bit - 5)) & 1) * 2;
      if (decision(e, states, data, flagAt + inc) === 0) continue;
    }
    // Four bits: two in each of two rows.
    around |= 0x63 << bit;
    const damage = readBlock(e, states, data, out, at + b8 * 64, scan, factors);
    if (damage !== 0) return damage;
  }
  return inside(around);
}

/** The macroblock's own 4 by 4 bits of a map of 5 by 5. */
function inside(map: number): number {
  return (
    ((map >> 6) & 0xf) |
    ((map >> 7) & 0xf0) |
    ((map >> 8) & 0xf00) |
    ((map >> 9) & 0xf000)
  );
}

/** Cb's and Cr's DC blocks, in 4:2:0 and 4:2:2. */
function readChromaDc(ctx: Context): number {
  const e = ctx.cabac.engine;
  const states = ctx.cabac.states;
  const data = ctx.rbsp;
  const wide = ctx.chroma === 2;
  setBlocks(e, 3, ctx.field, wide ? Kind.DC_422 : Kind.DC_420, wide ? 8 : 4, 0);
  setScale(e, 0, 0, 0);
  for (let plane = 1; plane < 3; plane++) {
    if (decision(e, states, data, CODED[3] + dcInc(ctx, plane)) === 0) continue;
    ctx.mbs.codedDc[ctx.mb] |= 1 << plane;
    const damage = readBlock(
      e,
      states,
      data,
      ctx.dc,
      plane * 16,
      IN_ORDER,
      ONES,
    );
    if (damage !== 0) return damage;
  }
  return Damage.NONE;
}

/** Chroma DC's "scan": as they're read. */
const IN_ORDER = new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7]);

/** A plane's chroma AC blocks, in 4:2:0 (2 by 2) and 4:2:2 (2 by 4). */
function readChromaAc(ctx: Context, plane: number): number {
  const e = ctx.cabac.engine;
  const coded = ctx.mbs.coded;
  const rows = ctx.chroma === 2 ? 4 : 2;
  setBlocks(e, 4, ctx.field, Kind.SMALL, 15, 1);
  setScale(e, ctx.dq4At[plane], 8, 4);
  const found = readChromaBlocks(
    e,
    ctx.cabac.states,
    ctx.rbsp,
    ctx.coeffs,
    plane * 256,
    ctx.scan4,
    ctx.pps.dequant4,
    rows * 2,
    aroundChroma(
      coded,
      ctx.leftMb,
      ctx.leftRow,
      ctx.mbB,
      plane,
      rows,
      (ctx.type & Mb.INTRA) !== 0 ? 1 : 0,
    ),
  );
  if (found < 0) return found;
  coded[ctx.mb * 3 + plane] = found;
  return Damage.NONE;
}

/** `around` for chroma's AC blocks: a map of 3 bits a row, those to the left at bits 3, 6, ..., those above at 1 and 2. */
function aroundChroma(
  coded: Uint16Array,
  leftMb: Int32Array,
  leftRow: Int32Array,
  above: number,
  plane: number,
  rows: number,
  missing: number,
): number {
  // (4:2:0's row y is beside luma's row 2 * y: context.ts.)
  const p = plane | 0;
  const none = missing | 0;
  const count = rows | 0;
  let half = 0;
  if (count === 2) half = 1;
  let map = 0;
  for (let y = 0; y < count; y++) {
    const at = y << half;
    const n = leftMb[at] | 0;
    let bit = none;
    if (n >= 0)
      bit = (coded[(n * 3 + p) | 0] >> ((leftRow[at] >> half) * 2 + 1)) & 1;
    map |= bit << ((y + 1) * 3);
  }
  const b = above | 0;
  let top = none * 3;
  if (b >= 0) top = (coded[(b * 3 + p) | 0] >> (count * 2 - 2)) & 3;
  return map | (top << 1);
}

/** The blocks of `readChromaAc`: `MbInfo.coded`'s bits, or a `Damage` code. */
function readChromaBlocks(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  out: Int32Array,
  at: number,
  scan: Uint8Array,
  factors: Int32Array,
  count: number,
  map: number,
): number {
  const to = at | 0;
  let around = map | 0;
  let coded = 0;
  for (let i = 0; i < count; i++) {
    const bit = (i >> 1) * 3 + (i & 1) + 4;
    const inc = ((around >> (bit - 1)) & 1) + ((around >> (bit - 3)) & 1) * 2;
    if (decision(e, states, data, 101 + inc) === 0) continue;
    around |= 1 << bit;
    coded |= 1 << i;
    const damage = readBlock(e, states, data, out, to + i * 16, scan, factors);
    if (damage !== 0) return damage;
  }
  return coded;
}

/**
 * residual_block_cabac( ) after its coded_block_flag, for the kind of block
 * `setBlocks` and `setScale` have said: levels, scaled by `factors`, go to
 * out[at + scan[...]]. 0, or a `Damage` code.
 */
function readBlock(
  e: Int32Array,
  states: Uint8Array,
  data: Uint8Array,
  out: Int32Array,
  at: number,
  scan: Uint8Array,
  factors: Int32Array,
): number {
  let range = e[Reg.RANGE] | 0;
  let value = e[Reg.VALUE] | 0;
  let bits = e[Reg.BITS] | 0;
  let pos = e[Reg.POS] | 0;
  if (pos > e[Reg.END]) return Damage.ENDED;

  // Which coefficients aren't 0.
  const significantAt = e[Reg.SIGNIFICANT] | 0;
  const lastAt = e[Reg.LAST] | 0;
  const map = e[Reg.MAP] | 0;
  const end = e[Reg.COUNT] | 0;
  let found = 0;
  let i = 0;
  while (i < end) {
    // significant_coeff_flag (as `decision`)
    let c = (significantAt + (SIGNIFICANT_AT[map + i] | 0)) | 0;
    let s = states[c] | 0;
    let rangeLps = RANGE_LPS[(s << 2) | ((range >> 6) & 3)] | 0;
    range = (range - rangeLps) | 0;
    let scaled = range << bits;
    let lps = (scaled - value - 1) >> 31;
    value = (value - (scaled & lps)) | 0;
    range = (range + ((rangeLps - range) & lps)) | 0;
    states[c] = NEXT[s + (lps & 128)];
    let shift = SHIFT[range >> 3] | 0;
    range = range << shift;
    bits = (bits - shift) | 0;
    if (bits < 0) {
      value = (value << 16) | (data[pos] << 8) | data[pos + 1];
      bits = (bits + 16) | 0;
      pos = (pos + 2) | 0;
    }
    if (((s ^ lps) & 1) !== 0) {
      FOUND[found] = i;
      found = (found + 1) | 0;
      // last_significant_coeff_flag
      c = (lastAt + (LAST_AT[map + i] | 0)) | 0;
      s = states[c] | 0;
      rangeLps = RANGE_LPS[(s << 2) | ((range >> 6) & 3)] | 0;
      range = (range - rangeLps) | 0;
      scaled = range << bits;
      lps = (scaled - value - 1) >> 31;
      value = (value - (scaled & lps)) | 0;
      range = (range + ((rangeLps - range) & lps)) | 0;
      states[c] = NEXT[s + (lps & 128)];
      shift = SHIFT[range >> 3] | 0;
      range = range << shift;
      bits = (bits - shift) | 0;
      if (bits < 0) {
        value = (value << 16) | (data[pos] << 8) | data[pos + 1];
        bits = (bits + 16) | 0;
        pos = (pos + 2) | 0;
      }
      if (((s ^ lps) & 1) !== 0) break;
    }
    i = (i + 1) | 0;
  }
  if (i >= end) {
    // No last one was marked: then it's the block's last.
    FOUND[found] = end;
    found = (found + 1) | 0;
  }

  // Their levels, from the last to the first.
  const levelAt = e[Reg.LEVEL] | 0;
  const most = (levelAt + e[Reg.GREATER]) | 0;
  const first = e[Reg.FIRST] | 0;
  const factorsAt = e[Reg.FACTORS] | 0;
  const round = e[Reg.ROUND] | 0;
  const down = e[Reg.SHIFT] | 0;
  /** The contexts of the next level's first bin, and of its others. */
  let one = (levelAt + 1) | 0;
  let more = (levelAt + 5) | 0;
  let damage = 0;
  while (found > 0) {
    found = (found - 1) | 0;
    let level = 1;
    let c = one;
    for (;;) {
      // coeff_abs_level_minus1's prefix
      const s = states[c] | 0;
      const rangeLps = RANGE_LPS[(s << 2) | ((range >> 6) & 3)] | 0;
      range = (range - rangeLps) | 0;
      const scaled = range << bits;
      const lps = (scaled - value - 1) >> 31;
      value = (value - (scaled & lps)) | 0;
      range = (range + ((rangeLps - range) & lps)) | 0;
      states[c] = NEXT[s + (lps & 128)];
      const shift = SHIFT[range >> 3] | 0;
      range = range << shift;
      bits = (bits - shift) | 0;
      if (bits < 0) {
        value = (value << 16) | (data[pos] << 8) | data[pos + 1];
        bits = (bits + 16) | 0;
        pos = (pos + 2) | 0;
      }
      if (((s ^ lps) & 1) === 0) break;
      level = (level + 1) | 0;
      c = more;
      if (level === 15) break;
    }
    if (level === 1) {
      // Another 1: up to four are counted, until one's greater.
      if (one !== levelAt && one < levelAt + 4) one = (one + 1) | 0;
    } else {
      one = levelAt;
      if (more < most) more = (more + 1) | 0;
      if (level === 15) {
        // Its suffix, Exp-Golomb of order 0.
        let k = 0;
        for (;;) {
          bits = (bits - 1) | 0;
          if (bits < 0) {
            value = (value << 16) | (data[pos] << 8) | data[pos + 1];
            bits = (bits + 16) | 0;
            pos = (pos + 2) | 0;
          }
          const scaled = range << bits;
          if (value < scaled) break;
          value = (value - scaled) | 0;
          level = (level + (1 << k)) | 0;
          k = (k + 1) | 0;
          if (k > Limit.ORDER) {
            damage = Damage.COEFFICIENTS;
            break;
          }
        }
        while (k > 0) {
          k = (k - 1) | 0;
          bits = (bits - 1) | 0;
          if (bits < 0) {
            value = (value << 16) | (data[pos] << 8) | data[pos + 1];
            bits = (bits + 16) | 0;
            pos = (pos + 2) | 0;
          }
          const scaled = range << bits;
          if (value >= scaled) {
            value = (value - scaled) | 0;
            level = (level + (1 << k)) | 0;
          }
        }
        if (damage !== 0) break;
      }
    }
    // coeff_sign_flag
    bits = (bits - 1) | 0;
    if (bits < 0) {
      value = (value << 16) | (data[pos] << 8) | data[pos + 1];
      bits = (bits + 16) | 0;
      pos = (pos + 2) | 0;
    }
    const scaled = range << bits;
    const negative = (scaled - value - 1) >> 31;
    value = (value - (scaled & negative)) | 0;
    level = ((level ^ negative) - negative) | 0;
    const p = scan[(first + (FOUND[found] | 0)) | 0] | 0;
    out[at + p] =
      (Math.imul(level, factors[(factorsAt + p) | 0] | 0) + round) >> down;
  }
  e[Reg.RANGE] = range;
  e[Reg.VALUE] = value;
  e[Reg.BITS] = bits;
  e[Reg.POS] = pos;
  return damage;
}
