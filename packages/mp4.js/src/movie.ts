import { Boxes, fourcc, u32, u64 } from "./bytes.js";
import { File } from "./file.js";
import { Fragmented, readFragment, readSidx, readTrex } from "./fragments.js";
import type { Track } from "./track.js";
import { readMvhd, Trak } from "./trak.js";
import { Budget, Limit, Mp4Error, Problems } from "./types.js";
import type { Source } from "./types.js";

/** An MP4 file that's open. */
export interface Movie {
  readonly tracks: Track[];
  /** When the last of its tracks ends, in seconds. */
  readonly duration: number;
  /** ftyp's major brand; "qt  " for QuickTime's files without one. */
  readonly brand: string;
  /** What's wrong with the file, that it could be read in spite of: empty for one that's as it should be. */
  readonly problems: readonly string[];
  /**
   * Sample `i` of `track`: one read of the source. An `Mp4Error` if there's
   * no such sample, or it isn't in the file.
   */
  read(track: Track, i: number): Promise<Uint8Array>;
}

class OpenMovie implements Movie {
  constructor(
    private readonly file: File,
    readonly tracks: Track[],
    readonly duration: number,
    readonly brand: string,
    readonly problems: readonly string[],
  ) {}

  async read(track: Track, i: number): Promise<Uint8Array> {
    if (!(Number.isInteger(i) && i >= 0 && i < track.sampleCount)) {
      throw new Mp4Error("there's no such sample");
    }
    return this.file.exactly(track.offsets[i]!, track.sizes[i]!);
  }
}

/** What a file of this kind has at its top. */
const TOP = [
  "ftyp",
  "styp",
  "moov",
  "moof",
  "mdat",
  "free",
  "skip",
  "wide",
  "pnot",
  "sidx",
  "ssix",
  "emsg",
  "prft",
  "meta",
  "mfra",
  "uuid",
  "udta",
  "PICT",
  "pdin",
];

/** A box at the top of the file. */
interface Top {
  type: string;
  at: number;
  body: number;
  end: number;
}

/** The box at `at`, or null if there's none there. */
async function topAt(
  file: File,
  at: number,
  problems: Problems,
): Promise<Top | null> {
  const head = await file.bytes(at, 16);
  if (head.length < 8) return null;
  const type = fourcc(head, 4);
  let size = u32(head, 0);
  let body = at + 8;
  if (size === 1 && head.length === 16) {
    size = u64(head, 8);
    body = at + 16;
  } else if (size === 0) size = file.size - at;
  // Of what's after the last box nothing is known; it may be anything.
  if (size < body - at) return null;
  if (!TOP.includes(type) && !/^[ -~\xa9]{4}$/.test(type)) return null;
  let end = at + size;
  if (end > file.size) {
    problems.add(`the file ends inside its ${type}`);
    end = file.size;
  }
  return { type, at, body, end };
}

/** What's in a box, all of it. An `Mp4Error` if that's more than `most` bytes. */
async function contents(
  file: File,
  box: Top,
  most: number,
): Promise<Uint8Array> {
  const length = box.end - box.body;
  if (length > most) {
    throw new Mp4Error(`${box.type} is too long to be read`);
  }
  const data = await file.bytes(box.body, length);
  if (data.length < length)
    throw new Mp4Error("the file is shorter than it was");
  return data;
}

/** What's in a box of a fragment's; null if it can't be read, which is a problem, but takes nothing of what's before it. */
async function piece(
  file: File,
  box: Top,
  problems: Problems,
): Promise<Uint8Array | null> {
  try {
    return await contents(file, box, Limit.FRAGMENT);
  } catch (error) {
    // (What the source throws comes through.)
    if (!(error instanceof Mp4Error)) throw error;
    problems.add(error.message);
    return null;
  }
}

interface Moov {
  traks: Trak[];
  fragmented: Map<number, Fragmented> | null;
  /** As mvhd has it, in seconds. */
  duration: number;
}

function readMoov(
  data: Uint8Array,
  fileSize: number,
  problems: Problems,
): Moov {
  let timescale = 0;
  let duration = 0;
  let matrix = [1, 0, 0, 1];
  let compressed = false;
  let mvexAt = 0;
  let mvexEnd = -1;
  // mvhd first, wherever it is: tracks need its timescale.
  const look = new Boxes(data, 0, data.length);
  while (look.next()) {
    if (look.type === "mvhd") {
      const mvhd = readMvhd(data, look.body, look.end);
      if (!mvhd) continue;
      timescale = mvhd.timescale;
      duration = mvhd.duration / timescale;
      matrix = mvhd.matrix;
    } else if (look.type === "cmov") compressed = true;
    else if (look.type === "mvex") {
      mvexAt = look.body;
      mvexEnd = look.end;
    }
  }
  if (look.damaged) problems.add("moov has a box of a wrong size");
  if (timescale === 0) {
    if (!compressed) problems.add("there's no good mvhd");
    timescale = 1000;
  }

  const traks: Trak[] = [];
  const budget = new Budget(fileSize);
  const boxes = new Boxes(data, 0, data.length);
  while (boxes.next()) {
    if (boxes.type !== "trak") continue;
    if (traks.length === Limit.TRACKS) {
      problems.add("there are more tracks than are read");
      break;
    }
    traks.push(
      new Trak(
        data,
        boxes.body,
        boxes.end,
        timescale,
        matrix,
        fileSize,
        budget,
        problems,
      ),
    );
  }
  if (traks.length === 0) {
    throw new Mp4Error(
      compressed
        ? "moov is compressed, which isn't read"
        : "there are no tracks",
    );
  }

  let fragmented: Map<number, Fragmented> | null = null;
  if (mvexEnd >= 0) {
    fragmented = new Map();
    for (const trak of traks) {
      const { id, timescale: own } = trak.track;
      if (fragmented.has(id)) problems.add("two tracks have the same ID");
      else fragmented.set(id, new Fragmented(id, own, trak.samples));
    }
    const mvex = new Boxes(data, mvexAt, mvexEnd);
    while (mvex.next()) {
      if (mvex.type !== "trex") continue;
      readTrex(data, mvex.body, mvex.end, fragmented);
    }
  }
  return { traks, fragmented, duration };
}

/**
 * Read a file's structure: `moov` wherever it is (the media data isn't
 * read), and all `moof`s of a fragmented file. Throws an `Mp4Error` for
 * what isn't an MP4 file or is damaged beyond use; tables that lie are cut
 * to what they really have (nothing's allocated by a count alone, and no
 * movie has more samples than its file has bytes, or than 2^23), which
 * `Movie.problems` tells. What the source throws comes through as it is.
 */
export async function openMp4(source: Source): Promise<Movie> {
  const file = new File(source);
  const problems = new Problems();
  let brand = "qt  ";
  let moov: Moov | null = null;
  let known = false;
  let strays = 0;
  let at = 0;
  while (at < file.size) {
    const box = await topAt(file, at, problems);
    if (!box) {
      if (known) problems.add("there's something after the last box");
      break;
    }
    if (TOP.includes(box.type)) known = true;
    else if (!known) break;
    strays++;
    if (box.type === "ftyp") {
      const head = await file.bytes(box.body, 4);
      if (head.length === 4 && box.end - box.body >= 4) brand = fourcc(head, 0);
    } else if (box.type === "moov" && !moov) {
      const data = await contents(file, box, Limit.BOX);
      moov = readMoov(data, file.size, problems);
      // Nothing more is told of the samples after it.
      if (!moov.fragmented) break;
    } else if (box.type === "sidx" && moov?.fragmented) {
      const data = await piece(file, box, problems);
      if (data) readSidx(data, 0, data.length, box.end, moov.fragmented);
    } else if (box.type === "moof" && moov?.fragmented) {
      const data = await piece(file, box, problems);
      if (data) {
        const added = readFragment(
          data,
          0,
          data.length,
          box.at,
          moov.fragmented,
          file.size,
          problems,
        );
        if (added > 0) strays = 0;
      }
    }
    if (strays >= Limit.STRAYS) {
      problems.add("there are boxes without end that say nothing");
      break;
    }
    at = box.end;
  }
  file.release();
  if (!known) throw new Mp4Error("this isn't an MP4 file");
  if (!moov) {
    throw new Mp4Error(
      "there's no moov: the file is cut short, or a piece of a stream without its start",
    );
  }
  let duration = 0;
  let count = 0;
  for (const trak of moov.traks) {
    trak.finish(file.size, problems);
    duration = Math.max(duration, trak.track.duration);
    count += trak.track.sampleCount;
  }
  if (count === 0) duration = moov.duration;
  const tracks = moov.traks.map((trak) => trak.track);
  return new OpenMovie(file, tracks, duration, brand, problems.list);
}
