import { i32, u32, u64 } from "./bytes.js";
import { Samples } from "./samples.js";
import { Limit } from "./types.js";
import type { Problems } from "./types.js";

/** A stretch of a track's media, and when the movie shows it. */
export class Edit {
  /** Which of the track's samples are its: from `first` to before `end`. */
  first = 0;
  end = 0;

  constructor(
    /** When it's shown, in seconds of the movie. */
    public start: number,
    /** What of the media: from this time on, so long (ticks of the track's timescale). */
    public media: number,
    public length: number,
    /** Its first picture stands still, for so many seconds; else 0. */
    public hold: number,
  ) {}
}

/** Read an `elst`: the stretches of media it has, in the order they're shown. */
export function readEdits(
  data: Uint8Array,
  at: number,
  end: number,
  movieScale: number,
  timescale: number,
  problems: Problems,
): Edit[] {
  const edits: Edit[] = [];
  const wide = data[at] === 1;
  const bytes = wide ? 20 : 12;
  const claimed = end - at >= 8 ? u32(data, at + 4) : 0;
  const there = Math.max(0, Math.floor((end - at - 8) / bytes));
  const count = Math.min(claimed, there, Limit.EDITS);
  if (count < claimed) problems.add("elst has fewer edits than it says");
  let start = 0;
  for (let i = 0; i < count; i++) {
    const entry = at + 8 + i * bytes;
    const length = wide ? u64(data, entry) : u32(data, entry);
    const media = wide
      ? i32(data, entry + 8) * 0x100000000 + u32(data, entry + 12)
      : i32(data, entry + 4);
    const rate = i32(data, entry + bytes - 4);
    const seconds = length / movieScale;
    if (media >= 0) {
      if (rate !== 0 && rate !== 0x10000) {
        problems.add("an edit's speed isn't the media's, and is taken as it");
      }
      // The last may have no length: all there is, of a file whose
      // fragments weren't there yet when it was written.
      const open = length === 0 && i === count - 1;
      if (length > 0 || open) {
        const ticks = open ? Infinity : seconds * timescale;
        const last = edits[edits.length - 1];
        if (rate === 0) edits.push(new Edit(start, media, 1, seconds));
        else if (
          last &&
          last.hold === 0 &&
          Math.abs(last.media + last.length - media) <=
            timescale / movieScale &&
          Math.abs(last.start + last.length / timescale - start) * movieScale <
            0.5
        ) {
          // It goes on where the last one stopped.
          last.length = media + ticks - last.media;
        } else edits.push(new Edit(start, media, ticks, 0));
      }
    } else if (media !== -1) problems.add("an edit is of media before it all");
    start += seconds;
  }
  // Nothing but a delay.
  if (edits.length === 0) edits.push(new Edit(start, 0, Infinity, 0));
  return edits;
}

/** The first of `count` times that's at least `time`. They have to go up. */
export function lowerBound(
  times: Float64Array,
  count: number,
  time: number,
): number {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (times[middle]! < time) low = middle + 1;
    else high = middle;
  }
  return low;
}

export function goesUp(times: Float64Array, count: number): boolean {
  for (let i = 1; i < count; i++) if (times[i]! < times[i - 1]!) return false;
  return true;
}

/** The least composition offset. */
export function leastOffset(offsets: Int32Array, count: number): number {
  let least = 0;
  for (let i = 0; i < count; i++) if (offsets[i]! < least) least = offsets[i]!;
  return least;
}

/** How long after it's decoded a sample's end is shown, at most. */
function greatestDelay(
  offsets: Int32Array,
  durations: Uint32Array,
  count: number,
): number {
  let greatest = 0;
  for (let i = 0; i < count; i++) {
    greatest = Math.max(greatest, offsets[i]! + durations[i]!);
  }
  return greatest;
}

/** Whether a sample shown from `time` on, for `duration`, is seen in a stretch of media. */
export function inside(
  time: number,
  duration: number,
  media: number,
  length: number,
): boolean {
  return time < media + length && (time + duration > media || time === media);
}

/**
 * Give each edit its samples. With one edit, they're the track's, all of
 * them. With several, each has its own stretch of them, from a sample
 * decoding can start at to the last that it shows, and the samples are
 * those stretches after one another: what two edits show is there twice.
 */
export function applyEdits(
  samples: Samples,
  edits: Edit[],
  problems: Problems,
): Samples {
  const count = samples.count;
  if (edits.length === 1) {
    edits[0]!.end = count;
    return samples;
  }
  const { decodeTimes, compositionOffsets, durations, sync } = samples;
  const ordered = goesUp(decodeTimes, count);
  const least = leastOffset(compositionOffsets, count);
  const greatest = greatestDelay(compositionOffsets, durations, count);
  const budget = samples.budget;
  // These are in place of the ones there are.
  const most = budget.samples + count;
  let total = 0;
  for (const edit of edits) {
    // Edits of a damaged file could each be of all samples, or go back over
    // them all.
    if (budget.work <= 0) {
      problems.add("there are too many edits");
      break;
    }
    let i = 0;
    let stop = count;
    if (ordered) {
      i = lowerBound(decodeTimes, count, edit.media - greatest);
      stop = lowerBound(decodeTimes, count, edit.media + edit.length - least);
    }
    let first = -1;
    let last = -1;
    budget.work -= Math.max(0, stop - i);
    for (; i < stop; i++) {
      const time = decodeTimes[i]! + compositionOffsets[i]!;
      if (inside(time, durations[i]!, edit.media, edit.length)) {
        if (first < 0) first = i;
        last = i;
      }
    }
    if (first < 0) continue;
    const seen = first;
    while (first > 0 && !sync[first]) first--;
    budget.work -= seen - first;
    if (total + last + 1 - first > most) {
      problems.add("the edits show more samples than are read");
      break;
    }
    edit.first = first;
    edit.end = last + 1;
    total += edit.end - edit.first;
  }
  budget.take(Math.max(0, total - count));

  const all = new Samples(samples.descriptions.length > 0, budget);
  all.reserve(total);
  for (const edit of edits) {
    const { first, end } = edit;
    const at = all.count;
    all.offsets.set(samples.offsets.subarray(first, end), at);
    all.sizes.set(samples.sizes.subarray(first, end), at);
    all.decodeTimes.set(decodeTimes.subarray(first, end), at);
    all.compositionOffsets.set(compositionOffsets.subarray(first, end), at);
    all.durations.set(durations.subarray(first, end), at);
    all.sync.set(sync.subarray(first, end), at);
    if (all.descriptions.length > 0) {
      all.descriptions.set(samples.descriptions.subarray(first, end), at);
    }
    all.count += end - first;
    edit.first = at;
    edit.end = all.count;
  }
  return all;
}

/** Where the last of an edit's samples ends, in ticks of its media; 0 if it has none. */
export function lastEnd(
  decodeTimes: Float64Array,
  compositionOffsets: Int32Array,
  durations: Uint32Array,
  first: number,
  end: number,
): number {
  let last = 0;
  for (let i = first; i < end; i++) {
    last = Math.max(
      last,
      decodeTimes[i]! + compositionOffsets[i]! + durations[i]!,
    );
  }
  return last;
}
