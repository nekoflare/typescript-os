// What decoding a slice works on, and how the decoder's parts hang
// together. READ THIS FIRST.
//
// The way of a picture (decoder.ts):
//
//   NAL unit -> nal.ts takes the emulation prevention bytes out -> sps.ts,
//   pps.ts, sliceheader.ts read headers (bits.ts) -> on a picture's first
//   slice: poc.ts, dpb.ts give a Picture (memory that's free) -> for each
//   slice: refs.ts makes its reference lists, decodeSlice (macroblock.ts)
//   decodes its macroblocks -> when the picture (a frame, or one field) is
//   whole: conceal.ts fills what's missing, samples/deblock.ts filters it
//   all, dpb.ts marks it and puts out what's due.
//
// The way of a macroblock (macroblock.ts), all of it before the next one:
//
//   1 beginMb     where it is, its neighbours; everything kept of it is
//                 set to "nothing" (below)
//   2 the parser  cavlc.ts or cabac.ts, readMacroblock...: all its syntax,
//                 coefficients scaled and in place already
//   3 deriveIntraModes (intramode.ts) or deriveMotion (motion.ts)
//   4 reconstruct (samples/reconstruct.ts): prediction and residual, into
//                 the picture, unfiltered
//
// Neither the parsers nor motion.ts touch samples, and nothing after the
// parsers touches the bitstream.
//
// WHO WRITES WHAT of a macroblock `mb` ("the loop" is macroblock.ts):
//
//   Context (this macroblock's only)
//     type, subPred, subShape, i16Mode   parser, by mbtypes.ts's functions
//                                        (skipped ones: the loop);
//                                        deriveMotion sets the subShape of
//                                        direct blocks (S8X8 or S4X4)
//     cbp, remMode, chromaMode           parser
//     mvd                                parser
//     coeffs, dc                         parser; cleared again by what
//                                        consumes them (reconstruct)
//     qp, bypass, dequant offsets        setQp, which the parser calls
//                                        after mb_qp_delta
//   MbInfo
//     slice, qp, filter, cbp,
//     chromaMode, direct                 the loop
//     totalCoeff                         cavlc.ts
//     coded, codedDc                     parser
//     mvd                                cabac.ts
//     intraMode                          deriveIntraModes
//   Picture
//     mbType                             the loop, after the motion
//     ref                                parser, for what's not direct or
//                                        skipped (every 8x8 block of the
//                                        partition); deriveMotion the rest
//     mv, refPic                         deriveMotion
//
// "NOTHING": before the parser runs, the loop has set, for `mb`: cbp,
// coded, codedDc, chromaMode, direct 0; intraMode 2; in P and B slices ref
// -1; totalCoeff 0 for CAVLC, and in P and B slices mvd 0 for CABAC, which
// alone use them; ctx.cbp, ctx.chromaMode 0. So a parser writes
// only what's there. `coeffs` and `dc` are all 0 whenever a macroblock
// begins.
//
// COEFFICIENTS: `ctx.coeffs` has 256 entries for each plane, at plane *
// 256: 16 for each 4x4 block, in the order they're coded (at blk * 16;
// chroma at its block's number * 16), or 64 for each 8x8 block (at b8 *
// 64). In the block they're raster, x + 4 * y (x + 8 * y), and scaled
// already (8.5.12.1, 8.5.13.1): for a level read at index k of its scan,
//
//     p = scan[k]
//     coeffs[at + p] = (level * dequant4[ctx.dq4At[plane] + p] + 8) >> 4
//     coeffs[at + p] = (level * dequant8[ctx.dq8At[plane] + p] + 32) >> 6
//
// (Math.imul), which is the specification's scaling for every QP and is
// just `level` for lossless macroblocks, whose tables are flat. (AC blocks
// of 15: index k of the list is k + 1 of the scan.) DC levels of
// Intra_16x16 and of chroma aren't scaled and are in `ctx.dc`, at plane *
// 16: Intra_16x16's at dc[plane * 16 + scan[k]], raster by the scan, as
// one more 4x4 block; chroma's at dc[plane * 16 + k], as they're read.
// dc.ts transforms and scales them into entry 0 of their blocks.
// I_PCM: `coeffs` has the samples, raster, 16 (chroma: its width) a line,
// at plane * 256.
//
// NEIGHBOURS: beginMb finds them once, with MBAFF's rules (6.4.12.2), and
// all else uses these fields: -1 is "not available", which is beyond the
// picture, not decoded yet or in another slice. Of a 4x4 block at column x,
// row y of `mb`:
//
//   left    x > 0: b4 - 1 in mb; else row leftRow[y], column 3 of leftMb[y]
//   above   y > 0: b4 - 4 in mb; else row 3 of mbB, same column
//   above right (of a partition reaching the right edge, y = 0): row 3,
//           column 0 of mbC
//   above left  x = 0: row cornerRow[y], column 3 of cornerMb[y];
//           y = 0: row 3 of mbB, column x - 1
//
// Chroma's blocks: 4:2:2's rows are as luma's; 4:2:0's row y is luma's
// row 2 * y, and the neighbour's row its luma row >> 1.
// The specification's mbAddrA for a whole macroblock (6.4.11.1, contexts
// of mb_type, the coded block pattern, ...) is leftMb[0], mbAddrB is mbB.
// In MBAFF frames a neighbour may be a field macroblock where this one is
// a frame one, or the other way round: Mb.FIELD in `pic.mbType[n]` against
// `ctx.field`; reference indices and vertical motion are to be converted
// then (8.4.1.3.1, 9.3.3.1.1.6 and .7), which whoever reads them does.
// Constrained intra prediction is only in `ctx.intraAvail`.
//
// FIELDS: px is a frame's always. A field macroblock (`ctx.field` = 1: in
// field pictures all are) starts at its field's first line there, and its
// lines are two strides apart: `ctx.at` and `ctx.stepY`, `ctx.stepC`
// say so already. So prediction and residual know nothing of fields but
// these. References by field MBs are to fields: planes that start at
// planeAt + (bottom ? stride : 0), with twice the stride and half the
// height.
//
// SAMPLES: what touches them is in samples/, and written for Uint8Array.
// samples16/ is the same for Uint16Array, made of it by scripts/
// samples16.mjs (npm run samples16; committed; never edited by hand):
// there every "Uint8Array" is replaced. So in samples/ Uint8Array is only
// ever samples; tables there are Int32Array, Int8Array, ... Functions that
// clip or need the bit depth have a last parameter `max` (255 for 8 bits).
//
// FOR SPEED (what jsosc makes fast; all of it measured):
//   - A typed array is indexed quickly only where it's a parameter that's
//     never assigned, with its exact type written in one word (`px:
//     Uint8Array`), or a `const T = new Uint8Array([...])` at the top level
//     of the SAME file. Not a property (`ctx.coeffs[i]`), not a local
//     (`const c = ctx.coeffs`), not an imported table: each such element
//     takes about as long as a call of a small function that has the array
//     as a parameter and does it all.
//   - A FUNCTION THAT INDEXES ONE OF ITS PARAMETERS HAS TO INDEX ALL OF
//     THEM THAT AREN'T NUMBERS AND THAT IT HANDS ON to other functions (by
//     name): `ctx`, too. jsosc takes the others for numbers, finds they
//     aren't when it's called, and runs a slow copy of the function, always.
//     So functions here either have `ctx` and hand arrays on, or have the
//     arrays and index them. (That's why the bit readers are written out in
//     several places.)
//   - Functions are top-level `function` declarations with plain
//     parameters; small ones are inlined within their file. No closures,
//     no default or optional parameters, no `arguments`, no destructuring,
//     no arrays or objects made, in anything that runs for a macroblock.
//   - Integers stay integers: `| 0` on what comes from a property, a
//     parameter or an element and on sums in loops, Math.imul for products
//     that may be big, shifts. Every local is a `const` or `let` with an
//     initializer that's a number. Parameters that are arrays aren't
//     reassigned, and numbers are doubles until a `const n = param | 0`.
//   - Loops over samples are `for (let x = 0; x < n; x++)` (steps of 1), `n`
//     a constant or a `const` integer, and index by `at + x`, `at` being a
//     `const` integer from before the loop: `(s + x + 3)` isn't that, `const
//     s3 = s + 3` and `s3 + x` is. Then bounds are checked once, and C
//     compilers use vectors. `& 0xffff` on a sample says how big it is.
//   - `a ? b : c` makes a value that isn't known to be a number, where `let
//     v = c; if (a) v = b` keeps it an integer; `x[i] === n` compares
//     values of any kind, `(x[i] | 0) === n` integers; Math.min and max on
//     doubles are slow; and only so much is inlined into one function (3000
//     characters).
//   - No `fill` and the like for a few elements: finding the method takes
//     longer than the loop.
//   - Class fields have their type from the constructor on, and keep it.
//     Each read of one costs something: once a macroblock is fine.
//   - No object has more than 64 fields (at `Context`).
//   - `export const enum` for names of numbers (tsc writes the number);
//     not `export const X = 5`, which is a variable in other files.
//
// DAMAGE: a parser returns 0 or a `Damage` code; it never throws, never
// loops without reading, and never leaves an index out of range behind it:
// reference indices within the lists (refLimit0, refLimit1), modes 0 to 8,
// the coded block pattern below 48. rbsp is followed by zeros, so reading
// a little beyond the end is harmless; the loop checks after every
// macroblock that the position is within the data. The slice's macroblocks
// so far stay; the rest is concealed.
import { CabacState } from "./cabacstate.js";
import { MotionState } from "./motionstate.js";
import { MbInfo } from "./mbinfo.js";
import { Pps, SliceHeader, SliceType, Sps, Structure } from "./params.js";
import { Picture } from "./picture.js";
import { FIELD_4X4, FIELD_8X8, ZIGZAG_4X4, ZIGZAG_8X8 } from "./tables.js";

/** `Context.intraAvail`: which samples around the macroblock intra prediction may use (constrained_intra_pred_flag considered). */
export const enum Avail {
  /** To the left of its upper half. (They differ in MBAFF frames only.) */
  LEFT = 1,
  /** To the left of its lower half. */
  LEFT_LOWER = 2,
  TOP = 4,
  TOP_RIGHT = 8,
  TOP_LEFT = 16,
  /**
   * The line beside the last one of its upper half, whatever LEFT says: of
   * a frame macroblock beside a field pair of which only the bottom one is
   * intra (constrained_intra_pred_flag). It's the corner of the 8x8 block
   * below, whose filter looks at it even if the rest of the left isn't
   * there (8.3.2.2.1).
   */
  LEFT_MIDDLE = 32,
}

/** `Context.bits`: where the reader is. In bits, from the start of `rbsp`. */
export const enum Bits {
  POS = 0,
  /** Where the data ends: the rbsp_stop_one_bit's position. */
  END = 1,
}

/**
 * MIND: at most 64 fields. An object with more is a hash table to jsosc's
 * runtime (MAX_SHAPED in object.c), and reading any of its fields many
 * times slower. (test/fields.test.js counts them.)
 */
export class Context {
  sps = new Sps();
  pps = new Pps();
  /** The slice's header. */
  sh = new SliceHeader();

  // ---- The NAL unit

  /** The NAL unit without its emulation prevention bytes, from its header byte on; at least 64 zeros follow. */
  rbsp: Uint8Array = new Uint8Array(64);
  /** The reader's state (`Bits`): bits.ts, cavlc.ts and cabac.ts read `rbsp` by it. */
  readonly bits = new Int32Array(2);

  // ---- The picture

  pic: Picture;
  mbs = new MbInfo(1);
  /** (1 << bit depth) - 1. If either is more than 255, samples are 16 bits: samples16/ decodes the picture. */
  maxY = 255;
  maxC = 255;
  /** ChromaArrayType. */
  chroma = 1;
  /** Chroma's 4x4 blocks in each of Cb and Cr: 0, 4, 8, or 16 (4:4:4). */
  chromaBlocks = 4;
  mbWidth = 0;
  /** PicSizeInMbs: a field picture's is half the frame's. */
  mbCount = 0;
  /** What's decoded: a `Structure`. */
  structure: number = Structure.FRAME;
  mbaff = false;

  // ---- The slice

  /** Its number (`MbInfo.slice`). */
  slice = 0;
  /** A `SliceType`: P, B or I. */
  sliceType: number = SliceType.I;
  /** `MbInfo.filter` of its macroblocks. */
  filter = 0;
  /** Each mbAddr's slice group; empty if there's one group. */
  sliceGroups: Uint8Array = new Uint8Array(0);
  /**
   * The reference lists, [list * 32 + refIdx], as many as `sh.refCount0`
   * and `refCount1` say, none of them null then (refs.ts makes up what's
   * missing). What each refers to is `refStructure`: FRAME in frames, TOP
   * or BOTTOM in field pictures. In MBAFF frames a field macroblock's
   * index i is the entry i >> 1, its field of the macroblock's own parity
   * if i is even, the other one if it's odd (8.4.2.1).
   */
  readonly refs: (Picture | null)[] = new Array<Picture | null>(64).fill(null);
  readonly refStructure = new Int8Array(64);
  /** `Picture.id` * 4 + `refStructure`: what goes into `Picture.refPic`. (Of a missing picture its own, not that of what stands in for it.) */
  readonly refId = new Int32Array(64);
  /** cabac.ts's own state, and motion.ts's own. */
  readonly cabac = new CabacState();
  readonly motion = new MotionState();

  // ---- The macroblock: where it is

  /** Its number in the picture, as stored (picture.ts), and as the syntax counts (CurrMbAddr). */
  mb = 0;
  mbAddr = 0;
  mbX = 0;
  /** The row it's stored in. */
  mbRow = 0;
  /** 1 for a field macroblock (all of a field picture's), and the same as `Mb.FIELD` or 0. */
  field = 0;
  fieldBit = 0;
  /** 1 for a macroblock of the bottom field. */
  bottom = 0;
  /** The line its first one is, in its own field or frame: where motion vectors count from. */
  posY = 0;
  /** Where its first sample is in `pic.px`, in each plane. */
  readonly at = new Int32Array(3);
  /** From each of its lines to the next. */
  stepY = 0;
  stepC = 0;
  /** ctx.sh.refCount0 and 1, twice that for field macroblocks of MBAFF frames: what a reference index has to be below. */
  refLimit0 = 0;
  refLimit1 = 0;

  // ---- The macroblock: its neighbours (above)

  readonly leftMb = new Int32Array(4);
  readonly leftRow = new Int32Array(4);
  mbB = -1;
  mbC = -1;
  readonly cornerMb = new Int32Array(4);
  readonly cornerRow = new Int32Array(4);
  /** MBAFF: the top macroblocks of the pairs to the left and above, or -1: what mb_field_decoding_flag's context and inference go by. */
  pairA = -1;
  pairB = -1;
  /** `Avail` bits; for intra macroblocks. */
  intraAvail = 0;

  // ---- The macroblock: what was read

  /** `Mb` bits. */
  type = 0;
  /** What each 8x8 block is predicted from (`Pred`), of every inter macroblock whatever its shape, but skipped ones. */
  readonly subPred = new Int8Array(4);
  /** How each is partitioned (`Sub`); S8X8 unless it's P8X8. (Not set for P_Skip.) */
  readonly subShape = new Int8Array(4);
  /** Intra16x16PredMode. */
  i16Mode = 0;
  /** intra_chroma_pred_mode. */
  chromaMode = 0;
  /** As `MbInfo.cbp`. */
  cbp = 0;
  /**
   * I_NxN: rem_intra4x4_pred_mode of each blk, or -1 where
   * prev_intra4x4_pred_mode_flag is 1. Intra_8x8: of each b8, in the
   * first four.
   */
  readonly remMode = new Int8Array(16);
  /**
   * Motion vector differences: [list * 32 + b4 * 2], and the vertical one
   * after it, b4 being the first (top left) block of each partition or
   * sub-macroblock partition that uses the list. The others are undefined.
   */
  readonly mvd = new Int16Array(64);
  /** Coefficients (above). Int32: high bit depths need it. */
  readonly coeffs = new Int32Array(768);
  readonly dc = new Int32Array(48);

  /** QPY; also of the macroblock before, which mb_qp_delta is added to. */
  qp = 0;
  /** mb_qp_delta of the macroblock before in the slice, 0 if it had none: CABAC's context. The loop sets it for skipped ones, cabac.ts for all others. */
  lastQpDelta = 0;
  /** TransformBypassModeFlag. */
  bypass = false;
  /** Where the tables for this macroblock's blocks start in `pps.dequant4` and `dequant8`, for each plane. */
  readonly dq4At = new Int32Array(3);
  readonly dq8At = new Int32Array(3);
  /** What DC coefficients are scaled by, for each plane: LevelScale4x4(qP % 6, 0, 0) << (qP / 6), qP being QP'Y, QP'C, or in 4:2:2 QP'C,dc. */
  readonly dcScale = new Int32Array(3);
  /** The scans, frame's or field's. */
  scan4: Uint8Array = ZIGZAG_4X4;
  scan8: Uint8Array = ZIGZAG_8X8;

  constructor() {
    this.pic = new Picture(this.sps);
  }

  /** Set the scans for `field`. */
  setScans(): void {
    this.scan4 = this.field !== 0 ? FIELD_4X4 : ZIGZAG_4X4;
    this.scan8 = this.field !== 0 ? FIELD_8X8 : ZIGZAG_8X8;
  }
}
