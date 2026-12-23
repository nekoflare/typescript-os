// The macroblock layer in CAVLC (7.3.5, 9.1, 9.2).
//
// Everything is read from `data` (`Context.rbsp`) by `load`, which gives
// the next 25 bits or more: what follows says of each reading how many bits
// it needs. What's beyond the end is zeros, so nothing is checked bit by
// bit: each residual block looks whether the end has been passed, and the
// loop (macroblock.ts) after the macroblock.
import {
  CBP_INTER,
  CBP_INTER_LUMA,
  CBP_INTRA,
  CBP_INTRA_LUMA,
  fillRuns,
  fillTokens,
  fillZeros,
  Vlc,
} from "./cavlc-tables.js";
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
import { IN_ORDER } from "./tables.js";

/** cavlc-tables.ts says what's in them. */
const TOKENS = new Uint16Array(Vlc.TOKENS);
const ZEROS = new Uint8Array(Vlc.ZEROS);
const RUNS = new Uint8Array(Vlc.RUNS);
fillTokens(TOKENS);
fillZeros(ZEROS);
fillRuns(RUNS);

/** The levels of the block that's read, the highest frequency's first. */
const LEVELS = new Int32Array(16);

/** blk to b4, and b8 to its first b4: tables.ts's, here to be fast. */
const B4_OF = new Uint8Array([
  0, 1, 4, 5, 2, 3, 6, 7, 8, 9, 12, 13, 10, 11, 14, 15,
]);
const FIRST_B4 = new Uint8Array([0, 2, 8, 10]);

/** What levels that aren't to be scaled are scaled by. */
const FLAT = new Int32Array(16).fill(16);

/** Where a sub-macroblock's partitions are in `mvd`, from its first's place on: [`Sub` * 4 + i], 255 after the last. */
const PARTS = new Uint8Array([
  0, 255, 255, 255, 0, 8, 255, 255, 0, 2, 255, 255, 0, 2, 8, 10,
]);

// ---- Reading

/**
 * The bits from `pos` on, from bit 31 down: 25 at least, then zeros.
 *
 * Where a function has other arrays to index, its first `load` is written
 * out: jsosc is slow with one that only hands `data` on (context.ts, "for
 * speed").
 */
function load(data: Uint8Array, pos: number): number {
  const b = pos >> 3;
  return (
    ((data[b] << 24) |
      (data[b + 1] << 16) |
      (data[b + 2] << 8) |
      data[b + 3]) <<
    (pos & 7)
  );
}

function bit(data: Uint8Array, bits: Int32Array): number {
  const pos = bits[Bits.POS] | 0;
  bits[Bits.POS] = pos + 1;
  return (data[pos >> 3] >> (7 - (pos & 7))) & 1;
}

/** ue(v), at most 2^25 - 2; -1 for anything longer, which nothing in a macroblock can be. */
function ue(data: Uint8Array, bits: Int32Array): number {
  const pos = bits[Bits.POS] | 0;
  const byte = pos >> 3;
  const w =
    (((data[byte] << 24) |
      (data[byte + 1] << 16) |
      (data[byte + 2] << 8) |
      data[byte + 3]) <<
      (pos & 7)) |
    0;
  const zeros = Math.clz32(w);
  if (zeros <= 12) {
    bits[Bits.POS] = pos + 2 * zeros + 1;
    return ((w >>> (31 - 2 * zeros)) - 1) | 0;
  }
  if (zeros > 24) return -1;
  bits[Bits.POS] = pos + 2 * zeros + 1;
  // The 1 and the `zeros` bits after it: 25 at most.
  return ((load(data, pos + zeros) >>> (31 - zeros)) - 1) | 0;
}

/** se(v); what `ue` can't read is 2^30, which is out of every range. */
function se(data: Uint8Array, bits: Int32Array): number {
  const k = ue(data, bits) | 0;
  if (k < 0) return 0x40000000;
  return (k & 1) !== 0 ? (k + 1) >> 1 : -(k >> 1) | 0;
}

/** te(v) of a reference index below `limit` (2 or more); -1 if it isn't. */
function refIndex(data: Uint8Array, bits: Int32Array, limit: number): number {
  if (limit === 2) return bit(data, bits) ^ 1;
  const k = ue(data, bits) | 0;
  return k < limit ? k : -1;
}

// ---- The macroblock

/**
 * macroblock_layer( ), from mb_type on, of a macroblock that isn't
 * skipped: writes what context.ts says a parser writes. The reader is
 * `ctx.rbsp` and `ctx.bits`. 0, or a `Damage` code.
 */
export function readMacroblockCavlc(ctx: Context): number {
  const data = ctx.rbsp;
  const bits = ctx.bits;
  const slice = ctx.sliceType;
  let t = ue(data, bits) | 0;
  if (t < 0) return Damage.MB_TYPE;
  if (slice === SliceType.P && t < 5) setTypeP(ctx, t);
  else if (slice === SliceType.B && t < 23) setTypeB(ctx, t);
  else {
    if (slice === SliceType.P) t -= 5;
    else if (slice === SliceType.B) t -= 23;
    if (!setIntraType(ctx, t)) return Damage.MB_TYPE;
  }
  const type = ctx.type;
  if ((type & Mb.I_PCM) !== 0) return readPcm(ctx);

  /** Whether the inter macroblock may be transformed by 8x8 blocks. */
  let whole = true;
  if ((type & Mb.INTRA) !== 0) {
    const damage = readIntraModes(ctx);
    if (damage !== Damage.NONE) return damage;
  } else {
    if ((type & (Mb.P8X8 | Mb.DIRECT)) === Mb.P8X8) {
      for (let b8 = 0; b8 < 4; b8++) {
        const sub = ue(data, bits) | 0;
        const right =
          (type & Mb.B) !== 0
            ? setSubTypeB(ctx, b8, sub)
            : setSubTypeP(ctx, b8, sub);
        if (!right) return Damage.SUB_MB_TYPE;
      }
    }
    if ((type & Mb.P8X8) !== 0) whole = subsAreWhole(ctx);
    if ((type & Mb.DIRECT) === 0) {
      const damage = readMotion(ctx, type);
      if (damage !== Damage.NONE) return damage;
    }
  }

  if ((type & Mb.I_16X16) === 0) {
    const k = ue(data, bits) | 0;
    const colour = ctx.chroma === 1 || ctx.chroma === 2;
    if (k < 0 || k >= (colour ? 48 : 16)) return Damage.CODED_BLOCK_PATTERN;
    const intra = (type & Mb.INTRA) !== 0;
    ctx.cbp = colour
      ? intra
        ? CBP_INTRA[k]
        : CBP_INTER[k]
      : intra
        ? CBP_INTRA_LUMA[k]
        : CBP_INTER_LUMA[k];
    if (
      !intra &&
      (ctx.cbp & 15) !== 0 &&
      whole &&
      ctx.pps.transform8x8 &&
      bit(data, bits) !== 0
    )
      ctx.type |= Mb.T8X8;
    if (ctx.cbp === 0) {
      // No mb_qp_delta: QPY stays, and there's nothing to scale.
      return addQpDelta(ctx, 0) ? Damage.NONE : Damage.QP_DELTA;
    }
  }
  if (!addQpDelta(ctx, se(data, bits))) return Damage.QP_DELTA;
  return readResidual(ctx);
}

/** noSubMbPartSizeLessThan8x8Flag, and of B_Direct_16x16 direct_8x8_inference_flag. */
function subsAreWhole(ctx: Context): boolean {
  const pred = ctx.subPred;
  const shape = ctx.subShape;
  const inference = ctx.sps.direct8x8Inference;
  for (let b8 = 0; b8 < 4; b8++) {
    if (pred[b8] === Pred.DIRECT) {
      if (!inference) return false;
    } else if (shape[b8] !== Sub.S8X8) return false;
  }
  return true;
}

/** I_PCM's samples: into `coeffs`. */
function readPcm(ctx: Context): number {
  const bits = ctx.bits;
  const mb = ctx.mb;
  const mbs = ctx.mbs;
  const depthY = ctx.sps.bitDepthY;
  const depthC = ctx.sps.bitDepthC;
  const colours = ctx.chromaBlocks * 16;
  const pos = (bits[Bits.POS] + 7) & ~7;
  const end = pos + 256 * depthY + 2 * colours * depthC;
  if (end > bits[Bits.END]) return Damage.ENDED;
  bits[Bits.POS] = pos;
  readSamples(ctx.rbsp, bits, ctx.coeffs, 0, 256, depthY);
  readSamples(ctx.rbsp, bits, ctx.coeffs, 256, colours, depthC);
  readSamples(ctx.rbsp, bits, ctx.coeffs, 512, colours, depthC);
  ctx.cbp = 0x2f;
  mbs.codedDc[mb] = 7;
  mbs.coded.fill(0xffff, mb * 3, mb * 3 + 3);
  mbs.totalCoeff.fill(16, mb * 48, mb * 48 + 48);
  return Damage.NONE;
}

function readSamples(
  data: Uint8Array,
  bits: Int32Array,
  out: Int32Array,
  at: number,
  count: number,
  depth: number,
): void {
  let pos = bits[Bits.POS] | 0;
  // (Of 8 to 14 bits: three bytes have it.)
  const down = 24 - depth;
  const mask = (1 << depth) - 1;
  for (let i = 0; i < count; i++) {
    const byte = pos >> 3;
    const three = (data[byte] << 16) | (data[byte + 1] << 8) | data[byte + 2];
    out[at + i] = (three >> (down - (pos & 7))) & mask;
    pos = (pos + depth) | 0;
  }
  bits[Bits.POS] = pos;
}

/** mb_pred( ) of an intra macroblock, and transform_size_8x8_flag before it. */
function readIntraModes(ctx: Context): number {
  const data = ctx.rbsp;
  const bits = ctx.bits;
  if ((ctx.type & Mb.I_NXN) !== 0) {
    let blocks = 16;
    if (ctx.pps.transform8x8 && bit(data, bits) !== 0) {
      ctx.type |= Mb.T8X8;
      blocks = 4;
    }
    const modes = ctx.remMode;
    for (let i = 0; i < blocks; i++) modes[i] = remMode(data, bits);
  }
  if (ctx.chroma === 1 || ctx.chroma === 2) {
    const mode = ue(data, bits) | 0;
    if (mode < 0 || mode > 3) return Damage.INTRA_MODE;
    ctx.chromaMode = mode;
  }
  return Damage.NONE;
}

/** prev_intra4x4_pred_mode_flag and rem_intra4x4_pred_mode of a block, as `Context.remMode` has them. */
function remMode(data: Uint8Array, bits: Int32Array): number {
  if (bit(data, bits) !== 0) return -1;
  const high = bit(data, bits);
  const middle = bit(data, bits);
  return (high << 2) | (middle << 1) | bit(data, bits);
}

/** The reference indices and motion vector differences of mb_pred( ) or sub_mb_pred( ). */
function readMotion(ctx: Context, type: number): number {
  const data = ctx.rbsp;
  const bits = ctx.bits;
  const ref = ctx.pic.ref;
  const at = ctx.mb * 8;
  const starts = startsOf(type);
  const users0 = usersOf(ctx.subPred, 0) & starts;
  const users1 = (type & Mb.B) !== 0 ? usersOf(ctx.subPred, 1) & starts : 0;
  const limit0 = (type & Mb.REF0) !== 0 ? 1 : ctx.refLimit0;
  if (
    !readRefs(data, bits, ref, at, type, users0, limit0) ||
    !readRefs(data, bits, ref, at + 4, type, users1, ctx.refLimit1)
  )
    return Damage.REF_INDEX;
  const mvd = ctx.mvd;
  const shape = ctx.subShape;
  readMvds(data, bits, mvd, 0, shape, users0);
  readMvds(data, bits, mvd, 32, shape, users1);
  return Damage.NONE;
}

/** The 8x8 blocks a partition starts at in a macroblock partitioned as `type` says, a bit each. */
function startsOf(type: number): number {
  if ((type & Mb.P8X8) !== 0) return 15;
  if ((type & Mb.P8X16) !== 0) return 3;
  return (type & Mb.P16X8) !== 0 ? 5 : 1;
}

/** One list's ref_idx: into the four of `ref` from `at` on, of the partitions that start at `users`' blocks. */
function readRefs(
  data: Uint8Array,
  bits: Int32Array,
  ref: Int8Array,
  at: number,
  type: number,
  users: number,
  limit: number,
): boolean {
  for (let b8 = 0; b8 < 4; b8++) {
    if (((users >> b8) & 1) === 0) continue;
    let r = 0;
    if (limit > 1) r = refIndex(data, bits, limit) | 0;
    if (r < 0) return false;
    keepRef(ref, at, b8, type & Mb.INTER, r);
  }
  return true;
}

/** One list's mvd: into `mvd` from `at` on. */
function readMvds(
  data: Uint8Array,
  bits: Int32Array,
  mvd: Int16Array,
  at: number,
  shape: Int8Array,
  users: number,
): void {
  for (let b8 = 0; b8 < 4; b8++) {
    if (((users >> b8) & 1) === 0) continue;
    const from = (at + FIRST_B4[b8] * 2) | 0;
    const parts = (shape[b8] & 3) * 4;
    for (let i = 0; i < 4; i++) {
      const part = PARTS[parts + i] | 0;
      if (part > 10) break;
      for (let c = 0; c < 2; c++) {
        // se(v), written out (as `load` is).
        let pos = bits[Bits.POS] | 0;
        const byte = pos >> 3;
        const w =
          (((data[byte] << 24) |
            (data[byte + 1] << 16) |
            (data[byte + 2] << 8) |
            data[byte + 3]) <<
            (pos & 7)) |
          0;
        const zeros = Math.clz32(w) | 0;
        let k = 0x7fffffff;
        if (zeros <= 12) {
          k = ((w >>> (31 - 2 * zeros)) - 1) | 0;
          pos = (pos + 2 * zeros + 1) | 0;
        } else if (zeros <= 24) {
          k = ((load(data, pos + zeros) >>> (31 - zeros)) - 1) | 0;
          pos = (pos + 2 * zeros + 1) | 0;
        }
        bits[Bits.POS] = pos;
        let v = k >> 1;
        if ((k & 1) !== 0) v = (v + 1) | 0;
        else v = (0 - v) | 0;
        mvd[from + part + c] = v;
      }
    }
  }
}

// ---- The residual

/** residual( 0, 15 ) (7.3.5.3). */
function readResidual(ctx: Context): number {
  let damage = readLuma(ctx, 0);
  if (damage !== Damage.NONE) return damage;
  if (ctx.chroma === 3) {
    damage = readLuma(ctx, 1);
    if (damage !== Damage.NONE) return damage;
    return readLuma(ctx, 2);
  }
  if (ctx.chroma === 0 || ctx.cbp >> 4 === 0) return Damage.NONE;

  // Chroma's: DC of both planes, then AC.
  const blocks = ctx.chromaBlocks;
  const column = blocks === 4 ? Vlc.TOKEN_DC420 : Vlc.TOKEN_DC422;
  for (let plane = 1; plane < 3; plane++) {
    const total = readBlock(
      ctx.rbsp,
      ctx.bits,
      ctx.dc,
      plane * 16,
      IN_ORDER,
      0,
      1,
      FLAT,
      0,
      4,
      column,
      blocks,
    );
    if (total < 0) return total;
    if (total > 0) ctx.mbs.codedDc[ctx.mb] |= 1 << plane;
  }
  if ((ctx.cbp & 0x20) === 0) return Damage.NONE;
  damage = readChromaAc(ctx, 1, blocks);
  if (damage !== Damage.NONE) return damage;
  return readChromaAc(ctx, 2, blocks);
}

/** The column of Table 9-5 (9.2.1) for `a` and `b`, the coefficients to the left and above; -1 where that isn't available. */
function columnOf(a: number, b: number): number {
  let n = (a + b + 1) >> 1;
  if (a < 0) n = b | 0;
  else if (b < 0) n = a | 0;
  if (n < 2) return 0;
  if (n < 4) return 1;
  if (n < 8) return 2;
  return Vlc.TOKEN_FIXED;
}

/** `columnOf` of the block `b4` of a plane coded as luma is, whose totals start at `base` (of the macroblock 0: at `plane`). */
function lumaColumn(
  totals: Uint8Array,
  base: number,
  plane: number,
  b4: number,
  leftMb: Int32Array,
  leftRow: Int32Array,
  above: number,
): number {
  const x = b4 & 3;
  const y = b4 >> 2;
  let a = -1;
  let b = -1;
  if (x > 0) a = totals[base + b4 - 1];
  else {
    const left = leftMb[y] | 0;
    if (left >= 0) a = totals[left * 48 + plane + leftRow[y] * 4 + 3];
  }
  if (y > 0) b = totals[base + b4 - 4];
  else if (above >= 0) b = totals[above * 48 + plane + 12 + x];
  return columnOf(a, b);
}

/** residual_luma( ) (7.3.5.3.1) of a plane. */
function readLuma(ctx: Context, plane: number): number {
  const data = ctx.rbsp;
  const bits = ctx.bits;
  const mb = ctx.mb;
  const mbs = ctx.mbs;
  const totals = mbs.totalCoeff;
  const from = plane * 16;
  const base = mb * 48 + from;
  const leftMb = ctx.leftMb;
  const leftRow = ctx.leftRow;
  const above = ctx.mbB;
  const cbp = ctx.cbp;
  const i16 = (ctx.type & Mb.I_16X16) !== 0;
  const t8 = (ctx.type & Mb.T8X8) !== 0;
  if (i16) {
    const column = lumaColumn(totals, base, from, 0, leftMb, leftRow, above);
    const dc = ctx.dc;
    const scan4 = ctx.scan4;
    const total =
      readBlock(data, bits, dc, from, scan4, 0, 1, FLAT, 0, 4, column, 16) | 0;
    if (total < 0) return total;
    if (total > 0) mbs.codedDc[mb] |= 1 << plane;
  }
  if ((cbp & 15) === 0) return Damage.NONE;
  const coeffs = ctx.coeffs;
  const scan = t8 ? ctx.scan8 : ctx.scan4;
  const scale = t8 ? ctx.pps.dequant8 : ctx.pps.dequant4;
  const scaleAt = t8 ? ctx.dq8At[plane] : ctx.dq4At[plane];
  const step = t8 ? 4 : 1;
  const shift = t8 ? 6 : 4;
  const most = i16 ? 15 : 16;
  let coded = 0;
  for (let blk = 0; blk < 16; blk++) {
    if (((cbp >> (blk >> 2)) & 1) === 0) continue;
    const b4 = B4_OF[blk];
    const column = lumaColumn(totals, base, from, b4, leftMb, leftRow, above);
    // An 8x8 block's coefficients are dealt out to its four by turns.
    const at = plane * 256 + (t8 ? blk & 12 : blk) * 16;
    const first = t8 ? blk & 3 : i16 ? 1 : 0;
    const total =
      readBlock(
        data,
        bits,
        coeffs,
        at,
        scan,
        first,
        step,
        scale,
        scaleAt,
        shift,
        column,
        most,
      ) | 0;
    if (total < 0) return total;
    if (total === 0) continue;
    totals[base + b4] = total;
    coded |= t8 ? 0x33 << FIRST_B4[blk >> 2] : 1 << b4;
  }
  mbs.coded[mb * 3 + plane] = coded;
  return Damage.NONE;
}

/** The AC blocks of a chroma plane, 4:2:0's or 4:2:2's. */
function readChromaAc(ctx: Context, plane: number, blocks: number): number {
  const mb = ctx.mb;
  const totals = ctx.mbs.totalCoeff;
  const base = mb * 48 + plane * 16;
  const above = ctx.mbB;
  let coded = 0;
  for (let n = 0; n < blocks; n++) {
    let a = -1;
    let b = -1;
    if ((n & 1) !== 0) a = totals[base + n - 1];
    else {
      // 4:2:0's rows are every other one of luma's.
      const row = blocks === 4 ? n : n >> 1;
      const left = ctx.leftMb[row];
      if (left >= 0) {
        const beside = ctx.leftRow[row] >> (blocks === 4 ? 1 : 0);
        a = totals[left * 48 + plane * 16 + beside * 2 + 1];
      }
    }
    if (n > 1) b = totals[base + n - 2];
    else if (above >= 0) b = totals[above * 48 + plane * 16 + blocks - 2 + n];
    const total = readBlock(
      ctx.rbsp,
      ctx.bits,
      ctx.coeffs,
      plane * 256 + n * 16,
      ctx.scan4,
      1,
      1,
      ctx.pps.dequant4,
      ctx.dq4At[plane],
      4,
      columnOf(a, b),
      15,
    );
    if (total < 0) return total;
    if (total === 0) continue;
    totals[base + n] = total;
    coded |= 1 << n;
  }
  ctx.mbs.coded[mb * 3 + plane] = coded;
  return Damage.NONE;
}

/**
 * residual_block_cavlc( ) (7.3.5.3.2, 9.2): a block of at most `most` (4,
 * 8, 15 or 16) coefficients, coeff_token being in the column `column`. The
 * one at index k goes to place p = scan[first + step * k] of the block at
 * `at` in `out`, as (level * scale[scaleAt + p]) >> shift, rounded. How many
 * there are, or a `Damage` code.
 */
function readBlock(
  data: Uint8Array,
  bits: Int32Array,
  out: Int32Array,
  at: number,
  scan: Uint8Array,
  first: number,
  step: number,
  scale: Int32Array,
  scaleAt: number,
  shift: number,
  column: number,
  most: number,
): number {
  let pos = bits[Bits.POS] | 0;
  if (pos > bits[Bits.END]) return Damage.ENDED;

  // coeff_token, 16 bits at most, and up to three signs.
  const byte = pos >> 3;
  let w =
    (((data[byte] << 24) |
      (data[byte + 1] << 16) |
      (data[byte + 2] << 8) |
      data[byte + 3]) <<
      (pos & 7)) |
    0;
  let zeros = 0;
  let entry = 0;
  if (column === Vlc.TOKEN_FIXED)
    entry = TOKENS[Vlc.TOKEN_FIXED * Vlc.TOKEN_COLUMN + (w >>> 26)] | 0;
  else {
    zeros = Math.clz32(w | (1 << (31 - Vlc.MOST_ZEROS)));
    entry =
      TOKENS[
        column * Vlc.TOKEN_COLUMN + zeros * 8 + ((w << (zeros + 1)) >>> 29)
      ] | 0;
  }
  if (entry === 0) return Damage.COEFFICIENTS;
  const total = (entry >> 2) & 31;
  const ones = entry & 3;
  pos = (pos + (entry >> 8)) | 0;
  if (total === 0) {
    bits[Bits.POS] = pos;
    return 0;
  }
  if (total > most) return Damage.COEFFICIENTS;
  w <<= entry >> 8;
  for (let i = 0; i < ones; i = (i + 1) | 0) {
    LEVELS[i] = (w >> 31) | 1;
    w <<= 1;
  }
  pos = (pos + ones) | 0;

  // The other levels (9.2.2).
  let suffixLength = 0;
  if (total > 10 && ones < 3) suffixLength = 1;
  // The first of them isn't 1 or -1 if there could have been another trailing one.
  let more = 0;
  if (ones < 3) more = 2;
  for (let i = ones; i < total; i = (i + 1) | 0) {
    w = load(data, pos) | 0;
    // All 25 bits may be zeros: 25 then.
    const prefix = Math.clz32(w | 0x40);
    let code = 0;
    if (prefix < 15) {
      // 21 bits at most.
      let size = suffixLength | 0;
      if (prefix === 14 && size === 0) size = 4;
      code = prefix << suffixLength;
      if (size !== 0) code += (w << (prefix + 1)) >>> (32 - size);
      pos = (pos + prefix + 1 + size) | 0;
    } else {
      // level_prefix can't exceed 11 + the bit depth, which is 14 at most.
      if (prefix === 25 && load(data, pos + 25) >= 0)
        return Damage.COEFFICIENTS;
      pos = (pos + prefix + 1) | 0;
      code =
        (15 << suffixLength) +
        (load(data, pos) >>> (35 - prefix)) +
        (1 << (prefix - 3)) -
        4096;
      if (suffixLength === 0) code += 15;
      pos = (pos + prefix - 3) | 0;
    }
    code += more;
    more = 0;
    const size = (code + 2) >> 1;
    const sign = (0 - (code & 1)) | 0;
    LEVELS[i] = (size ^ sign) - sign;
    if (suffixLength === 0) suffixLength = 1;
    if (size > 3 << (suffixLength - 1) && suffixLength < 6)
      suffixLength = (suffixLength + 1) | 0;
  }

  // total_zeros, 9 bits at most (9.2.3).
  w = load(data, pos) | 0;
  /** How many bits of `w` are used up. */
  let used = 0;
  let left = 0;
  if (total < most) {
    let kind: number = Vlc.ZEROS_4X4;
    if (most === 4) kind = Vlc.ZEROS_DC420;
    else if (most === 8) kind = Vlc.ZEROS_DC422;
    zeros = Math.clz32(w | (1 << (31 - Vlc.MOST_ZEROS)));
    entry =
      ZEROS[(kind + total) * 64 + zeros * 4 + ((w << (zeros + 1)) >>> 30)] | 0;
    if (entry === 0) return Damage.COEFFICIENTS;
    left = entry & 15;
    if (total + left > most) return Damage.COEFFICIENTS;
    used = entry >> 4;
    w <<= used;
  }

  // The runs, and each level to its place (9.2.4), from the last on.
  const round = 1 << (shift - 1);
  const from = first | 0;
  const by = step | 0;
  const to = at | 0;
  const scales = scaleAt | 0;
  let k = (total + left - 1) | 0;
  for (let i = 0; ;) {
    const p = scan[(from + by * k) | 0] | 0;
    out[(to + p) | 0] =
      (Math.imul(LEVELS[i], scale[(scales + p) | 0]) + round) >> shift;
    i = (i + 1) | 0;
    if (i >= total) break;
    k = (k - 1) | 0;
    if (left > 0) {
      if (used > 14) {
        pos = (pos + used) | 0;
        w = load(data, pos) | 0;
        used = 0;
      }
      // 11 bits at most.
      let table = left | 0;
      if (table > 7) table = 7;
      entry = RUNS[table * 8 + (w >>> 29)] | 0;
      let run = entry & 15;
      let length = entry >> 4;
      if (entry === 0) {
        zeros = Math.clz32(w);
        run = zeros + 4;
        length = zeros + 1;
      }
      if (run > left) return Damage.COEFFICIENTS;
      left = (left - run) | 0;
      k = (k - run) | 0;
      w <<= length;
      used = (used + length) | 0;
    }
  }
  bits[Bits.POS] = pos + used;
  return total;
}
