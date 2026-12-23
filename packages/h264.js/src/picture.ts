// A decoded frame, or a pair of fields, in memory: its samples, and what
// later pictures and the loop filter ask of its macroblocks.
import { H264Error } from "./errors.js";
import type { Sps } from "./params.js";

/** Samples: a byte each if both bit depths are 8, else 16 bits. */
export type Samples = Uint8Array | Uint16Array;

/** `Picture.coding` (PicCodingStruct, Table 8-7). */
export const enum Coding {
  FRAME = 0,
  /** Two field pictures (or one, of which the other is missing). */
  FIELDS = 1,
  MBAFF = 2,
}

/**
 * A frame. Field pictures are decoded into the frame they're a field of:
 * its even lines are the top field, its odd ones the bottom field.
 *
 * Macroblocks are numbered by where they're stored, `mb` = column +
 * `mbWidth` * row, everywhere but in the syntax (whose mbAddr macroblock.ts
 * turns into it). For frame macroblocks the row is where they are. Field
 * macroblocks, of field pictures and MBAFF frames alike, come in pairs
 * covering 32 lines: the top field's is stored at the even row, the bottom
 * field's at the odd one below it. So row 2 * y + f is a field picture's
 * macroblock row y, f being 1 in the bottom field; and a field-coded frame
 * looks as an MBAFF one does whose pairs are all field ones.
 */
export class Picture {
  /** The luma samples, then Cb's, then Cr's, in one array. There's no padding: whoever reads around a block clamps. */
  readonly px: Samples;
  /** Where each plane starts in `px`. */
  readonly planeAt = new Int32Array(3);
  /** From a line of the frame to the next, in samples. */
  readonly strideY: number;
  readonly strideC: number;
  /** The planes' sizes, whole macroblocks (what's cropped included). Chroma's are 0 if there's none. */
  readonly width: number;
  readonly height: number;
  readonly widthC: number;
  readonly heightC: number;
  readonly mbWidth: number;
  readonly mbHeight: number;
  /** ChromaArrayType. */
  readonly chroma: number;
  readonly bitDepthY: number;
  readonly bitDepthC: number;

  /** Each macroblock's `Mb` bits. Macroblocks that were never decoded: 0. */
  readonly mbType: Int32Array;
  /**
   * Motion vectors, quarter samples, as their macroblock's structure (field
   * or frame) has them: [mb * 64 + list * 32 + b4 * 2], and the vertical
   * one after it. Undefined where `ref` is negative.
   */
  readonly mv: Int16Array;
  /**
   * Reference indices, as in the stream: [mb * 8 + list * 4 + b8]. -1: the
   * list isn't used (all of an intra macroblock's; in I slices they aren't
   * written: look at `mbType` first).
   */
  readonly ref: Int8Array;
  /**
   * What they refer to: laid out as `ref`, the reference's `Picture.id` *
   * 4 + `Structure`. For a field macroblock that's the field, for a frame
   * one FRAME. -1 where `ref` is.
   */
  readonly refPic: Int32Array;

  /** Unique among a decoder's pictures, set anew each time the memory is used: from 1 on. */
  id = 0;
  /** How it was coded. */
  coding: number = Coding.FRAME;
  /** The fields decoded so far (`Structure` bits). */
  fields = 0;
  /** TopFieldOrderCnt and BottomFieldOrderCnt; and PicOrderCnt of what there is of the frame. */
  pocTop = 0;
  pocBottom = 0;
  poc = 0;

  // The decoded picture buffer's (dpb.ts, refs.ts):

  /** The fields (`Structure` bits) that are used for short-term, and for long-term reference. */
  shortRef = 0;
  longRef = 0;
  frameNum = 0;
  frameNumWrap = 0;
  longTermFrameIdx = 0;
  /** nal_ref_idc isn't 0. */
  reference = false;
  idr = false;
  /** Made up for a gap in frame_num (8.2.5.2), or for a reference that's missing: never put out. Those of gaps have no memory for samples and motion: refs.ts has others stand in for them. */
  nonExisting = false;
  /** None of its macroblocks was decoded, all are made up: never put out either. */
  empty = false;
  /** In the buffer, and still to be put out. */
  waiting = false;
  /** The caller has it (`Decoder.next`, until `release`). */
  held = false;
  /** What `Decoder.decode` was given as its time. */
  time = 0;
  /** What's cropped of it, in luma samples. */
  cropLeft = 0;
  cropRight = 0;
  cropTop = 0;
  cropBottom = 0;
  /** What its SPS says of how it's to be shown (`Sps`). */
  sarWidth = 0;
  sarHeight = 0;
  fullRange = false;
  colourPrimaries = 2;
  transfer = 2;
  matrix = 2;
  /** Whether something of it was concealed. */
  damaged = false;

  /** `samples` false: only its sizes and marks, for `nonExisting` ones. */
  constructor(sps: Sps, samples = true) {
    const w = (sps.mbWidth * 16) | 0;
    const h = (sps.mbHeight * 16) | 0;
    const chroma = sps.chroma;
    const cw = chroma === 0 ? 0 : chroma === 3 ? w : w >> 1;
    const ch = chroma === 0 ? 0 : chroma === 1 ? h >> 1 : h;
    this.width = w;
    this.height = h;
    this.widthC = cw;
    this.heightC = ch;
    this.strideY = w;
    this.strideC = cw;
    this.mbWidth = sps.mbWidth;
    this.mbHeight = sps.mbHeight;
    this.chroma = chroma;
    this.bitDepthY = sps.bitDepthY;
    this.bitDepthC = sps.bitDepthC;
    this.planeAt[1] = w * h;
    this.planeAt[2] = w * h + cw * ch;
    const size = samples ? w * h + 2 * cw * ch : 0;
    this.px =
      sps.bitDepthY > 8 || sps.bitDepthC > 8
        ? new Uint16Array(size)
        : new Uint8Array(size);
    const mbs = samples ? sps.mbWidth * sps.mbHeight : 0;
    this.mbType = new Int32Array(mbs);
    this.mv = new Int16Array(mbs * 64);
    this.ref = new Int8Array(mbs * 8);
    this.refPic = new Int32Array(mbs * 8);
  }

  /** Whether a picture of `sps` fits in this one's memory as it is. */
  fits(sps: Sps): boolean {
    return (
      this.mbWidth === sps.mbWidth &&
      this.mbHeight === sps.mbHeight &&
      this.chroma === sps.chroma &&
      this.bitDepthY === sps.bitDepthY &&
      this.bitDepthC === sps.bitDepthC
    );
  }
}

/** A new picture with its memory. Throws an `H264Error` if there's none. */
export function newPicture(sps: Sps): Picture {
  try {
    return new Picture(sps);
  } catch (e) {
    throw memoryError(e, sps);
  }
}

/** What to throw for `e`, which was thrown when memory for pictures of `sps` was asked for: the engine's RangeError becomes ours. */
export function memoryError(e: unknown, sps: Sps): unknown {
  if (!(e instanceof RangeError)) return e;
  return new H264Error(
    "memory",
    `no memory for a picture of ${sps.mbWidth * 16}x${sps.mbHeight * 16}`,
  );
}
