import { Boxes, fourcc, i32, u16, u32, u64 } from "./bytes.js";
import { Entry, readEntries, readReferences } from "./codec.js";
import { applyEdits, Edit, readEdits } from "./edits.js";
import type { Samples } from "./samples.js";
import { layOut, readTables, Tables } from "./tables.js";
import { Track } from "./track.js";
import { Limit } from "./types.js";
import type { Budget, Problems } from "./types.js";

/** Languages as QuickTime numbered them, from 0. */
const LANGUAGES = (
  "eng fra deu ita nld swe spa dan por nor heb jpn ara fin ell isl mlt tur " +
  "hrv zho urd hin tha kor lit pol hun est lav sme fao fas rus zho nld gle " +
  "sqi ron ces slk slv yid srp mkd bul ukr bel"
).split(" ");

function languageOf(code: number): string {
  if (code < 0x400) return LANGUAGES[code] ?? "und";
  let name = "";
  for (let shift = 10; shift >= 0; shift -= 5) {
    const letter = (code >> shift) & 31;
    if (letter < 1 || letter > 26) return "und";
    name += String.fromCharCode(0x60 + letter);
  }
  return name;
}

/** The four numbers of a matrix that turn and mirror: a, b, c, d. */
export function readMatrix(data: Uint8Array, at: number): number[] {
  return [
    i32(data, at) / 65536,
    i32(data, at + 4) / 65536,
    i32(data, at + 12) / 65536,
    i32(data, at + 16) / 65536,
  ];
}

function turn(track: Track, own: number[], movie: number[]): void {
  let a = own[0]! * movie[0]! + own[1]! * movie[2]!;
  let b = own[0]! * movie[1]! + own[1]! * movie[3]!;
  const c = own[2]! * movie[0]! + own[3]! * movie[2]!;
  const d = own[2]! * movie[1]! + own[3]! * movie[3]!;
  const mirrored = a * d - b * c < 0;
  if (mirrored) {
    a = -a;
    b = -b;
  }
  track.mirrored = mirrored;
  if (Math.abs(a) >= Math.abs(b)) track.rotation = a >= 0 ? 0 : 180;
  else track.rotation = b > 0 ? 90 : 270;
}

/** A `trak` that's read, but whose samples aren't its track's yet: fragments may add some. */
export class Trak {
  readonly track = new Track();
  entries: Entry[] = [];
  samples: Samples;
  private edits: Edit[];

  constructor(
    data: Uint8Array,
    at: number,
    end: number,
    movieScale: number,
    movieMatrix: number[],
    fileSize: number,
    budget: Budget,
    problems: Problems,
  ) {
    const track = this.track;
    let matrix = [1, 0, 0, 1];
    let shownWidth = 0;
    let shownHeight = 0;
    let editsAt = 0;
    let editsEnd = 0;
    let stblAt = 0;
    let stblEnd = 0;
    let dinfAt = 0;
    let dinfEnd = 0;

    const boxes = new Boxes(data, at, end);
    while (boxes.next()) {
      const { type, body, end: stop } = boxes;
      if (type === "tkhd") {
        const wide = data[body] === 1;
        if (stop - body < (wide ? 96 : 84)) {
          problems.add("tkhd is cut short");
          continue;
        }
        track.enabled = (data[body + 3]! & 1) !== 0;
        track.id = u32(data, body + (wide ? 20 : 12));
        const rest = body + (wide ? 52 : 40);
        matrix = readMatrix(data, rest);
        shownWidth = u32(data, rest + 36) / 65536;
        shownHeight = u32(data, rest + 40) / 65536;
      } else if (type === "edts") {
        const inner = new Boxes(data, body, stop);
        while (inner.next()) {
          if (inner.type !== "elst") continue;
          editsAt = inner.body;
          editsEnd = inner.end;
        }
      } else if (type === "mdia") {
        const inner = new Boxes(data, body, stop);
        while (inner.next()) {
          const from = inner.body;
          if (inner.type === "mdhd") {
            const wide = data[from] === 1;
            if (inner.end - from < (wide ? 34 : 22)) {
              problems.add("mdhd is cut short");
              continue;
            }
            track.timescale = u32(data, from + (wide ? 20 : 12));
            track.language = languageOf(u16(data, from + (wide ? 32 : 20)));
          } else if (inner.type === "hdlr" && inner.end - from >= 12) {
            track.handler = fourcc(data, from + 8);
          } else if (inner.type === "minf") {
            const parts = new Boxes(data, from, inner.end);
            while (parts.next()) {
              if (parts.type === "stbl") {
                stblAt = parts.body;
                stblEnd = parts.end;
              } else if (parts.type === "dinf") {
                dinfAt = parts.body;
                dinfEnd = parts.end;
              }
            }
          }
        }
      }
    }

    const handler = track.handler;
    if (handler === "vide") track.kind = "video";
    else if (handler === "soun") track.kind = "audio";
    else if (/^(text|sbtl|subt|clcp|subp)$/.test(handler)) track.kind = "text";
    if (track.timescale === 0) {
      problems.add("a track's timescale is 0");
      track.timescale = movieScale;
    }

    let elsewhere: boolean[] = [];
    const dinf = new Boxes(data, dinfAt, dinfEnd);
    while (dinf.next()) {
      if (dinf.type !== "dref") continue;
      elsewhere = readReferences(data, dinf.body, dinf.end, 0xffff);
    }
    const stbl = new Boxes(data, stblAt, stblEnd);
    while (stbl.next()) {
      if (stbl.type !== "stsd") continue;
      this.entries = readEntries(
        data,
        stbl.body,
        stbl.end,
        handler,
        Limit.ENTRIES,
        problems,
      );
    }
    const entry = this.entries[0] ?? new Entry();
    track.codec = entry.codec;
    track.codecs = this.entries.map((each) => each.codec);
    let tables = readTables(data, stblAt, stblEnd, problems);
    if (elsewhere[entry.dataReference - 1]) {
      problems.add("a track's samples are in another file");
      tables = new Tables();
    }

    if (track.kind === "video") {
      track.width = entry.width;
      track.height = entry.height;
      const whole =
        Math.round(shownWidth) === entry.width &&
        Math.round(shownHeight) === entry.height;
      if (shownWidth > 0 && shownHeight > 0 && !whole) {
        track.displayWidth = Math.round(shownWidth);
        track.displayHeight = Math.round(shownHeight);
      } else {
        // It says nothing: the shape of the pixels may.
        const shape = entry.pixelWidth / entry.pixelHeight;
        track.displayWidth = Math.round(entry.width * shape);
        track.displayHeight = entry.height;
      }
      turn(track, matrix, movieMatrix);
    } else if (track.kind === "audio") {
      track.channels = entry.channels;
      track.sampleRate = entry.sampleRate;
    }

    this.samples = layOut(
      data,
      tables,
      this.entries,
      track.kind === "audio",
      fileSize,
      budget,
      problems,
    );
    this.edits =
      editsEnd > editsAt
        ? readEdits(
            data,
            editsAt,
            editsEnd,
            movieScale,
            track.timescale,
            problems,
          )
        : [new Edit(0, 0, Infinity, 0)];
  }

  /** There are no more samples to come. */
  finish(fileSize: number, problems: Problems): void {
    const samples = this.samples;
    // A file that was cut short: what's at its end isn't there.
    let count = samples.count;
    while (
      count > 0 &&
      samples.offsets[count - 1]! + samples.sizes[count - 1]! > fileSize
    ) {
      count--;
    }
    if (count < samples.count) {
      problems.add("the file ends before its last samples");
      samples.count = count;
    }
    let shown = applyEdits(samples, this.edits, problems);
    this.track.setSamples(shown, this.edits);
    if (samples.count > 0 && !(this.track.duration > 0)) {
      problems.add("a track's edits show nothing of it, and aren't followed");
      this.edits = [new Edit(0, 0, Infinity, 0)];
      shown = applyEdits(samples, this.edits, problems);
      this.track.setSamples(shown, this.edits);
    }
  }
}

/** mvhd's timescale and matrix. */
export function readMvhd(
  data: Uint8Array,
  at: number,
  end: number,
): { timescale: number; duration: number; matrix: number[] } | null {
  const wide = data[at] === 1;
  if (end - at < (wide ? 84 : 72)) return null;
  const timescale = u32(data, at + (wide ? 20 : 12));
  const duration = wide ? u64(data, at + 24) : u32(data, at + 16);
  if (timescale === 0) return null;
  return {
    timescale,
    duration,
    matrix: readMatrix(data, at + (wide ? 48 : 36)),
  };
}
