import { goesUp, inside, lastEnd, leastOffset, lowerBound } from "./edits.js";
import type { Edit } from "./edits.js";
import type { Samples } from "./samples.js";
import type { Codec } from "./types.js";

/**
 * A track. Its samples are in decoding order; each has a decoding time and
 * a presentation time, in seconds here, of the movie's timeline: edit
 * lists are applied (an empty edit delays it, one that starts later in the
 * media moves it; samples before that have negative times).
 *
 * Where a track has several edits (a film cut without coding it again),
 * its samples are those each edit needs, one edit's after another's, so
 * some are there twice, and some are only for decoding others (`shown`).
 *
 * Audio that isn't coded in frames (PCM) has a sample for each block of at
 * most 1024 of its frames.
 */
export class Track {
  id = 0;
  kind: "video" | "audio" | "text" | "other" = "other";
  /** hdlr's handler_type: "vide", "soun", ... */
  handler = "";
  /** Whether it's to be played if nobody chooses: one of several languages, say. */
  enabled = true;
  codec: Codec = { format: "", name: "", config: new Uint8Array(0) };
  /** All it's coded by, `codec` first: `codecAt` says which a sample is. */
  codecs: Codec[] = [];
  /** Ticks a second of the media's own times. */
  timescale = 1;
  /** When the last of it has been shown, in seconds. */
  duration = 0;
  /** ISO 639-2, "und" if it isn't said. */
  language = "und";
  /** Video: the coded size, and how it's to be shown: the size (tkhd's) and turned by 0, 90, 180 or 270 degrees clockwise. */
  width = 0;
  height = 0;
  displayWidth = 0;
  displayHeight = 0;
  rotation = 0;
  /** Left and right are changed over, before it's turned. */
  mirrored = false;
  /** Audio. */
  channels = 0;
  sampleRate = 0;

  /**
   * The samples, a typed array each and as long as there are samples
   * (`sampleCount`; the arrays may be longer): where in the file, how
   * long, when (ticks of `timescale`, before edits), and whether decoding
   * can start there. (In a fragmented file a duration may be 0,
   * the last one's above all: it isn't known then.)
   */
  sampleCount = 0;
  offsets = new Float64Array(0);
  sizes = new Uint32Array(0);
  decodeTimes = new Float64Array(0);
  /** Presentation time - decoding time. */
  compositionOffsets = new Int32Array(0);
  durations = new Uint32Array(0);
  sync = new Uint8Array(0);

  private descriptions = new Uint8Array(0);
  private edits: Edit[] = [];
  /** Decoding times go up in each edit; the least composition offset. */
  private ordered = true;
  private leastOffset = 0;

  /** When sample `i` is shown, in seconds. */
  time(i: number): number {
    const edit = this.editOf(i);
    if (!edit) return NaN;
    const ticks = this.decodeTimes[i]! + this.compositionOffsets[i]!;
    return edit.start + (ticks - edit.media) / this.timescale;
  }

  /**
   * When it's to be decoded, in seconds. Files whose composition offsets go
   * below 0 (CMAF's) have samples shown before that: only the order counts
   * there.
   */
  decodeTime(i: number): number {
    const edit = this.editOf(i);
    if (!edit) return NaN;
    return edit.start + (this.decodeTimes[i]! - edit.media) / this.timescale;
  }

  /** Whether any of sample `i` is to be shown (or heard), and not only decoded for others. */
  shown(i: number): boolean {
    const edit = this.editOf(i);
    if (!edit) return false;
    const time = this.decodeTimes[i]! + this.compositionOffsets[i]!;
    return inside(time, this.durations[i]!, edit.media, edit.length);
  }

  /** How sample `i` is coded. */
  codecAt(i: number): Codec {
    return this.codecs[this.descriptions[i] ?? 0] ?? this.codec;
  }

  /**
   * The sample from which to decode for what's shown at `time` (seconds):
   * the last sync sample shown at or before it. If there's none, the first
   * there is; -1 if the track has no samples.
   */
  syncSampleAt(time: number): number {
    if (this.sampleCount === 0) return -1;
    let edit: Edit | undefined;
    for (const each of this.edits) {
      if (each.first === each.end) continue;
      if (!edit || each.start <= time) edit = each;
    }
    if (!edit) return -1;
    // Of the media, and a little more: a time `time` gave has to come back
    // to its sample.
    const ticks =
      (edit.hold > 0 ? 0 : (time - edit.start) * this.timescale) +
      edit.media +
      0.01;
    return findSync(
      this.decodeTimes,
      this.compositionOffsets,
      this.sync,
      edit.first,
      edit.end,
      ticks,
      this.ordered && this.edits.length === 1
        ? lowerBound(this.decodeTimes, edit.end, ticks - this.leastOffset)
        : edit.end,
    );
  }

  /** @internal */
  setSamples(samples: Samples, edits: Edit[]): void {
    const count = samples.count;
    this.sampleCount = count;
    this.offsets = samples.offsets;
    this.sizes = samples.sizes;
    this.decodeTimes = samples.decodeTimes;
    this.compositionOffsets = samples.compositionOffsets;
    this.durations = samples.durations;
    this.sync = samples.sync;
    this.descriptions = samples.descriptions;
    this.edits = edits;
    this.ordered = goesUp(this.decodeTimes, count);
    this.leastOffset = leastOffset(this.compositionOffsets, count);
    let duration = 0;
    for (const edit of edits) {
      if (edit.first === edit.end) continue;
      const ticks = lastEnd(
        this.decodeTimes,
        this.compositionOffsets,
        this.durations,
        edit.first,
        edit.end,
      );
      const long =
        edit.hold > 0
          ? edit.hold
          : Math.min(edit.length, ticks - edit.media) / this.timescale;
      duration = Math.max(duration, edit.start + long);
    }
    this.duration = duration;
  }

  private editOf(i: number): Edit | undefined {
    const edits = this.edits;
    if (!(i >= 0 && i < this.sampleCount)) return undefined;
    if (edits.length === 1) return edits[0];
    let low = 0;
    let high = edits.length - 1;
    // The first that ends after it; one without samples ends where it starts.
    while (low < high) {
      const middle = (low + high) >> 1;
      if (edits[middle]!.end > i) high = middle;
      else low = middle + 1;
    }
    return edits[low];
  }
}

/** The last sync sample before `stop` that's shown at `ticks` or before; if there's none, the first there is. */
function findSync(
  decodeTimes: Float64Array,
  compositionOffsets: Int32Array,
  sync: Uint8Array,
  first: number,
  end: number,
  ticks: number,
  stop: number,
): number {
  for (let i = stop - 1; i >= first; i--) {
    if (sync[i] && decodeTimes[i]! + compositionOffsets[i]! <= ticks) return i;
  }
  for (let i = first; i < end; i++) if (sync[i]) return i;
  return first;
}
