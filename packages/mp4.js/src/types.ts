/** Where a file's bytes come from. */
export interface Source {
  /** How long the file is, in bytes. */
  readonly size: number;
  /**
   * `length` bytes from `at` on; fewer only at the file's end. The array
   * isn't written to by the reader, and mustn't be by the source once it's
   * given. A sample is one read: a source with a cost for each reads ahead.
   */
  read(at: number, length: number): Promise<Uint8Array>;
}

/** What's wrong with a file. */
export class Mp4Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Mp4Error";
  }
}

/** How a track's samples are coded: its sample entry (`stsd`). */
export interface Codec {
  /** The sample entry's four characters: "avc1", "mp4a", ... */
  format: string;
  /** As RFC 6381 names it, as far as it's known: "avc1.64001f", "mp4a.40.2"; else the format. */
  name: string;
  /**
   * What the decoder has to be told: what's in avcC for H.264
   * (`Decoder.configure` of h264.js), the DecoderSpecificInfo of an esds
   * (AAC's AudioSpecificConfig: `readAudioConfig`), else what's in the
   * codec's own box (hvcC, av1C, dOps, ...), without the box's header; or
   * empty.
   */
  config: Uint8Array;
}

/**
 * What's wrong with a file but doesn't keep it from being read: each once,
 * and not without end.
 * @internal
 */
export class Problems {
  readonly list: string[] = [];

  add(what: string): void {
    if (this.list.length < Limit.PROBLEMS && !this.list.includes(what)) {
      this.list.push(what);
    }
  }
}

/**
 * What a file can make us keep, whatever it says.
 * @internal
 */
export const enum Limit {
  /** Bytes of a `moov`, which is read whole: some hundred hours of film. */
  BOX = 0x8000000,
  /** And of a `moof` or a `sidx`: a million samples. */
  FRAGMENT = 0x1000000,
  /** Samples of all tracks together, 29 bytes each: a day's film at 50 a second, and its sound. */
  SAMPLES = 0x800000,
  TRACKS = 256,
  /** Sample entries of a track. */
  ENTRIES = 255,
  EDITS = 1024,
  /** Boxes in a row at the top of the file that give no samples. */
  STRAYS = 100000,
  PROBLEMS = 64,
}

/**
 * What a movie's tracks may still have, all of them together: no more
 * samples than the file has bytes, whatever it says of them.
 * @internal
 */
export class Budget {
  samples: number;
  /** Samples that may be looked at for the edits. */
  work = Limit.SAMPLES * 4;

  constructor(fileSize: number) {
    this.samples = Math.min(Limit.SAMPLES, fileSize);
  }

  /** Room for `count` more samples: for how many of them there is. */
  take(count: number): number {
    const given = Math.min(count, this.samples);
    this.samples -= given;
    return given;
  }
}
