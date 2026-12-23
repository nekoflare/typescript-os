import { Boxes, i32, u16, u32, u64 } from "./bytes.js";
import type { Samples } from "./samples.js";
import type { Problems } from "./types.js";

/** What a movie fragment needs to know of a track, and adds to. */
export class Fragmented {
  /** trex: what a sample has if nothing else is said. */
  description = 1;
  duration = 0;
  size = 0;
  flags = 0;
  /** When the next sample is to be decoded, if its fragment doesn't say. */
  time = 0;
  /** Segments of the track that a `sidx` told of, in the order they came. */
  segments: Segment[] = [];
  segment = 0;
  /** Bytes of its samples whose sizes the runs didn't say, each its own. */
  untold = 0;

  constructor(
    readonly id: number,
    readonly timescale: number,
    readonly samples: Samples,
  ) {
    const last = samples.count - 1;
    if (last >= 0) {
      this.time = samples.decodeTimes[last]! + samples.durations[last]!;
    }
  }
}

/** A stretch of the file, and when what's in it is first shown, in seconds. */
interface Segment {
  at: number;
  end: number;
  time: number;
}

export function readTrex(
  data: Uint8Array,
  at: number,
  end: number,
  tracks: Map<number, Fragmented>,
): void {
  const track = end - at >= 24 ? tracks.get(u32(data, at + 4)) : undefined;
  if (!track) return;
  track.description = u32(data, at + 8);
  track.duration = u32(data, at + 12);
  track.size = u32(data, at + 16);
  track.flags = u32(data, at + 20);
}

/** Read a `sidx`, which ends at `fileEnd` in the file. */
export function readSidx(
  data: Uint8Array,
  at: number,
  end: number,
  fileEnd: number,
  tracks: Map<number, Fragmented>,
): void {
  const track = tracks.get(u32(data, at + 4));
  const timescale = u32(data, at + 8);
  if (!track || timescale === 0) return;
  const wide = data[at] !== 0;
  let time = wide ? u64(data, at + 12) : u32(data, at + 12);
  let place = fileEnd + (wide ? u64(data, at + 20) : u32(data, at + 16));
  const first = at + (wide ? 32 : 24);
  const count = Math.min(
    u16(data, first - 2),
    Math.max(0, Math.floor((end - first) / 12)),
  );
  for (let i = 0; i < count; i++) {
    const entry = first + i * 12;
    const size = u32(data, entry) & 0x7fffffff;
    // The highest bit: it's of another sidx, which will come.
    if (data[entry]! < 128) {
      track.segments.push({
        at: place,
        end: place + size,
        time: time / timescale,
      });
    }
    place += size;
    time += u32(data, entry + 4);
  }
}

/** When the fragment at `moof` is first shown, if a `sidx` said so; -1 if not. */
function segmentTime(track: Fragmented, moof: number): number {
  const segments = track.segments;
  while (track.segment < segments.length) {
    const segment = segments[track.segment]!;
    if (segment.at > moof) return -1;
    track.segment++;
    // Only the first fragment in it is.
    if (moof < segment.end) return segment.time;
  }
  return -1;
}

const enum Tfhd {
  BASE = 1,
  DESCRIPTION = 2,
  DURATION = 8,
  SIZE = 0x10,
  FLAGS = 0x20,
  BASE_IS_MOOF = 0x20000,
}

const enum Trun {
  OFFSET = 1,
  FIRST_FLAGS = 4,
  DURATION = 0x100,
  SIZE = 0x200,
  FLAGS = 0x400,
  COMPOSITION = 0x800,
}

/** A sample's flags: it can't be started at, or depends on others. */
const NOT_SYNC = 0x10000;
const DEPENDS = 0x1000000;

/** What a run's samples have if they don't say. */
class Defaults {
  duration = 0;
  size = 0;
  flags = 0;
  description = 0;
}

/** Read a `trun`, whose data is at `place` in the file if it doesn't say otherwise. Gives where its data ends. */
function readRun(
  data: Uint8Array,
  at: number,
  end: number,
  base: number,
  place: number,
  track: Fragmented,
  defaults: Defaults,
  fileSize: number,
  problems: Problems,
): number {
  if (end - at < 8) return place;
  const flags = u32(data, at) & 0xffffff;
  const claimed = u32(data, at + 4);
  let entry = at + 8;
  if (flags & Trun.OFFSET) {
    place = base + i32(data, entry);
    entry += 4;
  }
  let firstFlags = defaults.flags;
  if (flags & Trun.FIRST_FLAGS) {
    firstFlags = u32(data, entry);
    entry += 4;
  }
  const durationAt = 0;
  const sizeAt = flags & Trun.DURATION ? 4 : 0;
  const flagsAt = sizeAt + (flags & Trun.SIZE ? 4 : 0);
  const compositionAt = flagsAt + (flags & Trun.FLAGS ? 4 : 0);
  const bytes = compositionAt + (flags & Trun.COMPOSITION ? 4 : 0);
  // No more than what's there: entries, or else data of a size they share.
  let count = claimed;
  if (bytes > 0) {
    count = Math.min(count, Math.max(0, Math.floor((end - entry) / bytes)));
  }
  if (!(flags & Trun.SIZE)) {
    // (One run's samples aren't another's: all of them are in the file.)
    const room = Math.max(0, fileSize - Math.max(place, track.untold));
    count = Math.min(
      count,
      defaults.size > 0 ? Math.ceil(room / defaults.size) : 1,
    );
  }
  const samples = track.samples;
  count = samples.budget.take(count);
  if (count < claimed) problems.add("trun has fewer samples than it says");
  if (count <= 0) return place;
  if (!(flags & Trun.SIZE)) track.untold += count * defaults.size;

  samples.reserve(samples.count + count);
  const { offsets, sizes, decodeTimes, compositionOffsets } = samples;
  const { durations, sync, descriptions } = samples;
  let time = track.time;
  for (let k = 0; k < count; k++) {
    const i = samples.count + k;
    const duration =
      flags & Trun.DURATION ? u32(data, entry + durationAt) : defaults.duration;
    const size = flags & Trun.SIZE ? u32(data, entry + sizeAt) : defaults.size;
    let own = k === 0 ? firstFlags : defaults.flags;
    if (flags & Trun.FLAGS && !(k === 0 && flags & Trun.FIRST_FLAGS)) {
      own = u32(data, entry + flagsAt);
    }
    offsets[i] = place;
    sizes[i] = size;
    decodeTimes[i] = time;
    durations[i] = duration;
    compositionOffsets[i] =
      flags & Trun.COMPOSITION ? i32(data, entry + compositionAt) : 0;
    sync[i] = (own & (NOT_SYNC | DEPENDS)) === 0 ? 1 : 0;
    if (descriptions.length > 0) descriptions[i] = defaults.description;
    place += size;
    time += duration;
    entry += bytes;
  }
  samples.count += count;
  track.time = time;
  return place;
}

/**
 * Read a `moof`, which is at `moof` in the file and in `data` from `at` to
 * `end` (what's in it), and add its samples to their tracks. Gives how many
 * there were.
 */
export function readFragment(
  data: Uint8Array,
  at: number,
  end: number,
  moof: number,
  tracks: Map<number, Fragmented>,
  fileSize: number,
  problems: Problems,
): number {
  let added = 0;
  // Where the data goes on that no track fragment says the place of.
  let place = moof;
  const defaults = new Defaults();
  const trafs = new Boxes(data, at, end);
  while (trafs.next()) {
    if (trafs.type !== "traf") continue;
    let track: Fragmented | undefined;
    let base = place;
    let started = false;
    let timed = false;
    let first = 0;
    const boxes = new Boxes(data, trafs.body, trafs.end);
    while (boxes.next()) {
      const { type, body, end: stop } = boxes;
      if (type === "tfhd" && stop - body >= 8) {
        const flags = u32(data, body) & 0xffffff;
        track = tracks.get(u32(data, body + 4));
        if (!track) break;
        let field = body + 8;
        if (flags & Tfhd.BASE) {
          base = u64(data, field);
          field += 8;
        } else if (flags & Tfhd.BASE_IS_MOOF) base = moof;
        place = base;
        defaults.description = track.description;
        if (flags & Tfhd.DESCRIPTION) {
          defaults.description = u32(data, field);
          field += 4;
        }
        defaults.description = Math.max(1, defaults.description) - 1;
        defaults.duration = track.duration;
        if (flags & Tfhd.DURATION) {
          defaults.duration = u32(data, field);
          field += 4;
        }
        defaults.size = track.size;
        if (flags & Tfhd.SIZE) {
          defaults.size = u32(data, field);
          field += 4;
        }
        defaults.flags = flags & Tfhd.FLAGS ? u32(data, field) : track.flags;
        first = track.samples.count;
      } else if (type === "tfdt" && track && stop - body >= 8) {
        const time =
          data[body] === 1 && stop - body >= 12
            ? u64(data, body + 4)
            : u32(data, body + 4);
        if (time <= Number.MAX_SAFE_INTEGER) {
          if (!started) lastUntil(track.samples, time);
          track.time = time;
          timed = true;
        } else problems.add("tfdt has a time that can't be");
      } else if (type === "trun" && track) {
        started = true;
        place = readRun(
          data,
          body,
          stop,
          base,
          place,
          track,
          defaults,
          fileSize,
          problems,
        );
      }
    }
    if (!track) {
      problems.add("a fragment is of a track there isn't");
      continue;
    }
    const samples = track.samples;
    if (started && !timed && samples.count > first) {
      const shown = segmentTime(track, moof);
      if (shown >= 0) moveTo(samples, first, track, shown);
    }
    added += samples.count - first;
  }
  if (trafs.damaged) problems.add("moof has a box of a wrong size");
  return added;
}

/** A fragment's last sample may have no duration, where it wasn't known yet when it was written: it lasts until the next one's first, at `time`. */
function lastUntil(samples: Samples, time: number): void {
  const last = samples.count - 1;
  if (last < 0 || samples.durations[last] !== 0) return;
  const long = time - samples.decodeTimes[last]!;
  if (long > 0) samples.durations[last] = Math.min(long, 0xffffffff);
}

/** Move a track's samples from `first` on to when the first of them is shown at `shown` seconds. */
function moveTo(
  samples: Samples,
  first: number,
  track: Fragmented,
  shown: number,
): void {
  const { decodeTimes, compositionOffsets, count } = samples;
  let earliest = Infinity;
  for (let i = first; i < count; i++) {
    earliest = Math.min(earliest, decodeTimes[i]! + compositionOffsets[i]!);
  }
  const by = Math.round(shown * track.timescale) - earliest;
  for (let i = first; i < count; i++) decodeTimes[i]! += by;
  track.time += by;
}
