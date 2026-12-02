// WebM (Matroska) demuxing: EBML read as bytes arrive, into the file's
// tracks and the packets (frames) of each. Elements of unknown size (live
// streams: Segment, Cluster) work; Cues, SeekHead, Tags, Chapters and the
// rest are skipped, so the file is read front to back, never seeked.
// https://www.matroska.org/technical/elements.html

export class WebmError extends Error {}

export type WebmTrack = {
  number: number;
  /** Matroska's TrackType: 1 video, 2 audio, 17 subtitles. */
  type: "video" | "audio" | "subtitle" | "other";
  /** "V_VP8", "V_VP9", "A_VORBIS", "A_OPUS", ... */
  codec: string;
  /** Codec setup (Vorbis' three headers, laced; Opus' head), or null. */
  codecPrivate: Uint8Array | null;
  name: string | null;
  language: string | null;
  /** Seconds a frame lasts, when the track says so. */
  defaultDuration: number | null;
  /** Seconds of the decoder's output to throw away at the start (Opus). */
  codecDelay: number;
  video?: {
    width: number;
    height: number;
    displayWidth: number;
    displayHeight: number;
  };
  audio?: { rate: number; channels: number; bits: number | null };
};

export type WebmPacket = {
  track: number;
  /** Seconds from the start of the segment. */
  time: number;
  /** As SimpleBlock's flag says; a Block (in a BlockGroup) is one when it references nothing. */
  keyframe: boolean;
  data: Uint8Array;
};

// Element IDs, with their length marker bits.
const EBML = 0x1a45dfa3;
const DOCTYPE = 0x4282;
const SEGMENT = 0x18538067;
const INFO = 0x1549a966;
const TIMESTAMP_SCALE = 0x2ad7b1;
const DURATION = 0x4489;
const TRACKS = 0x1654ae6b;
const TRACK_ENTRY = 0xae;
const TRACK_NUMBER = 0xd7;
const TRACK_TYPE = 0x83;
const CODEC_ID = 0x86;
const CODEC_PRIVATE = 0x63a2;
const CODEC_DELAY = 0x56aa;
const DEFAULT_DURATION = 0x23e383;
const NAME = 0x536e;
const LANGUAGE = 0x22b59c;
const CONTENT_ENCODINGS = 0x6d80;
const VIDEO = 0xe0;
const PIXEL_WIDTH = 0xb0;
const PIXEL_HEIGHT = 0xba;
const DISPLAY_WIDTH = 0x54b0;
const DISPLAY_HEIGHT = 0x54ba;
const AUDIO = 0xe1;
const SAMPLING_FREQUENCY = 0xb5;
const CHANNELS = 0x9f;
const BIT_DEPTH = 0x6264;
const CLUSTER = 0x1f43b675;
const CLUSTER_TIMESTAMP = 0xe7;
const SIMPLE_BLOCK = 0xa3;
const BLOCK_GROUP = 0xa0;
const BLOCK = 0xa1;
const REFERENCE_BLOCK = 0xfb;

/** The Segment's children: one of these ends a Cluster of unknown size. */
const TOP_LEVEL = new Set([
  0x114d9b74,
  INFO,
  TRACKS,
  CLUSTER,
  0x1c53bb6b,
  0x1941a469,
  0x1043a770,
  0x1254c367,
]);

/** An element being read into: its ID and where it ends (Infinity: unknown size). */
type Open = { id: number; end: number };

/**
 * Reads a WebM file as it arrives: `push` the bytes, in pieces of any size,
 * and take the packets each push completed. `tracks` is filled in when the
 * Tracks element has arrived (before any packet), `duration` from Info.
 */
export class WebmDemuxer {
  tracks: WebmTrack[] | null = null;
  /** Seconds, if Info says (a live stream doesn't). */
  duration: number | null = null;
  docType: string | null = null;
  /** Nanoseconds a timestamp unit is. */
  private scale = 1000000;
  private clusterTime = 0;
  /** Unread bytes: buf[pos, len), the first at file offset `base + pos`. */
  private buf = new Uint8Array(65536);
  private pos = 0;
  private len = 0;
  private base = 0;
  /** Bytes still to skip of an element we don't read (they may not have arrived). */
  private skip = 0;
  private open: Open[] = [];
  /** The BlockGroup being read: its Block waits for its ReferenceBlocks. */
  private group: { block: Uint8Array | null; references: boolean } | null =
    null;
  private out: WebmPacket[] = [];

  push(bytes: Uint8Array): WebmPacket[] {
    this.append(bytes);
    this.parse();
    const out = this.out;
    this.out = [];
    return out;
  }

  /** The file ended: a BlockGroup it cut short gives its Block. */
  end(): WebmPacket[] {
    this.closeGroup();
    const out = this.out;
    this.out = [];
    return out;
  }

  /** The file offset of the next unread byte. */
  get offset(): number {
    return this.base + this.pos;
  }

  private append(bytes: Uint8Array): void {
    if (this.len + bytes.length > this.buf.length) {
      const live = this.len - this.pos;
      if (live + bytes.length > this.buf.length) {
        let cap = this.buf.length;
        while (cap < live + bytes.length) cap *= 2;
        const nb = new Uint8Array(cap);
        nb.set(this.buf.subarray(this.pos, this.len));
        this.buf = nb;
      } else this.buf.set(this.buf.subarray(this.pos, this.len)); // copyWithin, which the runtime lacks (set overlaps safely)
      this.base += this.pos;
      this.len = live;
      this.pos = 0;
    }
    this.buf.set(bytes, this.len);
    this.len += bytes.length;
  }

  private parse(): void {
    for (;;) {
      if (this.skip > 0) {
        const n = Math.min(this.skip, this.len - this.pos);
        this.pos += n;
        this.skip -= n;
        if (this.skip > 0) return;
      }
      // Leave the elements that ended here.
      while (
        this.open.length &&
        this.open[this.open.length - 1].end <= this.offset
      )
        this.close();
      const head = readHeader(this.buf, this.pos, this.len);
      if (head === null) return;
      const { id, size, at } = head;
      // A Cluster of unknown size ends where the next top-level element starts.
      if (TOP_LEVEL.has(id))
        while (
          this.open.length &&
          this.open[this.open.length - 1].id !== SEGMENT
        )
          this.close();
      if (this.open.length === 0 && id !== EBML && id !== SEGMENT)
        throw new WebmError(
          `not a WebM file (element 0x${id.toString(16)} at the top)`,
        );
      const start = this.base + at;
      // Masters we go into, child by child (they may be big or of unknown size).
      if (id === SEGMENT || id === CLUSTER || id === BLOCK_GROUP) {
        this.pos = at;
        this.open.push({ id, end: size < 0 ? Infinity : start + size });
        if (id === BLOCK_GROUP) this.group = { block: null, references: false };
        continue;
      }
      if (size < 0)
        throw new WebmError(`element 0x${id.toString(16)} of unknown size`);
      // What we read whole: small, or a block (which we need all of anyway).
      const whole =
        id === EBML ||
        id === INFO ||
        id === TRACKS ||
        id === CLUSTER_TIMESTAMP ||
        id === SIMPLE_BLOCK ||
        id === BLOCK ||
        id === REFERENCE_BLOCK;
      if (!whole) {
        this.pos = at;
        this.skip = size;
        continue;
      }
      if (this.len - at < size) return; // wait for the rest
      const body = this.buf.subarray(at, at + size);
      this.pos = at + size;
      this.element(id, body);
    }
  }

  private close(): void {
    const o = this.open.pop()!;
    if (o.id === BLOCK_GROUP) this.closeGroup();
  }

  private closeGroup(): void {
    const g = this.group;
    this.group = null;
    if (g !== null && g.block !== null) this.block(g.block, !g.references);
  }

  private element(id: number, body: Uint8Array): void {
    switch (id) {
      case EBML:
        for (const [cid, v] of children(body))
          if (cid === DOCTYPE) this.docType = text(v);
        if (this.docType !== "webm" && this.docType !== "matroska")
          throw new WebmError(
            `not a WebM file (DocType ${this.docType ?? "missing"})`,
          );
        break;
      case INFO: {
        let duration: number | null = null;
        for (const [cid, v] of children(body)) {
          if (cid === TIMESTAMP_SCALE) this.scale = uint(v);
          else if (cid === DURATION) duration = float(v);
        }
        if (duration !== null) this.duration = (duration * this.scale) / 1e9;
        break;
      }
      case TRACKS:
        this.tracks = [];
        for (const [cid, v] of children(body))
          if (cid === TRACK_ENTRY) this.tracks.push(this.track(v));
        break;
      case CLUSTER_TIMESTAMP:
        this.clusterTime = uint(body);
        break;
      case SIMPLE_BLOCK:
        this.block(body, null);
        break;
      case BLOCK:
        if (this.group !== null) this.group.block = body.slice();
        else this.block(body, true);
        break;
      case REFERENCE_BLOCK:
        if (this.group !== null) this.group.references = true;
        break;
    }
  }

  private track(body: Uint8Array): WebmTrack {
    const t: WebmTrack = {
      number: 0,
      type: "other",
      codec: "",
      codecPrivate: null,
      name: null,
      language: null,
      defaultDuration: null,
      codecDelay: 0,
    };
    for (const [id, v] of children(body)) {
      switch (id) {
        case TRACK_NUMBER:
          t.number = uint(v);
          break;
        case TRACK_TYPE: {
          const n = uint(v);
          t.type =
            n === 1
              ? "video"
              : n === 2
                ? "audio"
                : n === 17
                  ? "subtitle"
                  : "other";
          break;
        }
        case CODEC_ID:
          t.codec = text(v);
          break;
        case CODEC_PRIVATE:
          t.codecPrivate = v.slice();
          break;
        case NAME:
          t.name = text(v);
          break;
        case LANGUAGE:
          t.language = text(v);
          break;
        case DEFAULT_DURATION:
          t.defaultDuration = uint(v) / 1e9;
          break;
        case CODEC_DELAY:
          t.codecDelay = uint(v) / 1e9;
          break;
        case CONTENT_ENCODINGS:
          // Compressed or encrypted frames: nothing here undoes either.
          throw new WebmError(
            `track ${t.number}: encoded content (compression or encryption) isn't supported`,
          );
        case VIDEO: {
          let width = 0;
          let height = 0;
          let dw = 0;
          let dh = 0;
          for (const [cid, cv] of children(v)) {
            if (cid === PIXEL_WIDTH) width = uint(cv);
            else if (cid === PIXEL_HEIGHT) height = uint(cv);
            else if (cid === DISPLAY_WIDTH) dw = uint(cv);
            else if (cid === DISPLAY_HEIGHT) dh = uint(cv);
          }
          t.video = {
            width,
            height,
            displayWidth: dw || width,
            displayHeight: dh || height,
          };
          break;
        }
        case AUDIO: {
          const a: NonNullable<WebmTrack["audio"]> = {
            rate: 8000,
            channels: 1,
            bits: null,
          };
          for (const [cid, cv] of children(v)) {
            if (cid === SAMPLING_FREQUENCY) a.rate = float(cv);
            else if (cid === CHANNELS) a.channels = uint(cv);
            else if (cid === BIT_DEPTH) a.bits = uint(cv);
          }
          t.audio = a;
          break;
        }
      }
    }
    return t;
  }

  /**
   * A (Simple)Block: track, timestamp, flags, then one frame or several
   * laced. `keyframe` null: as a SimpleBlock's flags say.
   */
  private block(body: Uint8Array, keyframe: boolean | null): void {
    const tr = readVint(body, 0);
    if (tr === null || tr.at + 3 > body.length)
      throw new WebmError("a block cut short");
    let p = tr.at;
    const rel = (((body[p] << 8) | body[p + 1]) << 16) >> 16;
    const flags = body[p + 2];
    p += 3;
    if (keyframe === null) keyframe = (flags & 0x80) !== 0;
    const time = ((this.clusterTime + rel) * this.scale) / 1e9;
    const lacing = (flags >> 1) & 3;
    if (lacing === 0) {
      this.out.push({ track: tr.value, time, keyframe, data: body.slice(p) });
      return;
    }
    // Laced: a count, then every frame's size but the last's.
    const count = body[p++] + 1;
    const sizes: number[] = [];
    if (lacing === 1) {
      // Xiph: each size in 255s and a remainder.
      for (let i = 0; i < count - 1; i++) {
        let s = 0;
        let b: number;
        do {
          b = body[p++];
          s += b;
        } while (b === 255 && p < body.length);
        sizes.push(s);
      }
    } else if (lacing === 3) {
      // EBML: the first size, then signed differences.
      const first = readVint(body, p);
      if (first === null) throw new WebmError("bad EBML lacing");
      sizes.push(first.value);
      p = first.at;
      for (let i = 1; i < count - 1; i++) {
        const d = readVint(body, p);
        if (d === null) throw new WebmError("bad EBML lacing");
        const bias = 2 ** (7 * (d.at - p) - 1) - 1;
        sizes.push(sizes[i - 1] + d.value - bias);
        p = d.at;
      }
    } else {
      // Fixed: all the same size.
      const each = (body.length - p) / count;
      if (each !== Math.floor(each))
        throw new WebmError("bad fixed-size lacing");
      for (let i = 0; i < count - 1; i++) sizes.push(each);
    }
    const used = sizes.reduce((a, b) => a + b, 0);
    if (p + used > body.length)
      throw new WebmError("laced frames bigger than their block");
    sizes.push(body.length - p - used);
    const track = this.tracks?.find((t) => t.number === tr.value);
    const step = track?.defaultDuration ?? 0;
    sizes.forEach((s, i) => {
      this.out.push({
        track: tr.value,
        time: time + i * step,
        keyframe,
        data: body.slice(p, p + s),
      });
      p += s;
    });
  }
}

/** An element's ID and size (-1: unknown) and where its body starts, or null if they haven't all arrived. */
function readHeader(
  b: Uint8Array,
  at: number,
  end: number,
): { id: number; size: number; at: number } | null {
  if (at >= end) return null;
  const first = b[at];
  if (first === 0) throw new WebmError("a bad element ID");
  const idLen = Math.clz32(first) - 23;
  if (idLen > 4) throw new WebmError("a bad element ID");
  if (at + idLen >= end) return null;
  let id = 0;
  for (let i = 0; i < idLen; i++) id = id * 256 + b[at + i];
  const size = readVint(b, at + idLen, end);
  if (size === null) return null;
  return { id, size: size.unknown ? -1 : size.value, at: size.at };
}

/** A variable-size integer at `at` (its marker taken off), and where it ends; null if it runs past `end`. */
function readVint(
  b: Uint8Array,
  at: number,
  end = b.length,
): { value: number; at: number; unknown: boolean } | null {
  if (at >= end) return null;
  const first = b[at];
  if (first === 0) throw new WebmError("a bad variable-size integer");
  const n = Math.clz32(first) - 23;
  if (at + n > end) return null;
  let v = first & (0xff >> n);
  let allOnes = v === 0xff >> n;
  for (let i = 1; i < n; i++) {
    v = v * 256 + b[at + i];
    if (b[at + i] !== 0xff) allOnes = false;
  }
  return { value: v, at: at + n, unknown: allOnes };
}

/** The child elements of a master read whole. */
function* children(body: Uint8Array): Generator<[number, Uint8Array]> {
  let p = 0;
  while (p < body.length) {
    const h = readHeader(body, p, body.length);
    if (h === null || h.size < 0 || h.at + h.size > body.length)
      throw new WebmError("an element runs past its parent");
    yield [h.id, body.subarray(h.at, h.at + h.size)];
    p = h.at + h.size;
  }
}

function uint(b: Uint8Array): number {
  let v = 0;
  for (let i = 0; i < b.length; i++) v = v * 256 + b[i];
  return v;
}

function float(b: Uint8Array): number {
  const d = new DataView(b.buffer, b.byteOffset, b.length);
  return b.length === 4
    ? d.getFloat32(0)
    : b.length === 8
      ? d.getFloat64(0)
      : 0;
}

/** An ASCII or UTF-8 string, its NUL padding cut off. */
function text(b: Uint8Array): string {
  let end = b.length;
  while (end > 0 && b[end - 1] === 0) end--;
  return new TextDecoder().decode(b.subarray(0, end));
}
