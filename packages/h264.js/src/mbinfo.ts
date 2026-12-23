// What's kept of each macroblock while its picture is decoded: for its
// neighbours' parsing and prediction, and for the loop filter, which runs
// when the picture is whole. One for the decoder, as only one frame is
// decoded at a time (both its fields use it: they're in different rows).

/** `MbInfo.filter`'s fields: `(filter >> SHIFT) & MASK`, and what's to be subtracted. */
export const enum Filter {
  /** disable_deblocking_filter_idc. */
  IDC_MASK = 3,
  /** FilterOffsetA + 12, five bits. */
  ALPHA_SHIFT = 2,
  /** FilterOffsetB + 12. */
  BETA_SHIFT = 7,
  /** chroma_qp_index_offset + 12, of the slice's PPS. */
  CB_SHIFT = 12,
  /** second_chroma_qp_index_offset + 12. */
  CR_SHIFT = 17,
  MASK = 31,
  BIAS = 12,
}

export class MbInfo {
  /**
   * The slice each macroblock is in: a number unique in the frame (both
   * fields). -1: not decoded (yet, or at all: what conceal.ts looks for).
   */
  readonly slice: Int32Array;
  /** QPY, for the loop filter: 0 for I_PCM. */
  readonly qp: Int8Array;
  /** The slice's filter settings (`Filter`). */
  readonly filter: Int32Array;
  /** The coded block pattern: luma's four bits, then chroma's two (0 to 2) from bit 4. I_PCM: 0x2f; skipped: 0. */
  readonly cbp: Uint8Array;
  /**
   * Which 4x4 blocks have coefficients, a bit each: [mb * 3 + plane]. Luma
   * (and in 4:4:4 Cb and Cr): bit b4, all four of an 8x8 block's if it's
   * transformed whole; of Intra_16x16 AC's only. Chroma: bit = its block's
   * number, AC's only. I_PCM: all.
   */
  readonly coded: Uint16Array;
  /** Which planes have DC coefficients of their own (Intra_16x16's, chroma's), bit = plane. I_PCM: 7. */
  readonly codedDc: Uint8Array;
  /** CAVLC's total_coeff of each 4x4 block: [mb * 48 + plane * 16 + b4 (chroma: its block's number)]. I_PCM: 16 each. CABAC doesn't write it. */
  readonly totalCoeff: Uint8Array;
  /** Intra4x4PredMode (or Intra8x8PredMode, in each of its four): [mb * 16 + b4]. 2 for all that's not I_NxN. */
  readonly intraMode: Int8Array;
  /** intra_chroma_pred_mode. 0 for inter macroblocks and I_PCM. */
  readonly chromaMode: Uint8Array;
  /** CABAC's: |mvd|, at most 255, laid out as `Picture.mv`. 0 where there's none (skipped, direct, intra, the other list). */
  readonly mvd: Uint8Array;
  /** Which 8x8 blocks are direct-predicted, a bit each (B_Skip and B_Direct_16x16: 15). */
  readonly direct: Uint8Array;

  constructor(readonly mbs: number) {
    this.slice = new Int32Array(mbs).fill(-1);
    this.qp = new Int8Array(mbs);
    this.filter = new Int32Array(mbs);
    this.cbp = new Uint8Array(mbs);
    this.coded = new Uint16Array(mbs * 3);
    this.codedDc = new Uint8Array(mbs);
    this.totalCoeff = new Uint8Array(mbs * 48);
    this.intraMode = new Int8Array(mbs * 16);
    this.chromaMode = new Uint8Array(mbs);
    this.mvd = new Uint8Array(mbs * 64);
    this.direct = new Uint8Array(mbs);
  }
}
