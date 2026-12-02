// AAC decoding (ISO/IEC 14496-3 and 13818-7): the low complexity profile,
// as ADTS frames carry it (internet radio, HLS's MPEG-TS segments, .aac
// files). Single and paired channels (with M/S and intensity stereo), LFE,
// noise substitution, pulses, TNS, both window shapes and all four window
// sequences. Not here: Main's prediction, LTP, SSR, coupling channels, and
// SBR and PS (HE-AAC): those streams play their core, at half the rate,
// without the high band.
//
//   const r = new AdtsReader();
//   for (const f of r.push(bytes)) {
//     dec ??= new AacDecoder(f.header);
//     const pcm = dec.decode(f);   // interleaved floats, -1..1: mono, or stereo (more channels are mixed down)
//   }
import { SCALEFACTORS, SPECTRAL_BOOKS } from "./aac-tables";
import type { HuffmanTable } from "./aac-tables";
import { downmix } from "./downmix";
import { Imdct } from "./mdct";

export class AacError extends Error {}

/** The sampling rates by index (index 12 is 7350 Hz; 13 to 15 aren't used). */
export const AAC_RATES = [
  96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025,
  8000, 7350,
];

// ------------------------------------------------------------ ADTS

export type AdtsHeader = {
  /** The audio object type: 1 Main, 2 LC, 3 SSR, 4 LTP. */
  objectType: number;
  rateIndex: number;
  rate: number;
  /** 0 (a program config element says), 1 to 7. */
  channelConfig: number;
  /** The whole frame's bytes, header included. */
  length: number;
  /** The header's bytes, with its CRC and the raw blocks' positions. */
  headerLength: number;
  /** Raw data blocks in the frame (1 to 4). */
  blocks: number;
  /** Each block is followed by a CRC. */
  crc: boolean;
};

/** The ADTS header at `d[at]`, or null if there isn't one (or `d` ends in it). */
export function parseAdts(d: Uint8Array, at: number): AdtsHeader | null {
  if (at + 7 > d.length || d[at] !== 0xff || (d[at + 1] & 0xf6) !== 0xf0)
    return null;
  const crc = (d[at + 1] & 1) === 0;
  const objectType = (d[at + 2] >> 6) + 1;
  const rateIndex = (d[at + 2] >> 2) & 15;
  const channelConfig = ((d[at + 2] & 1) << 2) | (d[at + 3] >> 6);
  const length = ((d[at + 3] & 3) << 11) | (d[at + 4] << 3) | (d[at + 5] >> 5);
  const blocks = (d[at + 6] & 3) + 1;
  // With a CRC: the positions of blocks after the first (16 bits each), then the header's CRC.
  const headerLength = 7 + (crc ? 2 * blocks : 0);
  if (rateIndex > 12 || length <= headerLength) return null;
  return {
    objectType,
    rateIndex,
    rate: AAC_RATES[rateIndex],
    channelConfig,
    length,
    headerLength,
    blocks,
    crc,
  };
}

export type AdtsFrame = { header: AdtsHeader; data: Uint8Array };

/** The most of a stream that isn't a frame that's looked through for one, before it's said not to be AAC. */
const SYNC_MAX = 64 * 1024;

/**
 * ADTS frames out of a byte stream, however it's cut. ID3v2 tags (at a
 * file's start, or a packed audio segment's) are taken out and kept in
 * `tags`; bytes that aren't frames are skipped, a frame being taken only
 * where the one after it follows (or the stream ends).
 */
export class AdtsReader {
  private buf = new Uint8Array(0);
  private synced = false;
  /** Bytes skipped looking for a frame, since the last one. */
  private skipped = 0;
  /** ID3v2 tags found, whole; the caller takes them. */
  tags: Uint8Array[] = [];

  push(bytes: Uint8Array, end = false): AdtsFrame[] {
    if (this.buf.length === 0) this.buf = bytes.slice();
    else {
      const b = new Uint8Array(this.buf.length + bytes.length);
      b.set(this.buf);
      b.set(bytes, this.buf.length);
      this.buf = b;
    }
    const out: AdtsFrame[] = [];
    const d = this.buf;
    let at = 0;
    while (at < d.length) {
      const tag = id3Length(d, at);
      if (tag === -1) break; // more of the tag's header first
      if (tag > 0) {
        if (at + tag > d.length) break;
        this.tags.push(d.slice(at, at + tag));
        at += tag;
        continue;
      }
      const h = parseAdts(d, at);
      if (h === null) {
        if (at + 7 > d.length && d[at] === 0xff) break; // maybe a header, cut
        at++;
        if (++this.skipped > SYNC_MAX)
          throw new AacError("this isn't AAC (no ADTS frames)");
        continue;
      }
      if (at + h.length > d.length) break;
      // Out of sync, a frame counts only where another follows it.
      if (!this.synced) {
        if (at + h.length + 7 > d.length && !end) break;
        const next = parseAdts(d, at + h.length);
        if (
          next === null &&
          at + h.length < d.length &&
          id3Length(d, at + h.length) === 0
        ) {
          at++;
          this.skipped++;
          continue;
        }
      }
      out.push({ header: h, data: d.subarray(at, at + h.length) });
      at += h.length;
      this.synced = true;
      this.skipped = 0;
      if (
        at < d.length &&
        parseAdts(d, at) === null &&
        id3Length(d, at) === 0 &&
        d.length - at >= 7
      )
        this.synced = false;
    }
    // What the frames given out point at stays theirs; the rest is copied.
    this.buf = at > 0 ? d.slice(at) : d;
    return out;
  }
}

/** An ID3v2 tag's length if one starts at `d[at]`; 0 if not, -1 if `d` ends before it can be told. */
export function id3Length(d: Uint8Array, at: number): number {
  if (d[at] !== 0x49) return 0; // "I"
  if (at + 10 > d.length)
    return d.length - at < 3 || (d[at + 1] === 0x44 && d[at + 2] === 0x33)
      ? -1
      : 0;
  if (
    d[at + 1] !== 0x44 ||
    d[at + 2] !== 0x33 ||
    d[at + 3] === 0xff ||
    d[at + 4] === 0xff
  )
    return 0;
  for (let k = 6; k < 10; k++) if (d[at + k] & 0x80) return 0;
  const size =
    (d[at + 6] << 21) | (d[at + 7] << 14) | (d[at + 8] << 7) | d[at + 9];
  return 10 + size + (d[at + 5] & 0x10 ? 10 : 0);
}

// ------------------------------------------------------------ bits and codes

/** A frame's bits, most significant first. Past its end are zeros; `over` says when they were read. */
class Bits {
  private pos = 0;
  private readonly end: number;
  private readonly d: Uint8Array;

  constructor(data: Uint8Array) {
    // Room to read four bytes at a time from anywhere in it.
    this.d = new Uint8Array(data.length + 4);
    this.d.set(data);
    this.end = data.length * 8;
  }

  get over(): boolean {
    return this.pos > this.end;
  }
  get left(): number {
    return this.end - this.pos;
  }

  /** The next k (at most 24) bits, without taking them. */
  peek(k: number): number {
    const i = this.pos >> 3;
    if (i + 4 > this.d.length) return 0;
    const w =
      (this.d[i] << 24) |
      (this.d[i + 1] << 16) |
      (this.d[i + 2] << 8) |
      this.d[i + 3];
    return (w << (this.pos & 7)) >>> (32 - k);
  }

  skip(k: number): void {
    this.pos += k;
    if (this.pos > this.end + 32)
      throw new AacError("a frame ended in its data");
  }

  read(k: number): number {
    if (k === 0) return 0;
    const v = this.peek(k);
    this.skip(k);
    return v;
  }

  bit(): number {
    return this.read(1);
  }

  align(): void {
    this.pos = (this.pos + 7) & ~7;
  }
}

/** Fast Huffman lookups: this many bits at a time. */
const FAST = 9;

class Huffman {
  /** FAST bits -> symbol << 5 | length, or -1 (a longer code). */
  private readonly fast = new Int32Array(1 << FAST).fill(-1);
  /** Longer codes: node i's children at 2i (bit 0) and 2i+1; > 0 a node, < 0 ~symbol, 0 none. */
  private tree: number[] = [0, 0];

  constructor(t: HuffmanTable) {
    for (let sym = 0; sym < t.codes.length; sym++) {
      const code = t.codes[sym],
        len = t.lengths[sym];
      if (len <= FAST) {
        const base = code << (FAST - len);
        for (let k = 0; k < 1 << (FAST - len); k++)
          this.fast[base + k] = (sym << 5) | len;
        continue;
      }
      let node = 0;
      for (let i = len - 1; i >= 0; i--) {
        const slot = 2 * node + ((code >> i) & 1);
        if (i === 0) this.tree[slot] = ~sym;
        else {
          if (this.tree[slot] <= 0) {
            this.tree[slot] = this.tree.length >> 1;
            this.tree.push(0, 0);
          }
          node = this.tree[slot];
        }
      }
    }
  }

  decode(b: Bits): number {
    const f = this.fast[b.peek(FAST)];
    if (f >= 0) {
      b.skip(f & 31);
      return f >> 5;
    }
    let node = 0;
    for (;;) {
      const next = this.tree[2 * node + b.bit()];
      if (next === 0 || next === undefined)
        throw new AacError("a frame with a codeword that isn't there");
      if (next < 0) return ~next;
      node = next;
    }
  }
}

const SF_CODES = new Huffman(SCALEFACTORS);
const SPECTRAL_CODES = SPECTRAL_BOOKS.map((t) => new Huffman(t));
/** Each spectral book's tuples: how many values, whether signs follow, its base and offset (14496-3 4.6.3.3). */
const SPECTRAL: {
  dim: number;
  unsigned: boolean;
  base: number;
  offset: number;
}[] = [
  { dim: 4, unsigned: false, base: 3, offset: 1 },
  { dim: 4, unsigned: false, base: 3, offset: 1 },
  { dim: 4, unsigned: true, base: 3, offset: 0 },
  { dim: 4, unsigned: true, base: 3, offset: 0 },
  { dim: 2, unsigned: false, base: 9, offset: 4 },
  { dim: 2, unsigned: false, base: 9, offset: 4 },
  { dim: 2, unsigned: true, base: 8, offset: 0 },
  { dim: 2, unsigned: true, base: 8, offset: 0 },
  { dim: 2, unsigned: true, base: 13, offset: 0 },
  { dim: 2, unsigned: true, base: 13, offset: 0 },
  { dim: 2, unsigned: true, base: 17, offset: 0 },
];

// ------------------------------------------------------------ tables

/** Where each scale factor band starts, for long windows by rate index (the last entry is 1024). */
const SWB_LONG_96 = [
  0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64, 72, 80, 88, 96,
  108, 120, 132, 144, 156, 172, 188, 212, 240, 276, 320, 384, 448, 512, 576,
  640, 704, 768, 832, 896, 960, 1024,
];
const SWB_LONG_64 = [
  0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 48, 52, 56, 64, 72, 80, 88, 100,
  112, 124, 140, 156, 172, 192, 216, 240, 268, 304, 344, 384, 424, 464, 504,
  544, 584, 624, 664, 704, 744, 784, 824, 864, 904, 944, 984, 1024,
];
const SWB_LONG_48 = [
  0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 88, 96, 108, 120,
  132, 144, 160, 176, 196, 216, 240, 264, 292, 320, 352, 384, 416, 448, 480,
  512, 544, 576, 608, 640, 672, 704, 736, 768, 800, 832, 864, 896, 928, 1024,
];
const SWB_LONG_32 = [
  0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72, 80, 88, 96, 108, 120,
  132, 144, 160, 176, 196, 216, 240, 264, 292, 320, 352, 384, 416, 448, 480,
  512, 544, 576, 608, 640, 672, 704, 736, 768, 800, 832, 864, 896, 928, 960,
  992, 1024,
];
const SWB_LONG_24 = [
  0, 4, 8, 12, 16, 20, 24, 28, 32, 36, 40, 44, 52, 60, 68, 76, 84, 92, 100, 108,
  116, 124, 136, 148, 160, 172, 188, 204, 220, 240, 260, 284, 308, 336, 364,
  396, 432, 468, 508, 552, 600, 652, 704, 768, 832, 896, 960, 1024,
];
const SWB_LONG_16 = [
  0, 8, 16, 24, 32, 40, 48, 56, 64, 72, 80, 88, 100, 112, 124, 136, 148, 160,
  172, 184, 196, 212, 228, 244, 260, 280, 300, 320, 344, 368, 396, 424, 456,
  492, 532, 572, 616, 664, 716, 772, 832, 896, 960, 1024,
];
const SWB_LONG_8 = [
  0, 12, 24, 36, 48, 60, 72, 84, 96, 108, 120, 132, 144, 156, 172, 188, 204,
  220, 236, 252, 268, 288, 308, 328, 348, 372, 396, 420, 448, 476, 508, 544,
  580, 620, 664, 712, 764, 820, 880, 944, 1024,
];
const SWB_LONG = [
  SWB_LONG_96,
  SWB_LONG_96,
  SWB_LONG_64,
  SWB_LONG_48,
  SWB_LONG_48,
  SWB_LONG_32,
  SWB_LONG_24,
  SWB_LONG_24,
  SWB_LONG_16,
  SWB_LONG_16,
  SWB_LONG_16,
  SWB_LONG_8,
  SWB_LONG_8,
];
/** The same for short windows (the last entry is 128). */
const SWB_SHORT_96 = [0, 4, 8, 12, 16, 20, 24, 32, 40, 48, 64, 92, 128];
const SWB_SHORT_48 = [
  0, 4, 8, 12, 16, 20, 28, 36, 44, 56, 68, 80, 96, 112, 128,
];
const SWB_SHORT_24 = [
  0, 4, 8, 12, 16, 20, 24, 28, 36, 44, 52, 64, 76, 92, 108, 128,
];
const SWB_SHORT_16 = [
  0, 4, 8, 12, 16, 20, 24, 28, 32, 40, 48, 60, 72, 88, 108, 128,
];
const SWB_SHORT_8 = [
  0, 4, 8, 12, 16, 20, 24, 28, 36, 44, 52, 60, 72, 88, 108, 128,
];
const SWB_SHORT = [
  SWB_SHORT_96,
  SWB_SHORT_96,
  SWB_SHORT_96,
  SWB_SHORT_48,
  SWB_SHORT_48,
  SWB_SHORT_48,
  SWB_SHORT_24,
  SWB_SHORT_24,
  SWB_SHORT_16,
  SWB_SHORT_16,
  SWB_SHORT_16,
  SWB_SHORT_8,
  SWB_SHORT_8,
];
/** The bands TNS may filter, by rate index (LC). */
const TNS_MAX_BANDS_LONG = [31, 31, 34, 40, 42, 51, 46, 46, 42, 42, 42, 39, 39];
const TNS_MAX_BANDS_SHORT = [9, 9, 10, 14, 14, 14, 14, 14, 14, 14, 14, 14, 14];

/** |x|^(4/3), for the quantized values there can be (0 to 8191). */
const POW43 = (() => {
  const t = new Float64Array(8192);
  for (let i = 0; i < t.length; i++) t[i] = Math.pow(i, 4 / 3);
  return t;
})();

/** Half of a window of n samples, rising: sine, or Kaiser-Bessel derived with alpha. */
function sineWindow(n: number): Float32Array {
  const w = new Float32Array(n / 2);
  for (let i = 0; i < n / 2; i++) w[i] = Math.sin((Math.PI / n) * (i + 0.5));
  return w;
}
function kbdWindow(n: number, alpha: number): Float32Array {
  const half = n / 2;
  const kernel = new Float64Array(half + 1);
  let sum = 0;
  for (let i = 0; i <= half; i++) {
    const t = (2 * i) / half - 1;
    kernel[i] = besselI0(Math.PI * alpha * Math.sqrt(1 - t * t));
    sum += kernel[i];
  }
  const w = new Float32Array(half);
  let acc = 0;
  for (let i = 0; i < half; i++) {
    acc += kernel[i];
    w[i] = Math.sqrt(acc / sum);
  }
  return w;
}
function besselI0(x: number): number {
  let sum = 1,
    term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) * (x / (2 * k));
    sum += term;
    if (term < sum * 1e-16) break;
  }
  return sum;
}
/** By window shape (0 sine, 1 KBD): long and short windows' rising halves. */
const LONG_WINDOWS = [sineWindow(2048), kbdWindow(2048, 4)];
const SHORT_WINDOWS = [sineWindow(256), kbdWindow(256, 6)];

// ------------------------------------------------------------ channels

const ONLY_LONG = 0,
  LONG_START = 1,
  EIGHT_SHORT = 2,
  LONG_STOP = 3;
const ZERO_HCB = 0,
  ESC_HCB = 11,
  NOISE_HCB = 13,
  INTENSITY_HCB2 = 14,
  INTENSITY_HCB = 15;

type IcsInfo = {
  sequence: number;
  shape: number;
  maxSfb: number;
  /** Windows in each group (one group of one for long windows). */
  groups: number[];
  /** Band offsets within a window, and how many bands it has. */
  swb: number[];
  bands: number;
};

/** Each window's filters: a range of the spectrum, filtered downwards or up, by LPC coefficients. */
type Tns = { start: number; end: number; down: boolean; lpc: Float64Array }[][];

/** One channel of a frame, as it's read. */
type Ics = {
  info: IcsInfo;
  /** Codebook of each band, group by group (groups x maxSfb). */
  books: Uint8Array;
  /** Scale factor of each band, likewise (intensity: its position; noise: its energy). */
  sf: Int32Array;
  /** The spectrum: 1024 coefficients, or 8 windows of 128. */
  spec: Float32Array;
  tns: Tns | null;
};

/** A channel's state between frames. */
class Channel {
  /** The second half of the last frame's windowed output, to add to this one's first. */
  overlap = new Float32Array(1024);
  shape = 0;
}

/** The scratch of a decoder's synthesis. */
const TEMP = new Float32Array(2048);
const SHORT_OUT = new Float32Array(256);

export class AacDecoder {
  readonly rate: number;
  /** What decode() gives: 1 (mono) or 2. */
  readonly channels: number;
  private readonly rateIndex: number;
  private readonly states: Channel[] = [];
  private readonly long = new Imdct(2048);
  private readonly short = new Imdct(256);
  private noiseSeed = 0x1f2e3d4c;
  /** The frame's channels, as their elements give them. */
  private out: Float32Array[] = [];
  /** A FIL element carried SBR (HE-AAC): its high band isn't decoded. */
  sbr = false;
  /** Where the configuration puts its channels, for mixing down (downmix.ts's letters); "" for configuration 0. */
  private readonly layout: string;

  constructor(h: {
    objectType: number;
    rateIndex: number;
    channelConfig: number;
  }) {
    if (h.objectType !== 2 && h.objectType !== 1)
      throw new AacError(
        `AAC ${["", "Main", "LC", "SSR", "LTP"][h.objectType] ?? `object type ${h.objectType}`} isn't supported`,
      );
    if (h.rateIndex > 12)
      throw new AacError("an AAC stream with an unknown rate");
    this.rateIndex = h.rateIndex;
    this.rate = AAC_RATES[h.rateIndex];
    this.channels = h.channelConfig === 1 ? 1 : 2;
    this.layout =
      ["", "C", "LR", "CLR", "CLRS", "CLRLR", "CLRLRF", "CLRLRLRF"][
        h.channelConfig
      ] ?? "";
  }

  /** Forgets what's between frames (after a seek). */
  reset(): void {
    for (const s of this.states) {
      s.overlap.fill(0);
      s.shape = 0;
    }
  }

  /** An ADTS frame's samples: 1024 frames, interleaved. */
  decode(frame: AdtsFrame): Float32Array {
    const h = frame.header;
    const parts: Float32Array[] = [];
    if (!h.crc || h.blocks === 1) {
      const b = new Bits(frame.data.subarray(h.headerLength));
      for (let k = 0; k < h.blocks; k++) {
        parts.push(this.decodeBlock(b));
        b.align();
        if (h.crc) b.skip(16);
      }
    } else {
      // Each block where the header says (after the first), and a CRC after each.
      const d = frame.data;
      const starts = [h.headerLength];
      for (let k = 1; k < h.blocks; k++)
        starts.push(
          h.headerLength + ((d[7 + 2 * (k - 1)] << 8) | d[8 + 2 * (k - 1)]),
        );
      for (let k = 0; k < h.blocks; k++)
        parts.push(
          this.decodeBlock(
            new Bits(
              d.subarray(
                starts[k],
                k + 1 < h.blocks ? starts[k + 1] : d.length,
              ),
            ),
          ),
        );
    }
    if (parts.length === 1) return parts[0];
    const all = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      all.set(p, at);
      at += p.length;
    }
    return all;
  }

  /** A raw data block (14496-3 4.4.2.1): its elements, up to END; 1024 frames out. */
  private decodeBlock(b: Bits): Float32Array {
    this.out = [];
    let elements = "";
    for (;;) {
      const id = b.read(3);
      if (id === 7) break; // END
      switch (id) {
        case 0: // SCE
        case 3: // LFE
          b.skip(4);
          this.out.push(
            this.synthesize(this.readIcs(b, null), this.out.length),
          );
          elements += id === 0 ? "C" : "F";
          break;
        case 1: {
          // CPE
          b.skip(4);
          this.readPair(b);
          elements += "LR";
          break;
        }
        case 2:
          throw new AacError("AAC coupling channels aren't supported");
        case 4: {
          // DSE: data the decoder doesn't need.
          b.skip(4);
          const align = b.bit();
          let n = b.read(8);
          if (n === 255) n += b.read(8);
          if (align) b.align();
          b.skip(8 * n);
          break;
        }
        case 5:
          skipPce(b);
          break;
        case 6: {
          // FIL: extension payloads, SBR's among them.
          let n = b.read(4);
          if (n === 15) n += b.read(8) - 1;
          if (n > 0) {
            const type = b.peek(4);
            if (type === 13 || type === 14) this.sbr = true;
          }
          b.skip(8 * n);
          break;
        }
      }
      if (b.over) throw new AacError("an AAC frame ended in its data");
      if (this.out.length > 8)
        throw new AacError("an AAC frame with more than 8 channels");
    }
    // The configuration's layout; without one, the elements' order (C for a single, LR for a pair).
    return this.mix(
      this.layout.length === this.out.length ? this.layout : elements,
    );
  }

  /** The frame's channels, interleaved: as they are for one or two, else mixed down to stereo. */
  private mix(layout: string): Float32Array {
    const ch = this.out;
    if (ch.length === 0) return new Float32Array(1024 * this.channels);
    if (this.channels === 1) return ch[0].slice();
    const out = new Float32Array(2048);
    if (ch.length === 1 || ch.length === 2) {
      const l = ch[0],
        r = ch[ch.length - 1];
      for (let i = 0; i < 1024; i++) {
        out[2 * i] = l[i];
        out[2 * i + 1] = r[i];
      }
      return out;
    }
    const all = new Float32Array(1024 * ch.length);
    for (let c = 0; c < ch.length; c++)
      for (let i = 0; i < 1024; i++) all[i * ch.length + c] = ch[c][i];
    return downmix(all, layout);
  }

  private readIcsInfo(b: Bits): IcsInfo {
    b.skip(1); // reserved
    const sequence = b.read(2);
    const shape = b.bit();
    if (sequence === EIGHT_SHORT) {
      const maxSfb = b.read(4);
      const grouping = b.read(7);
      const groups = [1];
      for (let k = 6; k >= 0; k--) {
        if ((grouping >> k) & 1) groups[groups.length - 1]++;
        else groups.push(1);
      }
      const swb = SWB_SHORT[this.rateIndex];
      if (maxSfb > swb.length - 1)
        throw new AacError("an AAC frame with more bands than its rate has");
      return { sequence, shape, maxSfb, groups, swb, bands: swb.length - 1 };
    }
    const maxSfb = b.read(6);
    if (b.bit())
      throw new AacError("AAC prediction (the Main profile's) isn't supported");
    const swb = SWB_LONG[this.rateIndex];
    if (maxSfb > swb.length - 1)
      throw new AacError("an AAC frame with more bands than its rate has");
    return { sequence, shape, maxSfb, groups: [1], swb, bands: swb.length - 1 };
  }

  /** A channel pair: two streams, maybe sharing their info, and the stereo between them. */
  private readPair(b: Bits): void {
    const common = b.bit();
    let info: IcsInfo | null = null;
    let msMask: Uint8Array | null = null;
    if (common) {
      info = this.readIcsInfo(b);
      const ms = b.read(2);
      if (ms === 3) throw new AacError("an AAC frame with a reserved M/S mode");
      const n = info.groups.length * info.maxSfb;
      if (ms === 1) {
        msMask = new Uint8Array(n);
        for (let k = 0; k < n; k++) msMask[k] = b.bit();
      } else if (ms === 2) msMask = new Uint8Array(n).fill(1);
    }
    const l = this.readIcs(b, info);
    const r = this.readIcs(b, info);
    if (info !== null) {
      if (msMask !== null) midSide(l, r, msMask);
      this.intensity(l, r, msMask);
    }
    const k = this.out.length;
    this.out.push(this.synthesize(l, k));
    this.out.push(this.synthesize(r, k + 1));
  }

  /** An individual channel stream (4.4.2.7), dequantized. */
  private readIcs(b: Bits, common: IcsInfo | null): Ics {
    const globalGain = b.read(8);
    const info = common ?? this.readIcsInfo(b);
    const { maxSfb, groups, swb } = info;
    const long = info.sequence !== EIGHT_SHORT;

    // Section data: runs of bands with one codebook.
    const books = new Uint8Array(groups.length * maxSfb);
    const lenBits = long ? 5 : 3,
      esc = (1 << lenBits) - 1;
    for (let g = 0; g < groups.length; g++) {
      for (let k = 0; k < maxSfb;) {
        const cb = b.read(4);
        if (cb === 12)
          throw new AacError("an AAC frame with a reserved codebook");
        let len = 0,
          inc: number;
        do {
          inc = b.read(lenBits);
          len += inc;
        } while (inc === esc && !b.over);
        if (k + len > maxSfb)
          throw new AacError("an AAC section past the last band");
        books.fill(cb, g * maxSfb + k, g * maxSfb + k + len);
        k += len;
      }
    }

    // Scale factors, as differences: the bands', intensity positions and noise energies apart.
    const sf = new Int32Array(books.length);
    let gain = globalGain,
      position = 0,
      noise = globalGain - 90,
      firstNoise = true;
    for (let k = 0; k < books.length; k++) {
      const cb = books[k];
      if (cb === ZERO_HCB) continue;
      if (cb === INTENSITY_HCB || cb === INTENSITY_HCB2)
        sf[k] = position += SF_CODES.decode(b) - 60;
      else if (cb === NOISE_HCB) {
        if (firstNoise) {
          noise += b.read(9) - 256;
          firstNoise = false;
        } else noise += SF_CODES.decode(b) - 60;
        sf[k] = noise;
      } else {
        gain += SF_CODES.decode(b) - 60;
        if (gain < 0 || gain > 255)
          throw new AacError("an AAC scale factor out of range");
        sf[k] = gain;
      }
    }

    let pulses: { start: number; offsets: number[]; amps: number[] } | null =
      null;
    if (b.bit()) {
      if (!long) throw new AacError("AAC pulses in short windows");
      const n = b.read(2) + 1,
        start = b.read(6);
      if (start >= info.bands)
        throw new AacError("AAC pulses past the last band");
      pulses = { start, offsets: [], amps: [] };
      for (let k = 0; k < n; k++) {
        pulses.offsets.push(b.read(5));
        pulses.amps.push(b.read(4));
      }
    }
    const tns = b.bit() ? this.readTns(b, info) : null;
    if (b.bit())
      throw new AacError(
        "AAC gain control (the SSR profile's) isn't supported",
      );

    // Spectral data: in a group, band by band, each band's windows one after another.
    const q = new Int32Array(1024);
    for (let g = 0, w0 = 0; g < groups.length; w0 += groups[g], g++) {
      for (let k = 0; k < maxSfb; k++) {
        const cb = books[g * maxSfb + k];
        if (cb === ZERO_HCB || cb >= NOISE_HCB) continue;
        const width = swb[k + 1] - swb[k];
        for (let w = 0; w < groups[g]; w++)
          readSpectral(b, cb, q, (long ? 0 : (w0 + w) * 128) + swb[k], width);
      }
    }
    if (pulses !== null) {
      let k = swb[pulses.start];
      for (let p = 0; p < pulses.offsets.length; p++) {
        k += pulses.offsets[p];
        if (k >= 1024) throw new AacError("an AAC pulse past the spectrum");
        q[k] += q[k] > 0 ? pulses.amps[p] : -pulses.amps[p];
      }
    }

    // Dequantized: sign(x) |x|^(4/3) 2^((sf - 100)/4); noise where the book says.
    const spec = new Float32Array(1024);
    for (let g = 0, w0 = 0; g < groups.length; w0 += groups[g], g++) {
      for (let k = 0; k < maxSfb; k++) {
        const cb = books[g * maxSfb + k],
          s = sf[g * maxSfb + k];
        if (cb === ZERO_HCB || cb === INTENSITY_HCB || cb === INTENSITY_HCB2)
          continue;
        for (let w = 0; w < groups[g]; w++) {
          const base = long ? 0 : (w0 + w) * 128;
          const from = base + swb[k],
            to = base + swb[k + 1];
          if (cb === NOISE_HCB) {
            this.noise(spec, from, to, s);
            continue;
          }
          const scale = Math.pow(2, 0.25 * (s - 100));
          for (let i = from; i < to; i++) {
            const v = q[i];
            if (v === 0) continue;
            spec[i] = v > 0 ? POW43[v] * scale : -POW43[-v] * scale;
          }
        }
      }
    }
    return { info, books, sf, spec, tns };
  }

  /** Noise in a band, scaled to 2^(energy/2) in all. */
  private noise(
    spec: Float32Array,
    from: number,
    to: number,
    energy: number,
  ): void {
    let sum = 0;
    for (let i = from; i < to; i++) {
      this.noiseSeed = (Math.imul(this.noiseSeed, 1664525) + 1013904223) | 0;
      spec[i] = this.noiseSeed;
      sum += this.noiseSeed * this.noiseSeed;
    }
    const scale = sum > 0 ? Math.pow(2, 0.25 * energy) / Math.sqrt(sum) : 0;
    for (let i = from; i < to; i++) spec[i] *= scale;
  }

  /** Temporal noise shaping's filters (4.6.9), as LPC coefficients over their ranges of the spectrum. */
  private readTns(b: Bits, info: IcsInfo): Tns {
    const long = info.sequence !== EIGHT_SHORT;
    const windows = long ? 1 : 8;
    const maxOrder = long ? 12 : 7;
    const limit = Math.min(
      info.maxSfb,
      (long ? TNS_MAX_BANDS_LONG : TNS_MAX_BANDS_SHORT)[this.rateIndex],
    );
    const out: Tns = [];
    for (let w = 0; w < windows; w++) {
      const filters: Tns[number] = [];
      const n = b.read(long ? 2 : 1);
      const res = n > 0 ? b.bit() : 0;
      let top = info.bands;
      for (let f = 0; f < n; f++) {
        const len = b.read(long ? 6 : 4);
        const order = b.read(long ? 5 : 3);
        const bottom = Math.max(0, top - len);
        if (order > 0) {
          if (order > maxOrder)
            throw new AacError("an AAC TNS filter of too high an order");
          const down = b.bit() === 1;
          const compress = b.bit();
          const bits = res + 3 - compress;
          // The reflection coefficients: sin of the index over its quantizer's step.
          const step = (1 << (res + 2)) - 0.5,
            stepNeg = (1 << (res + 2)) + 0.5;
          const parcor: number[] = [];
          for (let k = 0; k < order; k++) {
            let v = b.read(bits);
            if (v >= 1 << (bits - 1)) v -= 1 << bits;
            parcor.push(
              Math.sin(v / ((v >= 0 ? step : stepNeg) / (Math.PI / 2))),
            );
          }
          const start = info.swb[Math.min(bottom, limit)],
            end = info.swb[Math.min(top, limit)];
          if (end > start)
            filters.push({ start, end, down, lpc: toLpc(parcor) });
        }
        top = bottom;
      }
      out.push(filters);
    }
    return out;
  }

  /** Intensity stereo: the right channel's bands that are a scaled copy of the left's. */
  private intensity(l: Ics, r: Ics, msMask: Uint8Array | null): void {
    const { info } = r;
    const long = info.sequence !== EIGHT_SHORT;
    for (let g = 0, w0 = 0; g < info.groups.length; w0 += info.groups[g], g++) {
      for (let k = 0; k < info.maxSfb; k++) {
        const idx = g * info.maxSfb + k,
          cb = r.books[idx];
        if (cb !== INTENSITY_HCB && cb !== INTENSITY_HCB2) continue;
        let c = cb === INTENSITY_HCB ? 1 : -1;
        if (msMask !== null && msMask[idx]) c = -c;
        const scale = c * Math.pow(0.5, 0.25 * r.sf[idx]);
        for (let w = 0; w < info.groups[g]; w++) {
          const base = long ? 0 : (w0 + w) * 128;
          for (let i = base + info.swb[k]; i < base + info.swb[k + 1]; i++)
            r.spec[i] = l.spec[i] * scale;
        }
      }
    }
  }

  /** TNS, the inverse MDCT, windowing and overlap: a channel's 1024 samples, -1..1. */
  private synthesize(ics: Ics, index: number): Float32Array {
    const st = (this.states[index] ??= new Channel());
    const { info, spec, tns } = ics;
    if (tns !== null) {
      for (let w = 0; w < tns.length; w++) {
        const base = info.sequence === EIGHT_SHORT ? w * 128 : 0;
        for (const f of tns[w])
          tnsFilter(spec, base + f.start, base + f.end, f.down, f.lpc);
      }
    }
    const out = new Float32Array(1024);
    const t = TEMP;
    const prevLong = LONG_WINDOWS[st.shape],
      curLong = LONG_WINDOWS[info.shape];
    const prevShort = SHORT_WINDOWS[st.shape],
      curShort = SHORT_WINDOWS[info.shape];
    if (info.sequence === EIGHT_SHORT) {
      t.fill(0);
      for (let w = 0; w < 8; w++) {
        this.short.run(spec.subarray(w * 128, w * 128 + 128), SHORT_OUT);
        const rise = w === 0 ? prevShort : curShort,
          at = 448 + w * 128;
        for (let i = 0; i < 128; i++) {
          t[at + i] += SHORT_OUT[i] * rise[i];
          t[at + 128 + i] += SHORT_OUT[128 + i] * curShort[127 - i];
        }
      }
    } else {
      this.long.run(spec, t);
      if (info.sequence === LONG_STOP) {
        for (let i = 0; i < 448; i++) t[i] = 0;
        for (let i = 0; i < 128; i++) t[448 + i] *= prevShort[i];
      } else for (let i = 0; i < 1024; i++) t[i] *= prevLong[i];
      if (info.sequence === LONG_START) {
        for (let i = 0; i < 128; i++) t[1472 + i] *= curShort[127 - i];
        for (let i = 1600; i < 2048; i++) t[i] = 0;
      } else for (let i = 0; i < 1024; i++) t[1024 + i] *= curLong[1023 - i];
    }
    // The IMDCT's 2/N, and 16-bit full scale to 1.
    const n = info.sequence === EIGHT_SHORT ? 256 : 2048;
    const scale =
      info.sequence === EIGHT_SHORT ? 2 / 256 / 32768 : 2 / n / 32768;
    for (let i = 0; i < 1024; i++) {
      out[i] = st.overlap[i] + t[i] * scale;
      st.overlap[i] = t[1024 + i] * scale;
    }
    st.shape = info.shape;
    return out;
  }
}

/** Mid/side: where the mask says, (m, s) becomes (m + s, m - s); noise bands on both sides share the left's. */
function midSide(l: Ics, r: Ics, mask: Uint8Array): void {
  const { info } = l;
  const long = info.sequence !== EIGHT_SHORT;
  for (let g = 0, w0 = 0; g < info.groups.length; w0 += info.groups[g], g++) {
    for (let k = 0; k < info.maxSfb; k++) {
      const idx = g * info.maxSfb + k;
      if (!mask[idx]) continue;
      const lb = l.books[idx],
        rb = r.books[idx];
      for (let w = 0; w < info.groups[g]; w++) {
        const base = long ? 0 : (w0 + w) * 128;
        const from = base + info.swb[k],
          to = base + info.swb[k + 1];
        if (lb === NOISE_HCB && rb === NOISE_HCB) {
          // Correlated noise: the same, at the right's energy.
          let el = 0;
          for (let i = from; i < to; i++) el += l.spec[i] * l.spec[i];
          const scale =
            el > 0 ? Math.pow(2, 0.25 * r.sf[idx]) / Math.sqrt(el) : 0;
          for (let i = from; i < to; i++) r.spec[i] = l.spec[i] * scale;
          continue;
        }
        if (lb >= NOISE_HCB || rb >= NOISE_HCB) continue;
        for (let i = from; i < to; i++) {
          const m = l.spec[i],
            s = r.spec[i];
          l.spec[i] = m + s;
          r.spec[i] = m - s;
        }
      }
    }
  }
}

/** The spectral values of one band of one window: tuples from a codebook, with signs and escapes. */
function readSpectral(
  b: Bits,
  cb: number,
  q: Int32Array,
  at: number,
  width: number,
): void {
  const { dim, unsigned, base, offset } = SPECTRAL[cb - 1];
  const codes = SPECTRAL_CODES[cb - 1];
  const v = [0, 0, 0, 0];
  for (let i = 0; i < width; i += dim) {
    let sym = codes.decode(b);
    for (let k = dim - 1; k >= 0; k--) {
      v[k] = (sym % base) - offset;
      sym = Math.floor(sym / base);
    }
    if (unsigned)
      for (let k = 0; k < dim; k++) if (v[k] !== 0 && b.bit()) v[k] = -v[k];
    if (cb === ESC_HCB) {
      for (let k = 0; k < 2; k++) {
        if (v[k] !== 16 && v[k] !== -16) continue;
        let n = 4;
        while (b.bit())
          if (++n > 12) throw new AacError("an AAC escape too long");
        const e = (1 << n) + b.read(n);
        v[k] = v[k] < 0 ? -e : e;
      }
    }
    for (let k = 0; k < dim; k++) q[at + i + k] = v[k];
  }
}

/** Reflection coefficients to an LPC filter's: a[0] = 1, then a[1..order]. */
function toLpc(parcor: number[]): Float64Array {
  const a = new Float64Array(parcor.length + 1);
  const t = new Float64Array(parcor.length + 1);
  a[0] = 1;
  for (let m = 1; m <= parcor.length; m++) {
    const k = parcor[m - 1];
    for (let i = 1; i < m; i++) t[i] = a[i] + k * a[m - i];
    for (let i = 1; i < m; i++) a[i] = t[i];
    a[m] = k;
  }
  return a;
}

/** TNS's all-pole filter over spec[start, end), from the top down or the bottom up. */
function tnsFilter(
  spec: Float32Array,
  start: number,
  end: number,
  down: boolean,
  lpc: Float64Array,
): void {
  const order = lpc.length - 1,
    size = end - start;
  const inc = down ? -1 : 1;
  let at = down ? end - 1 : start;
  for (let m = 0; m < size; m++, at += inc) {
    let y = spec[at];
    for (let i = 1; i <= Math.min(m, order); i++)
      y -= spec[at - i * inc] * lpc[i];
    spec[at] = y;
  }
}

/** A program config element (4.4.1.1): read past (channel configuration 0 is taken from the elements). */
function skipPce(b: Bits): void {
  b.skip(4 + 2 + 4);
  const front = b.read(4),
    side = b.read(4),
    back = b.read(4),
    lfe = b.read(2),
    assoc = b.read(3),
    cc = b.read(4);
  if (b.bit()) b.skip(4);
  if (b.bit()) b.skip(4);
  if (b.bit()) b.skip(3);
  b.skip(5 * (front + side + back) + 4 * lfe + 4 * assoc + 5 * cc);
  b.align();
  b.skip(8 * b.read(8));
}
