/** What an `H264Error` is about: told there. */
export type H264ErrorKind = "unsupported" | "damaged" | "memory" | "usage";

/**
 * What the decoder throws: a stream it can't decode at all (`unsupported`:
 * a feature it doesn't have, or more than `DecoderOptions.maxPixels`;
 * `damaged`: parameter sets that can't be; `memory`: there's none for its
 * pictures), or a call that isn't right (`usage`). What's damaged inside
 * pictures isn't thrown but concealed, and told (`DecoderOptions.onDamage`).
 */
export class H264Error extends Error {
  readonly kind: H264ErrorKind;

  constructor(kind: H264ErrorKind, message: string) {
    super(message);
    this.name = "H264Error";
    this.kind = kind;
  }
}

/**
 * What's wrong with a slice. The functions that read macroblocks return 0,
 * or one of these: nothing is thrown there. `damageText` says it in words.
 */
export const enum Damage {
  NONE = 0,
  /** The data ended in the middle of a macroblock. */
  ENDED = -1,
  MB_TYPE = -2,
  SUB_MB_TYPE = -3,
  /** A reference index beyond the list. */
  REF_INDEX = -4,
  /** An intra prediction mode that isn't one, or needs samples that aren't there. */
  INTRA_MODE = -5,
  CODED_BLOCK_PATTERN = -6,
  QP_DELTA = -7,
  /** A code that's in no table, or more coefficients than a block has. */
  COEFFICIENTS = -8,
  /** A run of skipped macroblocks beyond the picture. */
  SKIP_RUN = -9,
  /** More macroblocks than the picture has. */
  TOO_MANY = -10,
  /** The slice starts beyond the picture. */
  FIRST_MB = -11,
  MOTION = -12,
}

const TEXTS = [
  "nothing",
  "the slice ends in the middle of a macroblock",
  "a macroblock type that isn't one",
  "a sub-macroblock type that isn't one",
  "a reference index beyond the list",
  "an intra prediction mode that can't be",
  "a coded block pattern that isn't one",
  "a quantiser step out of range",
  "transform coefficients that can't be",
  "a run of skipped macroblocks beyond the picture",
  "more macroblocks than the picture has",
  "a slice that starts beyond the picture",
  "motion that can't be",
];

/** `code` (a `Damage`) in words. */
export function damageText(code: number): string {
  return TEXTS[-code] ?? `error ${code}`;
}
