// A slice's macroblocks: slice_data( ) (7.3.4), the loop that ties the
// parsers, motion and reconstruction together.
import {
  cabacOverrun,
  readEndOfSlice,
  readFieldFlag,
  readMacroblockCabac,
  readSkipFlag,
  startCabac,
} from "./cabac.js";
import { readMacroblockCavlc } from "./cavlc.js";
import { moreData, peekBits, readBit, readUe } from "./bits.js";
import { Bits, type Context } from "./context.js";
import { Damage } from "./errors.js";
import { deriveIntraModes } from "./intramode.js";
import { Mb, Sub } from "./mbtypes.js";
import { deriveMotion, startSliceMotion } from "./motion.js";
import {
  findIntraAvail,
  findNeighbours,
  findNeighboursMbaff,
  findPairs,
} from "./neighbours.js";
import { SliceType, Structure } from "./params.js";
import { reconstruct as reconstruct8 } from "./samples/reconstruct.js";
import { reconstruct as reconstruct16 } from "./samples16/reconstruct.js";

/**
 * Decode the slice `ctx` is set up for: the parameter sets and `sh`, the
 * picture and `mbs`, `slice`, `filter`, `sliceGroups`, the reference
 * lists; `ctx.bits` at the start of slice_data( ). 0, or a `Damage` code:
 * the macroblocks before the damage are decoded, `mbs.slice` says which.
 */
export function decodeSlice(ctx: Context): number {
  const sh = ctx.sh;
  ctx.qp = sh.qp;
  ctx.lastQpDelta = 0;
  if (ctx.sliceType !== SliceType.I) startSliceMotion(ctx);
  const first = ctx.mbaff ? sh.firstMb * 2 : sh.firstMb;
  if (first >= ctx.mbCount) return Damage.FIRST_MB;
  // (Damage before its first macroblock is that one's, not the last slice's.)
  placeMb(ctx, first);
  setField(ctx, ctx.structure !== Structure.FRAME ? 1 : 0);
  const damage = ctx.pps.cabac
    ? sliceCabac(ctx, first)
    : sliceCavlc(ctx, first);
  if (damage !== Damage.NONE) {
    // What the macroblock that failed left.
    ctx.coeffs.fill(0);
    ctx.dc.fill(0);
    ctx.mbs.slice[ctx.mb] = -1;
    if (ctx.mbaff && (ctx.mbRow & 1) === 0)
      ctx.mbs.slice[ctx.mb + ctx.mbWidth] = -1;
  }
  return damage;
}

/** NextMbAddress (8.2.2); `mbCount` or more after the last. */
function nextAddr(ctx: Context, addr: number): number {
  const groups = ctx.sliceGroups;
  let next = (addr + 1) | 0;
  if (groups.length !== 0) {
    const group = groups[addr];
    while (next < ctx.mbCount && groups[next] !== group) next++;
  }
  return next;
}

function sliceCavlc(ctx: Context, first: number): number {
  const data = ctx.rbsp;
  const bits = ctx.bits;
  const inter = ctx.sliceType !== SliceType.I;
  const mbaff = ctx.mbaff;
  let addr = first;
  /** mb_field_decoding_flag of the pair. */
  let field = 0;
  for (;;) {
    let skipped = false;
    if (inter) {
      let run = readUe(data, bits);
      if (run < 0 || run > ctx.mbCount - addr) return Damage.SKIP_RUN;
      skipped = run > 0;
      for (; run > 0; run--) {
        if (addr >= ctx.mbCount) return Damage.SKIP_RUN;
        if (mbaff && (addr & 1) === 0) {
          // A pair whose bottom macroblock isn't skipped has its flag there: the next bit.
          field =
            run === 1 && moreData(bits)
              ? peekBits(data, bits, 1)
              : inferField(ctx, addr);
        }
        beginMb(ctx, addr, field);
        const damage = skipMb(ctx);
        if (damage !== Damage.NONE) return damage;
        addr = nextAddr(ctx, addr);
      }
      if (skipped && !moreData(bits)) return Damage.NONE;
    }
    if (addr >= ctx.mbCount) return Damage.TOO_MANY;
    if (mbaff && ((addr & 1) === 0 || skipped)) field = readBit(data, bits);
    beginMb(ctx, addr, field);
    clearMb(ctx);
    let damage = readMacroblockCavlc(ctx);
    if (damage === Damage.NONE && bits[Bits.POS] > bits[Bits.END])
      damage = Damage.ENDED;
    if (damage === Damage.NONE) damage = finishMb(ctx);
    if (damage !== Damage.NONE) return damage;
    addr = nextAddr(ctx, addr);
    if (!moreData(bits)) return Damage.NONE;
  }
}

function sliceCabac(ctx: Context, first: number): number {
  const inter = ctx.sliceType !== SliceType.I;
  const mbaff = ctx.mbaff;
  startCabac(ctx);
  let addr = first;
  let field = 0;
  /** The bottom macroblock's mb_skip_flag, where it was read with the top one's; else -1. */
  let bottomSkip = -1;
  for (;;) {
    if (addr >= ctx.mbCount) return Damage.TOO_MANY;
    const top = mbaff && (addr & 1) === 0;
    let skipped = false;
    if (top) field = inferField(ctx, addr);
    beginMb(ctx, addr, field);
    if (bottomSkip >= 0) {
      skipped = bottomSkip !== 0;
      bottomSkip = -1;
    } else {
      if (inter) skipped = readSkipFlag(ctx) !== 0;
      if (top) {
        if (skipped) {
          // Whether it's a field macroblock, the bottom one says, if that
          // isn't skipped too: its flags come next.
          ctx.pic.mbType[ctx.mb] = Mb.P16X16 | Mb.SKIP | ctx.fieldBit;
          beginMb(ctx, addr + 1, field);
          bottomSkip = readSkipFlag(ctx);
          if (bottomSkip === 0) field = readFieldFlag(ctx);
        } else field = readFieldFlag(ctx);
        beginMb(ctx, addr, field);
      }
    }
    let damage: number;
    if (skipped) damage = skipMb(ctx);
    else {
      clearMb(ctx);
      damage = readMacroblockCabac(ctx);
      if (damage === Damage.NONE && cabacOverrun(ctx)) damage = Damage.ENDED;
      if (damage === Damage.NONE) damage = finishMb(ctx);
    }
    if (damage !== Damage.NONE) return damage;
    if (!top) {
      const end = readEndOfSlice(ctx);
      if (end > 0) return Damage.NONE;
      if (end < 0) return Damage.ENDED;
    }
    addr = nextAddr(ctx, addr);
  }
}

/** mb_field_decoding_flag of a pair that doesn't say (7.4.4): as the pair to the left, or above, or 0. */
function inferField(ctx: Context, addr: number): number {
  placeMb(ctx, addr);
  findPairs(ctx);
  const n = ctx.pairA >= 0 ? ctx.pairA : ctx.pairB;
  return n >= 0 && (ctx.pic.mbType[n] & Mb.FIELD) !== 0 ? 1 : 0;
}

/** Whether macroblock `addr` of the picture `ctx` is at is decoded. Not while a slice is. */
export function isDecoded(ctx: Context, addr: number): boolean {
  placeMb(ctx, addr);
  return ctx.mbs.slice[ctx.mb] >= 0;
}

/** `ctx.mb`, `mbX`, `mbRow` of the macroblock whose address is `addr`. */
function placeMb(ctx: Context, addr: number): void {
  const w = ctx.mbWidth | 0;
  const structure = ctx.structure | 0;
  const at = addr | 0;
  let row = 0;
  let x = 0;
  if (ctx.mbaff) {
    const pair = at >> 1;
    row = (pair / w) | 0;
    x = (pair - Math.imul(row, w)) | 0;
    row = row * 2 + (at & 1);
  } else {
    row = (at / w) | 0;
    x = (at - Math.imul(row, w)) | 0;
    if (structure !== Structure.FRAME) row = row * 2;
    if (structure === Structure.BOTTOM) row = row + 1;
  }
  ctx.mbAddr = at;
  ctx.mbX = x;
  ctx.mbRow = row;
  ctx.mb = Math.imul(row, w) + x;
}

/** What's the same of all macroblocks that are field ones, or not, `field` being 1 or 0: of a slice, but in MBAFF frames, whose pairs say it. */
function setField(ctx: Context, field: number): void {
  const pic = ctx.pic;
  const sh = ctx.sh;
  ctx.field = field;
  ctx.fieldBit = field !== 0 ? Mb.FIELD : 0;
  ctx.stepY = pic.strideY << field;
  ctx.stepC = pic.strideC << field;
  const twice = ctx.mbaff ? field : 0;
  ctx.refLimit0 = sh.refCount0 << twice;
  ctx.refLimit1 = sh.refCount1 << twice;
  ctx.setScans();
}

// Functions that look at typed arrays are given them as parameters, even for
// a single element: in jsosc's code that's several times as quick as
// `ctx.at[0]`, a call included (context.ts, "for speed").

/** `Context.at` and `MbInfo.slice` of a macroblock `mbY` rows down its field or frame. */
function startMb(
  at: Int32Array,
  planeAt: Int32Array,
  slices: Int32Array,
  mb: number,
  slice: number,
  x: number,
  mbY: number,
  field: number,
  bottom: number,
  strideY: number,
  strideC: number,
  chroma: number,
): void {
  const down = mbY | 0;
  const twice = field | 0;
  const below = bottom | 0;
  const column = x | 0;
  slices[mb] = slice;
  at[0] = Math.imul(((down * 16) << twice) + below, strideY) + column * 16;
  if (chroma === 0) return;
  let w = 8;
  let h = 16;
  if (chroma === 3) w = 16;
  if (chroma === 1) h = 8;
  const inC =
    (Math.imul(((down * h) << twice) + below, strideC) + column * w) | 0;
  at[1] = planeAt[1] + inC;
  at[2] = planeAt[2] + inC;
}

/**
 * Go to the macroblock `addr`, `pairField` being its pair's
 * mb_field_decoding_flag (0 unless MBAFF): where it is, its neighbours.
 * Nothing's written of it but its slice, so that this can be done again.
 */
function beginMb(ctx: Context, addr: number, pairField: number): void {
  placeMb(ctx, addr);
  const mbaff = ctx.mbaff;
  if (mbaff) setField(ctx, pairField !== 0 ? 1 : 0);
  const pic = ctx.pic;
  const row = ctx.mbRow | 0;
  const field = ctx.field | 0;
  const bottom = field & row;
  ctx.bottom = bottom;
  // In a field, the pair's row: row >> 1 macroblocks down it, on every other line.
  const mbY = row >> field;
  ctx.posY = mbY * 16;
  startMb(
    ctx.at,
    pic.planeAt,
    ctx.mbs.slice,
    ctx.mb,
    ctx.slice,
    ctx.mbX,
    mbY,
    field,
    bottom,
    pic.strideY,
    pic.strideC,
    ctx.chroma,
  );
  if (mbaff) {
    findPairs(ctx);
    findNeighboursMbaff(ctx);
  } else findNeighbours(ctx);
}

// (Loops rather than `fill`, whose lookup alone takes longer in jsosc's
// runtime; C compilers make them a few instructions.)

/** `clearMb` for all of macroblock `mb` that both parsers need. */
function clearKept(
  codedDc: Uint8Array,
  direct: Uint8Array,
  coded: Uint16Array,
  intraMode: Int8Array,
  mb: number,
): void {
  codedDc[mb] = 0;
  direct[mb] = 0;
  const planes = (mb * 3) | 0;
  coded[planes] = 0;
  coded[planes + 1] = 0;
  coded[planes + 2] = 0;
  const modes = (mb * 16) | 0;
  for (let i = 0; i < 16; i++) intraMode[modes + i] = 2;
}

/** And of P and B slices' macroblocks. `mvd` is CABAC's. */
function clearMotion(
  ref: Int8Array,
  mvd: Uint8Array,
  mb: number,
  cabac: boolean,
): void {
  const refs = (mb * 8) | 0;
  for (let i = 0; i < 8; i++) ref[refs + i] = -1;
  if (!cabac) return;
  const kept = (mb * 64) | 0;
  for (let i = 0; i < 64; i++) mvd[kept + i] = 0;
}

function clearTotals(totals: Uint8Array, mb: number): void {
  const at = (mb * 48) | 0;
  for (let i = 0; i < 48; i++) totals[at + i] = 0;
}

function clearRefPic(refPic: Int32Array, mb: number): void {
  const at = (mb * 8) | 0;
  for (let i = 0; i < 8; i++) refPic[at + i] = -1;
}

/** Set what's kept of the macroblock to "nothing" (context.ts). */
function clearMb(ctx: Context): void {
  const mbs = ctx.mbs;
  const mb = ctx.mb;
  ctx.cbp = 0;
  ctx.chromaMode = 0;
  clearKept(mbs.codedDc, mbs.direct, mbs.coded, mbs.intraMode, mb);
  const cabac = ctx.pps.cabac;
  if (!cabac) clearTotals(mbs.totalCoeff, mb);
  if (ctx.sliceType !== SliceType.I)
    clearMotion(ctx.pic.ref, mbs.mvd, mb, cabac);
}

/** A skipped macroblock: P_Skip or B_Skip. (`subPred` and `subShape` aren't set: what they'd say, the type does.) */
function skipMb(ctx: Context): number {
  clearMb(ctx);
  if (ctx.sliceType === SliceType.B)
    ctx.type = Mb.P8X8 | Mb.SKIP | Mb.DIRECT | Mb.B | ctx.fieldBit;
  else ctx.type = Mb.P16X16 | Mb.SKIP | ctx.fieldBit;
  ctx.lastQpDelta = 0;
  return finishMb(ctx);
}

/** What others will ask of the macroblock. */
function keepMb(
  mbType: Int32Array,
  cbps: Uint8Array,
  modes: Uint8Array,
  filters: Int32Array,
  qps: Int8Array,
  mb: number,
  type: number,
  cbp: number,
  mode: number,
  filter: number,
  qp: number,
): void {
  const at = mb | 0;
  const bits = type | 0;
  mbType[at] = bits;
  cbps[at] = cbp;
  modes[at] = mode;
  filters[at] = filter;
  qps[at] = (bits & Mb.I_PCM) !== 0 ? 0 : qp;
}

/** `MbInfo.direct` of a B macroblock of 8x8 blocks. */
function keepDirect(direct: Uint8Array, pred: Int8Array, mb: number): void {
  direct[mb] =
    (pred[0] >> 2) |
    ((pred[1] >> 2) << 1) |
    ((pred[2] >> 2) << 2) |
    ((pred[3] >> 2) << 3);
}

/** `type` with what the loop filter wants to know of its motion. */
function motionType(shapes: Int8Array, type: number, whole: number): number {
  if ((type & Mb.P16X16) !== 0 || whole !== 0) return type | Mb.ONE_MOTION;
  if (
    (type & Mb.P8X8) !== 0 &&
    (shapes[0] | shapes[1] | shapes[2] | shapes[3]) === Sub.S8X8
  )
    return type | Mb.MOTION_8X8;
  return type;
}

/** What's done of a macroblock once it's read: its motion or prediction modes, its samples, and what others will ask of it. */
function finishMb(ctx: Context): number {
  const mbs = ctx.mbs;
  const mb = ctx.mb;
  const mbType = ctx.pic.mbType;
  let type = ctx.type;
  if ((type & Mb.INTRA) !== 0) {
    findIntraAvail(ctx);
    if ((type & Mb.I_NXN) !== 0) deriveIntraModes(ctx);
    if (ctx.sliceType !== SliceType.I) clearRefPic(ctx.pic.refPic, mb);
  } else {
    if ((type & Mb.DIRECT) !== 0) mbs.direct[mb] = 15;
    else if ((type & (Mb.B | Mb.P8X8)) === (Mb.B | Mb.P8X8))
      keepDirect(mbs.direct, ctx.subPred, mb);
    const damage = deriveMotion(ctx);
    if (damage !== Damage.NONE) return damage;
    type = motionType(ctx.subShape, type, ctx.motion.whole);
  }
  keepMb(
    mbType,
    mbs.cbp,
    mbs.chromaMode,
    mbs.filter,
    mbs.qp,
    mb,
    type,
    ctx.cbp,
    ctx.chromaMode,
    ctx.filter,
    ctx.qp,
  );
  return (ctx.maxY | ctx.maxC) > 255 ? reconstruct16(ctx) : reconstruct8(ctx);
}
